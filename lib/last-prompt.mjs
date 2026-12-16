// The latest prompt typed into a session, for telling sessions apart in the
// Desktop manager: the `lastPrompt` of the transcript's last `last-prompt`
// record. Read from the tail, never past 1 MiB, and cached by path, size and
// mtime, so a poll every 10 s costs one stat per session.

import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { readJson, writeAtomic } from './util.mjs'

const TAILS = [64 * 1024, 256 * 1024, 1024 * 1024]
const MAX_CHARS = 80

const clip = (text) => {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed ? Array.from(collapsed).slice(0, MAX_CHARS).join('') : null
}

// The newest record's prompt (null when it is blank), or undefined when the
// text holds none. A tail starts mid-line; that line fails to parse, harmlessly.
export const promptIn = (text) => {
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].includes('"last-prompt"')) continue
    try {
      const record = JSON.parse(lines[index])
      if (record?.type === 'last-prompt' && typeof record.lastPrompt === 'string') return clip(record.lastPrompt)
    } catch {
      // a cut line
    }
  }
  return undefined
}

const readTail = (file, size, bytes) => {
  const length = Math.min(size, bytes)
  const buffer = Buffer.alloc(length)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buffer, 0, length, size - length)
  } finally {
    closeSync(fd)
  }
  return buffer.toString('utf8')
}

// Widens the tail only when the smaller one held no record.
const promptOf = (file, size) => {
  for (const bytes of TAILS) {
    const found = promptIn(readTail(file, size, bytes))
    if (found !== undefined) return found
    if (bytes >= size) return null
  }
  return null
}

// transcripts → Map(transcript → prompt or null). The cache keeps only the
// transcripts asked about this time.
export const lastPrompts = (transcripts, cacheFile) => {
  const cache = readJson(cacheFile, null) || {}
  const next = {}
  const prompts = new Map()
  for (const file of transcripts) {
    try {
      const stat = statSync(file)
      const hit = cache[file]
      const fresh = hit && hit.size === stat.size && hit.mtime_ms === stat.mtimeMs
      next[file] = { size: stat.size, mtime_ms: stat.mtimeMs, prompt: fresh ? hit.prompt : promptOf(file, stat.size) }
      prompts.set(file, next[file].prompt)
    } catch {
      prompts.set(file, null)
    }
  }
  try {
    // 0600: these are the user's own words.
    if (JSON.stringify(next) !== JSON.stringify(cache)) writeAtomic(cacheFile, `${JSON.stringify(next)}\n`, 0o600)
  } catch {
    // a cache only
  }
  return prompts
}
