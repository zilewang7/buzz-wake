import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

// Where the sidecar's relay connection stands, read off its log.
//
// "connected to relay" is printed once, at startup. Every later reconnect says
// so in its own words, so treating that one line as the last good moment read a
// sidecar that had reconnected fine as "N errors since connecting". What
// matters is the LAST line that speaks about the connection at all. A healthy
// sidecar can then sit silent for hours, which is why age alone means nothing
// while the last word is "up".
//
// Lines are buzz-acp 0.5.30's (relay.rs / lib.rs), info level and above: debug
// never reaches the file.
const PATTERNS = [
  ['started', /buzz-acp starting:/],
  // A reconnect undone before it settled; checked before 'up', whose words it shares.
  ['down', /drop signal|resubscribe failed after/],
  ['up', /connected to relay at |autonomous reconnect succeeded|relay reconnected to |resubscribing to \d+ channel\(s\) after reconnect/],
  [
    'down',
    /no pong received within|WebSocket error in background task|failed to send ping|command send failed|relay event stream ended|relay connection lost|relay closed the connection for restart|autonomous reconnect attempt|attempting relay reconnect|relay reconnect failed|retrying (autonomous )?reconnect in|initial relay connect attempt|retrying initial relay connect|mid-session AUTH rejected|failed to respond to mid-session AUTH|reconnect required/,
  ],
  // Startup failures print a bare "Error: …" line with no timestamp.
  ['exited', /^Error: |relay background task is gone|all agents dead|result channel closed|shutdown command from owner|buzz-acp stopped| shutting down\s*$/],
]

const ANSI = /\x1b\[[0-9;]*m/g
const STAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)/

const classify = (line) => PATTERNS.find(([, pattern]) => pattern.test(line))?.[0] || null

const stampOf = (line) => {
  const match = line.match(STAMP)
  return match ? Math.floor(Date.parse(match[1]) / 1000) : null
}

// The log only grows (100MB here) and the answer is always near its end.
export const readLogTail = (file, bytes = 2 * 1024 * 1024) => {
  let fd = null
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    const start = Math.max(0, size - bytes)
    const buffer = Buffer.alloc(size - start)
    readSync(fd, buffer, 0, buffer.length, start)
    const text = buffer.toString('utf8')
    // The first line is cut mid-way unless the read began at byte 0.
    return (start > 0 ? text.slice(text.indexOf('\n') + 1) : text).split('\n')
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

// launchd's KeepAlive respawns a sidecar that died within ThrottleInterval (10s).
// A start this soon after the previous process's last stamped line carries on
// the same outage — a crash loop that never connects is one outage, not a fresh
// start every half minute. Any longer and the service was stopped on purpose.
const RESPAWN_GAP_SECONDS = 60

// { state, at, since, starts, line }
//   state   'up' | 'down' | 'starting' | 'exited' | 'unknown'
//   at      when the deciding line was written (null for a bare "Error:" line)
//   since   for 'down' and 'starting': when the connection was lost — the first
//           line after the last moment it was up, across respawns — so "down
//           for N minutes" is measurable
//   starts  for 'down' and 'starting': processes started within that time
export const linkState = (lines) => {
  let last = null
  let since = null
  let starts = 0
  // Stamp of a start line still to be compared with the line before it.
  let startedAt = null
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].replace(ANSI, '').trim()
    const state = classify(line)
    if (!state) continue
    const at = stampOf(line)
    if (!last) last = { state, at, line }
    if (last.state !== 'down' && last.state !== 'started') break
    if (state === 'up') break
    if (startedAt !== null && at !== null) {
      if (startedAt - at > RESPAWN_GAP_SECONDS) break
      startedAt = null
    }
    since = at ?? since
    if (state === 'started') {
      starts += 1
      if (at === null) break
      startedAt = at
    }
  }
  if (!last) return { state: 'unknown', at: null, since: null, starts: 0, line: null }
  const state = last.state === 'started' ? 'starting' : last.state
  const outage = state === 'down' || state === 'starting'
  return { state, at: last.at, since: outage ? since : null, starts: outage ? starts : 0, line: last.line }
}
