// Receipts: a 👀 on a message once a Claude turn
// is actually working on it, taken off once Claude has replied to it or
// reacted to it; and "typing" in its conversation while that turn runs.
//
// Hooks drop what they handed to Claude in receipts/inbox/ and the end of each
// turn in receipts/idle/ (lib/receipt-record.mjs). The subscription passes in
// every event of our own. The 👀 goes on and off through the buzz CLI, which
// signs through this very process; typing goes over the subscription's socket.

import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, watch } from 'node:fs'
import { join } from 'node:path'
import { paths } from './paths.mjs'
import { readJson, writeJsonAtomic } from './util.mjs'
import { readMeta } from './sessions.mjs'
import { threadRootOf } from './raw-event.mjs'
import { createTyping } from './typing.mjs'

const EYES = '👀'
const HEX64 = /^[0-9a-f]{64}$/
const CONTENT = new Set([9, 45001, 45003])
const FORUM = new Set([45001, 45003])
// Deliveries that mean a turn is already running: the watcher's exit 2 starts
// one, and the other two land in the middle of one.
const IMMEDIATE = new Set(['watcher', 'posttooluse', 'register-compact'])

const DEFAULT_TIMING = {
  tickMs: 3000,
  pulseMs: 3000,
  typingMaxMs: 30 * 60_000,
  // Read long after it was delivered (the provider was down): a 👀 now misleads.
  staleMs: 30 * 60_000,
  waitMs: { register: 24 * 3600_000, resume: 600_000 },
  retryMs: [30_000, 120_000, 600_000],
  keepMs: 7 * 86400_000,
}

// The conversation a message lives in: the channel itself, or a forum thread.
export const conversationKey = ({ channel_id, kind, thread_root, event_id }) =>
  FORUM.has(kind) ? `${channel_id}:${thread_root || event_id}` : `${channel_id}:`

// Desktop's shape: flat in channels and DMs (Claude answers flat there), the
// thread's root and the message in a forum.
export const typingTags = ({ channel_id, kind, thread_root, event_id }) => {
  if (!FORUM.has(kind)) return [['h', channel_id]]
  const root = thread_root || event_id
  return [['h', channel_id], ...(root === event_id ? [] : [['e', root, '', 'root']]), ['e', event_id, '', 'reply']]
}

// The short ids a reply names on its first line ("@x 回 1a2b3c4d：…").
export const repliedIds = (content) =>
  [...String(content || '').split('\n')[0].matchAll(/回\s*([0-9a-f]{8})\b/gi)].map((match) => match[1].toLowerCase())

const mtimeMs = (file) => {
  try {
    return statSync(file).mtimeMs
  } catch {
    return null
  }
}

// What the receipts need to know about a session, read off disk each tick.
export const sessionOnDisk = (sessionId, idleDir = paths.receiptsIdle) => {
  let idleMs = null
  try {
    idleMs = Number(readFileSync(join(idleDir, sessionId), 'utf8')) || null
  } catch {
    // no Stop yet
  }
  const meta = readMeta(sessionId)
  const pid = meta?.claude_pid
  let alive = false
  if (pid) {
    try {
      process.kill(pid, 0)
      alive = true
    } catch {
      alive = false
    }
  }
  // SessionStart stamps last_seen; a resumed session's first sign of life.
  const seenMs = Number(meta?.last_seen) > 0 ? meta.last_seen * 1000 : null
  return { turnActiveMs: mtimeMs(paths.sessionTurnActive(sessionId)), idleMs, alive, seenMs }
}

// opts: sign(template), send(event) → { ok, offline }, runCli(args) → { ok, message },
// channelType(id) → 'dm' | … | null, sessionInfo(id) (tests), log, now
export const createReceipts = (opts) => {
  const { sign, send, runCli, log = () => {} } = opts
  const timing = { ...DEFAULT_TIMING, ...(opts.timing || {}) }
  const now = opts.now || (() => Date.now())
  const stateFile = opts.stateFile || paths.receiptsState
  const inboxDir = opts.inboxDir || paths.receiptsInbox
  const sessionInfo = opts.sessionInfo || ((sessionId) => sessionOnDisk(sessionId, opts.idleDir))
  const channelType = opts.channelType || (() => null)

  const loaded = readJson(stateFile, null) || {}
  const state = {
    events: loaded.events && typeof loaded.events === 'object' ? loaded.events : {},
    replied: loaded.replied && typeof loaded.replied === 'object' ? loaded.replied : {},
  }
  const typing = createTyping({ send, sign, log, pulseMs: timing.pulseMs })
  const ownSeen = new Set()
  let dirty = false
  let timer = null
  let watcher = null
  let tickQueued = false
  let stopped = false

  const keyOf = (id, ev) => conversationKey({ ...ev, event_id: id })
  const refOf = (id, sessionId) => `${id}|${sessionId}`
  const short = (id) => id.slice(0, 8)

  // ---------------------------------------------------------- the 👀 itself

  const fail = (id, ev, phase, message) => {
    ev.tries += 1
    if (ev.tries > timing.retryMs.length) {
      ev.reaction = phase === 'add' ? 'failed' : 'remove-failed'
      ev.failed_at = now()
      log(`receipt ${phase === 'add' ? 'add' : 'remove'} failed ${short(id)}：${message}`)
    } else {
      ev.reaction = `${phase}-wait`
      ev.next_try_ms = now() + timing.retryMs[ev.tries - 1]
    }
    dirty = true
  }

  const startRemove = (id, ev) => {
    ev.reaction = 'removing'
    dirty = true
    runCli(['reactions', 'remove', '--event', id, '--emoji', EYES])
      .then((result) => {
        if (stopped || state.events[id] !== ev) return
        if (!result.ok) return fail(id, ev, 'remove', result.message)
        ev.reaction = 'removed'
        ev.removed_at = now()
        ev.tries = 0
        dirty = true
        log(`receipt removed ${short(id)}`)
      })
      .catch((error) => fail(id, ev, 'remove', String(error?.message || error)))
  }

  const startAdd = (id, ev) => {
    ev.reaction = 'adding'
    dirty = true
    runCli(['reactions', 'add', '--event', id, '--emoji', EYES])
      .then((result) => {
        if (stopped || state.events[id] !== ev) return
        if (!result.ok) return fail(id, ev, 'add', result.message)
        ev.reaction = 'added'
        ev.reacted_at = now()
        ev.tries = 0
        dirty = true
        log(`receipt added ${short(id)}`)
        // Answered while the 👀 was on its way.
        if (ev.answered_at) startRemove(id, ev)
      })
      .catch((error) => fail(id, ev, 'add', String(error?.message || error)))
  }

  const decide = (id, ev, t) => {
    if (ev.reaction === 'none' || ev.reaction === 'add-wait') {
      const starts = Object.values(ev.sessions).map((record) => record.started_ms).filter(Boolean)
      if (starts.length === 0) return
      const first = Math.min(...starts)
      // answered_at is only ever set by a reply after a delivery: no 👀 needed.
      if (ev.answered_at) {
        ev.reaction = 'skipped'
        ev.skip_reason = 'answered'
        dirty = true
        return
      }
      if (ev.reaction === 'none' && t - first > timing.staleMs) {
        ev.reaction = 'skipped'
        ev.skip_reason = 'stale'
        dirty = true
        log(`receipt skipped ${short(id)}：读到已超过 ${Math.round(timing.staleMs / 60_000)} 分钟`)
        return
      }
      if (ev.reaction === 'none' || t >= ev.next_try_ms) startAdd(id, ev)
      return
    }
    if (ev.reaction === 'added' && ev.answered_at) return startRemove(id, ev)
    if (ev.reaction === 'remove-wait' && t >= ev.next_try_ms) startRemove(id, ev)
  }

  // ------------------------------------------------------------ deliveries

  // When the turn that reads this delivery began, or null while none has.
  // Watcher, PostToolUse and compact deliveries land in a running turn; a
  // register delivery waits for the session's next turn; a resumed session
  // reads its prompt as it starts. A turn that came and went between two looks
  // (shorter than a tick, or while the provider was down) left its Stop behind:
  // it read the message all the same.
  const startedAt = (record, info) => {
    if (IMMEDIATE.has(record.via)) return record.delivered_ms
    if (info.turnActiveMs && info.turnActiveMs > record.delivered_ms) return info.turnActiveMs
    if (record.via === 'resume' && info.seenMs && info.seenMs >= record.delivered_ms + 1000) return info.seenMs
    if (info.idleMs && info.idleMs > record.delivered_ms) return info.idleMs
    return null
  }

  const stopReason = (id, ev, record, info, t) => {
    if (ev.answered_at) return 'answered'
    const replied = state.replied[keyOf(id, ev)]
    if (replied && replied * 1000 + 999 >= record.started_ms) return 'replied'
    // >=: a turn found already over started at its own Stop.
    if (info.idleMs && info.idleMs >= record.started_ms) return 'idle'
    if (!info.alive) return 'exited'
    if (t - record.started_ms >= timing.typingMaxMs) return 'timeout'
    return null
  }

  const stopRecord = (id, ev, sessionId, record, reason) => {
    record.state = 'stopped'
    record.stop_reason = reason
    typing.remove(keyOf(id, ev), refOf(id, sessionId))
    dirty = true
  }

  const step = (id, ev, sessionId, record, t) => {
    if (record.state === 'waiting') {
      const info = sessionInfo(sessionId)
      const started = startedAt(record, info)
      if (started === null) {
        if (t - record.delivered_ms > (timing.waitMs[record.via] ?? timing.waitMs.register)) {
          record.state = 'dropped'
          dirty = true
        }
        return
      }
      record.started_ms = started
      record.state = 'active'
      dirty = true
      const reason = stopReason(id, ev, record, info, t)
      if (reason) return stopRecord(id, ev, sessionId, record, reason)
      typing.add(keyOf(id, ev), refOf(id, sessionId), typingTags({ ...ev, event_id: id }))
      return
    }
    if (record.state === 'active') {
      const reason = stopReason(id, ev, record, sessionInfo(sessionId), t)
      if (reason) stopRecord(id, ev, sessionId, record, reason)
    }
  }

  const ingest = () => {
    let names
    try {
      names = readdirSync(inboxDir)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const file = join(inboxDir, name)
      let record = null
      try {
        record = JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        record = null
      }
      rmSync(file, { force: true })
      if (!record || !HEX64.test(String(record.event_id)) || !record.session_id || !Number.isFinite(record.delivered_at_ms)) continue
      const ev = (state.events[record.event_id] ||= {
        channel_id: record.channel_id,
        kind: record.kind,
        thread_root: record.thread_root || null,
        author: record.author_pubkey || null,
        created_at: record.created_at || null,
        first_delivered_ms: record.delivered_at_ms,
        reaction: 'none',
        tries: 0,
        next_try_ms: 0,
        reacted_at: null,
        answered_at: null,
        sessions: {},
      })
      if (!ev.sessions[record.session_id]) ev.sessions[record.session_id] = { via: record.via, delivered_ms: record.delivered_at_ms, started_ms: null, state: 'waiting' }
      dirty = true
    }
  }

  const tick = () => {
    if (stopped) return
    ingest()
    const t = now()
    for (const [id, ev] of Object.entries(state.events)) {
      for (const [sessionId, record] of Object.entries(ev.sessions)) step(id, ev, sessionId, record, t)
      decide(id, ev, t)
      if (t - ev.first_delivered_ms > timing.keepMs) {
        for (const [sessionId, record] of Object.entries(ev.sessions)) if (record.state === 'active') stopRecord(id, ev, sessionId, record, 'expired')
        delete state.events[id]
        dirty = true
      }
    }
    for (const [key, at] of Object.entries(state.replied)) if (t - at * 1000 > timing.keepMs) delete state.replied[key]
    if (dirty) {
      dirty = false
      try {
        writeJsonAtomic(stateFile, state)
      } catch (error) {
        log(`写 receipts.json 失败：${error?.message || error}`)
      }
    }
  }

  const safeTick = () => {
    try {
      tick()
    } catch (error) {
      log(`receipts tick 出错：${error?.stack || error}`)
    }
  }

  const queueTick = () => {
    if (tickQueued || stopped) return
    tickQueued = true
    setTimeout(() => {
      tickQueued = false
      safeTick()
    }, 50)
  }

  // ------------------------------------------------------ our own events

  // named: the reply names this message (its id on the first line, or a
  // reaction on it), which answers it if it had reached Claude by then. A reply
  // that only fits its conversation answers what some turn had begun reading
  // by then: a message still waiting for its session's turn is not answered by
  // another session talking in the same DM.
  const markAnswered = (id, at, { named = false } = {}) => {
    const ev = state.events[id]
    if (!ev) return
    const limit = at * 1000 + 999
    const reached = Object.entries(ev.sessions).some(([sessionId, record]) =>
      named ? record.delivered_ms <= limit : (record.started_ms ?? startedAt(record, sessionInfo(sessionId)) ?? Infinity) <= limit,
    )
    if (!reached) return
    ev.answered_at = Math.max(ev.answered_at || 0, at)
    for (const [sessionId, record] of Object.entries(ev.sessions)) if (record.state === 'active') stopRecord(id, ev, sessionId, record, 'answered')
    if (ev.reaction === 'added') startRemove(id, ev)
    dirty = true
  }

  const eventsWhere = (predicate) => Object.entries(state.events).filter(([id, ev]) => predicate(id, ev)).map(([id]) => id)

  const onOwnEvent = (event, channelId) => {
    if (!event || ownSeen.has(event.id)) return
    ownSeen.add(event.id)
    // A reply can come back before the next tick reads its delivery record.
    ingest()
    if (ownSeen.size > 5000) ownSeen.delete(ownSeen.values().next().value)
    const at = Number(event.created_at) || Math.floor(now() / 1000)
    if (event.kind === 7) {
      // Our own 👀 coming back is not Claude saying anything.
      if (event.content === EYES) return
      const target = (event.tags || []).filter((tag) => tag?.[0] === 'e').at(-1)?.[1]
      if (target) markAnswered(String(target).toLowerCase(), at, { named: true })
      queueTick()
      return
    }
    if (!CONTENT.has(event.kind)) return
    const tags = Array.isArray(event.tags) ? event.tags : []
    const root = threadRootOf(tags) || (event.kind === 45001 ? event.id : null)
    // Any message in a conversation ends the typing there.
    const key = FORUM.has(event.kind) ? `${channelId}:${root || event.id}` : `${channelId}:`
    state.replied[key] = Math.max(state.replied[key] || 0, at)
    for (const [id, ev] of Object.entries(state.events)) {
      if (keyOf(id, ev) !== key) continue
      for (const [sessionId, record] of Object.entries(ev.sessions))
        if (record.state === 'active' && record.started_ms <= at * 1000 + 999) stopRecord(id, ev, sessionId, record, 'replied')
    }
    // Which 👀 it answers: the ids its first line names, and nothing else; else
    // its thread; else everything in a DM; else the first one it mentions.
    const named = repliedIds(event.content)
    let targets
    if (named.length > 0) targets = eventsWhere((id) => named.some((prefix) => id.startsWith(prefix)))
    else if (root) targets = eventsWhere((id, ev) => ev.channel_id === channelId && (id === root || ev.thread_root === root))
    else if (channelType(channelId) === 'dm') targets = eventsWhere((id, ev) => ev.channel_id === channelId)
    else {
      const first = String(tags.find((tag) => tag?.[0] === 'p' && HEX64.test(String(tag[1] || '').toLowerCase()))?.[1] || '').toLowerCase()
      targets = first ? eventsWhere((id, ev) => ev.channel_id === channelId && ev.author === first) : []
    }
    for (const id of targets) markAnswered(id, at, { named: named.length > 0 })
    dirty = true
    queueTick()
  }

  return {
    start: () => {
      // A reaction in flight when the provider last stopped is retried now.
      for (const ev of Object.values(state.events)) {
        if (ev.reaction === 'adding') ev.reaction = 'add-wait'
        if (ev.reaction === 'removing') ev.reaction = 'remove-wait'
        ev.next_try_ms = 0
      }
      for (const [id, ev] of Object.entries(state.events))
        for (const [sessionId, record] of Object.entries(ev.sessions))
          if (record.state === 'active') typing.add(keyOf(id, ev), refOf(id, sessionId), typingTags({ ...ev, event_id: id }))
      try {
        mkdirSync(inboxDir, { recursive: true })
        watcher = watch(inboxDir, () => queueTick())
        watcher.on('error', (error) => log(`inbox 监视出错：${error?.message || error}`))
      } catch (error) {
        log(`inbox 监视没起来，靠定时扫：${error?.message || error}`)
      }
      timer = setInterval(safeTick, timing.tickMs)
      safeTick()
    },
    stop: () => {
      stopped = true
      clearInterval(timer)
      watcher?.close()
      typing.stopAll()
      try {
        writeJsonAtomic(stateFile, state)
      } catch {
        // best effort
      }
    },
    onOwnEvent,
    tick: safeTick,
    typingActive: () => typing.active(),
    // For doctor: the last day's counts and what waits in the inbox.
    summary: () => {
      const day = now() - 86400_000
      const events = Object.values(state.events)
      let backlog = 0
      try {
        backlog = readdirSync(inboxDir).filter((name) => name.endsWith('.json')).length
      } catch {
        backlog = 0
      }
      return {
        added: events.filter((ev) => ev.reacted_at >= day).length,
        removed: events.filter((ev) => ev.removed_at >= day).length,
        failed: events.filter((ev) => ev.failed_at >= day).length,
        backlog,
        typing: typing.active().length,
      }
    },
  }
}
