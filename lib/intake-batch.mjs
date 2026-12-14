// The intake child's work: one batch of events the
// subscription heard, each through the author gate, then ingest — claimOnce,
// the addressed-to-me gate, delivery. In a process of its own because the gate
// and auto-resume block (execFileSync, osascript), which the provider must
// never do; one per batch, so it always runs the code on disk.

import { writeSync } from 'node:fs'
import { paths } from './paths.mjs'
import { logLine, nowSeconds } from './util.mjs'
import { authorVerdict, ownerFromAuthTag, peerKeys, respondMode } from './author-gate.mjs'
import { mentionPubkeys } from './parse-event.mjs'
import { fromRelayEvent } from './raw-event.mjs'
import { ingest } from './ingest.mjs'

const short = (hex) => String(hex || '').slice(0, 8)
const log = (message) => logLine(paths.routerLog, `[intake] ${message}`)

// items: [{ channel: { id, name, type }, raw, effectiveAuthor, isSibling,
// authorLabel, labels, backfilled }]. report({ id, claimed: true }) the moment a
// claim is ours and report({ id, outcome }) when an event is done, so a parent
// that has to kill this process knows what it claimed and what it finished.
export const runIntakeBatch = (items, { install, env, now = nowSeconds(), report }) => {
  const me = String(install.pubkey_hint || '').toLowerCase()
  const gate = { me, owner: ownerFromAuthTag(env.BUZZ_AUTH_TAG, me), mode: respondMode(install), peers: peerKeys(install) }
  for (const item of items) {
    const raw = item?.raw
    let outcome
    try {
      const tags = Array.isArray(raw?.tags) ? raw.tags.filter(Array.isArray) : []
      const author = String(raw?.pubkey || '').toLowerCase()
      // A channel whose type could not be read is gated as a DM: owner and its
      // agents only, as buzz-acp fails closed.
      const verdict = authorVerdict(
        { author_pubkey: author, kind: raw?.kind, content: raw?.content, mention_pubkeys: mentionPubkeys(tags) },
        { ...gate, isDm: item.channel?.type === 'dm' || !item.channel?.type, effectiveAuthor: item.effectiveAuthor || null, isSibling: item.isSibling === true },
      )
      if (verdict === 'self') outcome = 'self'
      else if (verdict) {
        outcome = 'refused'
        log(`dropped ${short(raw?.id)} ch=${short(item.channel?.id)} from=${short(author)} ${verdict}`)
      } else {
        const event = fromRelayEvent(raw, {
          channelId: item.channel?.id,
          channelName: item.channel?.name,
          authorLabel: item.authorLabel || null,
          labels: item.labels || {},
          now,
        })
        if (!event) outcome = 'invalid'
        else
          [outcome] = ingest([item.backfilled ? { ...event, backfilled: true } : event], {
            via: 'subscribe',
            onClaimed: (id) => report({ id, claimed: true }),
          })
      }
    } catch (error) {
      outcome = 'error'
      log(`${short(raw?.id)} 出错：${error?.stack || error}`)
    }
    report({ id: raw?.id, outcome })
  }
}

// Synchronous writes to fd 1: a parent that kills this process right after a
// line must still have it. A parent that is gone (the provider restarted) gets
// nothing, and the batch still finishes.
export const reportLine = (record) => {
  try {
    writeSync(1, `${JSON.stringify(record)}\n`)
  } catch {
    // EPIPE: nobody is listening any more
  }
}
