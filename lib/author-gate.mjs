// What buzz-acp 0.5.30 throws away before an event ever reaches the spool (its
// main loop, in this order): our own events, the owner's control commands, and
// authors its --respond-to gate refuses. An event that reaches buzz-wake any
// other way went through none of that, so it has to pass the same checks here —
// or the poll would deliver what the sidecar dropped on purpose, and count it as
// a miss.

const HEX64 = /^[0-9a-f]{64}$/
// Consumed by buzz-acp itself when the owner sends one as a kind 9 that p-tags us.
const CONTROL_COMMANDS = new Set(['!shutdown', '!cancel', '!rotate'])

// BUZZ_AUTH_TAG is the NIP-OA tag ["auth", <owner hex>, <conditions>, <sig>].
// buzz-acp also verifies its signature; this only reads it, which is enough for
// a value the installer wrote.
export const ownerFromAuthTag = (raw, me) => {
  try {
    const tag = JSON.parse(String(raw || ''))
    if (!Array.isArray(tag) || tag.length !== 4 || tag[0] !== 'auth') return null
    const owner = String(tag[1]).toLowerCase()
    return HEX64.test(owner) && owner !== me ? owner : null
  } catch {
    return null
  }
}

export const peerKeys = (install) =>
  (Array.isArray(install.peers) ? install.peers : [])
    .map((peer) => String(peer?.pubkey || '').toLowerCase())
    .filter((pubkey) => HEX64.test(pubkey))

// The derivation run-sidecar.sh makes when it starts buzz-acp.
export const respondMode = (install) => {
  if (install.respond_to === 'anyone') return 'anyone'
  return peerKeys(install).length > 0 ? 'allowlist' : 'owner-only'
}

// null keeps the event; anything else says why it goes. 'self' is our own.
//
// buzz-acp gates on the effective author — the workflow owner of a relay-signed
// workflow message (verified_workflow_owner), else the signer — and admits the
// owner's other agents wherever it admits the owner (is_owner_or_sibling, after
// checking the NIP-OA tag in their profile). The subscription does both checks
// and passes `effectiveAuthor` and `isSibling`; the poll passes neither, so it
// refuses such messages: it can only fail to recover one, never deliver one
// buzz-acp would not.
export const authorVerdict = (event, { me, owner, mode, peers, isDm, effectiveAuthor = null, isSibling = false }) => {
  const author = event.author_pubkey
  if (author === me) return 'self'
  const isOwner = Boolean(owner) && author === owner
  const command = String(event.content || '').trim()
  if (isOwner && event.kind === 9 && CONTROL_COMMANDS.has(command) && (event.mention_pubkeys || []).includes(me))
    return '给 sidecar 的控制命令'
  const principal = effectiveAuthor || author
  const ownerOrSibling = (Boolean(owner) && principal === owner) || isSibling === true
  // A DM admits only the owner (and its agents) whatever the mode: buzz-acp
  // refuses even an allowlisted stranger there.
  if (isDm) return ownerOrSibling ? null : '私聊只放 owner'
  if (mode === 'anyone' || ownerOrSibling) return null
  if (mode === 'allowlist' && peers.includes(principal)) return null
  return `作者门禁 ${mode}`
}
