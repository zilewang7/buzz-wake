import { execFile, spawn } from 'node:child_process'
import { mkdirSync, rmSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { paths } from './paths.mjs'
import { dropFile, ensureDir, logLine, nowSeconds, readJson, readText, writeAtomic, writeJsonAtomic } from './util.mjs'
import { loadConfig } from './config.mjs'
import { loadInstall, resolveBuzzCli } from './install-info.mjs'
import { cliEnv } from './cli-env.mjs'
import { matchesChannel, route } from './router.mjs'

// Reactions on messages we wrote, handed to the bound session without waking it.
//
// Read-only on purpose. buzz-acp reacts 👀 then 💬 to every event it accepts —
// reactions included, with no switch to turn it off — so subscribing it to
// kind 7 would have two buzz-wake installs reacting to each other's reactions
// without end. `messages get --kinds 7` writes nothing to the relay.
//
// A poll is a one-shot process that a watcher spawns when the lease is due. A
// crash here can never take down the spool (its stdout is JSON-RPC) or a
// watcher (its stderr is the text that wakes Claude), and every run loads the
// code on disk. Watchers exist in every install mode and exactly while sessions
// are open — which is the only time an ack has anywhere to go.

export const POLL_SECONDS = 30
const LOCK_STALE_MS = 90_000
// since = cursor - overlap. The cursor is our own clock, never a reactor's
// signed created_at (the relay accepts ±900s of drift); the overlap absorbs a
// reactor whose clock runs slow, and `seen` drops what gets fetched twice.
const OVERLAP_SECONDS = 300
const MAX_LOOKBACK_SECONDS = 86_400
const CLOCK_DRIFT_SECONDS = 900
// `seen` must outlive every window that can fetch a reaction again: a cursor
// held by a failed fetch or a pending retry re-asks from cursor - overlap, up to
// a day back, and a reactor's clock may run up to the relay's drift ahead.
const SEEN_TTL_SECONDS = MAX_LOOKBACK_SECONDS + OVERLAP_SECONDS + CLOCK_DRIFT_SECONDS
// The CLI clamps --limit to 200 (buzz-cli commands/messages.rs).
const PAGE_LIMIT = 200
const MAX_PAGES = 5
const MAX_RETRIES = 3
const CHANNEL_NAMES_TTL_SECONDS = 6 * 3600
const CLI_TIMEOUT_MS = 10_000
const MAX_ACK_LINES = 10
const EXCERPT_CHARS = 60
// buzz-acp's own processing markers (pool.rs REACTION_SEEN / REACTION_WORKING):
// added when an event is queued and while a turn runs, removed when it ends.
// About 99% of all reactions, and never something anyone chose to say.
const LIFECYCLE_EMOJIS = new Set(['👀', '💬'])
// A reaction to a reaction, or to anything but a message, tells nobody anything.
const MESSAGE_KINDS = new Set([9, 40002, 45001, 45003])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const lockPath = () => join(paths.locksDir, 'ack-poll')
// When a poll was last spawned. The child writes the lease only once it runs,
// so a child that dies first (a rolled-back checkout, a module that fails to
// load) would otherwise be respawned by every watcher every few seconds.
const triggerPath = () => join(paths.locksDir, 'ack-poll-triggered')

const log = (message) => logLine(paths.routerLog, `[ack] ${message}`)
const short = (hex) => String(hex || '').slice(0, 8)

// Reaction content and display names are free text to the relay — a reaction
// may be 64 chars, newlines included. One line each, so none can pose as
// another ack, a message block, or a log line.
const oneLine = (text) => String(text ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim()

// Skin tones and VS16 vary by client; compare the base glyph.
export const normalizeEmoji = (content) =>
  String(content ?? '').replace(/[\u{1F3FB}-\u{1F3FF}\u{FE0F}]/gu, '').trim()

const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})

export const readAckState = () => {
  const state = readJson(paths.reactionsState, null) || {}
  return {
    last_started_at: Number(state.last_started_at) || 0,
    last_done_at: Number(state.last_done_at) || 0,
    channel_count: Number.isInteger(state.channel_count) ? state.channel_count : null,
    cursors: asObject(state.cursors),
    seen: asObject(state.seen),
    retries: asObject(state.retries),
    names: asObject(state.names),
    channels: asObject(state.channels),
    last_error: state.last_error && typeof state.last_error === 'object' ? state.last_error : null,
  }
}

// mkdir is the atomic step. Age, not pid, decides staleness: buzz-acp and Claude
// both SIGKILL, so exit handlers never run, and pids get reused. The lock only
// keeps two runs from overlapping; the lease timestamp is what spaces them out.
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

// A run that is still making calls keeps its lock fresh; only a run that has
// stopped (a sleeping laptop, a paused process) goes stale and gets taken over.
const renewLock = () => {
  try {
    const at = new Date()
    utimesSync(lockPath(), at, at)
  } catch {
    // no lock to renew — a test, or it was broken; finish() checks the lease
  }
}

// A watcher retries every few seconds while the lease stays due, so say it once.
let spawnFailureLogged = false

// Called from the watcher loop and from Stop/SessionStart; costs a couple of
// small reads. The poll runs detached with stdio ignored, so nothing it prints
// can reach the watcher's stderr — the text that wakes Claude.
export const maybeTriggerAckPoll = () => {
  try {
    if (!loadConfig().reactions.enabled) return false
    const now = nowSeconds()
    if (now - readAckState().last_started_at < POLL_SECONDS) return false
    if (lockFresh()) return false
    if (now - (Number(readText(triggerPath(), '')) || 0) < POLL_SECONDS) return false
    ensureDir(paths.locksDir)
    writeAtomic(triggerPath(), String(now))
    const child = spawn(process.execPath, [CLI, 'internal-ack-poll'], { stdio: 'ignore', detached: true })
    // ENOENT, EAGAIN and EMFILE arrive as an async 'error' that the catch below
    // never sees; unhandled, it would kill the watcher. ENOENT is what a resident
    // watcher gets once `brew upgrade` or `fnm uninstall` removes its node.
    child.on('error', (error) => {
      if (spawnFailureLogged) return
      spawnFailureLogged = true
      log(`poll spawn failed: ${error?.code || error?.message || error}`)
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
          // Exit 2 is relay/network trouble, which the CLI itself calls retryable.
          const code = error.killed ? 'timeout' : error.code
          const detail = String(stderr || '').trim().replace(/\s+/g, ' ').slice(0, 160)
          resolve({ ok: false, retryable: code === 2 || code === 'timeout', message: `exit ${code}${detail ? ` ${detail}` : ''}` })
          return
        }
        try {
          resolve({ ok: true, data: JSON.parse(stdout) })
        } catch {
          resolve({ ok: false, retryable: false, message: 'unparseable output' })
        }
      },
    )
  })

// Labels for the delivered line, and the member list for rules written as a
// name or `*`. Channel names rarely change, so one call per few hours.
const channelNames = async (client, state, now, errors) => {
  if (state.channels.at && now - state.channels.at < CHANNEL_NAMES_TTL_SECONDS) return asObject(state.channels.names)
  const result = await runBuzz(client, ['channels', 'list', '--member'])
  if (!result.ok || !Array.isArray(result.data)) {
    // Without the list, `*` and name rules poll nothing: say why, or doctor
    // reads it as "nothing is bound".
    errors.push(`channels list ${result.ok ? 'returned no list' : result.message}`)
    return asObject(state.channels.names)
  }
  const names = {}
  for (const channel of result.data) {
    if (typeof channel?.channel_id === 'string') names[channel.channel_id.toLowerCase()] = String(channel.name || '')
  }
  state.channels = { at: now, names }
  return names
}

// A UUID rule names its channel outright. Anything else is matched against the
// member list with route()'s own matchesChannel, so what gets polled and where
// it routes cannot disagree.
const channelsToPoll = async (client, config, state, now, errors) => {
  const names = await channelNames(client, state, now, errors)
  const ids = new Set()
  for (const rule of config.rules) {
    const want = String(rule.channel || '*').trim()
    if (UUID.test(want)) ids.add(want.toLowerCase())
  }
  for (const [id, name] of Object.entries(names)) {
    if (config.rules.some((rule) => matchesChannel(rule, { channel_id: id, channel_label: name }))) ids.add(id)
  }
  return [...ids]
}

// Pages backwards while pages come back full. --before is inclusive, so a full
// page that adds nothing new means a single second holds more than a page.
const fetchReactions = async (client, channelId, since) => {
  const byId = new Map()
  let before = null
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const args = ['messages', 'get', '--channel', channelId, '--kinds', '7', '--since', String(since), '--limit', String(PAGE_LIMIT)]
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

// The relay files a reaction under the target named by its LAST e tag.
const lastETag = (tags) => {
  const eTags = (Array.isArray(tags) ? tags : []).filter((tag) => Array.isArray(tag) && tag[0] === 'e' && typeof tag[1] === 'string')
  return eTags.length > 0 ? eTags.at(-1)[1].toLowerCase() : null
}

// One thread call answers for every message in it, so a sibling reacted to in
// the same run costs nothing. Failures are not cached: retryable ones are
// asked again next run.
const lookupTarget = async (client, cache, channelId, targetId) => {
  if (cache.has(targetId)) return cache.get(targetId)
  const result = await runBuzz(client, ['messages', 'thread', '--channel', channelId, '--event', targetId, '--limit', '500'])
  if (!result.ok) return { failed: true, retryable: result.retryable, why: result.message }
  for (const event of Array.isArray(result.data) ? result.data : []) {
    if (typeof event?.id !== 'string') continue
    cache.set(event.id.toLowerCase(), {
      author: String(event.pubkey || '').toLowerCase(),
      kind: Number(event.kind),
      content: String(event.content || ''),
    })
  }
  if (!cache.has(targetId)) cache.set(targetId, { missing: true })
  return cache.get(targetId)
}

const nameOf = async (client, state, pubkey) => {
  if (state.names[pubkey]) return state.names[pubkey]
  const result = await runBuzz(client, ['users', 'get', '--pubkey', pubkey])
  const name = result.ok && Array.isArray(result.data) ? oneLine(result.data[0]?.display_name) : ''
  if (name) state.names[pubkey] = name
  return state.names[pubkey] || null
}

const excerpt = (text) => {
  const flat = oneLine(text)
  return flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS)}…` : flat
}

// Only an explicit binding earns a delivery — a guessed (fallback) session has
// no idea what the reacted message was about. And only a live session: a
// reaction is not worth a resume, and queueing for one that may never come
// back would only pile up.
const routeAck = (config, ack) => {
  const { rule, targets, staleSelectors } = route(config, ack)
  if (!rule) return { drop: `频道 ${short(ack.channel_id)} 没有显式绑定（表情回应不走兜底）` }
  if (targets.length === 0) {
    const selectors = staleSelectors?.length > 0 ? staleSelectors : rule.to || []
    return { drop: `绑定目标不在：${selectors.join(',') || 'none'}` }
  }
  const live = targets.filter(({ session }) => session.state === 'live').map(({ session }) => session.session_id)
  if (live.length === 0) {
    return { drop: `→ ${targets.map(({ session }) => short(session.session_id)).join(',')} 不在线（只给开着的 session）` }
  }
  return { live }
}

// Returns { deliver: [{ sessionId, ack }] }, { retry: true }, or null.
const judge = async (context, channelId, event) => {
  const { client, cache, config, state, me, now } = context
  const id = String(event?.id || '').toLowerCase()
  if (!id || state.seen[id]) return null
  const reactor = String(event.pubkey || '').toLowerCase()
  const emoji = normalizeEmoji(event.content)
  // Silent on purpose: this is nearly every reaction there is.
  if (!emoji || LIFECYCLE_EMOJIS.has(emoji) || reactor === me) return null

  const drop = (why) => {
    state.seen[id] = now
    delete state.retries[id]
    log(`dropped ${short(id)} ${oneLine(event.content)} from=${short(reactor)} ${why}`)
    return null
  }

  const targetId = lastETag(event.tags)
  if (!targetId) return drop('没有 e tag')

  // Fail closed, the opposite of the reply gate: a missed ack costs nothing,
  // a wrong one is noise in someone's session.
  const target = await lookupTarget(client, cache, channelId, targetId)
  if (target.failed) {
    if (!target.retryable) return drop(`target=${short(targetId)} 查不到（${target.why}）`)
    const tries = (Number(state.retries[id]?.count) || 0) + 1
    if (tries >= MAX_RETRIES) return drop(`target=${short(targetId)} 查了 ${tries} 次都失败（${target.why}）`)
    state.retries[id] = { count: tries, at: now }
    return { retry: true }
  }
  if (target.missing) return drop(`target=${short(targetId)} 不在它的线程结果里`)
  if (target.author !== me) return drop(`target=${short(targetId)} 是 ${short(target.author)} 的，不是我的`)
  if (!MESSAGE_KINDS.has(target.kind)) return drop(`target=${short(targetId)} 是 kind ${target.kind}，不是消息`)

  const ack = {
    type: 'ack',
    id,
    emoji: oneLine(event.content),
    created_at: Number(event.created_at) || now,
    channel_id: channelId,
    channel_label: oneLine(asObject(state.channels.names)[channelId]) || null,
    author_pubkey: reactor,
    author_label: await nameOf(client, state, reactor),
    target_id: targetId,
    target_excerpt: excerpt(target.content),
  }
  const routed = routeAck(config, ack)
  if (routed.drop) return drop(routed.drop)
  state.seen[id] = now
  delete state.retries[id]
  return { deliver: routed.live.map((sessionId) => ({ sessionId, ack })) }
}

const finish = (state, now, errors, deliveries) => {
  // A run that stalled past LOCK_STALE_MS (a laptop asleep mid-poll) gets taken
  // over. Its lease value is its fencing token: if another run has written its
  // own since, this one writes nothing — no stale state over newer, no repeats.
  if (readAckState().last_started_at !== now) {
    log(`poll superseded (lease ${now}), dropped ${deliveries.length} deliveries`)
    return { delivered: 0, errors, superseded: true }
  }
  for (const [id, at] of Object.entries(state.seen)) if (!(at >= now - SEEN_TTL_SECONDS)) delete state.seen[id]
  for (const [id, entry] of Object.entries(state.retries)) if (!(entry?.at >= now - SEEN_TTL_SECONDS)) delete state.retries[id]
  const error = errors.length > 0 ? errors.join('; ').slice(0, 400) : null
  // Logged on change only, compared with what is on disk: a relay outage would
  // otherwise write the same line every 30 seconds.
  if (error && error !== state.last_error?.message) log(`poll error ${error}`)
  if (!error && state.last_error) log('poll recovered')
  state.last_error = error ? { at: now, message: error } : null
  state.last_done_at = now
  // State first, files second: killed in between, an ack is lost rather than
  // delivered twice by the next run.
  writeJsonAtomic(paths.reactionsState, state)
  for (const { sessionId, ack } of deliveries) {
    try {
      dropFile(paths.sessionAcks(sessionId), `${String(ack.created_at).padStart(12, '0')}-${ack.id}.json`, JSON.stringify(ack, null, 2))
      log(`delivered ${short(ack.id)} ${ack.emoji} from=${short(ack.author_pubkey)} target=${short(ack.target_id)} → ${short(sessionId)}`)
    } catch (error) {
      log(`write failed ${short(ack.id)} → ${short(sessionId)}: ${error?.message || error}`)
    }
  }
  return { delivered: deliveries.length, errors }
}

const poll = async (config, state, now) => {
  const install = loadInstall()
  const me = String(install.pubkey_hint || '').toLowerCase()
  const buzz = resolveBuzzCli(install.buzz)
  if (!buzz) return finish(state, now, ['找不到 buzz CLI（install.json 记的路径不可用）'], [])
  // Without it every target would look like someone else's.
  if (!me) return finish(state, now, ['install.json 没有 pubkey_hint，认不出哪些是我的消息'], [])

  const client = { buzz, env: cliEnv() }
  const context = { client, cache: new Map(), config, state, me, now }
  const errors = []
  const deliveries = []
  const channels = await channelsToPoll(client, config, state, now, errors)
  state.channel_count = channels.length

  for (const channelId of channels) {
    const cursor = Number(state.cursors[channelId]) || now
    // First sight pins the cursor at this run, so a failed fetch or a pending
    // retry below holds it there instead of sliding with the clock.
    state.cursors[channelId] = cursor
    const since = Math.max(cursor, now - MAX_LOOKBACK_SECONDS) - OVERLAP_SECONDS
    const fetched = await fetchReactions(client, channelId, since)
    if (!fetched.ok) {
      // The cursor stays put, so the next run asks for the same window again.
      errors.push(`ch=${short(channelId)} ${fetched.message}`)
      continue
    }
    if (fetched.truncated) log(`ch=${short(channelId)} 一次超过 ${PAGE_LIMIT * MAX_PAGES} 条，更早的没拉到`)
    let retrying = false
    const events = fetched.events.sort((a, b) => (Number(a.created_at) || 0) - (Number(b.created_at) || 0))
    for (const event of events) {
      const verdict = await judge(context, channelId, event)
      if (verdict?.retry) retrying = true
      if (verdict?.deliver) deliveries.push(...verdict.deliver)
    }
    // Hold the cursor while a lookup is pending retry, so its reaction stays
    // inside the next window however long that run is in coming.
    if (!retrying) state.cursors[channelId] = now
  }
  return finish(state, now, errors, deliveries)
}

// One run: lease, lock, poll. The lease (last_started_at) spaces runs out
// across every process that might trigger one; it is re-checked under the lock
// because the lock alone only keeps two runs from overlapping.
export const pollOnce = async () => {
  const config = loadConfig()
  if (!config.reactions.enabled) return { skipped: 'disabled' }
  if (nowSeconds() - readAckState().last_started_at < POLL_SECONDS) return { skipped: 'not due' }
  if (!takeLock()) return { skipped: 'locked' }
  let lease = null
  try {
    const now = nowSeconds()
    const state = readAckState()
    if (now - state.last_started_at < POLL_SECONDS) return { skipped: 'not due' }
    state.last_started_at = now
    writeJsonAtomic(paths.reactionsState, state)
    lease = now
    return await poll(config, state, now)
  } finally {
    // Taken over while stalled, the lock now belongs to the newer run.
    if (lease === null || readAckState().last_started_at === lease) releaseLock()
  }
}

export const ACK_HEADER =
  'Buzz 表情回应（只是表态，👌 = 收到；不算答复或同意。不用为此发消息，也不要回表情）：'

export const formatAcks = (acks) => {
  if (acks.length === 0) return ''
  const lines = acks.slice(0, MAX_ACK_LINES).map((ack) => {
    const where = oneLine(ack.channel_label) || short(ack.channel_id) || 'Buzz'
    const who = oneLine(ack.author_label) || short(ack.author_pubkey) || '有人'
    const excerptText = oneLine(ack.target_excerpt)
    const quote = excerptText ? `「${excerptText}」` : ''
    return `- ${where} · ${who} 对你的 ${short(ack.target_id)}${quote}点了 ${oneLine(ack.emoji)}`
  })
  if (acks.length > MAX_ACK_LINES) lines.push(`- 另有 ${acks.length - MAX_ACK_LINES} 条`)
  return [ACK_HEADER, ...lines, ''].join('\n')
}
