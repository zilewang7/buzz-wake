// What the subscription works out about an event before the intake child sees
// it: whether its signature holds, whom the author
// gate should look at — a relay-signed workflow message speaks for its owner —
// and whether that author is one of our owner's other agents. buzz-acp 0.5.30
// makes the same three checks (lib.rs verify_event, verified_workflow_owner,
// is_owner_or_sibling), and the gate must admit no one it would not.

import { checkAuthTag, eventId, pubkeyValid, verifySchnorr } from './nostr-key.mjs'
import { cleanLabel } from './mention-poll.mjs'

const HEX64 = /^[0-9a-f]{64}$/
const NAME_TTL_MS = 3600_000
const SIBLING_YES_MS = 24 * 3600_000
const SIBLING_NO_MS = 600_000
// buzz-acp names whoever is mentioned too, up to this many per event.
const MAX_NAMED = 10

// NIP-01: the id hashes the serialized event, and the author signed the id.
export const signatureValid = (event) => {
  if (!event || !HEX64.test(String(event.id)) || !HEX64.test(String(event.pubkey)) || typeof event.sig !== 'string') return false
  if (!Number.isInteger(event.kind) || !Number.isInteger(event.created_at) || !Array.isArray(event.tags) || typeof event.content !== 'string') return false
  try {
    const id = eventId(event)
    return id === event.id && verifySchnorr(event.sig, Buffer.from(id, 'hex'), event.pubkey)
  } catch {
    return false
  }
}

const tagsNamed = (event, name) => event.tags.filter((tag) => Array.isArray(tag) && tag[0] === name)

// verified_workflow_owner: a kind 9 signed by the relay's own key (NIP-11
// `self`; the caller has checked the signature) with exactly one
// ["buzz:workflow","true"], exactly one canonical buzz:workflow-owner, and
// canonical, distinct buzz:workflow-mention tags that include us. Its owner,
// or null.
export const workflowOwner = (event, relaySelf, me) => {
  if (event.kind !== 9 || !relaySelf || event.pubkey !== relaySelf) return null
  const markers = tagsNamed(event, 'buzz:workflow')
  if (markers.length !== 1 || markers[0].length !== 2 || markers[0][1] !== 'true') return null
  const owners = tagsNamed(event, 'buzz:workflow-owner')
  if (owners.length !== 1 || owners[0].length !== 2 || !pubkeyValid(owners[0][1])) return null
  const mentioned = new Set()
  for (const tag of tagsNamed(event, 'buzz:workflow-mention')) {
    if (tag.length !== 2 || !pubkeyValid(tag[1]) || mentioned.has(tag[1])) return null
    mentioned.add(tag[1])
  }
  return mentioned.has(me) ? owners[0][1] : null
}

// check_sibling_via_profile: a NIP-OA tag in the author's kind 0 that names our
// owner and holds for the author. Tags naming someone else are skipped.
export const siblingOf = (profile, author, owner) => {
  if (!owner || author === owner || !Array.isArray(profile?.tags)) return false
  for (const tag of profile.tags) {
    if (!Array.isArray(tag) || tag.length < 4 || tag[0] !== 'auth') continue
    if (String(tag[1]).toLowerCase() !== owner) continue
    if (checkAuthTag(JSON.stringify(tag), author).owner === owner) return true
  }
  return false
}

// buzz-acp's label for a kind 0 (pool.rs parse_kind0_profile_lookup).
export const profileName = (profile) => {
  let content
  try {
    content = JSON.parse(profile?.content || '{}')
  } catch {
    return ''
  }
  if (!content || typeof content !== 'object') return ''
  return cleanLabel(typeof content.display_name === 'string' ? content.display_name : content.name) || cleanLabel(content.nip05)
}

// The newest kind 0 per author, from whatever the relay returned.
const newestProfiles = (events) => {
  const byAuthor = new Map()
  for (const event of events || []) {
    if (event?.kind !== 0 || !HEX64.test(String(event.pubkey))) continue
    const known = byAuthor.get(event.pubkey)
    if (!known || event.created_at > known.created_at) byAuthor.set(event.pubkey, event)
  }
  return byAuthor
}

// Caches names and sibling verdicts across events. queryProfiles(pubkeys)
// resolves to kind 0 events, or null when the query failed. A failed query or
// a missing profile caches nothing: buzz-acp calls that indeterminate, refuses
// the event and asks again later, and so does this.
export const createEnricher = ({ me, owner, relaySelf, queryProfiles, now = () => Date.now() }) => {
  const names = new Map()
  const siblings = new Map()

  const cachedName = (pubkey) => {
    const entry = names.get(pubkey)
    return entry && now() - entry.at < entry.ttl ? entry.name : null
  }
  const cachedSibling = (pubkey) => {
    const entry = siblings.get(pubkey)
    return entry && now() < entry.until ? entry.value : null
  }

  // { effectiveAuthor, isSibling, authorLabel, labels } for a verified event.
  const enrich = async (event) => {
    const self = relaySelf()
    const ours = owner()
    const workflow = workflowOwner(event, self, me)
    const principal = workflow || event.pubkey
    const mentions = event.tags.filter((tag) => Array.isArray(tag) && tag[0] === 'p' && HEX64.test(String(tag[1] || '').toLowerCase())).map((tag) => tag[1].toLowerCase())
    const named = [...new Set([event.pubkey, ...mentions])].slice(0, MAX_NAMED)
    const needSibling = Boolean(ours) && principal !== ours && principal !== me && cachedSibling(principal) === null
    const missing = [...new Set([...named.filter((pubkey) => cachedName(pubkey) === null), ...(needSibling ? [principal] : [])])]
    let isSibling = cachedSibling(principal) === true
    if (missing.length > 0) {
      const found = await queryProfiles(missing)
      if (found !== null) {
        const profiles = newestProfiles(found)
        // No profile, or one without a name, is remembered too, for less
        // long: asking again for every event costs a REQ each (the relay's own
        // workflow messages have no profile at all).
        for (const pubkey of missing) {
          const profile = profiles.get(pubkey)
          const name = profile ? profileName(profile) : ''
          names.set(pubkey, { name, at: now(), ttl: name ? NAME_TTL_MS : SIBLING_NO_MS })
        }
        if (needSibling) {
          // Without a kind 0 nothing names an owner: not a sibling, for now.
          const profile = profiles.get(principal)
          isSibling = profile ? siblingOf(profile, principal, ours) : false
          siblings.set(principal, { value: isSibling, until: now() + (isSibling ? SIBLING_YES_MS : SIBLING_NO_MS) })
        }
      }
    }
    const labels = {}
    for (const pubkey of named) {
      const name = cachedName(pubkey)
      if (name) labels[pubkey] = name
    }
    return { effectiveAuthor: workflow, isSibling, authorLabel: labels[event.pubkey] || null, labels }
  }

  return { enrich }
}
