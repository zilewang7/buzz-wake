// The one way to change a JSON file that several processes write: routes.json,
// install.json and each session's meta.json. A
// change holds a per-file mkdir lock, re-reads the file under it, checks the
// caller's revision, and replaces the file by rename. Anything slow (a relay
// lookup) belongs before the call, never inside `change`.

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { paths } from './paths.mjs'
import { ensureDir, writeAtomic } from './util.mjs'

// How long a writer waits for the lock before giving up with `busy`.
export const CLI_WAIT_MS = 5000
export const HOOK_WAIT_MS = 2000
// A lock held this long is abandoned: no change does anything slow under it.
const STALE_MS = 10_000
const RETRY_MS = 20

// What a command prints when a file stayed locked past CLI_WAIT_MS.
export const busyNote = (name) => `${name} 正被别的进程修改，${CLI_WAIT_MS / 1000} 秒内没等到，稍后再试`

// First 16 hex of sha256 over the file's bytes; "none" when there is no file.
export const revisionOf = (bytes) => (bytes === null ? 'none' : createHash('sha256').update(bytes).digest('hex').slice(0, 16))

const readBytes = (file) => {
  try {
    return readFileSync(file)
  } catch {
    return null
  }
}

export const fileRevision = (file) => revisionOf(readBytes(file))

const parse = (bytes) => {
  try {
    return bytes === null ? null : JSON.parse(bytes.toString('utf8'))
  } catch {
    return null
  }
}

const plainObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const lockPathOf = (file) => join(paths.locksDir, `json-${relative(paths.home, resolve(file)).replace(/[^A-Za-z0-9._-]+/g, '_')}`)

const holderOf = (lock) => {
  try {
    return Number.parseInt(readFileSync(join(lock, 'pid'), 'utf8'), 10)
  } catch {
    return Number.NaN
  }
}

// Abandoned: its holder died, or it has been held past STALE_MS. A lock with no
// pid yet is one being taken right now, so only its age can retire it.
const isStale = (lock) => {
  const holder = holderOf(lock)
  if (holder > 0 && !alive(holder)) return true
  try {
    return Date.now() - statSync(lock).mtimeMs > STALE_MS
  } catch {
    return false
  }
}

const acquire = (file, waitMs) => {
  const lock = lockPathOf(file)
  ensureDir(paths.locksDir)
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      mkdirSync(lock)
      writeFileSync(join(lock, 'pid'), String(process.pid))
      return lock
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    if (isStale(lock)) {
      rmSync(lock, { recursive: true, force: true })
      continue
    }
    if (Date.now() >= deadline) return null
    sleepSync(RETRY_MS)
  }
}

// Only our own: a lock retired as stale may already be someone else's.
const release = (lock) => {
  if (holderOf(lock) === process.pid) rmSync(lock, { recursive: true, force: true })
}

// change(current) gets the parsed file (null when missing or unreadable; {} for
// anything but an object with `object: true`) and returns the next value, or
// undefined to leave the file alone. A next value equal to the current one is
// not written either.
//   → { ok: true, changed, revision, value } | { ok: false, code: 'busy' | 'conflict', revision? }
export const updateJsonFile = (file, change, { base = null, waitMs = CLI_WAIT_MS, mode, object = false } = {}) => {
  const lock = acquire(file, waitMs)
  if (!lock) return { ok: false, code: 'busy' }
  try {
    const bytes = readBytes(file)
    const revision = revisionOf(bytes)
    if (base !== null && base !== revision) return { ok: false, code: 'conflict', revision }
    const current = object ? plainObject(parse(bytes)) : parse(bytes)
    const next = change(current)
    if (next === undefined || JSON.stringify(next) === JSON.stringify(current)) return { ok: true, changed: false, revision, value: current }
    const text = `${JSON.stringify(next, null, 2)}\n`
    writeAtomic(file, text, mode)
    return { ok: true, changed: true, revision: revisionOf(Buffer.from(text)), value: next }
  } finally {
    release(lock)
  }
}
