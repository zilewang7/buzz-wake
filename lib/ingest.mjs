import { join } from 'node:path'
import { paths } from './paths.mjs'
import { appendJsonl, logLine } from './util.mjs'
import { loadConfig } from './config.mjs'
import { claimOnce } from './claim.mjs'
import { addressedToMe, wakeGateEnabled } from './gate.mjs'
import { deliver } from './deliver.mjs'

// The one road from "an intake saw an event" to "a session has it". Each intake
// — the sidecar's spool, the reconciliation poll — calls in with its own `via`;
// whichever claims an id first delivers it, and the others stop at claimOnce.
//
// What the source itself would never have handed over (our own events, refused
// authors: lib/author-gate.mjs) is filtered by the intake before it calls in.
// buzz-acp has already done that for the spool, and does it better than we can:
// it recognises the owner's other agents.

export const eventsLog = join(paths.logsDir, 'events.jsonl')

const log = (via, message) => logLine(paths.routerLog, `[ingest] via=${via} ${message}`)

// 'kind' | 'seen' | 'invalid' | 'dropped' | 'delivered' | 'failed'
// onClaimed(id): told the moment the claim is ours, before any delivery work —
// the intake child reports it so its parent never takes back someone else's.
const ingestOne = (event, via, allowedKinds, gated, onClaimed) => {
  // A null kind is a prompt whose Kind line did not parse; it has always passed.
  if (event.kind !== null && !allowedKinds.has(event.kind)) return 'kind'
  try {
    if (!claimOnce(event.id)) return 'seen'
  } catch (error) {
    log(via, `claim failed: ${error?.message || error}`)
    return 'invalid'
  }
  onClaimed?.(event.id)
  const stamped = { ...event, via }
  // Before the gate on purpose: this is the record of everything an intake
  // handed over, which is what coverage gets measured against.
  appendJsonl(eventsLog, stamped)
  if (gated) {
    const verdict = addressedToMe(stamped)
    if (verdict.reason)
      logLine(
        paths.routerLog,
        `[gate] ${verdict.pass ? 'passed' : 'dropped'} ${stamped.id.slice(0, 8)} from=${(stamped.author_pubkey || '?').slice(0, 8)} ${verdict.reason}`,
      )
    if (!verdict.pass) return 'dropped'
  }
  try {
    deliver(stamped)
    return 'delivered'
  } catch (error) {
    log(via, `deliver failed for ${stamped.id}: ${error?.stack || error}`)
    return 'failed'
  }
}

// Returns one outcome per event, in order.
export const ingest = (events, { via, onClaimed = null }) => {
  const allowedKinds = new Set(loadConfig().kinds)
  // subscribe=all is the installer's promise to hand over the whole channel.
  const gated = wakeGateEnabled()
  const outcomes = events.map((event) => ingestOne(event, via, allowedKinds, gated, onClaimed))
  const skipped = outcomes.filter((outcome) => outcome === 'kind').length
  if (skipped > 0) log(via, `skipped ${skipped} event(s) by kind filter`)
  return outcomes
}
