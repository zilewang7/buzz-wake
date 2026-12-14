// A strict stand-in for Builderlab's NIP-FA routes, for tests: it checks every
// request the way NIP-FA says the issuer must (handoff, NIP-98 proof, the six
// enrollment fields, the assertion body bytes) and records what failed.
//
//   const fake = await fakeBuilderlab({ agent, owner })
//   fake.url, fake.problems, fake.state, fake.close()
//
// `options.on` overrides a route's answer: { grant: (req) => [status, json] }.

import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { checkAuthTag, eventId, verifySchnorr } from '../../lib/nostr-key.mjs'

const b64url = (data) => Buffer.from(data).toString('base64url')
const sha = (data) => createHash('sha256').update(data).digest('hex')

// A JWT the shape the issuer mints; its signature is a placeholder, as the
// client only checks claims (the relay verifies signatures).
export const fakeJwt = (header, claims) => [b64url(JSON.stringify(header)), b64url(JSON.stringify(claims)), 'c2ln'].join('.')

export const fakeBuilderlab = async ({ agent, owner, bound = owner, on = {}, assertionSeconds = 3600, grantSeconds = 691200 }) => {
  const problems = []
  const expect = (ok, what) => {
    if (!ok) problems.push(what)
  }
  const nonces = new Set()
  const state = { challenge: null, code: null, session: null, sessions: [], grants: [], minted: 0, enrolled: 0 }
  let base

  const proofProblem = (header, url, body) => {
    if (!header?.startsWith('Nostr ')) return 'no Nostr-Authorization'
    let event
    try {
      event = JSON.parse(Buffer.from(header.slice('Nostr '.length), 'base64'))
    } catch {
      return 'proof is not base64 JSON'
    }
    const tag = (name) => event.tags.filter((t) => t[0] === name)
    if (event.kind !== 27235) return 'proof kind'
    if (event.pubkey !== agent) return 'proof pubkey'
    if (tag('u').length !== 1 || tag('u')[0][1] !== url) return `proof u ${tag('u')[0]?.[1]} != ${url}`
    if (tag('method')[0]?.[1] !== 'POST') return 'proof method'
    if (tag('payload')[0]?.[1] !== sha(body)) return 'proof payload'
    const nonce = tag('nonce')[0]?.[1] || ''
    if (!/^[0-9a-f]{32}$/.test(nonce) || nonces.has(nonce)) return 'proof nonce'
    nonces.add(nonce)
    if (Math.abs(event.created_at - Date.now() / 1000) > 120) return 'proof created_at'
    if (eventId(event) !== event.id) return 'proof id'
    if (!verifySchnorr(event.sig, Buffer.from(event.id, 'hex'), event.pubkey)) return 'proof sig'
    return null
  }

  const routes = {
    'GET /v1/login/start': (req, url) => {
      expect(url.searchParams.get('handoff_challenge_method') === 'S256', 'login: S256')
      state.challenge = url.searchParams.get('handoff_challenge')
      const back = new URL(url.searchParams.get('return_to'))
      expect(back.hostname === '127.0.0.1' && back.pathname.startsWith('/federated/'), 'login: return_to shape')
      state.code = b64url(randomBytes(24))
      back.searchParams.set('code', state.code)
      return [302, null, { location: back.toString() }]
    },
    'POST /v1/login/exchange': (req, url, body) => {
      const parsed = JSON.parse(body)
      expect(Object.keys(parsed).join() === 'code,handoff_secret', 'exchange: keys')
      if (parsed.code !== state.code || b64url(createHash('sha256').update(parsed.handoff_secret).digest()) !== state.challenge)
        return [400, { error: 'invalid_grant' }]
      state.code = null
      state.session = b64url(randomBytes(32))
      state.sessions.push(state.session)
      return [200, { session_token: state.session, expires_at: '2030-01-01T00:00:00Z', email: 'owner@example.com' }]
    },
    'GET /v1/session': (req) => {
      if (!state.sessions.includes(bearer(req))) return [401, { error: 'session_required' }]
      return [200, { expires_at: '2030-01-01T00:00:00.000Z' }]
    },
    'POST /v1/buzz/nostr-identities/current': (req, url, body) => {
      if (!state.sessions.includes(bearer(req))) return [401, { error: 'session_required' }]
      expect(body === '{}', 'identity: body')
      return [200, { identity: bound ? { pubkey_hex: bound } : null, correlation_id: 'c1' }]
    },
    'POST /v1/nip-fi/agent-grant': (req, url, body) => {
      expect(!req.headers.authorization && !req.headers.cookie, 'grant: no Authorization or cookie')
      expect(req.headers['content-type'] === 'application/x-www-form-urlencoded', 'grant: content-type')
      const proof = proofProblem(req.headers['nostr-authorization'], `${base}/v1/nip-fi/agent-grant`, body)
      if (proof) return [401, { error: 'invalid_proof', error_description: proof }]
      const form = [...new URLSearchParams(body)]
      expect(
        form.map(([name]) => name).join() ===
          'grant_type,subject_token,subject_token_type,requested_token_type,agent_pubkey,owner_attestation',
        'grant: fields and order',
      )
      const fields = Object.fromEntries(form)
      expect(fields.grant_type === 'urn:ietf:params:oauth:grant-type:token-exchange', 'grant: grant_type')
      expect(fields.subject_token_type === 'urn:nostr:params:oauth:token-type:nip-fa-session', 'grant: subject_token_type')
      expect(fields.requested_token_type === 'urn:nostr:params:oauth:token-type:nip-fi-agent-grant', 'grant: requested_token_type')
      expect(fields.agent_pubkey === agent, 'grant: agent_pubkey')
      const attestation = checkAuthTag(fields.owner_attestation, agent)
      expect(attestation.owner === owner && attestation.json === fields.owner_attestation, 'grant: owner_attestation')
      if (!state.sessions.includes(fields.subject_token)) return [401, { error: 'session_expired' }]
      // A new enrollment voids every earlier grant of the agent.
      const token = b64url(randomBytes(32))
      state.grants = [token]
      state.enrolled += 1
      return [
        200,
        {
          access_token: token,
          issued_token_type: 'urn:nostr:params:oauth:token-type:nip-fi-agent-grant',
          token_type: 'N_A',
          expires_in: grantSeconds,
          nostr_owner_pubkey: owner,
          nip_fi_issuer: base,
        },
      ]
    },
    'POST /v1/nip-fi/agent-assertion': (req, url, body) => {
      if (!state.grants.includes(bearer(req))) return [401, { error: 'invalid_grant' }]
      const proof = proofProblem(req.headers['nostr-authorization'], `${base}/v1/nip-fi/agent-assertion`, body)
      if (proof) return [401, { error: 'invalid_proof', error_description: proof }]
      const parsed = JSON.parse(body)
      expect(Object.keys(parsed).join() === 'nostr_pubkey,relay_url' && parsed.nostr_pubkey === agent, 'assertion: body')
      const now = Math.floor(Date.now() / 1000)
      const exp = now + assertionSeconds
      state.minted += 1
      const audience = parsed.relay_url.replace(/^ws(s?):\/\//, 'http$1://')
      return [
        200,
        {
          assertion: fakeJwt(
            { alg: 'ES256', typ: 'nip-fi-agent+jwt', kid: 'k1' },
            { iss: base, aud: audience, sub: agent, nostr_pubkey: agent, nostr_owner_pubkey: owner, iat: now, exp },
          ),
          nostr_pubkey: agent,
          expires_at: exp,
        },
      ]
    },
  }
  const overrides = {
    'POST /v1/nip-fi/agent-grant': on.grant,
    'POST /v1/nip-fi/agent-assertion': on.assertion,
    'POST /v1/login/exchange': on.exchange,
  }
  const bearer = (req) => String(req.headers.authorization || '').replace(/^Bearer /, '')

  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      const url = new URL(req.url, base)
      const key = `${req.method} ${url.pathname}`
      const route = overrides[key] || routes[key]
      const [status, json, headers = {}] = route ? route(req, url, body) : [404, { error: 'not_found' }]
      res.writeHead(status, { 'content-type': 'application/json', date: new Date().toUTCString(), ...headers })
      res.end(json === null ? '' : JSON.stringify(json))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  return { url: base, problems, state, close: () => new Promise((resolve) => server.close(resolve)) }
}

// Plays the browser: follows the login page's redirect to the callback.
export const browse = async (loginUrl) => {
  const first = await fetch(loginUrl, { redirect: 'manual' })
  await fetch(first.headers.get('location'))
}
