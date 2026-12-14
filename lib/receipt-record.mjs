// The hook side of the receipts: which messages a
// session was handed, how, and when each of its turns ended. Plain files, no
// network. Every hook loads this, so it imports nothing but paths and util, and
// never throws: a hook must not fail over a receipt.

import { join } from 'node:path'
import { paths } from './paths.mjs'
import { dropFile, readJson, writeAtomic } from './util.mjs'

const HEX64 = /^[0-9a-f]{64}$/
const CHANNEL_ID = /^[0-9a-f-]{36}$/
const SESSION_ID = /^[0-9A-Za-z-]{8,64}$/

// Receipts belong to intake=subscribe; the provider reads these files then.
export const receiptsEnabled = () => (readJson(paths.install, {})?.intake || 'acp') === 'subscribe'

// One file per message and session. via: watcher | posttooluse | register |
// register-compact | resume. Events without a real id or channel (buzzwake
// test's synthetic ones) get none: there is nothing on the relay to mark.
export const recordDeliveries = (sessionId, events, via, now = Date.now()) => {
  try {
    if (!SESSION_ID.test(String(sessionId || '')) || !receiptsEnabled()) return 0
    let written = 0
    for (const event of events) {
      if (!HEX64.test(String(event?.id || '')) || !CHANNEL_ID.test(String(event?.channel_id || ''))) continue
      const record = {
        event_id: event.id,
        session_id: sessionId,
        via,
        channel_id: event.channel_id,
        kind: event.kind ?? null,
        thread_root: event.thread_root ?? null,
        author_pubkey: event.author_pubkey ?? null,
        created_at: event.created_at ?? null,
        delivered_at_ms: now,
      }
      dropFile(paths.receiptsInbox, `${event.id}-${sessionId}.json`, JSON.stringify(record))
      written += 1
    }
    return written
  } catch {
    return 0
  }
}

// Written at every Stop, before the watcher lock: Stop usually finds a watcher
// already armed and returns early, and a turn ends all the same.
export const markIdle = (sessionId, now = Date.now()) => {
  try {
    if (!SESSION_ID.test(String(sessionId || '')) || !receiptsEnabled()) return
    writeAtomic(join(paths.receiptsIdle, sessionId), String(now))
  } catch {
    // receipts only
  }
}
