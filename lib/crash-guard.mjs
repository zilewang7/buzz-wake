// The subscription's crash breaker. Counted by
// state, not by stack: an EPIPE or an unheard error event surfaces with only
// node:internal frames, so "was the subscription on the stack" never fires for
// the commonest crashes. While the subscription is loaded every escaped error
// counts; three within an hour and the provider starts without it. Any change
// to the subscription's code resets the count, so a fix retries by itself.

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { readJson } from './util.mjs'

const WINDOW_MS = 3600_000
const LIMIT = 3

// The newest mtime across a module's static import graph.
export const codeStamp = (entry) => {
  const seen = new Set()
  const queue = [entry]
  let newest = 0
  while (queue.length > 0) {
    const file = queue.pop()
    if (seen.has(file) || !existsSync(file)) continue
    seen.add(file)
    newest = Math.max(newest, statSync(file).mtimeMs)
    for (const match of readFileSync(file, 'utf8').matchAll(/\bfrom\s+'(\.[^']+)'/g)) queue.push(resolve(dirname(file), match[1]))
  }
  return newest
}

const read = (file) => {
  const stored = readJson(file, null) || {}
  return { crashes: Array.isArray(stored.crashes) ? stored.crashes.filter(Number.isFinite) : [], stamp: Number(stored.stamp) || 0 }
}

// { allowed, recent, retryAtMs }: whether to load the subscription now, and
// if not, when the oldest of the recent crashes leaves the window.
export const subscriberAllowed = ({ file, stamp, now = Date.now() }) => {
  const stored = read(file)
  if (stored.stamp !== stamp) return { allowed: true, recent: 0, retryAtMs: null }
  const recent = stored.crashes.filter((at) => at > now - WINDOW_MS).sort((a, b) => a - b)
  const allowed = recent.length < LIMIT
  return { allowed, recent: recent.length, retryAtMs: allowed ? null : recent[recent.length - LIMIT] + WINDOW_MS }
}

// Synchronous: called on the way out of a crashing process.
export const recordCrash = ({ file, stamp, now = Date.now() }) => {
  const stored = read(file)
  const crashes = stored.stamp === stamp ? stored.crashes.filter((at) => at > now - WINDOW_MS) : []
  writeFileSync(file, `${JSON.stringify({ crashes: [...crashes, now], stamp })}\n`)
  return crashes.length + 1
}

export const resetCrashes = ({ file }) => writeFileSync(file, `${JSON.stringify({ crashes: [], stamp: 0 })}\n`)
