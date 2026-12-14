#!/usr/bin/env node
// Tests for lib/builderlab.mjs, the NIP-FA client: browser sign-in, enrollment
// and assertions against a strict local fake of the issuer
// (tests/fixtures/fake-builderlab.mjs). Nothing here reaches Builderlab.
//
//   node tests/builderlab.mjs

import { createHash } from 'node:crypto'
import {
  AdapterError,
  assertionProblems,
  audienceOf,
  boundIdentity,
  enroll,
  exchangeLogin,
  mintAssertion,
  startLogin,
} from '../lib/builderlab.mjs'
import { pubkeyFromPrivateKey, signSchnorr } from '../lib/nostr-key.mjs'
import { browse, fakeBuilderlab, fakeJwt } from './fixtures/fake-builderlab.mjs'

let passed = 0
let failed = 0
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (ok) {
    passed += 1
    console.log(`  ✓ ${name}`)
    return
  }
  failed += 1
  console.log(`  ✗ ${name}\n      得到 ${JSON.stringify(got)}\n      期望 ${JSON.stringify(want)}`)
}
const failure = async (run) => {
  try {
    await run()
    return null
  } catch (error) {
    return error instanceof AdapterError ? { code: error.code, message: error.message } : { code: 'not-adapter-error', message: String(error) }
  }
}

// A test owner and agent, with the owner's unconditional attestation.
const OWNER_KEY = '11'.repeat(32)
const AGENT_KEY = '22'.repeat(32)
const owner = pubkeyFromPrivateKey(OWNER_KEY)
const agent = pubkeyFromPrivateKey(AGENT_KEY)
const attestation = JSON.stringify([
  'auth',
  owner,
  '',
  signSchnorr(createHash('sha256').update(`nostr:agent-auth:${agent}:`).digest(), OWNER_KEY),
])
const RELAY = 'wss://community.example'

const signIn = async (adapter) => {
  const login = await startLogin({ adapter })
  await browse(login.url)
  return exchangeLogin({ adapter, code: await login.code(), handoffSecret: login.handoffSecret })
}

console.log('1. 浏览器登录')
{
  const fake = await fakeBuilderlab({ agent, owner })
  const login = await startLogin({ adapter: fake.url })
  const params = new URL(login.url).searchParams
  check('登录链接带 S256 handoff 和 127.0.0.1 回调', [params.get('handoff_challenge_method'), /^http:\/\/127\.0\.0\.1:\d+\/federated\/[0-9a-f-]{36}$/.test(params.get('return_to'))], ['S256', true])
  await browse(login.url)
  const session = await exchangeLogin({ adapter: fake.url, code: await login.code(), handoffSecret: login.handoffSecret })
  check('换到会话，到期时间核对一致', [typeof session.session, session.expiresAt], ['string', Date.parse('2030-01-01T00:00:00Z') / 1000])
  check('查到账号绑定的身份', await boundIdentity({ adapter: fake.url, session: session.session }), owner)
  check('假 Builderlab 没挑出毛病', fake.problems, [])
  await fake.close()

  const unbound = await fakeBuilderlab({ agent, owner, bound: null })
  check('账号未绑定：null', await boundIdentity({ adapter: unbound.url, session: (await signIn(unbound.url)).session }), null)
  await unbound.close()

  const refused = await startLogin({ adapter: 'https://issuer.invalid' })
  await fetch(`${new URL(refused.url).searchParams.get('return_to')}?error=access_denied&error_description=nope`)
  check('浏览器那边拒绝：login-refused', (await failure(() => refused.code())).code, 'login-refused')
  const slow = await startLogin({ adapter: 'https://issuer.invalid', timeoutMs: 50 })
  check('等不到回调：timeout', (await failure(() => slow.code())).code, 'timeout')
}

console.log('2. 办授权')
{
  const fake = await fakeBuilderlab({ agent, owner })
  const { session } = await signIn(fake.url)
  const grant = await enroll({ adapter: fake.url, session, privateKey: AGENT_KEY, agent, owner, attestation })
  check('拿到授权：签发方、寿命', [grant.issuer, grant.expiresIn, typeof grant.token], [fake.url, 691200, 'string'])
  check('请求逐项合规（6 个字段、顺序、NIP-98 证明）', fake.problems, [])
  const expired = await failure(() => enroll({ adapter: fake.url, session: 'not-a-session-0123456789', privateKey: AGENT_KEY, agent, owner, attestation }))
  check('会话失效：带上 Builderlab 的错误码', expired.code, 'session_expired')
  check('错误信息里没有会话', expired.message.includes('not-a-session-0123456789'), false)
  await fake.close()

  const stranger = await fakeBuilderlab({
    agent,
    owner,
    on: { grant: () => [200, { access_token: 'x'.repeat(40), issued_token_type: 'urn:nostr:params:oauth:token-type:nip-fi-agent-grant', token_type: 'N_A', nostr_owner_pubkey: 'c3'.repeat(32), nip_fi_issuer: 'https://i' }] },
  })
  const wrongOwner = await failure(async () => enroll({ adapter: stranger.url, session: (await signIn(stranger.url)).session, privateKey: AGENT_KEY, agent, owner, attestation }))
  check('返回的 owner 不是我们的：拒收', wrongOwner.code, 'invalid-response')
  await stranger.close()

  const echoing = await fakeBuilderlab({ agent, owner, on: { grant: (req, url, body) => [403, { error: 'agent_unsupported', error_description: `no agents for ${new URLSearchParams(body).get('subject_token')}` }] } })
  const echoed = await failure(async () => enroll({ adapter: echoing.url, session: (await signIn(echoing.url)).session, privateKey: AGENT_KEY, agent, owner, attestation }))
  check('错误描述回显了会话：被抹掉', [echoed.code, echoed.message.includes('<redacted>')], ['agent_unsupported', true])
  await echoing.close()
}

console.log('3. 铸断言')
{
  const fake = await fakeBuilderlab({ agent, owner })
  const { session } = await signIn(fake.url)
  const grant = await enroll({ adapter: fake.url, session, privateKey: AGENT_KEY, agent, owner, attestation })
  const minted = await mintAssertion({ adapter: fake.url, grant, privateKey: AGENT_KEY, agent, owner, relay: RELAY })
  check('铸出断言，寿命 3600 秒', [typeof minted.assertion, minted.expiresAt - minted.issuedAt], ['string', 3600])
  check('请求逐项合规（body 字节、NIP-98 证明）', fake.problems, [])
  await enroll({ adapter: fake.url, session, privateKey: AGENT_KEY, agent, owner, attestation })
  const voided = await failure(() => mintAssertion({ adapter: fake.url, grant, privateKey: AGENT_KEY, agent, owner, relay: RELAY }))
  check('旧授权被新办的作废：invalid_grant', voided.code, 'invalid_grant')
  await fake.close()

  const wrong = await fakeBuilderlab({
    agent,
    owner,
    on: {
      assertion: () => {
        const now = Math.floor(Date.now() / 1000)
        return [200, { assertion: fakeJwt({ typ: 'nip-fi-agent+jwt' }, { iss: 'x', aud: 'https://elsewhere', nostr_pubkey: agent, nostr_owner_pubkey: owner, iat: now, exp: now + 60 }), nostr_pubkey: agent, expires_at: now + 60 }]
      },
    },
  })
  const badGrant = { issuer: 'x', token: 'g'.repeat(40) }
  check('aud 不是这个社区：拒收', (await failure(() => mintAssertion({ adapter: wrong.url, grant: badGrant, privateKey: AGENT_KEY, agent, owner, relay: RELAY }))).message.includes('aud'), true)
  await wrong.close()

  check('连不上：network', (await failure(() => mintAssertion({ adapter: 'http://127.0.0.1:9', grant: badGrant, privateKey: AGENT_KEY, agent, owner, relay: RELAY }))).code, 'network')
}

console.log('4. 断言的本地校验')
{
  const now = 1_800_000_000
  const claims = { iss: 'https://i', aud: audienceOf(RELAY), nostr_pubkey: agent, nostr_owner_pubkey: owner, iat: now, exp: now + 3600 }
  const context = { agent, owner, issuer: 'https://i', audience: audienceOf(RELAY), expiresAt: now + 3600, now }
  check('audience 是社区的 https origin', audienceOf(RELAY), 'https://community.example')
  check('全对：没有问题', assertionProblems(fakeJwt({ typ: 'nip-fi-agent+jwt' }, claims), context), [])
  check('typ 不对', assertionProblems(fakeJwt({ typ: 'JWT' }, claims), context), ['typ'])
  check('owner 不对', assertionProblems(fakeJwt({ typ: 'nip-fi-agent+jwt' }, { ...claims, nostr_owner_pubkey: agent }), context), ['nostr_owner_pubkey'])
  check('exp 和返回的不一致', assertionProblems(fakeJwt({ typ: 'nip-fi-agent+jwt' }, claims), { ...context, expiresAt: now + 10 }), ['exp'])
  check('iat 在 120 秒以后', assertionProblems(fakeJwt({ typ: 'nip-fi-agent+jwt' }, { ...claims, iat: now + 121 }), context), ['iat'])
  check('不是 JWT', assertionProblems('abc', context), ['jwt'])
}

console.log('5. 不跟随重定向')
{
  const fake = await fakeBuilderlab({ agent, owner, on: { exchange: () => [302, null, { location: 'https://elsewhere.example/' }] } })
  const login = await startLogin({ adapter: fake.url })
  await browse(login.url)
  check('exchange 回 302：当作失败', (await failure(async () => exchangeLogin({ adapter: fake.url, code: await login.code(), handoffSecret: login.handoffSecret }))).code, 'http-302')
  await fake.close()
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
