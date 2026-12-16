// What `buzzwake desktop act` accepts on stdin and how it answers.
// A request is parsed into a typed one here, at
// the boundary: every field is checked, an unknown one is refused, and the ops
// trust what they get.

import { homedir } from 'node:os'
import { RESUME_MODES } from '../config.mjs'
import { TERMINALS } from '../terminals.mjs'

export const ACT_VERSION = 1
export const MAX_REQUEST_BYTES = 64 * 1024

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const HEX64 = /^[0-9a-f]{64}$/
const REVISION = /^([0-9a-f]{16}|none)$/
const SLUG = /^[a-z0-9-]{1,64}$/
const CONTROL = /[\u0000-\u001f\u007f]/
const QUIET_HOURS = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/
const RESPOND_TO = ['owner-only', 'allowlist', 'anyone']
const MAX_SELECTORS = 8
const MAX_PEERS = 64
const MAX_NAME = 64

export const failure = (code, params = {}) => ({ ok: false, error: { code, params } })

// Field readers: value → { value } | { reason }.
const accept = (value) => ({ value })
const reject = (reason) => ({ reason })

const text = (max) => (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value && !CONTROL.test(value) ? accept(value) : reject('text')
const revision = (value) => (typeof value === 'string' && REVISION.test(value) ? accept(value) : reject('revision'))
const oneOf = (choices) => (value) => (choices.includes(value) ? accept(value) : reject('choice'))
const orNull = (read) => (value) => (value === null ? accept(null) : read(value))
const boolean = (value) => (typeof value === 'boolean' ? accept(value) : reject('boolean'))
const sessionId = (value) => (typeof value === 'string' && UUID.test(value) ? accept(value) : reject('session'))
const pubkey = (value) => (typeof value === 'string' && HEX64.test(value.toLowerCase()) ? accept(value.toLowerCase()) : reject('pubkey'))
const quietHours = (value) => (typeof value === 'string' && QUIET_HOURS.test(value) ? accept(value) : reject('quiet-hours'))

// The selectors the router knows. A cwd: may start with ~/, the form the
// snapshot shows; the router compares absolute paths, so it is expanded here.
const selector = (value) => {
  if (value === 'newest' || value === 'all' || value === 'none') return accept(value)
  if (typeof value !== 'string') return reject('selector')
  const colon = value.indexOf(':')
  const kind = value.slice(0, colon)
  const body = value.slice(colon + 1)
  if (kind === 'session') return UUID.test(body) ? accept(value) : reject('selector')
  if (kind === 'label') return text(MAX_NAME)(body).reason ? reject('selector') : accept(value)
  if (kind === 'cwd') {
    const path = body.startsWith('~/') ? `${homedir()}${body.slice(1)}` : body
    return path.startsWith('/') && path.length <= 4096 && !CONTROL.test(path) ? accept(`cwd:${path}`) : reject('selector')
  }
  return reject('selector')
}

const selectors = (value) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SELECTORS) return reject('selectors')
  const read = value.map(selector)
  if (read.some((entry) => entry.reason)) return reject('selector')
  const values = read.map((entry) => entry.value)
  return new Set(values).size === values.length ? accept(values) : reject('duplicate')
}

const peer = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return reject('peer')
  if (Object.keys(value).some((key) => key !== 'pubkey' && key !== 'name')) return reject('peer')
  const key = pubkey(value.pubkey)
  const name = value.name === undefined || value.name === null ? accept(null) : text(MAX_NAME)(value.name)
  if (key.reason || name.reason) return reject(key.reason || 'name')
  return accept({ pubkey: key.value, name: name.value })
}

const peers = (value) => {
  if (!Array.isArray(value) || value.length > MAX_PEERS) return reject('peers')
  const read = value.map(peer)
  const bad = read.find((entry) => entry.reason)
  if (bad) return bad
  const values = read.map((entry) => entry.value)
  return new Set(values.map((entry) => entry.pubkey)).size === values.length ? accept(values) : reject('duplicate')
}

const required = (read) => ({ read, required: true })
// Absent: `fallback`, or left out of the request when there is none.
const optional = (read, fallback) => ({ read, required: false, fallback })

// Every op and its fields.
export const OP_FIELDS = {
  'routing.rule.put': {
    base: required(revision),
    channel: required(text(200)),
    to: required(selectors),
    resume: optional(orNull(oneOf(RESUME_MODES)), null),
    from: optional(orNull(pubkey), null),
  },
  'routing.rule.delete': { base: required(revision), channel: required(text(200)) },
  'routing.default.put': { base: required(revision), selector: required(selector) },
  'routing.resume.put': {
    base: required(revision),
    mode: optional(oneOf(RESUME_MODES)),
    terminal: optional(oneOf(TERMINALS)),
    quiet_hours: optional(orNull(quietHours)),
  },
  'access.put': { base: required(revision), respond_to: required(oneOf(RESPOND_TO)), peers: required(peers) },
  'sessions.forget_gone': {},
  'session.forget': { session: required(sessionId), discard_pending: optional(boolean, false) },
  'services.restart': {},
  'fa.login': {},
  'doctor.run': {},
}

const ENVELOPE = ['act', 'profile', 'op']
const invalid = (field, reason) => ({ error: failure('invalid', { field, reason }).error })

// stdin text → { request } | { error }
export const parseRequest = (input) => {
  if (Buffer.byteLength(input) > MAX_REQUEST_BYTES) return invalid(null, 'too-large')
  let body
  try {
    body = JSON.parse(input)
  } catch {
    return invalid(null, 'json')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid(null, 'object')
  if (body.act !== ACT_VERSION) return invalid('act', 'version')
  if (typeof body.profile !== 'string' || !SLUG.test(body.profile)) return invalid('profile', 'slug')
  if (typeof body.op !== 'string' || !Object.hasOwn(OP_FIELDS, body.op)) return invalid('op', 'unknown')
  const fields = OP_FIELDS[body.op]
  const unknown = Object.keys(body).find((key) => !ENVELOPE.includes(key) && !Object.hasOwn(fields, key))
  if (unknown) return invalid(unknown, 'unknown')
  const request = { op: body.op, profile: body.profile }
  for (const [key, spec] of Object.entries(fields)) {
    if (!Object.hasOwn(body, key)) {
      if (spec.required) return invalid(key, 'missing')
      if (spec.fallback !== undefined) request[key] = spec.fallback
      continue
    }
    const read = spec.read(body[key])
    if (read.reason) return invalid(key, read.reason)
    request[key] = read.value
  }
  return { request }
}
