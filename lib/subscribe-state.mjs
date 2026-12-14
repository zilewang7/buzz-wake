// subscribe.json, the subscription's memory across restarts: per channel, the time before which every event has been seen
// (covered_until); the last moment the connection was known healthy
// (live_until); the outage windows doctor reads; the last day's drops of a
// live connection (reconnects), so a restart does not zero doctor's count; the
// learned connection lifetime L; and a status block for doctor, health and
// `buzzwake intake`.

import { renameSync, statSync } from 'node:fs'
import { paths } from './paths.mjs'
import { logLine, readJson, writeJsonAtomic } from './util.mjs'

const OUTAGE_KEEP_SECONDS = 7 * 86400
const LOG_MAX_BYTES = 5 * 1024 * 1024

export const readSubscribeState = (file = paths.subscribeState) => {
  const stored = readJson(file, null) || {}
  const object = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})
  return {
    version: 1,
    channels: object(stored.channels),
    known: Array.isArray(stored.known) ? stored.known : [],
    live_until: Number(stored.live_until) || 0,
    outages: Array.isArray(stored.outages) ? stored.outages : [],
    reconnects: Array.isArray(stored.reconnects) ? stored.reconnects.filter(Number.isFinite) : [],
    lifetime_l: Number(stored.lifetime_l) || null,
    lifetime_l_at: Number(stored.lifetime_l_at) || 0,
    status: object(stored.status),
  }
}

export const writeSubscribeState = (state, file = paths.subscribeState, now = Math.floor(Date.now() / 1000)) => {
  state.outages = state.outages.filter((window) => Number(window?.to ?? now) >= now - OUTAGE_KEEP_SECONDS)
  writeJsonAtomic(file, state)
}

// One line per state change in logs/subscriber.log; one old copy kept past 5 MB.
export const subscriberLogger = (file = paths.subscriberLog) => (line) => {
  try {
    if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.1`)
  } catch {
    // no log yet
  }
  logLine(file, line)
}
