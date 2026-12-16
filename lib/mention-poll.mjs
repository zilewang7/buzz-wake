import { execFile, spawn } from 'node:child_process'
import { mkdirSync, rmSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { paths } from './paths.mjs'
import { ensureDir, logLine, nowSeconds, readJson, readText, writeAtomic, writeJsonAtomic } from './util.mjs'
import { loadConfig } from './config.mjs'
import { loadInstall, readEnvFile, resolveBuzzCli } from './install-info.mjs'
import { cliEnv } from './cli-env.mjs'
import { isClaimed, pruneClaims } from './claim.mjs'
import { authorVerdict, ownerFromAuthTag, peerKeys, respondMode } from './author-gate.mjs'
import { mentionPubkeys } from './parse-event.mjs'
import { fromRelayEvent } from './raw-event.mjs'
import { ingest } from './ingest.mjs'

// R, the reconciliation poll: reads every member channel back off the relay and
// hands over what the sidecar has not — its restarts, a channel it stopped
// hearing, frames the relay dropped.
//
// It only takes events older than GRACE_SECONDS. The sidecar delivers within
// seconds (p99 14s), so whatever is still unclaimed by then was missed or is
// running late, and taking it is what makes it arrive. Same lifecycle as the
// reaction poll (lib/acks.mjs): a one-shot detached process spawned when the
// lease is due, loading the code on disk every time.

export const MENTION_POLL_SECONDS = 180
const LOCK_STALE_MS = 90_000
const GRACE_SECONDS = 90
// since = cursor - overlap. The relay accepts created_at up to 900s off its own
// clock, so an author whose clock runs slow lands behind a cursor that has
// already moved on.
const OVERLAP_SECONDS = 900
const MAX_LOOKBACK_SECONDS = 72 * 3600
const DROPPED_TTL_SECONDS = MAX_LOOKBACK_SECONDS + 2 * OVERLAP_SECONDS
const RECOVERED_KEEP_SECONDS = 7 * 86400
// The CLI clamps --limit to 200 (buzz-cli commands/messages.rs).
const PAGE_LIMIT = 200
const MAX_PAGES = 5
const CHANNELS_TTL_SECONDS = 3600
const CLI_TIMEOUT_MS = 10_000
// buzz-acp's MAX_PROMPT_LABEL_LEN.
const LABEL_MAX = 64
const HEX64 = /^[0-9a-f]{64}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const lockPath = () => join(paths.locksDir, 'mention-poll')
// When a poll was last spawned: a child that dies before writing its lease
// would otherwise be respawned by every trigger every few seconds.
const triggerPath = () => join(paths.locksDir, 'mention-poll-triggered')

const log = (message) => logLine(paths.routerLog, `[poll] ${message}`)
const short = (hex) => String(hex || '').slice(0, 8)
const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})

export const readPollState = () => {
  const state = readJson(paths.mentionPollState, null) || {}
  return {
    last_started_at: Number(state.last_started_at) || 0,
    last_done_at: Number(state.last_done_at) || 0,
    // Last run with no error at all.
    last_ok_at: Number(state.last_ok_at) || 0,
    channel_count: Number.isInteger(state.channel_count) ? state.channel_count : null,
    cursors: asObject(state.cursors),
    channels: asObject(state.channels),
    names: asObject(state.names),
    // id -> when: refused by the author gate, said once.
    dropped: asObject(state.dropped),
    // What this poll delivered ahead of the sidecar.
    recovered: Array.isArray(state.recovered) ? state.recovered : [],
    last_error: state.last_error && typeof state.last_error === 'object' ? state.last_error : null,
    // Runs in a row that ended with an error; a clean run resets it.
    failures: Number.isInteger(state.failures) && state.failures > 0 ? state.failures : 0,
  }
}

// One failed run is often a single slow relay call, or the network not back
// yet after sleep, that the next run gets past. Failing means two runs in a
// row erred and no run has been clean for this long.
const POLL_FAILING_AFTER_SECONDS = 900
export const pollFailing = (poll, now) =>
  Boolean(poll.last_error) && (Number(poll.failures) || 0) >= 2 && now - (Number(poll.last_ok_at) || 0) >= POLL_FAILING_AFTER_SECONDS

// Same lock as the reaction poll's, under its own name: mkdir is the atomic
// step, age decides staleness, and the lease is what spaces runs out.
const lockFresh = () => {
  try {
    return Date.now() - statSync(lockPath()).mtimeMs < LOCK_STALE_MS
  } catch {
    return false
  }
}

const takeLock = () => {
  ensureDir(paths.locksDir)
  const claim = () => {
    try {
      mkdirSync(lockPath())
      return true
    } catch {
      return false
    }
  }
  if (claim()) return true
  if (lockFresh()) return false
  rmSync(lockPath(), { recursive: true, force: true })
  return claim()
}

const releaseLock = () => rmSync(lockPath(), { recursive: true, force: true })

const renewLock = () => {
  try {
    const at = new Date()
    utimesSync(lockPath(), at, at)
  } catch {
    // no lock to renew; finish() checks the lease
  }
}

let spawnFailureLogged = false

// Cheap enough to call from every watcher tick, hook and spool timer. The poll
// runs detached with stdio ignored: a watcher's stderr is the text that wakes
// Claude, and the spool's stdout is JSON-RPC.
export const maybeTriggerMentionPoll = () => {
  try {
    const now = nowSeconds()
    if (now - readPollState().last_started_at < MENTION_POLL_SECONDS) return false
    if (lockFresh()) return false
    if (now - (Number(readText(triggerPath(), '')) || 0) < MENTION_POLL_SECONDS) return false
    ensureDir(paths.locksDir)
    writeAtomic(triggerPath(), String(now))
    const child = spawn(process.execPath, [CLI, 'internal-mention-poll'], { stdio: 'ignore', detached: true })
    child.on('error', (error) => {
      if (spawnFailureLogged) return
      spawnFailureLogged = true
      log(`spawn failed: ${error?.code || error?.message || error}`)
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

const runBuzz = (client, args) =>
  new Promise((resolve) => {
    renewLock()
    execFile(
      client.buzz,
      ['--format', 'json', ...args],
      { encoding: 'utf8', env: client.env, timeout: CLI_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const code = error.killed ? 'timeout' : error.code
          const detail = String(stderr || '').trim().replace(/\s+/g, ' ').slice(0, 160)
          resolve({ ok: false, message: `exit ${code}${detail ? ` ${detail}` : ''}` })
          return
        }
        try {
          resolve({ ok: true, data: JSON.parse(stdout) })
        } catch {
          resolve({ ok: false, message: 'unparseable output' })
        }
      },
    )
  })

// A channel's type (buzz-acp gates DMs by it), looked up by name: `channels list`
// does not say, and a type never changes, so each channel is asked about once.
const lookUpType = async (client, channelId, name, errors) => {
  if (!name) return null
  const found = await runBuzz(client, ['channels', 'search', '--query', name, '--exact', '--include-archived'])
  if (!found.ok) {
    errors.push(`channels search ${found.message}`)
    return null
  }
  const match = (Array.isArray(found.data) ? found.data : []).find((channel) => String(channel?.channel_id || '').toLowerCase() === channelId)
  return typeof match?.channel_type === 'string' ? match.channel_type.toLowerCase() : null
}

// Every channel we are in, plus DMs — which the author gate treats differently,
// so the list is only replaced when both calls answer. Never having had one
// means not knowing which channels are DMs, and that run polls nothing.
//
// `dms list` leaves out the DMs we hid, which `channels list --member` still
// lists: a DM is known by its type, and a channel whose type is not known yet is
// not polled (poll()).
const memberChannels = async (client, state, now, errors) => {
  const cached = state.channels
  if (cached.at && now - cached.at < CHANNELS_TTL_SECONDS) return cached
  const list = await runBuzz(client, ['channels', 'list', '--member'])
  const dms = list.ok ? await runBuzz(client, ['dms', 'list', '--limit', '200']) : null
  if (list.ok && Array.isArray(list.data) && dms?.ok && Array.isArray(dms.data)) {
    const names = {}
    for (const channel of list.data) {
      if (typeof channel?.channel_id === 'string') names[channel.channel_id.toLowerCase()] = String(channel.name || '')
    }
    const dmIds = dms.data.map((dm) => String(dm?.dm_id || '').toLowerCase()).filter(Boolean)
    const types = { ...asObject(cached.types) }
    for (const dmId of dmIds) types[dmId] = 'dm'
    for (const [channelId, name] of Object.entries(names)) {
      if (types[channelId]) continue
      const type = await lookUpType(client, channelId, name, errors)
      if (type) types[channelId] = type
    }
    const untyped = Object.keys(names).filter((channelId) => !types[channelId]).sort()
    if (untyped.join() !== (cached.untyped || []).join())
      log(untyped.length > 0 ? `查不到类型、先不补拉的频道：${untyped.map(short).join(' ')}` : '频道类型都查到了')
    state.channels = { at: now, names, dms: dmIds, types, untyped }
    // Names are refreshed with the list, as buzz-acp asks on every prompt.
    state.names = {}
    return state.channels
  }
  const failed = !list.ok ? `channels list ${list.message}` : !dms.ok ? `dms list ${dms.message}` : 'channels/dms list 没返回列表'
  errors.push(failed)
  return cached.at ? cached : null
}

// Pages backwards while pages come back full. --before is inclusive, so a full
// page that adds nothing new means a single second holds more than a page.
const fetchMessages = async (client, channelId, since, kinds) => {
  const byId = new Map()
  let before = null
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const args = ['messages', 'get', '--channel', channelId, '--kinds', kinds.join(','), '--since', String(since), '--limit', String(PAGE_LIMIT)]
    if (before !== null) args.push('--before', String(before))
    const result = await runBuzz(client, args)
    if (!result.ok) return result
    const events = Array.isArray(result.data) ? result.data : []
    const fresh = events.filter((event) => typeof event?.id === 'string' && !byId.has(event.id))
    for (const event of fresh) byId.set(event.id, event)
    if (events.length < PAGE_LIMIT) return { ok: true, events: [...byId.values()], truncated: false }
    if (fresh.length === 0) break
    before = Math.min(...events.map((event) => Number(event.created_at) || 0))
  }
  return { ok: true, events: [...byId.values()], truncated: true }
}

// buzz-acp's sanitize_prompt_label: trimmed, control characters dropped, at most
// 64 characters.
export const cleanLabel = (raw) =>
  typeof raw === 'string' ? [...raw.trim()].filter((char) => !/\p{Cc}/u.test(char)).slice(0, LABEL_MAX).join('') : ''

// buzz-acp's label (pool.rs parse_kind0_profile_lookup, queue.rs
// resolve_prompt_label): display_name, else name; when that cleans up empty, the
// NIP-05 handle. Misses are not cached; the next delivery asks again.
const nameOf = async (client, state, pubkey) => {
  if (state.names[pubkey]) return state.names[pubkey]
  const result = await runBuzz(client, ['users', 'get', '--pubkey', pubkey])
  const profile = result.ok && Array.isArray(result.data) ? asObject(result.data[0]) : {}
  const name = cleanLabel(typeof profile.display_name === 'string' ? profile.display_name : profile.name) || cleanLabel(profile.nip05)
  if (name) state.names[pubkey] = name
  return name || null
}

const consider = async (context, channelId, raw) => {
  const { client, state, gate, channels, now } = context
  const id = String(raw?.id || '').toLowerCase()
  if (!HEX64.test(id)) return
  const author = String(raw?.pubkey || '').toLowerCase()
  const tags = Array.isArray(raw?.tags) ? raw.tags.filter(Array.isArray) : []
  const verdict = authorVerdict(
    { author_pubkey: author, kind: raw.kind, content: raw.content, mention_pubkeys: mentionPubkeys(tags) },
    { ...gate, isDm: channels.types[channelId] === 'dm' },
  )
  // Half of every channel is our own messages; buzz-acp never hands them over.
  if (verdict === 'self') return
  if (state.dropped[id] || isClaimed(id)) return
  if (verdict) {
    state.dropped[id] = now
    log(`dropped ${short(id)} ch=${short(channelId)} from=${short(author)} ${verdict}`)
    return
  }
  // buzz-acp names whoever is mentioned too (the Parsed line). Names are cached
  // for good, and this runs only for an event about to be claimed.
  for (const pubkey of [author, ...mentionPubkeys(tags)].slice(0, 10)) await nameOf(client, state, pubkey)
  const event = fromRelayEvent(raw, {
    channelId,
    channelName: channels.names[channelId],
    authorLabel: state.names[author] || null,
    labels: state.names,
    now,
  })
  if (!event) {
    state.dropped[id] = now
    log(`dropped ${short(id)} ch=${short(channelId)} 读不懂这个事件`)
    return
  }
  const [outcome] = ingest([event], { via: 'poll' })
  if (outcome !== 'delivered' && outcome !== 'dropped' && outcome !== 'failed') return
  const delivered = outcome === 'delivered'
  state.recovered.push({ id, channel_id: channelId, author_pubkey: author, created_at: event.created_at, at: now, delivered })
  log(`补收 ${short(id)} ch=${short(channelId)} from=${short(author)} 晚了 ${now - event.created_at}s → ${outcome}`)
}

const finish = (state, now, errors) => {
  // A run that stalled past LOCK_STALE_MS gets taken over; its lease value is its
  // fencing token. What it delivered stays delivered (claims are atomic), but its
  // state must not land on top of the newer run's.
  if (readPollState().last_started_at !== now) {
    log(`superseded (lease ${now})`)
    return { errors, superseded: true }
  }
  for (const [id, at] of Object.entries(state.dropped)) if (!(at >= now - DROPPED_TTL_SECONDS)) delete state.dropped[id]
  state.recovered = state.recovered.filter((entry) => entry?.at >= now - RECOVERED_KEEP_SECONDS)
  const error = errors.length > 0 ? errors.join('; ').slice(0, 400) : null
  // Logged on change only: a relay outage would otherwise say the same thing
  // every run.
  if (error && error !== state.last_error?.message) log(`error ${error}`)
  if (!error && state.last_error) log('恢复正常')
  state.last_error = error ? { at: now, message: error } : null
  state.failures = error ? state.failures + 1 : 0
  state.last_done_at = now
  if (!error) state.last_ok_at = now
  writeJsonAtomic(paths.mentionPollState, state)
  pruneClaims(now)
  return { errors }
}

const poll = async (state, now) => {
  const install = loadInstall()
  const me = String(install.pubkey_hint || '').toLowerCase()
  const buzz = resolveBuzzCli(install.buzz)
  if (!buzz) return finish(state, now, ['找不到 buzz CLI（install.json 记的路径不可用）'])
  if (!me) return finish(state, now, ['install.json 没有 pubkey_hint，认不出哪些是自己发的'])
  const env = readEnvFile()
  // Without it the CLI quietly signs in as whoever Buzz Desktop is paired as.
  if (!env.BUZZ_PRIVATE_KEY) return finish(state, now, ['env 里没有 BUZZ_PRIVATE_KEY'])
  const client = { buzz, env: cliEnv() }

  const errors = []
  // When the list was last read: a channel that was not on it joined after.
  const listedBefore = Number(state.channels.at) || 0
  const channels = await memberChannels(client, state, now, errors)
  if (!channels) return finish(state, now, errors)
  const ids = [...new Set([...Object.keys(asObject(channels.names)), ...(channels.dms || [])])].filter((id) => UUID.test(id))
  state.channel_count = ids.length
  // A channel we left is forgotten, so rejoining starts afresh instead of
  // replaying what was said while we were out — which buzz-acp never hands over.
  for (const channelId of Object.keys(state.cursors)) if (!ids.includes(channelId)) delete state.cursors[channelId]
  const types = asObject(channels.types)
  const context = {
    client,
    state,
    now,
    channels: { names: asObject(channels.names), types },
    gate: { me, owner: ownerFromAuthTag(env.BUZZ_AUTH_TAG, me), mode: respondMode(install), peers: peerKeys(install) },
  }
  const kinds = loadConfig().kinds
  // Younger than this is still the sidecar's to deliver; the next run looks again.
  const ripe = now - GRACE_SECONDS

  for (const channelId of ids) {
    // The very first run starts from now: the poll recovers what it has watched
    // being missed, it does not replay history. A channel that turns up later
    // was joined after the previous list, and the sidecar may have missed it
    // from then on (it only discovers channels at startup and on a live notice).
    const cursor = Number(state.cursors[channelId]) || listedBefore || now
    state.cursors[channelId] = cursor
    // The author gate needs to know a DM when it sees one; the cursor waits.
    if (!types[channelId]) continue
    const since = Math.max(cursor, now - MAX_LOOKBACK_SECONDS) - OVERLAP_SECONDS
    const fetched = await fetchMessages(client, channelId, since, kinds)
    if (!fetched.ok) {
      // The cursor stays put, so the next run asks for the same window again.
      errors.push(`ch=${short(channelId)} ${fetched.message}`)
      continue
    }
    if (fetched.truncated) log(`ch=${short(channelId)} 一次超过 ${PAGE_LIMIT * MAX_PAGES} 条，更早的没拉到`)
    const events = fetched.events.sort((a, b) => (Number(a.created_at) || 0) - (Number(b.created_at) || 0))
    for (const event of events) {
      const createdAt = Number(event?.created_at)
      if (!Number.isFinite(createdAt) || createdAt > ripe) continue
      await consider(context, channelId, event)
    }
    state.cursors[channelId] = Math.max(cursor, ripe)
  }
  return finish(state, now, errors)
}

// One run: lease, lock, poll — the reaction poll's shape.
export const pollMentionsOnce = async () => {
  if (nowSeconds() - readPollState().last_started_at < MENTION_POLL_SECONDS) return { skipped: 'not due' }
  if (!takeLock()) return { skipped: 'locked' }
  let lease = null
  try {
    const now = nowSeconds()
    const state = readPollState()
    if (now - state.last_started_at < MENTION_POLL_SECONDS) return { skipped: 'not due' }
    state.last_started_at = now
    writeJsonAtomic(paths.mentionPollState, state)
    lease = now
    return await poll(state, now)
  } finally {
    if (lease === null || readPollState().last_started_at === lease) releaseLock()
  }
}
