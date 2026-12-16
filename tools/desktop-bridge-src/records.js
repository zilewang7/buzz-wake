import { REPLACED_TAGS, RUNTIME } from './constants.js'
import { hostOf, short } from './format.js'

// The owner's kind 30177 agent record: listing, unlisting and creating it.

const tagValue = (event, name) => event.tags.find((tag) => tag[0] === name)?.[1] ?? ''

export const runtimeOf = (event) => tagValue(event, 'runtime')

// The newest event `keep` admits, NIP-01 style: later created_at, then lower id.
const newestOf = (events, keep) => {
  let head
  for (const event of events) {
    if (!keep(event)) continue
    if (!head || event.created_at > head.created_at || (event.created_at === head.created_at && event.id < head.id))
      head = event
  }
  return head
}

// The target agent's newest record by its owner.
export const headOf = (events, target) =>
  newestOf(events, (event) => event.kind === 30177 && event.pubkey === target.owner && tagValue(event, 'd') === target.agent)

// The agent's newest profile (kind 0).
export const profileOf = (events, agent) => newestOf(events, (event) => event.kind === 0 && event.pubkey === agent)

const bodyOf = (event) => {
  try {
    const body = JSON.parse(event.content)
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null
  } catch {
    return null
  }
}

// Content stays byte for byte, unless Desktop's parser on another device would
// reject it: it requires parallelism and respond_to, and Desktop itself fills
// them with these defaults.
export const listingOf = (prior) => {
  const body = bodyOf(prior)
  if (!body) return null
  const content =
    'parallelism' in body && 'respond_to' in body
      ? prior.content
      : JSON.stringify({ parallelism: 1, respond_to: 'owner-only', ...body })
  return {
    kind: 30177,
    content,
    tags: [
      ['d', tagValue(prior, 'd')],
      ['runtime', RUNTIME],
      ...prior.tags.filter(([name]) => !REPLACED_TAGS.has(name)).map((tag) => [...tag]),
    ],
  }
}

// Whether the profile marks its author as an agent of `owner`, read as Desktop
// reads it (src/features/relay/profiles.ts). Desktop checks the signature before
// it shows "owned by"; here the tag only guards against a wrong agent.
export const attestedBy = (profile, owner) =>
  Boolean(
    profile?.tags.some((tag) => tag.length === 4 && tag[0] === 'auth' && tag[1] === owner && /^[0-9a-f]{128}$/.test(tag[3])),
  )

// Desktop's display name for a profile: display_name, else name.
export const profileNameOf = (profile) => {
  const body = profile ? bodyOf(profile) : null
  for (const field of ['display_name', 'name']) {
    const value = body?.[field]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

// A new agent's record as Desktop writes one with no prior (relay-removal.ts
// publishAgentRecord).
export const creationOf = (name, agent) => ({
  kind: 30177,
  content: JSON.stringify({ parallelism: 1, respond_to: 'owner-only', name }),
  tags: [
    ['d', agent],
    ['runtime', RUNTIME],
  ],
})

export const restoreOf = (prior) => ({
  kind: 30177,
  content: prior.content,
  tags: prior.tags.filter(([name]) => name !== 'runtime' && name !== 'client-id').map((tag) => [...tag]),
})

// What can be done with the target's current record. `profile`, the agent's
// newest kind 0, matters only when there is no record.
export const planOf = (head, profile, target) => {
  if (!head) {
    if (!profile) return { action: 'none', reason: 'no-profile' }
    if (!attestedBy(profile, target.owner)) return { action: 'none', reason: 'not-attested' }
    const name = profileNameOf(profile)
    if (!name) return { action: 'none', reason: 'no-name' }
    return { action: 'create', name, event: creationOf(name, target.agent) }
  }
  const runtime = runtimeOf(head)
  if (!runtime) {
    const event = listingOf(head)
    return event ? { action: 'list', event } : { action: 'none', reason: 'unreadable' }
  }
  if (runtime === RUNTIME) return { action: 'restore', event: restoreOf(head) }
  return { action: 'none', reason: 'other-runtime', runtime }
}

// null when this session may write for the target, else why not.
export const refusalOf = (relay, target) => {
  if (relay?.status !== 'ready' || !relay.session) return { code: 'refuse.offline' }
  if (!target.owner) return { code: 'refuse.noOwner' }
  if (relay.viewer !== target.owner) return { code: 'refuse.viewer', params: { who: `${short(relay.viewer)}…` } }
  const host = hostOf(relay.origin)
  if (host !== target.host) return { code: 'refuse.community', params: { host: host || '?', want: target.host } }
  return null
}

const failure = (code, params = {}) => Object.assign(new Error(code), { code, params })

// Settles once the relay accepted the event; rejects on its refusal, an
// unconfirmed send or `signal` (Desktop's own wait: relay-removal.ts delivered).
export const waitDelivery = (outbox, id, signal) =>
  new Promise((resolve, reject) => {
    let stop = () => {}
    let done = false
    const finish = (error) => {
      if (done) return
      done = true
      stop()
      signal?.removeEventListener('abort', aborted)
      if (error) reject(error)
      else resolve()
    }
    const aborted = () => finish(failure('err.timeout'))
    const inspect = () => {
      const item = outbox.snapshot().find((entry) => entry.event.id === id)
      if (!item || item.delivery === 'accepted' || item.delivery === 'seen') finish()
      else if (item.delivery !== 'sending')
        finish(item.error ? failure('err.verify', { error: item.error }) : failure('err.unconfirmed', { state: item.delivery }))
    }
    stop = outbox.subscribe(inspect)
    signal?.addEventListener('abort', aborted, { once: true })
    if (signal?.aborted) aborted()
    else inspect()
  })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const readHead = async (session, target, signal) =>
  headOf(await session.readRemote([{ kinds: [30177], authors: [target.owner], '#d': [target.agent], limit: 10 }], { signal }), target)

// Each target's record and its agent's profile, read in one go.
export const readRecords = async (session, targets, signal) => {
  const owners = [...new Set(targets.map((target) => target.owner).filter(Boolean))]
  const agents = targets.map((target) => target.agent)
  const events = await session.readRemote(
    [
      ...(owners.length > 0 ? [{ kinds: [30177], authors: owners, '#d': agents, limit: 10 * agents.length }] : []),
      { kinds: [0], authors: agents, limit: 3 * agents.length },
    ],
    { signal },
  )
  return Object.fromEntries(targets.map((target) => [target.agent, { head: headOf(events, target) ?? null, profile: profileOf(events, target.agent) ?? null }]))
}

// Each person's display name from their newest kind 0, or null. Read only.
export const readNames = async (session, pubkeys, signal) => {
  const events = await session.readRemote([{ kinds: [0], authors: pubkeys, limit: 3 * pubkeys.length }], { signal })
  return Object.fromEntries(pubkeys.map((pubkey) => [pubkey, profileNameOf(profileOf(events, pubkey)) || null]))
}

// Publishes `event` to replace `head` (none when creating), then reads the
// relay back: success means the relay's current record is the one just sent.
// A failed or unconfirmed send is dismissed from the local outbox, which every
// read (Desktop's own included) would otherwise merge in as if it were the
// record. Errors come back as { code, params } for the caller's words.
export const writeAndVerify = async (session, event, head, target, { signal, now = Date.now, wait = sleep, onPhase = () => {} } = {}) => {
  const outbox = session.outbox
  if (!outbox?.supports?.(30177)) return { landed: false, error: { code: 'err.unsupported' } }
  // 30177 gets no created_at bump: a same-second replacement could be dropped.
  const behind = head ? (head.created_at + 1) * 1000 - now() : 0
  if (behind > 5_000) return { landed: false, error: { code: 'err.clock' } }
  if (behind > 0) await wait(behind)
  onPhase('sending')
  await outbox.ready()
  const id = outbox.send(event)
  let error = null
  onPhase('waiting')
  try {
    await waitDelivery(outbox, id, signal)
  } catch (reason) {
    error = reason?.code ? { code: reason.code, params: reason.params } : { code: 'err.verify', params: { error: reason?.message || String(reason) } }
  }
  onPhase('checking')
  let landed = false
  try {
    landed = (await readHead(session, target))?.id === id
  } catch (reason) {
    error = error || { code: 'err.verify', params: { error: reason?.message || String(reason) } }
  }
  let cleanup = null
  try {
    await outbox.dismiss?.(id)
  } catch (reason) {
    cleanup = reason?.message || String(reason)
  }
  return { landed, id, error: landed ? null : error || { code: 'err.unchanged' }, cleanup }
}
