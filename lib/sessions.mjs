import { readdirSync, existsSync, rmSync, readFileSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { paths, claudeProjectsDir } from './paths.mjs'
import { ensureDir, readJson, nowSeconds } from './util.mjs'
import { updateJsonFile } from './json-file.mjs'

// Claude Code stores transcripts under ~/.claude/projects/<encoded-cwd>/<id>.jsonl
// where the encoding replaces every non-alphanumeric run with a dash.
export const encodeCwd = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-')

export const transcriptPath = (cwd, sessionId) =>
  join(claudeProjectsDir, encodeCwd(cwd), `${sessionId}.jsonl`)

export const processIsClaude = (pid) => {
  if (!pid) return false
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
    }).trim()
    return /(^|\/)claude(\s|$)/.test(command)
  } catch {
    return false
  }
}

export const listSessionIds = () => {
  try {
    return readdirSync(paths.sessionsDir).filter((name) => !name.startsWith('.'))
  } catch {
    return []
  }
}

export const readMeta = (sessionId) => readJson(paths.sessionMeta(sessionId), null)

// Fields describeSession derives on every read. Automatic resume once wrote a
// described copy back, so some meta.json files carry them; the next write drops them.
const DERIVED = ['state', 'pending', 'last_active_at']

// The only writer of meta.json. change(meta) gets the stored meta (null when the
// session has none) and returns it changed, or a falsy value to leave it.
// Options as updateJsonFile; hooks pass HOOK_WAIT_MS.
export const updateMeta = (sessionId, change, options) =>
  updateJsonFile(
    paths.sessionMeta(sessionId),
    (meta) => {
      const next = change(meta)
      if (!next) return undefined
      const stored = { ...next }
      for (const key of DERIVED) delete stored[key]
      return stored
    },
    options,
  )

// live: the claude process is still running
// dormant: process gone but the transcript can still be resumed
// gone: nothing left to resume
export const sessionState = (meta) => {
  if (!meta) return 'gone'
  if (processIsClaude(meta.claude_pid)) return 'live'
  const transcript = meta.transcript || transcriptPath(meta.cwd, meta.session_id)
  return existsSync(transcript) ? 'dormant' : 'gone'
}

const mtimeSeconds = (file) => {
  try {
    return Math.floor(statSync(file).mtimeMs / 1000)
  } catch {
    return 0
  }
}

// The Stop hook's stamp, in milliseconds (lib/receipt-record.mjs markIdle).
const idleSeconds = (sessionId) => {
  try {
    return Math.floor(Number(readFileSync(join(paths.receiptsIdle, sessionId), 'utf8')) / 1000) || 0
  } catch {
    return 0
  }
}

// When the session last did anything, in seconds. The transcript is written
// every turn, turn-active at each prompt, the idle stamp at each Stop. last_seen
// moves only at SessionStart and when a watcher re-arms, so on its own it names
// whichever window re-armed last, not the one in use. newest, `sessions` and the
// Desktop snapshot all read this one value.
export const lastActiveAt = (meta) =>
  Math.max(
    mtimeSeconds(meta.transcript || transcriptPath(meta.cwd, meta.session_id)),
    mtimeSeconds(paths.sessionTurnActive(meta.session_id)),
    idleSeconds(meta.session_id),
    Number(meta.last_seen) || 0,
  ) || null

export const describeSession = (sessionId) => {
  const meta = readMeta(sessionId)
  if (!meta) return null
  return { ...meta, state: sessionState(meta), pending: countPending(sessionId), last_active_at: lastActiveAt(meta) }
}

export const allSessions = () =>
  listSessionIds()
    .map(describeSession)
    .filter(Boolean)
    .sort((a, b) => (b.last_active_at || 0) - (a.last_active_at || 0))

export const countPending = (sessionId) => {
  try {
    return readdirSync(paths.sessionPending(sessionId)).filter((n) => n.endsWith('.json')).length
  } catch {
    return 0
  }
}

export const readPending = (sessionId) => readQueue(paths.sessionPending(sessionId))

export const readAcks = (sessionId) => readQueue(paths.sessionAcks(sessionId))

const readQueue = (dir) => {
  let names
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort()
  } catch {
    return []
  }
  return names
    .map((name) => {
      try {
        return { name, path: join(dir, name), event: JSON.parse(readFileSync(join(dir, name), 'utf8')) }
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

// Only a hook-spawned process can wake an idle session, so "is anyone
// listening" is a live question about that process, not a config flag. Without
// this the router logs a green `queued` into a spool nobody is polling and the
// message surfaces whenever the human next happens to type.
export const watcherArmed = (sessionId) => {
  let pid
  try {
    pid = Number.parseInt(readFileSync(join(paths.locksDir, `watch-${sessionId}`, 'pid'), 'utf8'), 10)
  } catch {
    return false
  }
  if (!(pid > 0)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// What a binding records on the session it names: how it was bound (resume and
// unbind read it), and the label it now holds. Shared by bind and the Desktop
// manager's routing writes, so both leave the same record.
export const markBound = (sessionId, { bindKind, label = null }, options) =>
  updateMeta(sessionId, (meta) => meta && { ...meta, ...(label ? { label } : {}), bind_kind: bindKind }, options)

// The registered meta, or null when the write could not take the lock.
export const registerSession = ({ sessionId, cwd, claudePid, terminal, label }, options) => {
  ensureDir(paths.sessionPending(sessionId))
  ensureDir(paths.sessionConsumed(sessionId))
  const result = updateMeta(
    sessionId,
    (stored) => {
      const existing = stored || {}
      return {
        ...existing,
        session_id: sessionId,
        cwd: cwd || existing.cwd || process.cwd(),
        transcript: transcriptPath(cwd || existing.cwd || process.cwd(), sessionId),
        label: label || existing.label || null,
        claude_pid: claudePid || existing.claude_pid || null,
        terminal: terminal || existing.terminal || null,
        registered_at: existing.registered_at || nowSeconds(),
        last_seen: nowSeconds(),
        last_auto_resume: existing.last_auto_resume || 0,
      }
    },
    options,
  )
  return result.ok ? result.value : null
}

export const touchSession = (sessionId, options) => updateMeta(sessionId, (meta) => meta && { ...meta, last_seen: nowSeconds() }, options)

export const forgetSession = (sessionId) => {
  rmSync(paths.sessionDir(sessionId), { recursive: true, force: true })
}

// Drops every session with no transcript left to resume, except those still
// holding queued messages: deleting them would lose the messages unread.
// → { removed: [id], skipped: [{ id, pending }] }
export const forgetGoneSessions = () => {
  const gone = allSessions().filter((session) => session.state === 'gone')
  const skipped = gone.filter((session) => session.pending > 0).map((session) => ({ id: session.session_id, pending: session.pending }))
  const removed = gone.filter((session) => session.pending === 0).map((session) => session.session_id)
  for (const id of removed) forgetSession(id)
  return { removed, skipped }
}
