// buzz-wake as the buzz CLI's local credential provider (block/buzz
// docs/local-credential-provider.md, version 1) for this profile's agent. The
// CLI, run without a private key, finds it through BUZZ_CREDENTIAL_PROVIDER and
// asks it to sign and for NIP-FI evidence.
//
// It signs what the key in the env file would sign, except that auth proofs
// must point at this community. Assertions come from the agent's grant,
// which it renews with the owner's Builderlab session from the Keychain.

import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, rmSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { paths } from './paths.mjs'
import { intakeMode, readEnvFile } from './install-info.mjs'
import { writeAtomic } from './util.mjs'
import {
  checkAuthTag,
  conversationKey,
  engramDTag,
  engramSlugValid,
  nip44Decrypt,
  nip44Encrypt,
  pubkeyFromPrivateKey,
  signEvent,
} from './nostr-key.mjs'
import { ADAPTER, AdapterError, enroll, mintAssertion } from './builderlab.mjs'
import { GRANT_FILE, STATUS_FILE, grantExpiry, loadSessionAsync, readGrant, updateStatus, writeGrant } from './fi-store.mjs'

export const PROVIDER_ENV = paths.providerEnv
export const METHODS = ['describe', 'get_public_key', 'sign_event', 'auth_tag', 'federated_identity', 'nip44_encrypt', 'nip44_decrypt', 'engram_d_tag']
const VERSION = 1
const HTTP_STATUS = { denied: 403, revoked: 401, unavailable: 503, unsupported_version: 400, unknown_method: 400, invalid_request: 400 }
const MAX_BODY = 4 * 1024 * 1024
const FRESH_SECONDS = 60 // auth proofs must be this close to now
const REUSE_MARGIN = 60 // an assertion handed out has at least this long left
const RENEW_BEFORE = 2 * 86_400 // renew a grant with less than this left
const INFO_TTL = 300 // seconds a NIP-11 reading is reused
const RETRY_REQUIRED = 30 // after a failed mint, seconds before trying again
const RETRY_OPTIONAL = 600
const RETRY_DENIED = 3600 // the issuer refused (403): stop and report
const RETRY_VOIDED = 600 // voided right after a renewal
const RENEW_MIN_GAP = 600 // between successful renewals

const delay = (ms, value) =>
  new Promise((resolve) => {
    setTimeout(() => resolve(value), ms).unref()
  })

// A relay URL as the protocol compares them: ws/wss, lowercase host, no default
// port, "/" for an empty path. null for anything else.
export const normalizeRelay = (value) => {
  try {
    const url = new URL(String(value || '').replace(/^http(s?):/i, 'ws$1:'))
    if ((url.protocol !== 'ws:' && url.protocol !== 'wss:') || url.username || url.password) return null
    url.hash = ''
    return url.toString()
  } catch {
    return null
  }
}

// The relay as the issuer is told it and audits it: NIP-FA's canonical
// scheme://host[:port], no path (agent/mod.rs issue sends "wss://host").
export const assertionRelayOf = (relay) => {
  const bound = normalizeRelay(relay)
  if (!bound) return null
  const url = new URL(bound)
  return `${url.protocol}//${url.host}`
}

const originOf = (url) => {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

const tagsNamed = (event, name) => event.tags.filter((tag) => tag[0] === name)

// Why an event may not be signed, or null: auth proofs only for this
// community and only fresh; everything else as the explicit key would.
export const policyRefusal = (event, { agent, relay, now }) => {
  if (event.pubkey !== undefined && event.pubkey !== agent) return 'pubkey 不是这个 agent'
  const fresh = Math.abs(event.created_at - now) <= FRESH_SECONDS
  if (event.kind === 27235) {
    const u = tagsNamed(event, 'u')
    if (u.length !== 1 || tagsNamed(event, 'method').length !== 1 || originOf(u[0][1]) !== originOf(relay.replace(/^ws(s?):/, 'http$1:')))
      return 'NIP-98 只签给本社区'
    return fresh ? null : 'NIP-98 的 created_at 不在 60 秒内'
  }
  if (event.kind === 22242) {
    const named = tagsNamed(event, 'relay')
    if (named.length !== 1 || tagsNamed(event, 'challenge').length !== 1 || normalizeRelay(named[0][1]) !== relay) return 'NIP-42 只签给本社区'
    return fresh ? null : 'NIP-42 的 created_at 不在 60 秒内'
  }
  if (event.kind === 24242) {
    const server = tagsNamed(event, 'server')
    const expiration = tagsNamed(event, 'expiration')
    const scoped =
      server.length === 1 &&
      server[0][1] === new URL(relay).host &&
      tagsNamed(event, 't').some(([, value]) => value === 'upload' || value === 'get') &&
      expiration.length === 1 &&
      Number(expiration[0][1]) <= event.created_at + 60
    if (!scoped) return 'Blossom 授权只签给本社区'
    return fresh ? null : 'Blossom 授权的 created_at 不在 60 秒内'
  }
  return null
}

const unsignedOf = (text) => {
  let event
  try {
    event = JSON.parse(text)
  } catch {
    return null
  }
  if (!event || typeof event !== 'object') return null
  const { kind, tags, content, created_at } = event
  if (!Number.isInteger(kind) || kind < 0 || kind > 65535) return null
  if (!Array.isArray(tags) || tags.some((tag) => !Array.isArray(tag) || tag.some((value) => typeof value !== 'string'))) return null
  if (typeof content !== 'string' || !Number.isInteger(created_at) || created_at < 0) return null
  return event
}

// Whether the relay's NIP-11 says it requires NIP-FI; null when unreadable.
export const fetchRequiresNipFi = async (relay) => {
  try {
    const response = await fetch(relay.replace(/^ws(s?):/, 'http$1:'), {
      headers: { Accept: 'application/nostr+json' },
      signal: AbortSignal.timeout(5000),
    })
    const info = await response.json()
    return info?.requires_nip_fi === true
  } catch {
    return null
  }
}

// The provider's logic, free of sockets and launchd so tests can drive it.
// identity: { privateKey, agent, owner, attestation, relay }, or a function that
// returns the current one (runProvider re-reads the env file when it changes).
export const createProvider = ({
  identity,
  token,
  adapter = ADAPTER,
  grantFile = GRANT_FILE,
  statusFile = STATUS_FILE,
  session = loadSessionAsync,
  requiresNipFi = fetchRequiresNipFi,
  now = () => Math.floor(Date.now() / 1000),
  log = () => {},
  // The CLI gives federated_identity 10 s (desktop_provider.rs QUICK_TIMEOUT)
  // and fails the whole command past that, so answer well inside it.
  waitRequiredMs = 6000,
  waitInfoMs = 2000,
}) => {
  const current = typeof identity === 'function' ? identity : () => identity
  const expected = Buffer.from(`Bearer ${token}`)

  // What the provider knows for one identity (agent and relay). A switch starts
  // a fresh one, so work still in flight for the old identity lands in the old
  // object and never answers for the new one.
  const freshState = (key) => ({
    key,
    info: { at: 0, required: null, refreshing: null },
    cached: null,
    minting: null,
    renewing: null,
    failure: null,
    lastRenewAt: 0,
  })
  let state = freshState(null)
  // fi-status.json speaks for the identity in force only.
  const report = (s, patch) => {
    if (s === state) updateStatus(patch, statusFile)
  }

  const active = () => {
    const id = current()
    if (!id || id.problem) return id
    const key = `${id.agent}|${normalizeRelay(id.relay)}`
    if (key !== state.key) state = freshState(key)
    return id
  }

  // NIP-11's requires_nip_fi, cached. A stale value answers while a fresh one
  // loads, and only the very first read waits, briefly. A failed read keeps
  // what was known.
  const required = async (s, bound) => {
    if (now() - s.info.at >= INFO_TTL && !s.info.refreshing) {
      s.info.refreshing = Promise.resolve(requiresNipFi(bound))
        .catch(() => null)
        .then((value) => {
          const known = value === null ? s.info.required : value
          if (known !== s.info.required) report(s, { requires_nip_fi: known })
          s.info = { at: now(), required: known, refreshing: null }
          return known
        })
    }
    if (s.info.at === 0 && s.info.refreshing) return (await Promise.race([s.info.refreshing, delay(waitInfoMs, null)])) === true
    return s.info.required === true
  }

  // Enrolls again with the owner's stored session. The new grant voids the
  // old one; assertions already minted stay good until they expire.
  const enrollAgain = async (s, id, why) => {
    const old = readGrant(grantFile)
    const stored = await session(id.agent)
    if (!stored || (Number.isInteger(old?.session_expires_at) && old.session_expires_at <= now())) {
      report(s, { needs_login: true, last_renew_error: '没有可用的 Builderlab 会话' })
      throw new AdapterError('needs-login', '没有可用的 Builderlab 会话：运行 buzzwake fi login')
    }
    try {
      const grant = await enroll({ adapter, session: stored, privateKey: id.privateKey, agent: id.agent, owner: id.owner, attestation: id.attestation })
      // The identity changed meanwhile: this grant is not the new one's.
      if (s !== state) return
      // A login (fi login, the Desktop manager) enrolled while this request was
      // out, voiding the grant it brings back: keep theirs.
      if (readGrant(grantFile)?.enrolled_at !== old?.enrolled_at) {
        log(`续办的授权没写回：期间重新登录办了新的（${why}）`)
        return
      }
      writeGrant(
        {
          version: 1,
          adapter,
          relay: assertionRelayOf(id.relay),
          owner: id.owner,
          agent: id.agent,
          issuer: grant.issuer,
          token: grant.token,
          expires_in: grant.expiresIn,
          enrolled_at: now(),
          session_expires_at: old?.session_expires_at ?? null,
        },
        grantFile,
      )
      s.lastRenewAt = now()
      report(s, { last_renew_at: now(), last_renew_error: null, needs_login: false })
      log(`续办了授权（${why}）`)
    } catch (error) {
      const gone = error.status === 401 || /^session_/.test(error.code)
      report(s, { last_renew_at: now(), last_renew_error: error.message, ...(gone ? { needs_login: true } : {}) })
      throw error
    }
  }

  // One renewal at a time: the hourly check and a mint can both decide to
  // renew, and a second enrollment would void the grant the first just wrote.
  const renew = (s, id, why) => {
    if (!s.renewing)
      s.renewing = enrollAgain(s, id, why).finally(() => {
        s.renewing = null
      })
    return s.renewing
  }

  // A grant to mint with: renewed first when missing or about to lapse; an old
  // one that has not lapsed still serves when renewing fails. A grant without a
  // stated lifetime counts as good, here and in maintain().
  const usableGrant = async (s, id) => {
    const grant = readGrant(grantFile)
    const lapse = grantExpiry(grant)
    const mine = grant && grant.agent === id.agent
    if (mine && (lapse === null || lapse - now() >= RENEW_BEFORE)) return grant
    try {
      await renew(s, id, mine ? '快到期' : '没有授权')
      return readGrant(grantFile)
    } catch (error) {
      if (mine && (lapse === null || lapse > now())) return grant
      throw error
    }
  }

  const mint = async (s, id) => {
    // Failures carry the grant they were minted with: held() compares it with
    // the grant on disk.
    const attempt = (grant) =>
      mintAssertion({ adapter: grant.adapter || adapter, grant, privateKey: id.privateKey, agent: id.agent, owner: id.owner, relay: assertionRelayOf(id.relay), now }).catch(
        (error) => {
          error.grantToken = grant.token
          throw error
        },
      )
    const grant = await usableGrant(s, id)
    try {
      return await attempt(grant)
    } catch (error) {
      // Renewed a moment ago and voided again (Desktop enrolling the same key,
      // say): renewing once more would only keep the two kicking each other.
      if (error.code !== 'invalid_grant' || now() - s.lastRenewAt < RENEW_MIN_GAP) throw error
      await renew(s, id, '授权被作废')
      return attempt(readGrant(grantFile))
    }
  }

  // How long a failure holds off the next mint, judged now rather than when it
  // happened, so enforcement starting shortens an optional wait.
  const holdOff = (kind, isRequired) => {
    if (kind === 'denied') return RETRY_DENIED
    if (kind === 'voided') return RETRY_VOIDED
    return isRequired ? RETRY_REQUIRED : RETRY_OPTIONAL
  }
  const held = (s, isRequired) => {
    if (!s.failure) return false
    // A different grant on disk than the one that failed (buzzwake fi login, a
    // renewal) is worth trying at once.
    if ((readGrant(grantFile)?.token ?? null) !== s.failure.grant) {
      s.failure = null
      return false
    }
    return now() < s.failure.at + holdOff(s.failure.kind, isRequired)
  }

  // One shared mint at a time, never left unhandled: callers that need not
  // wait for it don't.
  const startMint = (s, id) => {
    if (s.minting) return s.minting
    s.minting = mint(s, id)
      .then((minted) => {
        s.cached = minted
        s.failure = null
        report(s, { last_mint_at: now(), last_mint_error: null, assertion_seconds: minted.expiresAt - minted.issuedAt })
        return minted.assertion
      })
      .catch((error) => {
        const kind = error.status === 403 || error.code === 'authorization_denied' ? 'denied' : error.code === 'invalid_grant' ? 'voided' : 'transient'
        s.failure = { error, kind, at: now(), grant: error.grantToken ?? readGrant(grantFile)?.token ?? null }
        report(s, { last_mint_at: now(), last_mint_error: error.message })
        throw error
      })
      .finally(() => {
        s.minting = null
      })
    s.minting.catch(() => {})
    return s.minting
  }

  // Evidence for every request. Where the relay does not require NIP-FI
  // the CLI never waits: no current assertion means none this time, while one is
  // minted for the next. Where it does, wait for the mint, but not past the
  // CLI's own deadline.
  const federatedIdentity = async (s, id, relay) => {
    const bound = normalizeRelay(id.relay)
    if (normalizeRelay(relay) !== bound) return { error: 'denied', message: '这个 provider 只管本社区' }
    const isRequired = await required(s, bound)
    if (s.cached && s.cached.expiresAt - now() > REUSE_MARGIN) return { result: s.cached.assertion }
    const refused = (error) => ({ error: 'unavailable', message: `社区要求 NIP-FI，但铸不出断言：${error.message}` })
    if (held(s, isRequired)) return isRequired ? refused(s.failure.error) : { result: '' }
    const pending = startMint(s, id)
    if (!isRequired) return { result: '' }
    const outcome = await Promise.race([pending.then((value) => ({ value }), (error) => ({ error })), delay(waitRequiredMs, {})])
    if (outcome.value) return { result: outcome.value }
    if (outcome.error) return refused(outcome.error)
    return { error: 'unavailable', message: '社区要求 NIP-FI，断言还在铸（Builderlab 慢），稍后重试' }
  }

  const tokenMatches = (authorization) => {
    const given = Buffer.from(String(authorization || ''))
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  const answer = (id, outcome) =>
    outcome.error
      ? { status: HTTP_STATUS[outcome.error] || 403, json: { id, result: '', error: outcome.error, message: outcome.message } }
      : { status: 200, json: { id, result: outcome.result } }

  // NIP-44 with a peer, as this identity only; bad input is invalid_request.
  const withPeer = (id, peer, run, message) => {
    try {
      return { result: run(conversationKey(id.privateKey, peer)) }
    } catch {
      return { error: 'invalid_request', message }
    }
  }

  const call = async (s, id, method, params) => {
    switch (method) {
      case 'describe':
        return {
          result: JSON.stringify({ instance: 'buzz-wake', pubkey: id.agent, role: 'agent', owner_pubkey: id.owner, relays: [normalizeRelay(id.relay)], methods: METHODS }),
        }
      case 'get_public_key':
        return { result: id.agent }
      case 'auth_tag':
        return { result: id.attestation }
      case 'sign_event': {
        const event = unsignedOf(params[0])
        if (!event) return { error: 'invalid_request', message: '事件格式不对' }
        const refusal = policyRefusal(event, { agent: id.agent, relay: normalizeRelay(id.relay), now: now() })
        if (refusal) return { error: 'denied', message: refusal }
        const { kind, tags, content, created_at } = event
        return { result: JSON.stringify(signEvent({ kind, tags, content, created_at }, id.privateKey)) }
      }
      case 'federated_identity':
        return federatedIdentity(s, id, params[0])
      case 'nip44_encrypt':
        return withPeer(id, params[0], (key) => nip44Encrypt(key, params[1]), '对方公钥或明文不对')
      case 'nip44_decrypt':
        return withPeer(id, params[0], (key) => nip44Decrypt(key, params[1]), '不是给这个身份的有效密文')
      case 'engram_d_tag':
        if (!engramSlugValid(params[1])) return { error: 'invalid_request', message: 'slug 不合 NIP-AE 的语法' }
        return withPeer(id, params[0], (key) => engramDTag(key, params[1]), '对方公钥不对')
      default:
        return { error: 'unknown_method', message: `不支持 ${method}` }
    }
  }

  // One request: { authorization, version, body } → { status, json }.
  const handle = async ({ authorization, version, body }) => {
    let request
    try {
      request = JSON.parse(body)
    } catch {
      return answer(null, { error: 'invalid_request', message: '不是 JSON' })
    }
    const requestId = typeof request?.id === 'string' ? request.id : null
    if (version !== undefined && version !== String(VERSION))
      return { status: 400, json: { id: requestId, result: '', error: 'unsupported_version', message: `只支持版本 ${VERSION}`, versions: [VERSION] } }
    if (!tokenMatches(authorization)) return answer(requestId, { error: 'revoked', message: 'token 不对' })
    const params = Array.isArray(request.params) ? request.params : []
    if (requestId === null || params.some((param) => typeof param !== 'string')) return answer(requestId, { error: 'invalid_request', message: '信封不对' })
    const id = active()
    if (!id || id.problem) return answer(requestId, { error: 'unavailable', message: `provider 现在没有可用的身份：${id?.problem || '未知'}` })
    return answer(requestId, await call(state, id, request.method, params))
  }

  // Hourly housekeeping: keep the NIP-11 view fresh and renew the grant ahead of
  // time, when a session is there to renew it with.
  const maintain = async () => {
    const id = active()
    if (!id || id.problem) return
    const s = state
    // Reread NIP-11 now; requests meanwhile answer from the old reading.
    if (s.info.at !== 0) s.info.at = now() - INFO_TTL
    await required(s, normalizeRelay(id.relay))
    await s.info.refreshing
    const grant = readGrant(grantFile)
    const lapse = grantExpiry(grant)
    const mine = grant && grant.agent === id.agent
    if (mine && (lapse === null || lapse - now() >= RENEW_BEFORE)) return
    if (!mine && !(await session(id.agent))) return
    await renew(s, id, mine ? '快到期' : '没有授权').catch(() => {})
  }

  // For the relay subscription in this same process.
  // It needs more than the CLI gets: expiry and issue time, an assertion with
  // a given time left whatever the wait, and ways to drop a refused one and to
  // reread NIP-11 when the relay contradicts it.
  const assertions = {
    // NIP-11's requires_nip_fi as last read: true, false, or null when unknown.
    required: async () => {
      const id = active()
      if (!id || id.problem) return null
      const s = state
      await required(s, normalizeRelay(id.relay))
      return s.info.required
    },
    // The assertion in hand when it has a minute left, else null — and a mint
    // starts in the background, as for the CLI where nothing is enforced.
    current: () => {
      const id = active()
      if (!id || id.problem) return null
      const s = state
      if (s.cached && s.cached.expiresAt - now() > REUSE_MARGIN) return { ...s.cached }
      if (!held(s, false)) startMint(s, id).catch(() => {})
      return null
    },
    // One with at least minRemaining(lifetime) seconds left, minted when the one
    // in hand is shorter. waitMs caps the wait; null when none can be had.
    assertionFor: async ({ minRemaining = () => REUSE_MARGIN, waitMs } = {}) => {
      const id = active()
      if (!id || id.problem) return null
      const s = state
      const fresh = (minted) => Boolean(minted) && minted.expiresAt - now() >= Math.max(REUSE_MARGIN, minRemaining(minted.expiresAt - minted.issuedAt))
      if (fresh(s.cached)) return { ...s.cached }
      if (held(s, true)) return null
      const pending = startMint(s, id).then(
        () => s.cached,
        () => null,
      )
      const minted = waitMs ? await Promise.race([pending, delay(waitMs, null)]) : await pending
      return fresh(minted) ? { ...minted } : null
    },
    // The relay refused this one: the next request, CLI's included, mints anew.
    invalidate: (assertion) => {
      if (state.cached?.assertion !== assertion) return
      state.cached = null
      log('订阅作废了一份被 relay 拒掉的断言')
    },
    refreshInfo: async () => {
      const id = active()
      if (!id || id.problem) return null
      const s = state
      if (s.info.at !== 0) s.info.at = now() - INFO_TTL
      await required(s, normalizeRelay(id.relay))
      await s.info.refreshing
      return s.info.required
    },
  }

  return { handle, maintain, assertions }
}

// Serves `core` on 127.0.0.1 at a random port, path /v1. One request per connection.
export const serveProvider = async (core) => {
  const server = createServer((req, res) => {
    const reply = (status, json) => {
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
      res.end(JSON.stringify(json))
    }
    if (req.method !== 'POST' || req.url !== '/v1') return reply(404, { id: null, result: '', error: 'invalid_request', message: 'POST /v1' })
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) req.destroy()
      else chunks.push(chunk)
    })
    req.on('end', async () => {
      // Decoded whole: a multibyte character split across two reads must not
      // turn into U+FFFD and be signed that way.
      const body = Buffer.concat(chunks).toString('utf8')
      const { status, json } = await core
        .handle({ authorization: req.headers.authorization, version: req.headers['buzz-credential-provider'], body })
        .catch((error) => ({ status: 503, json: { id: null, result: '', error: 'unavailable', message: String(error?.message || error) } }))
      reply(status, json)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}/v1`, port, close: () => server.close() }
}

// This profile's agent, from the env file; { problem } when it cannot act.
export const agentIdentity = (env = readEnvFile()) => {
  const agent = pubkeyFromPrivateKey(env.BUZZ_PRIVATE_KEY)
  if (!agent) return { problem: 'env 里没有可用的私钥' }
  const attestation = checkAuthTag(env.BUZZ_AUTH_TAG, agent)
  if (!attestation.json) return { problem: `BUZZ_AUTH_TAG 验不过：${attestation.problem}` }
  const relay = normalizeRelay(env.BUZZ_RELAY_URL)
  if (!relay) return { problem: 'env 里没有可用的 BUZZ_RELAY_URL' }
  return { privateKey: env.BUZZ_PRIVATE_KEY, agent, owner: attestation.owner, attestation: attestation.json, relay }
}

const SUBSCRIPTION_ENTRY = fileURLToPath(new URL('./subscription.mjs', import.meta.url))
// buzz-acp's spool checked every 30 s whether the poll was due; under
// intake=subscribe there is no spool, so the provider does.
const POLL_CHECK_MS = 30_000

const notify = (title, body) =>
  execFile('/usr/bin/osascript', ['-e', `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`], () => {})

// The relay subscription (intake shadow or subscribe), behind its crash
// breaker. { subscription } when it runs, { retryAtMs }
// when the breaker holds it back until then, null when it failed to load.
// Loaded on demand, so under acp not one line of it is in this process.
let crashHandlersInstalled = false
const loadSubscription = async ({ mode, core, identity, url, token, log }) => {
  const { codeStamp, recordCrash, subscriberAllowed } = await import('./crash-guard.mjs')
  const stamp = codeStamp(SUBSCRIPTION_ENTRY)
  const guard = subscriberAllowed({ file: paths.subscriberCrashes, stamp })
  if (!guard.allowed) {
    const retryAt = new Date(guard.retryAtMs).toLocaleTimeString()
    log(`订阅已熔断：1 小时内崩溃 ${guard.recent} 次，这次只做 provider；${retryAt} 自动再试，修好后 buzzwake intake ${mode} 立即再试`)
    const { readSubscribeState, writeSubscribeState } = await import('./subscribe-state.mjs')
    const state = readSubscribeState()
    state.status = { ...state.status, state: 'disabled', reason: 'breaker', crashes: guard.recent, retry_at: Math.ceil(guard.retryAtMs / 1000), pid: process.pid, mode, at: Math.floor(Date.now() / 1000) }
    writeSubscribeState(state)
    notify('buzz-wake 订阅已熔断', '实时消息暂由 3 分钟一轮的补拉送达；buzzwake doctor 看详情')
    return { retryAtMs: guard.retryAtMs }
  }
  // From here on every escaped error counts against the subscription: an EPIPE
  // carries no frame of ours, so blame by stack would never trip the breaker.
  if (!crashHandlersInstalled) {
    crashHandlersInstalled = true
    const crash = (kind) => (error) => {
      try {
        recordCrash({ file: paths.subscriberCrashes, stamp })
      } catch {
        // still exit
      }
      log(`${kind}：${error?.stack || error}`)
      process.exit(1)
    }
    process.on('uncaughtException', crash('uncaughtException'))
    process.on('unhandledRejection', crash('unhandledRejection'))
  }
  try {
    const { startSubscription } = await import('./subscription.mjs')
    return { subscription: startSubscription({ mode, assertions: core.assertions, identity, provider: { url, token } }) }
  } catch (error) {
    try {
      recordCrash({ file: paths.subscriberCrashes, stamp })
    } catch {
      // logged below
    }
    log(`订阅没能加载：${error?.stack || error}`)
    // Said in the status block too, or doctor waits forever for one.
    try {
      const { readSubscribeState, writeSubscribeState } = await import('./subscribe-state.mjs')
      const state = readSubscribeState()
      state.status = { state: 'disabled', reason: 'load', error: String(error?.message || error).slice(0, 200), pid: process.pid, mode, at: Math.floor(Date.now() / 1000) }
      writeSubscribeState(state)
    } catch {
      // the log line above stands
    }
    return null
  }
}

// The launchd job: serve until told to stop. provider.env tells callers where
// and with which token; it goes when this process does.
export const runProvider = async ({ log = (line) => console.log(`${new Date().toISOString()} ${line}`) } = {}) => {
  // The env file is read again whenever it changes: callers hand this process
  // every request while it lives, so an edited key or relay must take effect.
  let seen = null
  let identity = null
  const currentIdentity = () => {
    let mtime = 0
    try {
      mtime = statSync(paths.env).mtimeMs
    } catch {}
    if (mtime !== seen) {
      seen = mtime
      identity = agentIdentity()
      if (identity.problem) log(`身份不可用：${identity.problem}`)
    }
    return identity
  }
  if (currentIdentity().problem) {
    // launchd restarts the job; waiting first keeps that from logging every 10s.
    log('没启动，5 分钟后再试')
    await new Promise((resolve) => setTimeout(resolve, 300_000))
    return 1
  }
  const token = randomBytes(32).toString('base64url')
  const core = createProvider({ identity: currentIdentity, token, log })
  const { url, port, close } = await serveProvider(core)
  writeAtomic(
    PROVIDER_ENV,
    `BUZZ_CREDENTIAL_PROVIDER='${JSON.stringify({ url, token })}'\nBUZZWAKE_PROVIDER_PID='${process.pid}'\nBUZZWAKE_PROVIDER_PORT='${port}'\n`,
    0o600,
  )
  chmodSync(PROVIDER_ENV, 0o600)
  log(`在 ${url} 为 ${identity.agent.slice(0, 8)}… 服务`)
  const maintain = () => core.maintain().catch((error) => log(`维护出错：${error?.message || error}`))
  void maintain()
  const timer = setInterval(maintain, 3_600_000)
  const mode = intakeMode()
  let subscription = null
  let retryTimer = null
  // Held back by the breaker: tried again once the oldest crash leaves the
  // window — at most three crashes an hour, and no restart needed.
  const tryLoad = async () => {
    const loaded = await loadSubscription({ mode, core, identity: currentIdentity, url, token, log })
    if (loaded?.retryAtMs) retryTimer = setTimeout(() => void tryLoad(), Math.max(1000, loaded.retryAtMs - Date.now()))
    subscription = loaded?.subscription ?? null
  }
  if (mode !== 'acp') await tryLoad()
  if (mode === 'subscribe') {
    // Whether or not the subscription loaded: the poll is the backstop.
    const { maybeTriggerMentionPoll } = await import('./mention-poll.mjs')
    maybeTriggerMentionPoll()
    setInterval(maybeTriggerMentionPoll, POLL_CHECK_MS)
  }
  const stop = () => {
    clearInterval(timer)
    clearTimeout(retryTimer)
    subscription?.stop()
    if (readEnvFile(PROVIDER_ENV).BUZZWAKE_PROVIDER_PID === String(process.pid)) rmSync(PROVIDER_ENV, { force: true })
    close()
    process.exit(0)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  return new Promise(() => {})
}
