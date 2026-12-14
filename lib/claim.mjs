import { closeSync, existsSync, openSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from './paths.mjs'
import { ensureDir, readJson, writeJsonAtomic } from './util.mjs'

// Exactly-once delivery across every process that can see an event: the
// sidecar's spool, the reconciliation poll, and whatever intake comes next.
// One empty file per event id, created with O_EXCL — the filesystem decides who
// was first, so there is no lock to take and no read-modify-write to lose.
//
// The ring of ids in state.json used to be the dedupe, and across processes it
// cannot be: two writers read the same list and the later rename drops the
// other's id (events.jsonl holds 6 ids written twice by two spools in the same
// second). The ring stays for one version, read and written, because a sidecar
// started before this code dedupes against it alone — its replay after a
// reconnect has to find what the poll already delivered.

const HEX64 = /^[0-9a-f]{64}$/
const RING_SIZE = 500
// Longer than any window that can fetch an event again: the poll looks back at
// most 72h plus a 15min overlap, and a clock may run up to 15min fast.
export const CLAIM_TTL_SECONDS = 4 * 86400

const markerPath = (id) => join(paths.claimsDir, id)

// The id becomes a file name.
const checkId = (id) => {
  if (typeof id !== 'string' || !HEX64.test(id)) throw new Error(`not an event id: ${String(id).slice(0, 80)}`)
}

const ringIds = () => {
  const state = readJson(paths.state, {}) || {}
  return Array.isArray(state.seen_events) ? state.seen_events : []
}

const addToRing = (id) => {
  const state = readJson(paths.state, {}) || {}
  const seen = Array.isArray(state.seen_events) ? state.seen_events : []
  if (seen.includes(id)) return
  writeJsonAtomic(paths.state, { ...state, seen_events: [...seen, id].slice(-RING_SIZE) })
}

// Has any intake taken this event already? A read-only peek for a caller that
// wants to skip work; only claimOnce decides.
export const isClaimed = (id) => {
  checkId(id)
  return existsSync(markerPath(id)) || ringIds().includes(id)
}

// True for exactly one caller per id.
export const claimOnce = (id) => {
  checkId(id)
  if (ringIds().includes(id)) return false
  ensureDir(paths.claimsDir)
  try {
    closeSync(openSync(markerPath(id), 'wx'))
  } catch (error) {
    if (error?.code === 'EEXIST') return false
    throw error
  }
  // The marker already decided; the ring is only for the old spool, so a failed
  // write there must not take back a claim that is already made.
  try {
    addToRing(id)
  } catch {
    // compat only
  }
  return true
}

// Takes back a claim whose delivery never finished — an intake child killed
// between claiming and delivering — so the poll can still take the event. The
// ring too: claimOnce reads it first and would refuse the id forever.
export const unclaim = (id) => {
  checkId(id)
  rmSync(markerPath(id), { force: true })
  const state = readJson(paths.state, {}) || {}
  const seen = Array.isArray(state.seen_events) ? state.seen_events : []
  if (seen.includes(id)) writeJsonAtomic(paths.state, { ...state, seen_events: seen.filter((entry) => entry !== id) })
}

export const pruneClaims = (now) => {
  let names
  try {
    names = readdirSync(paths.claimsDir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    const file = join(paths.claimsDir, name)
    try {
      if (statSync(file).mtimeMs / 1000 < now - CLAIM_TTL_SECONDS) {
        rmSync(file, { force: true })
        removed += 1
      }
    } catch {
      // removed by another run
    }
  }
  return removed
}
