// NIP-FA client for the owner's identity issuer (Builderlab): browser sign-in,
// agent enrollment and agent assertions. Requests copy
// Buzz Desktop 1.0.11 byte for byte: src-tauri/src/federated_identity/{mod,
// agent/mod,protocol}.rs and crates/agent-controller/src/secret.rs @142816e6e.
// A probe ran each of them against the real issuer on 2026-12-05.
//
// No secret (handoff secret, code, session, grant, assertion) ever reaches an
// error message: refusals are scrubbed of every secret the call holds.

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { signEvent } from './nostr-key.mjs'

// BUZZWAKE_FA_ADAPTER lets tests point the commands at a local fake issuer.
export const ADAPTER = process.env.BUZZWAKE_FA_ADAPTER || 'https://app.builderlab.xyz/api/goose'
export const GRANT_TOKEN_TYPE = 'urn:nostr:params:oauth:token-type:nip-fi-agent-grant'
const LOGIN_TIMEOUT_MS = 600_000
const REQUEST_TIMEOUT_MS = 30_000

const sha256 = (data) => createHash('sha256').update(data).digest()
const b64url = (data) => Buffer.from(data).toString('base64url')

// A refused or failed call. `code` is the adapter's own error code when it gave
// one (protocol.rs: error, error.code or code), else 'network',
// 'invalid-response' and the like.
export class AdapterError extends Error {
  constructor(code, message, status = 0) {
    super(message)
    this.code = code
    this.status = status
  }
}

const scrub = (text, secrets) =>
  secrets.filter((value) => typeof value === 'string' && value.length >= 8).reduce((out, value) => out.split(value).join('<redacted>'), String(text))

// One request that never follows a redirect (protocol.rs client). { json, offset }:
// offset is the adapter's clock minus ours, in seconds, from its Date header.
const request = async (method, url, { headers = {}, body, secrets = [] } = {}) => {
  let response
  try {
    response = await fetch(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  } catch (error) {
    throw new AdapterError('network', `连不上 ${new URL(url).host}：${error?.cause?.code || error?.name || error?.message || error}`)
  }
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  const date = Date.parse(response.headers.get('date') || '')
  const offset = Number.isNaN(date) ? null : Math.round((date - Date.now()) / 1000)
  const ok = response.status >= 200 && response.status < 300
  if (ok && json && typeof json === 'object' && !Array.isArray(json)) return { json, offset }
  const value = json && typeof json === 'object' ? json : {}
  const code = (typeof value.error === 'string' ? value.error : value.error?.code) || value.code || (ok ? 'invalid-response' : `http-${response.status}`)
  // Scrub before cutting: a cut could keep half a secret that scrubbing then misses.
  const detail = scrub(String(value.error_description || value.error?.message || value.message || ''), secrets).slice(0, 200)
  throw new AdapterError(code, scrub(`HTTP ${response.status} ${code}${detail ? `：${detail}` : ''}`, secrets), response.status)
}

// The agent's NIP-98 proof for one POST (secret.rs profile_auth): u, method,
// payload and a fresh 16-byte nonce, as standard base64 of the event JSON.
export const proofFor = (privateKey, url, body) => {
  const event = signEvent(
    {
      kind: 27235,
      tags: [
        ['u', url],
        ['method', 'POST'],
        ['payload', sha256(body).toString('hex')],
        ['nonce', randomBytes(16).toString('hex')],
      ],
    },
    privateKey,
  )
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`
}

const callbackPage = (failed) =>
  `<!doctype html><meta charset="utf-8"><title>buzz-wake</title><p>${
    failed ? 'buzz-wake：登录没有完成，回终端看原因。' : 'buzz-wake：登录完成，可以关掉这个页面，回终端。'
  }</p>`

// Browser sign-in (mod.rs login, oauth_callback/mod.rs): a callback on
// 127.0.0.1:<random>/federated/<uuid> and an S256 handoff whose secret is 32
// random bytes as unpadded base64url. Open `url` in a browser; code() resolves
// with the one-time code and closes the listener either way.
export const startLogin = async ({ adapter = ADAPTER, timeoutMs = LOGIN_TIMEOUT_MS } = {}) => {
  const handoffSecret = b64url(randomBytes(32))
  const challenge = b64url(sha256(handoffSecret))
  const path = `/federated/${randomUUID()}`
  let settle
  const arrived = new Promise((resolve) => (settle = resolve))
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method !== 'GET' || url.pathname !== path) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(callbackPage(url.searchParams.has('error')))
    settle([...url.searchParams.entries()])
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const login = new URL(`${adapter}/v1/login/start`)
  login.searchParams.append('handoff_challenge', challenge)
  login.searchParams.append('handoff_challenge_method', 'S256')
  login.searchParams.append('return_to', `http://127.0.0.1:${server.address().port}${path}`)
  const code = async () => {
    let timer
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new AdapterError('timeout', `${Math.round(timeoutMs / 60000)} 分钟内没等到登录`)), timeoutMs)
    })
    try {
      const params = await Promise.race([arrived, expired])
      const refused = params.find(([name]) => name === 'error')
      if (refused) {
        const detail = params.find(([name]) => name === 'error_description')?.[1] || ''
        throw new AdapterError('login-refused', `登录被拒：${refused[1]}${detail ? ` ${detail.slice(0, 200)}` : ''}`)
      }
      const codes = params.filter(([name]) => name === 'code').map(([, value]) => value)
      if (codes.length !== 1 || !codes[0] || codes[0].length > 4096) throw new AdapterError('callback-refused', '回调里没有唯一的 code')
      return codes[0]
    } finally {
      clearTimeout(timer)
      server.close()
    }
  }
  return { url: login.toString(), handoffSecret, code }
}

// { session, expiresAt, offset }: trades the code for the owner's session, then
// confirms the session and its fixed expiry (mod.rs finish_login, verify).
export const exchangeLogin = async ({ adapter = ADAPTER, code, handoffSecret }) => {
  const secrets = [code, handoffSecret]
  const { json } = await request('POST', `${adapter}/v1/login/exchange`, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, handoff_secret: handoffSecret }),
    secrets,
  })
  const session = json.session_token
  if (typeof session !== 'string' || !session || session.length > 4096 || !/^[\x21-\x7e]+$/.test(session))
    throw new AdapterError('invalid-response', '登录返回的会话不合格')
  secrets.push(session)
  const checked = await request('GET', `${adapter}/v1/session`, { headers: { Authorization: `Bearer ${session}` }, secrets })
  const expiresAt = Date.parse(json.expires_at)
  if (Number.isNaN(expiresAt) || Date.parse(checked.json.expires_at) !== expiresAt || expiresAt <= Date.now())
    throw new AdapterError('expiry-mismatch', '会话的到期时间对不上')
  return { session, expiresAt: Math.floor(expiresAt / 1000), offset: checked.offset }
}

// The Buzz identity the owner's account is bound to (nsec_backup.rs current),
// or null when unbound.
export const boundIdentity = async ({ adapter = ADAPTER, session }) => {
  const { json } = await request('POST', `${adapter}/v1/buzz/nostr-identities/current`, {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session}` },
    body: '{}',
    secrets: [session],
  })
  const pubkey = json.identity?.pubkey_hex
  return typeof pubkey === 'string' && /^[0-9a-f]{64}$/.test(pubkey) ? pubkey : null
}

// The agent's grant for the owner's session (agent/mod.rs enroll): six form
// fields in Desktop's order, proven by the agent's NIP-98. Every enrollment
// voids the agent's earlier grants. { issuer, token, expiresIn }.
export const enroll = async ({ adapter = ADAPTER, session, privateKey, agent, owner, attestation }) => {
  const url = `${adapter}/v1/nip-fi/agent-grant`
  const form = new URLSearchParams([
    ['grant_type', 'urn:ietf:params:oauth:grant-type:token-exchange'],
    ['subject_token', session],
    ['subject_token_type', 'urn:nostr:params:oauth:token-type:nip-fa-session'],
    ['requested_token_type', GRANT_TOKEN_TYPE],
    ['agent_pubkey', agent],
    ['owner_attestation', attestation],
  ]).toString()
  if (form.length > 8192) throw new AdapterError('invalid-request', '办授权的表单超过 8192 字节')
  const { json } = await request('POST', url, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Nostr-Authorization': proofFor(privateKey, url, form) },
    body: form,
    secrets: [session],
  })
  const token = json.access_token
  if (
    json.issued_token_type !== GRANT_TOKEN_TYPE ||
    json.token_type !== 'N_A' ||
    json.nostr_owner_pubkey !== owner ||
    typeof json.nip_fi_issuer !== 'string' ||
    !json.nip_fi_issuer ||
    typeof token !== 'string' ||
    !token ||
    token.length > 1024 ||
    /\s/.test(token)
  )
    throw new AdapterError('invalid-response', '返回的授权不合格（类型、owner、签发方或 token）')
  return { issuer: json.nip_fi_issuer, token, expiresIn: Number.isInteger(json.expires_in) ? json.expires_in : null }
}

// The audience of a relay's assertions: its https origin (agent/mod.rs validate).
export const audienceOf = (relay) => relay.replace(/^ws(s?):\/\//, 'http$1://')

const decodeJwt = (token) => {
  const parts = String(token).split('.')
  if (parts.length !== 3 || parts.some((part) => !part)) return null
  try {
    return { header: JSON.parse(Buffer.from(parts[0], 'base64url')), claims: JSON.parse(Buffer.from(parts[1], 'base64url')) }
  } catch {
    return null
  }
}

// The checks an assertion fails, as Desktop runs them before use (agent/mod.rs
// validate); empty when it passes. The relay verifies the signature.
export const assertionProblems = (token, { agent, owner, issuer, audience, expiresAt, now }) => {
  const jwt = typeof token === 'string' && token.length <= 8192 ? decodeJwt(token) : null
  if (!jwt) return ['jwt']
  const { header, claims } = jwt
  const minted = typeof claims.iat === 'number' ? Math.ceil(claims.iat) : null
  const checks = {
    typ: header.typ === 'nip-fi-agent+jwt',
    nostr_pubkey: claims.nostr_pubkey === agent,
    nostr_owner_pubkey: claims.nostr_owner_pubkey === owner,
    iss: claims.iss === issuer,
    aud: claims.aud === audience,
    exp: Number.isInteger(expiresAt) && claims.exp === expiresAt && expiresAt > now,
    iat: minted !== null && minted <= now + 120 && minted <= expiresAt,
  }
  return Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([name]) => name)
}

// A short-lived assertion of the agent for `relay` (agent/mod.rs issue), checked
// before it is used. { assertion, expiresAt, issuedAt }.
export const mintAssertion = async ({ adapter = ADAPTER, grant, privateKey, agent, owner, relay, now = () => Math.floor(Date.now() / 1000) }) => {
  const url = `${adapter}/v1/nip-fi/agent-assertion`
  // Field order and exact bytes are the NIP-FA assertion request contract.
  const body = JSON.stringify({ nostr_pubkey: agent, relay_url: relay })
  const { json } = await request('POST', url, {
    headers: {
      Authorization: `Bearer ${grant.token}`,
      'Content-Type': 'application/json',
      'Nostr-Authorization': proofFor(privateKey, url, body),
    },
    body,
    secrets: [grant.token],
  })
  const problems = assertionProblems(json.assertion, {
    agent,
    owner,
    issuer: grant.issuer,
    audience: audienceOf(relay),
    expiresAt: json.expires_at,
    now: now(),
  })
  if (json.nostr_pubkey !== agent) problems.push('nostr_pubkey')
  if (problems.length > 0) throw new AdapterError('invalid-assertion', `断言没通过本地校验：${problems.join(', ')}`)
  return { assertion: json.assertion, expiresAt: json.expires_at, issuedAt: Math.ceil(decodeJwt(json.assertion).claims.iat) }
}
