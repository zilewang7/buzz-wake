import { mentionPubkeys, parentEventId } from './parse-event.mjs'
import { npubFromHex } from './nostr-key.mjs'

// An event read off the relay (`buzz --format json messages get` returns the
// signed event as stored) turned into what the spool makes of buzz-acp's
// prompt: the same fields, and the same text block. Claude reads that block
// verbatim (formatEvent), so a message must not look different depending on
// which intake saw it first. Template: buzz-acp 0.5.30 queue.rs
// format_event_block, checked against blocks captured in events.jsonl.

const HEX64 = /^[0-9a-f]{64}$/
const CHANNEL_ID = /^[0-9a-f-]{36}$/

// chrono's to_rfc3339 for a UTC time: whole seconds, "+00:00" rather than "Z".
export const rfc3339 = (seconds) => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, '+00:00')

// buzz_core::nip10, which the Parsed line follows: marked e tags only — root and
// reply, or reply alone (then it is both). Root alone is not a thread. The
// event's parent_id follows parse-event instead, so the gate sees what it sees
// for an event from the sidecar.
const threadOf = (tags) => {
  const marked = (marker) => tags.find((tag) => tag[0] === 'e' && tag[3] === marker && HEX64.test(tag[1] || ''))?.[1]
  const reply = marked('reply')
  if (!reply) return null
  return { root: marked('root') || reply, parent: reply }
}

// The thread an event belongs to by the same rule, or null for a top-level one.
export const threadRootOf = (tags) => threadOf(Array.isArray(tags) ? tags.filter(Array.isArray) : [])?.root ?? null

const parsedLine = (tags, labels) => {
  const parts = []
  const thread = threadOf(tags)
  if (thread && thread.parent !== thread.root) parts.push(`parent=${thread.parent}`)
  if (thread) parts.push(`root=${thread.root}`)
  const mentions = tags
    .filter((tag) => tag[0] === 'p' && tag.length >= 2)
    .map((tag) => {
      const label = labels[String(tag[1]).toLowerCase()]
      return label ? `${label} (${tag[1]})` : String(tag[1])
    })
  if (mentions.length > 0) parts.push(`mentions=[${mentions.join(', ')}]`)
  return parts.length > 0 ? `Parsed: ${parts.join(', ')}` : null
}

// labels: pubkey -> display name, for the Parsed line's mentions. Returns null
// for anything that is not a well-formed event.
export const fromRelayEvent = (raw, { channelId, channelName, authorLabel, labels = {}, now }) => {
  const id = String(raw?.id || '').toLowerCase()
  const pubkey = String(raw?.pubkey || '').toLowerCase()
  const kind = raw?.kind
  const createdAt = raw?.created_at
  if (!HEX64.test(id) || !HEX64.test(pubkey) || !Number.isInteger(kind) || !Number.isInteger(createdAt)) return null
  if (!CHANNEL_ID.test(String(channelId || ''))) return null
  const tags = Array.isArray(raw.tags) ? raw.tags.filter(Array.isArray) : []
  const content = typeof raw.content === 'string' ? raw.content : ''
  const npub = npubFromHex(pubkey)
  const time = rfc3339(createdAt)
  const text = [
    `Event ID: ${id}`,
    `Channel: ${channelName || 'unknown'} (#${channelId})`,
    `Kind: ${kind}`,
    authorLabel ? `From: ${authorLabel} (npub: ${npub}, hex: ${pubkey})` : `From: ${npub} (hex: ${pubkey})`,
    `Time: ${time}`,
    `Content: ${content}`,
    `Tags: ${JSON.stringify(tags)}`,
    parsedLine(tags, labels),
  ]
    .filter((line) => line !== null)
    .join('\n')
  return {
    id,
    kind,
    received_at: now,
    acp_session: null,
    scope: null,
    channel_id: channelId,
    channel_label: channelName || null,
    author_pubkey: pubkey,
    author_label: authorLabel || null,
    time,
    created_at: createdAt,
    // parse-event strips the field the same way.
    content: content.replace(/\s+$/, ''),
    reply_to: null,
    mention_pubkeys: mentionPubkeys(tags),
    parent_id: parentEventId(tags),
    // For the receipts: a forum reply is answered, and shown as typing, by thread.
    thread_root: threadOf(tags)?.root ?? null,
    text,
  }
}
