#!/usr/bin/env node
// Tests for lib/provider.mjs and lib/cli-env.mjs: buzz-wake as the buzz CLI's
// credential provider. Drives the protocol directly, then over HTTP, then with
// the real buzz CLI against a local fake relay. Builderlab is a local fake
// (tests/fixtures/fake-builderlab.mjs); nothing here reaches a real service.
//
//   node tests/provider.mjs

import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { createServer, request } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'bw-provider-'))
process.env.BUZZWAKE_HOME = join(HOME, '.buzz-wake')
mkdirSync(process.env.BUZZWAKE_HOME)
delete process.env.BUZZ_CREDENTIAL_PROVIDER

const { createProvider, serveProvider, normalizeRelay, policyRefusal, assertionRelayOf, METHODS, fetchRequiresNipFi } = await import('../lib/provider.mjs')
const { cliEnv, providerEnv, callProvider } = await import('../lib/cli-env.mjs')
const { readGrant, writeGrant, readStatus } = await import('../lib/fi-store.mjs')
const { conversationKey, engramDTag, eventId, nip44Decrypt, nip44Encrypt, pubkeyFromPrivateKey, signSchnorr, verifySchnorr } = await import('../lib/nostr-key.mjs')
const { enroll, startLogin, exchangeLogin } = await import('../lib/builderlab.mjs')
const { findBinary } = await import('../lib/install-info.mjs')
const { fakeBuilderlab, browse, fakeJwt } = await import('./fixtures/fake-builderlab.mjs')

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

const OWNER_KEY = '11'.repeat(32)
const AGENT_KEY = '22'.repeat(32)
const owner = pubkeyFromPrivateKey(OWNER_KEY)
const agent = pubkeyFromPrivateKey(AGENT_KEY)
const attestation = JSON.stringify(['auth', owner, '', signSchnorr(createHash('sha256').update(`nostr:agent-auth:${agent}:`).digest(), OWNER_KEY)])
const TOKEN = 't'.repeat(43)
const RELAY = 'wss://community.example'
const identity = { privateKey: AGENT_KEY, agent, owner, attestation, relay: RELAY }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const clock = () => Math.floor(Date.now() / 1000)

let fileCount = 0
const files = () => {
  fileCount += 1
  return { grantFile: join(HOME, `grant-${fileCount}.json`), statusFile: join(HOME, `status-${fileCount}.json`) }
}
// A real session at the fake issuer, made through its login routes.
const sessionAt = async (fake) => {
  const login = await startLogin({ adapter: fake.url })
  await browse(login.url)
  return (await exchangeLogin({ adapter: fake.url, code: await login.code(), handoffSecret: login.handoffSecret })).session
}
const grantAt = async (fake, session) => {
  const grant = await enroll({ adapter: fake.url, session, privateKey: AGENT_KEY, agent, owner, attestation })
  return { version: 1, adapter: fake.url, agent, owner, issuer: grant.issuer, token: grant.token, expires_in: grant.expiresIn, enrolled_at: clock() }
}
// A provider over the fake issuer. stored: the Keychain session (value or fn).
const make = (fake, paths, { required = false, stored = null, now, ...rest } = {}) =>
  createProvider({
    identity,
    token: TOKEN,
    adapter: fake.url,
    ...paths,
    session: async () => (typeof stored === 'function' ? stored() : stored),
    requiresNipFi: async () => (typeof required === 'function' ? required() : required),
    ...(now ? { now } : {}),
    waitRequiredMs: 3000,
    ...rest,
  })
let seq = 0
const ask = (core, method, params = [], { token = TOKEN, version = '1' } = {}) =>
  core.handle({ authorization: `Bearer ${token}`, version, body: JSON.stringify({ id: String((seq += 1)), method, params }) })
// Polls until the provider hands out an assertion (background mint finished).
const assertionSoon = async (core) => {
  for (let tries = 0; tries < 50; tries += 1) {
    const answer = await ask(core, 'federated_identity', [RELAY])
    if (answer.json.result) return answer
    await sleep(50)
  }
  return null
}

console.log('1. 信封、token、版本')
{
  const fake = await fakeBuilderlab({ agent, owner })
  const core = make(fake, files())
  check('token 不对：revoked 401', [(await ask(core, 'describe', [], { token: 'nope' })).status, (await ask(core, 'describe', [], { token: 'nope' })).json.error], [401, 'revoked'])
  const old = await ask(core, 'describe', [], { version: '2' })
  check('版本不对：unsupported_version，附上支持的版本', [old.status, old.json.error, old.json.versions], [400, 'unsupported_version', [1]])
  check('不带版本头：当作 1', (await ask(core, 'get_public_key', [], { version: undefined })).json.result, agent)
  check('不是 JSON：invalid_request', (await core.handle({ authorization: `Bearer ${TOKEN}`, version: '1', body: '{' })).json.error, 'invalid_request')
  check('不认识的方法：unknown_method', (await ask(core, 'pair', ['x'])).json.error, 'unknown_method')
  await fake.close()
}

console.log('2. describe、公钥、auth_tag')
{
  const fake = await fakeBuilderlab({ agent, owner })
  const core = make(fake, files())
  const described = JSON.parse((await ask(core, 'describe')).json.result)
  check('describe：agent、owner、本社区、方法表', described, { instance: 'buzz-wake', pubkey: agent, role: 'agent', owner_pubkey: owner, relays: ['wss://community.example/'], methods: METHODS })
  check('方法表含 NIP-44 和 engram（CLI 不会降级，缺了命令就失败）', ['nip44_encrypt', 'nip44_decrypt', 'engram_d_tag'].every((name) => METHODS.includes(name)), true)
  check('get_public_key', (await ask(core, 'get_public_key')).json.result, agent)
  check('auth_tag：owner 的授权原样', (await ask(core, 'auth_tag')).json.result, attestation)
  check('relay 规范化：http→ws、去默认端口、补 /', [normalizeRelay('https://Community.Example:443'), normalizeRelay('ws://127.0.0.1:3000'), normalizeRelay('ftp://x')], ['wss://community.example/', 'ws://127.0.0.1:3000/', null])
  check('给签发方的 relay 只留 scheme 和 host（NIP-FA 规范形式）', [assertionRelayOf('wss://community.example/'), assertionRelayOf('wss://h.example:444/path?x=1')], ['wss://community.example', 'wss://h.example:444'])
  await fake.close()
}

console.log('3. 签名策略')
{
  const fake = await fakeBuilderlab({ agent, owner })
  const core = make(fake, files())
  const sign = async (event) => ask(core, 'sign_event', [JSON.stringify({ content: '', tags: [], created_at: clock(), ...event })])
  const signed = JSON.parse((await sign({ kind: 9, content: '你好', tags: [['h', 'c1']] })).json.result)
  check('普通消息：照签，签名能验过', [signed.pubkey, signed.id === eventId(signed), verifySchnorr(signed.sig, Buffer.from(signed.id, 'hex'), agent)], [agent, true, true])
  check('带了别人的 pubkey：denied', (await sign({ kind: 9, pubkey: owner })).json.error, 'denied')
  check('NIP-98 给本社区：签', (await sign({ kind: 27235, tags: [['u', 'https://community.example/query'], ['method', 'POST']] })).status, 200)
  check('NIP-98 给别的站点：denied', (await sign({ kind: 27235, tags: [['u', 'https://evil.example/'], ['method', 'POST']] })).json.error, 'denied')
  check('NIP-98 过期：denied', (await sign({ kind: 27235, created_at: clock() - 120, tags: [['u', 'https://community.example/q'], ['method', 'POST']] })).json.error, 'denied')
  check('NIP-42 给本社区（带不带 /）：签', (await sign({ kind: 22242, tags: [['relay', 'wss://community.example'], ['challenge', 'c']] })).status, 200)
  check('NIP-42 给别的 relay：denied', (await sign({ kind: 22242, tags: [['relay', 'wss://evil.example'], ['challenge', 'c']] })).json.error, 'denied')
  const at = clock()
  check('Blossom 给本社区：签', (await sign({ kind: 24242, created_at: at, tags: [['server', 'community.example'], ['t', 'upload'], ['expiration', String(at + 60)]] })).status, 200)
  check('Blossom 有效期超过 60 秒：denied', (await sign({ kind: 24242, created_at: at, tags: [['server', 'community.example'], ['t', 'upload'], ['expiration', String(at + 600)]] })).json.error, 'denied')
  check('事件格式不对：invalid_request', (await ask(core, 'sign_event', [JSON.stringify({ kind: 1, tags: [[1]], content: '', created_at: 1 })])).json.error, 'invalid_request')
  check('策略函数：资料（kind 0）照签', policyRefusal({ kind: 0, tags: [], created_at: 1 }, { agent, relay: 'wss://community.example/', now: 1 }), null)
  await fake.close()
}

console.log('4. NIP-44 与 engram')
{
  const fake = await fakeBuilderlab({ agent, owner })
  const core = make(fake, files())
  const key = conversationKey(OWNER_KEY, agent)
  const sealed = (await ask(core, 'nip44_encrypt', [owner, '给 owner 的话'])).json.result
  check('nip44_encrypt：owner 那边解得开', nip44Decrypt(key, sealed), '给 owner 的话')
  check('nip44_decrypt：owner 加密的解得开', (await ask(core, 'nip44_decrypt', [owner, nip44Encrypt(key, '回信')])).json.result, '回信')
  check('解不开的密文：invalid_request', (await ask(core, 'nip44_decrypt', [owner, 'A'.repeat(200)])).json.error, 'invalid_request')
  check('对方公钥不对：invalid_request', (await ask(core, 'nip44_encrypt', ['zz', 'x'])).json.error, 'invalid_request')
  check('engram_d_tag：和库算的一致', (await ask(core, 'engram_d_tag', [owner, 'mem/example'])).json.result, engramDTag(key, 'mem/example'))
  check('engram_d_tag：slug 不合语法就拒（不当通用 HMAC 用）', (await ask(core, 'engram_d_tag', [owner, 'Anything'])).json.error, 'invalid_request')
  await fake.close()
}

console.log('5. 断言：不强制时决不让 CLI 等')
{
  const fake = await fakeBuilderlab({ agent, owner })
  const paths = files()
  writeGrant(await grantAt(fake, await sessionAt(fake)), paths.grantFile)
  const core = make(fake, paths)
  const first = await ask(core, 'federated_identity', [RELAY])
  check('第一次：还没有断言，立刻返回空，后台去铸', [first.status, first.json.result], [200, ''])
  const later = await assertionSoon(core)
  check('铸好之后：带上断言', later?.json.result.split('.').length, 3)
  await ask(core, 'federated_identity', [RELAY])
  check('之后用缓存，不再铸', fake.state.minted, 1)
  check('别的 relay：denied', (await ask(core, 'federated_identity', ['wss://evil.example'])).json.error, 'denied')
  await fake.close()

  // An issuer that accepts the connection and never answers.
  const hung = createServer(() => {})
  await new Promise((resolve) => hung.listen(0, '127.0.0.1', resolve))
  const slowAdapter = `http://127.0.0.1:${hung.address().port}`
  const slowPaths = files()
  writeGrant({ version: 1, adapter: slowAdapter, agent, owner, issuer: 'x', token: 'g'.repeat(43), expires_in: 691200, enrolled_at: clock() }, slowPaths.grantFile)
  const optional = createProvider({ identity, token: TOKEN, adapter: slowAdapter, ...slowPaths, session: async () => null, requiresNipFi: async () => false, waitRequiredMs: 300 })
  let started = Date.now()
  const quick = await ask(optional, 'federated_identity', [RELAY])
  check('Builderlab 卡住、不强制：马上返回空（CLI 只等 10 秒）', [quick.json.result, Date.now() - started < 500], ['', true])
  const strictPaths = files()
  writeGrant({ version: 1, adapter: slowAdapter, agent, owner, issuer: 'x', token: 'g'.repeat(43), expires_in: 691200, enrolled_at: clock() }, strictPaths.grantFile)
  const strict = createProvider({ identity, token: TOKEN, adapter: slowAdapter, ...strictPaths, session: async () => null, requiresNipFi: async () => true, waitRequiredMs: 300 })
  started = Date.now()
  const waited = await ask(strict, 'federated_identity', [RELAY])
  check(
    'Builderlab 卡住、强制：等到时限就回 unavailable，不拖过 CLI 的 10 秒',
    [waited.json.error, waited.json.message.includes('还在铸'), Date.now() - started < 1500],
    ['unavailable', true, true],
  )
  hung.closeAllConnections()
  hung.close()
}

console.log('6. 断言：失败、续办与等待')
{
  // Nothing to mint with.
  {
    const fake = await fakeBuilderlab({ agent, owner })
    const paths = files()
    const core = make(fake, paths)
    check('不强制、没授权没会话：空字符串，不影响使用', (await ask(core, 'federated_identity', [RELAY])).json.result, '')
    await sleep(100)
    check('记下需要登录', readStatus(paths.statusFile).needs_login, true)
    const strict = make(fake, files(), { required: true })
    const refused = await ask(strict, 'federated_identity', [RELAY])
    check('强制、没授权没会话：unavailable，提示 fi login', [refused.status, refused.json.error, refused.json.message.includes('buzzwake fi login')], [503, 'unavailable', true])
    await fake.close()
  }
  // Grant about to lapse, a session in the Keychain: renewed, then minted.
  {
    const fake = await fakeBuilderlab({ agent, owner })
    const paths = files()
    const old = { version: 1, adapter: fake.url, agent, owner, issuer: 'x', token: 'old-grant-token-0123456789', expires_in: 691200, enrolled_at: clock() - 7 * 86400, session_expires_at: clock() + 20 * 86400 }
    writeGrant(old, paths.grantFile)
    const session = await sessionAt(fake)
    const core = make(fake, paths, { required: true, stored: session })
    const minted = await ask(core, 'federated_identity', [RELAY])
    const renewed = readGrant(paths.grantFile)
    check('授权只剩 1 天：先用 Keychain 的会话续办，再铸', [minted.status, fake.state.enrolled, fake.state.minted], [200, 1, 1])
    check('新授权写回文件，保留会话到期时间，权限 600', [renewed.token !== old.token, renewed.session_expires_at, (statSync(paths.grantFile).mode & 0o777).toString(8)], [true, old.session_expires_at, '600'])
    check('状态文件权限 600', (statSync(paths.statusFile).mode & 0o777).toString(8), '600')
    check('请求逐项合规', fake.problems, [])
    await fake.close()
  }
  // fi login lands while a renewal's request is out: the login's enrollment is
  // the newer one and voids the renewal's grant, so the renewal must not write.
  {
    const paths = files()
    const login = { version: 1, agent, owner, token: 'login-grant-token-0123456789', expires_in: 691200, enrolled_at: clock() + 1 }
    let fake = null
    fake = await fakeBuilderlab({
      agent,
      owner,
      on: {
        grant: () => {
          writeGrant({ ...login, adapter: fake.url, issuer: fake.url }, paths.grantFile)
          fake.state.grants = [login.token]
          fake.state.enrolled += 1
          return [200, { access_token: 'renewal-grant-token-0123456789', issued_token_type: 'urn:nostr:params:oauth:token-type:nip-fi-agent-grant', token_type: 'N_A', expires_in: 691200, nostr_owner_pubkey: owner, nip_fi_issuer: fake.url }]
        },
      },
    })
    writeGrant({ version: 1, adapter: fake.url, agent, owner, issuer: 'x', token: 'old-grant-token-0123456789', expires_in: 691200, enrolled_at: clock() - 7 * 86400 }, paths.grantFile)
    const core = make(fake, paths, { required: true, stored: await sessionAt(fake) })
    const minted = await ask(core, 'federated_identity', [RELAY])
    check('续办途中有人重新登录：文件里留的是登录办的授权', [readGrant(paths.grantFile).token, readGrant(paths.grantFile).enrolled_at], [login.token, login.enrolled_at])
    check('照样用登录办的授权铸出断言', [minted.status, fake.state.minted], [200, 1])
    await fake.close()
  }
  // Voided elsewhere: renew once on invalid_grant; voided again at once: no churn.
  {
    const fake = await fakeBuilderlab({ agent, owner })
    const paths = files()
    const session = await sessionAt(fake)
    writeGrant(await grantAt(fake, session), paths.grantFile)
    await enroll({ adapter: fake.url, session, privateKey: AGENT_KEY, agent, owner, attestation })
    const core = make(fake, paths, { required: true, stored: session })
    check('授权被别处作废（invalid_grant）：续办后再铸成功', [(await ask(core, 'federated_identity', [RELAY])).status, fake.state.enrolled], [200, 3])
    await fake.close()
  }
  // Voided right after a renewal (Desktop enrolling the same key, say): no churn.
  {
    let asked = 0
    const kicking = await fakeBuilderlab({
      agent,
      owner,
      on: {
        assertion: () => {
          asked += 1
          return [401, { error: 'invalid_grant' }]
        },
      },
    })
    const paths = files()
    writeGrant({ version: 1, adapter: kicking.url, agent, owner, issuer: 'x', token: 'old-grant-token-0123456789', expires_in: 691200, enrolled_at: clock() - 7 * 86400 }, paths.grantFile)
    let at = clock()
    const kicked = make(kicking, paths, { required: true, stored: await sessionAt(kicking), now: () => at })
    await ask(kicked, 'federated_identity', [RELAY])
    check('快到期刚续办、铸时又被作废：不续第二次（防和 Desktop 互踢）', [kicking.state.enrolled, asked], [1, 1])
    at += 31
    await ask(kicked, 'federated_identity', [RELAY])
    check('被作废后 31 秒仍不请求（不是普通失败的 30 秒）', [kicking.state.enrolled, asked], [1, 1])
    at += 570
    await ask(kicked, 'federated_identity', [RELAY])
    check('满 10 分钟再试，可以再续一次', [kicking.state.enrolled, asked], [2, 3])
    await kicking.close()
  }
  // The hourly check and a request deciding to renew at the same moment.
  {
    let doubled = 0
    let refused = 0
    for (let round = 0; round < 5; round += 1) {
      const fake = await fakeBuilderlab({ agent, owner })
      const paths = files()
      writeGrant({ version: 1, adapter: fake.url, agent, owner, issuer: 'x', token: 'old-grant-token-0123456789', expires_in: 691200, enrolled_at: clock() - 7 * 86400 }, paths.grantFile)
      const core = make(fake, paths, { required: true, stored: await sessionAt(fake) })
      const [, answer] = await Promise.all([core.maintain(), ask(core, 'federated_identity', [RELAY])])
      if (fake.state.enrolled !== 1) doubled += 1
      if (answer.status !== 200) refused += 1
      await fake.close()
    }
    check('每小时检查和请求同时要续办：只办一次，请求照样成功（5 轮）', [doubled, refused], [0, 0])
  }
  // The hourly NIP-11 reread answers from the old reading meanwhile; a failed read keeps it.
  {
    const fake = await fakeBuilderlab({ agent, owner, assertionSeconds: 90 })
    const paths = files()
    writeGrant(await grantAt(fake, await sessionAt(fake)), paths.grantFile)
    let at = clock()
    let reading = async () => true
    const core = make(fake, paths, { required: () => reading(), now: () => at, waitInfoMs: 500 })
    const parts = (answer) => (answer.json.result || '').split('.').length
    check('强制：第一次请求等着铸，拿到断言', parts(await ask(core, 'federated_identity', [RELAY])), 3)
    at += 31 // the 90 s assertion has under a minute left now: not handed out again
    reading = () => sleep(1000).then(() => true)
    const rereading = core.maintain()
    const started = Date.now()
    const during = await ask(core, 'federated_identity', [RELAY])
    check('每小时重读 NIP-11 期间：不白等，仍按强制等着铸', [parts(during), Date.now() - started < 450], [3, true])
    await rereading
    reading = async () => null
    await core.maintain()
    const after = await ask(core, 'federated_identity', [RELAY])
    check('NIP-11 这次没读到：仍按上次读到的强制处理，状态文件也不改', [parts(after), readStatus(paths.statusFile).requires_nip_fi], [3, true])
    await fake.close()
  }
  // The stored session is gone at the issuer: needs login, and waits before retrying.
  {
    const fake = await fakeBuilderlab({ agent, owner })
    const paths = files()
    writeGrant({ version: 1, adapter: fake.url, agent, owner, issuer: 'x', token: 'old-grant-token-0123456789', expires_in: 691200, enrolled_at: clock() - 8 * 86400 }, paths.grantFile)
    let reads = 0
    const stored = () => {
      reads += 1
      return 'expired-session-0123456789'
    }
    const core = make(fake, paths, { required: true, stored })
    const refused = await ask(core, 'federated_identity', [RELAY])
    check('会话在 Builderlab 已失效：unavailable，记下需要登录', [refused.json.error, readStatus(paths.statusFile).needs_login], ['unavailable', true])
    await ask(core, 'federated_identity', [RELAY])
    check('失败后 30 秒内不再打扰 Builderlab', reads, 1)
    // buzzwake fi login writes a new grant: the wait ends at once.
    writeGrant(await grantAt(fake, await sessionAt(fake)), paths.grantFile)
    check('fi login 换了新授权：立刻重试，不等', (await ask(core, 'federated_identity', [RELAY])).status, 200)
    await fake.close()
  }
  // A wait set while optional shrinks once the relay is seen to enforce.
  {
    const fake = await fakeBuilderlab({ agent, owner })
    let at = clock()
    let enforced = false
    let reads = 0
    const stored = () => {
      reads += 1
      return null
    }
    const core = make(fake, files(), { required: () => enforced, now: () => at, stored })
    await ask(core, 'federated_identity', [RELAY])
    await sleep(50)
    enforced = true
    at += 301 // past the NIP-11 cache (300 s), inside the optional wait (600 s)
    await ask(core, 'federated_identity', [RELAY]) // answers from the old reading, rereads NIP-11
    check('不强制时失败：10 分钟内不重试', reads, 1)
    const retried = await ask(core, 'federated_identity', [RELAY])
    check('看到社区开始强制：等待按 30 秒重算，立刻重试', [reads, retried.json.error], [2, 'unavailable'])
    await fake.close()
  }
  // The issuer refuses (403): stop for an hour.
  {
    let denials = 0
    const denying = await fakeBuilderlab({
      agent,
      owner,
      on: {
        assertion: () => {
          denials += 1
          return [403, { error: 'authorization_denied' }]
        },
      },
    })
    const paths = files()
    writeGrant(await grantAt(denying, await sessionAt(denying)), paths.grantFile)
    let at = clock()
    const denied = make(denying, paths, { required: true, now: () => at })
    await ask(denied, 'federated_identity', [RELAY])
    at += 1800
    await ask(denied, 'federated_identity', [RELAY])
    check('签发方拒绝（403）：半小时后仍不请求', denials, 1)
    at += 1801
    await ask(denied, 'federated_identity', [RELAY])
    check('满一小时再试', denials, 2)
    await denying.close()
  }
  // Hourly maintenance.
  {
    const fake = await fakeBuilderlab({ agent, owner })
    const paths = files()
    const old = { version: 1, adapter: fake.url, agent, owner, issuer: 'x', token: 'old-grant-token-0123456789', expires_in: 691200, enrolled_at: clock() - 7 * 86400 }
    writeGrant(old, paths.grantFile)
    const session = await sessionAt(fake)
    await make(fake, paths, { stored: session }).maintain()
    check('每小时检查：授权快到期就提前续办', [fake.state.enrolled, readGrant(paths.grantFile).token !== old.token], [1, true])
    const lifeless = files()
    writeGrant({ ...old, expires_in: null }, lifeless.grantFile)
    await make(fake, lifeless, { stored: session }).maintain()
    check('没给寿命的授权：当作可用，不每小时重办', fake.state.enrolled, 1)
    await fake.close()
  }
}

console.log('7. env 变了，provider 跟着换身份')
{
  const fake = await fakeBuilderlab({ agent, owner })
  let current = identity
  const core = createProvider({ identity: () => current, token: TOKEN, adapter: fake.url, ...files(), session: async () => null, requiresNipFi: async () => false })
  check('原来的 relay', JSON.parse((await ask(core, 'describe')).json.result).relays, ['wss://community.example/'])
  current = { ...identity, relay: 'wss://moved.example' }
  check('改了 BUZZ_RELAY_URL：describe 跟着变', JSON.parse((await ask(core, 'describe')).json.result).relays, ['wss://moved.example/'])
  current = { problem: 'env 里没有可用的私钥' }
  check('env 坏了：说清楚，而不是拿旧身份签', [(await ask(core, 'get_public_key')).json.error, (await ask(core, 'get_public_key')).json.message.includes('没有可用的私钥')], ['unavailable', true])
  await fake.close()

  // A mint still in flight when the relay changes must not answer for the new one.
  let base
  const slow = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () =>
      setTimeout(() => {
        const { nostr_pubkey: pubkey, relay_url: relayUrl } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const issuedAt = clock()
        const claims = { iss: base, aud: relayUrl.replace(/^ws(s?):/, 'http$1:'), sub: pubkey, nostr_pubkey: pubkey, nostr_owner_pubkey: owner, iat: issuedAt, exp: issuedAt + 3600 }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ assertion: fakeJwt({ alg: 'ES256', typ: 'nip-fi-agent+jwt', kid: 'k1' }, claims), nostr_pubkey: pubkey, expires_at: issuedAt + 3600 }))
      }, 300),
    )
  })
  await new Promise((resolve) => slow.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${slow.address().port}`
  const slowPaths = files()
  writeGrant({ version: 1, adapter: base, agent, owner, issuer: base, token: 'g'.repeat(43), expires_in: 691200, enrolled_at: clock() }, slowPaths.grantFile)
  let switching = identity
  const switched = createProvider({ identity: () => switching, token: TOKEN, adapter: base, ...slowPaths, session: async () => null, requiresNipFi: async () => true })
  const audience = (answer) => (answer.json.result ? JSON.parse(Buffer.from(answer.json.result.split('.')[1], 'base64url')).aud : answer.json.error)
  const before = ask(switched, 'federated_identity', [RELAY])
  await sleep(50)
  switching = { ...identity, relay: 'wss://moved.example' }
  check('铸断言途中改了社区：新社区拿到自己的断言，不是旧社区的', audience(await ask(switched, 'federated_identity', ['wss://moved.example'])), 'https://moved.example')
  check('改之前的请求照样拿到旧社区的', audience(await before), 'https://community.example')
  check('之后缓存里给的也是新社区的', audience(await ask(switched, 'federated_identity', ['wss://moved.example'])), 'https://moved.example')
  slow.close()
}

console.log('8. 走 HTTP，调用方怎么切换')
{
  const fake = await fakeBuilderlab({ agent, owner })
  const served = await serveProvider(make(fake, files()))
  const envFile = join(HOME, 'provider.env')
  const write = (pid, port) =>
    writeFileSync(envFile, `BUZZ_CREDENTIAL_PROVIDER='${JSON.stringify({ url: served.url, token: TOKEN })}'\nBUZZWAKE_PROVIDER_PID='${pid}'\nBUZZWAKE_PROVIDER_PORT='${port}'\n`)
  writeFileSync(join(process.env.BUZZWAKE_HOME, 'env'), `export BUZZ_PRIVATE_KEY='${AGENT_KEY}'\nexport BUZZ_RELAY_URL='https://community.example'\n`)
  write(process.pid, served.port)
  check('provider 在跑：callProvider 拿到公钥', await callProvider('get_public_key', [], envFile), { result: agent })
  const viaProvider = cliEnv(envFile)
  check('provider 在跑：调 CLI 不带私钥，带 BUZZ_CREDENTIAL_PROVIDER', ['BUZZ_PRIVATE_KEY' in viaProvider, JSON.parse(viaProvider.BUZZ_CREDENTIAL_PROVIDER).url], [false, served.url])
  write(999999, served.port)
  const fallback = cliEnv(envFile)
  check('provider 进程不在：退回私钥直签', [providerEnv(envFile), fallback.BUZZ_PRIVATE_KEY === AGENT_KEY, 'BUZZ_CREDENTIAL_PROVIDER' in fallback], [null, true, false])
  write(process.pid, 1)
  check('pid 被别的进程占了、端口没人听：也退回私钥', providerEnv(envFile), null)
  check('provider 不在：callProvider 报 not-running', (await callProvider('describe', [], envFile)).error, 'not-running')
  check('只认 POST /v1', (await fetch(served.url.replace('/v1', '/other'), { method: 'POST', body: '{}' })).status, 404)
  // Two writes 50 ms apart reach the server as two reads, cut inside 你.
  const event = JSON.stringify({ kind: 1, content: '你好世界', tags: [], created_at: clock() })
  const body = Buffer.from(JSON.stringify({ id: 'split', method: 'sign_event', params: [event] }))
  const cut = body.indexOf(Buffer.from('你')) + 1
  const split = await new Promise((resolve, reject) => {
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Buzz-Credential-Provider': '1', 'Content-Type': 'application/json', 'Content-Length': body.length }
    const outgoing = request({ host: '127.0.0.1', port: served.port, method: 'POST', path: '/v1', headers }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
    })
    outgoing.on('error', reject)
    outgoing.write(body.subarray(0, cut))
    setTimeout(() => outgoing.end(body.subarray(cut)), 50)
  })
  check('请求体在多字节字符中间被切开：签名的内容一字不差', JSON.parse(split.result || '{}').content, '你好世界')
  served.close()
  await fake.close()
}

console.log('9. 真 buzz CLI 对接 provider，访问本机假 relay')
const buzz = findBinary('buzz')
if (!buzz) {
  console.log('  - 跳过：本机没有 buzz CLI')
} else {
  const seen = []
  let stored = []
  const relayServer = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || null, fi: req.headers['nostr-federated-identity'] || null, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.method === 'GET') return res.end(JSON.stringify({ name: 'fake', requires_nip_fi: true }))
      if (req.url === '/events') {
        stored.push(JSON.parse(body))
        return res.end(JSON.stringify({ accepted: true, id: JSON.parse(body).id, message: '' }))
      }
      // A query for memory gets what was stored; anything else, nothing.
      res.end(body.includes('30174') ? JSON.stringify(stored) : '[]')
    })
  })
  await new Promise((resolve) => relayServer.listen(0, '127.0.0.1', resolve))
  const relayHttp = `http://127.0.0.1:${relayServer.address().port}`
  const fake = await fakeBuilderlab({ agent, owner })
  const paths = files()
  const session = await sessionAt(fake)
  writeGrant(await grantAt(fake, session), paths.grantFile)
  const core = createProvider({
    identity: { ...identity, relay: relayHttp },
    token: TOKEN,
    adapter: fake.url,
    ...paths,
    session: async () => session,
    requiresNipFi: fetchRequiresNipFi,
  })
  const methods = new Set()
  const served = await serveProvider({
    handle: (request) => {
      methods.add(JSON.parse(request.body).method)
      return core.handle(request)
    },
  })
  const run = (args, env) =>
    new Promise((resolve) =>
      execFile(buzz, args, { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME, BUZZ_RELAY_URL: relayHttp, ...env }, encoding: 'utf8', timeout: 30_000 }, (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stdout: stdout.trim(), stderr: String(stderr).trim().slice(0, 300) }),
      ),
    )
  const runInput = (args, env, input) =>
    new Promise((resolve) => {
      const child = spawn(buzz, args, { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME, BUZZ_RELAY_URL: relayHttp, ...env } })
      const out = []
      const err = []
      child.stdout.on('data', (chunk) => out.push(chunk))
      child.stderr.on('data', (chunk) => err.push(chunk))
      const timer = setTimeout(() => child.kill(), 30_000)
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ code, stdout: Buffer.concat(out).toString('utf8').trim(), stderr: Buffer.concat(err).toString('utf8').trim().slice(0, 300) })
      })
      child.stdin.end(input)
    })
  const viaProvider = { BUZZ_CREDENTIAL_PROVIDER: JSON.stringify({ url: served.url, token: TOKEN }) }
  const result = await run(['--format', 'compact', 'users', 'get'], viaProvider)
  check('CLI 不带私钥、经 provider 跑通 users get', [result.code, result.stdout], [0, '[]'])
  if (result.code !== 0) console.log(`      stderr: ${result.stderr}`)
  const query = seen.find((request) => request.method === 'POST' && request.url === '/query')
  let proof = null
  try {
    proof = JSON.parse(Buffer.from(query.auth.slice('Nostr '.length), 'base64'))
  } catch {}
  check('请求带 NIP-98，由 agent 签、签名能验过', [proof?.kind, proof?.pubkey, proof ? verifySchnorr(proof.sig, Buffer.from(proof.id, 'hex'), proof.pubkey) : false], [27235, agent, true])
  const claims = query?.fi ? JSON.parse(Buffer.from(query.fi.replace('Bearer ', '').split('.')[1], 'base64url')) : null
  check('请求带 Nostr-Federated-Identity 断言，是这个 agent 的', [claims?.nostr_pubkey, claims?.nostr_owner_pubkey], [agent, owner])

  // Memory written with the key, then read back through the provider.
  const wrote = await run(['mem', 'set', 'mem/probe', '经 provider 读回来的记忆'], { BUZZ_PRIVATE_KEY: AGENT_KEY, BUZZ_AUTH_TAG: attestation })
  const memory = stored.find((event) => event.kind === 30174)
  const key = conversationKey(AGENT_KEY, owner)
  check('真 CLI 用私钥写的记忆：d tag 和我们算的一致', [wrote.code, memory?.tags.find((tag) => tag[0] === 'd')?.[1]], [0, engramDTag(key, 'mem/probe')])
  check('真 CLI 加密的内容：我们解得开', memory ? JSON.parse(nip44Decrypt(key, memory.content)).value : null, '经 provider 读回来的记忆')
  methods.clear()
  const read = await run(['mem', 'get', 'mem/probe'], viaProvider)
  check('真 CLI 不带私钥、经 provider 读回记忆', [read.code, read.stdout], [0, '经 provider 读回来的记忆'])
  check('读记忆时 CLI 确实调了 engram_d_tag 和 nip44_decrypt', ['engram_d_tag', 'nip44_decrypt'].map((name) => methods.has(name)), [true, true])
  if (read.code !== 0) console.log(`      stderr: ${read.stderr}`)
  // Long Chinese content crosses several reads; it must be signed exactly as sent.
  const longText = '中文内容'.repeat(5000)
  const published = await runInput(['raw', 'publish', '--kind', '1', '--content', '-'], viaProvider, longText)
  const longEvent = stored.find((event) => event.kind === 1)
  check(
    '真 CLI 经 provider 发 60 KB 中文：内容一字不差，id 和签名都对',
    [published.code, longEvent?.content === longText, longEvent ? eventId(longEvent) === longEvent.id && verifySchnorr(longEvent.sig, Buffer.from(longEvent.id, 'hex'), agent) : false],
    [0, true, true],
  )
  if (published.code !== 0) console.log(`      stderr: ${published.stderr}`)
  check('假 Builderlab 没挑出毛病', fake.problems, [])
  served.close()
  relayServer.close()
  await fake.close()
}

console.log('10. 订阅用的断言接口（同进程）')
{
  const fake = await fakeBuilderlab({ agent, owner })
  const paths = files()
  writeGrant(await grantAt(fake, await sessionAt(fake)), paths.grantFile)
  let enforce = false
  const { assertions } = make(fake, paths, { required: () => enforce })
  check('required()：NIP-11 读到的 requires_nip_fi', await assertions.required(), false)
  check('current()：手里没有就回 null，后台去铸', assertions.current(), null)
  let inHand = null
  for (let tries = 0; tries < 50 && !inHand; tries += 1) {
    inHand = assertions.current()
    if (!inHand) await sleep(50)
  }
  check('current()：铸好后给出断言和它的签发、到期时间', [inHand?.assertion.split('.').length, inHand ? inHand.expiresAt - inHand.issuedAt : null], [3, 3600])
  const reused = await assertions.assertionFor({ minRemaining: (lifetime) => Math.min(1800, lifetime / 2) })
  check('assertionFor：手里那份剩得够，直接用，不再铸', [reused?.assertion === inHand?.assertion, fake.state.minted], [true, 1])
  const tooLong = await assertions.assertionFor({ minRemaining: () => 7200, waitMs: 2000 })
  check('assertionFor：要的比一份的寿命还长，铸了也不够，回 null', [tooLong, fake.state.minted], [null, 2])
  inHand = assertions.current()
  assertions.invalidate('a.b.c')
  check('invalidate 别的断言：手里这份不动', assertions.current()?.assertion, inHand?.assertion)
  assertions.invalidate(inHand.assertion)
  check('invalidate 被拒的那份：作废，current() 回 null', assertions.current(), null)
  for (let tries = 0; tries < 50 && fake.state.minted < 3; tries += 1) await sleep(50)
  check('作废之后重铸一份（CLI 的下一次请求也拿新的）', fake.state.minted, 3)
  enforce = true
  check('NIP-11 改了、缓存没过期：required() 还是旧值', await assertions.required(), false)
  check('refreshInfo()：relay 与缓存矛盾时立刻重读', await assertions.refreshInfo(), true)
  check('重读的结果写进 fi-status.json', readStatus(paths.statusFile).requires_nip_fi, true)
  check('之后 required() 也是新值', await assertions.required(), true)
  await fake.close()

  // The issuer refuses: assertionFor gives up at once instead of waiting.
  const refusing = await fakeBuilderlab({ agent, owner, on: { assertion: () => [403, { error: 'authorization_denied' }] } })
  const refusedPaths = files()
  writeGrant(await grantAt(refusing, await sessionAt(refusing)), refusedPaths.grantFile)
  const refused = make(refusing, refusedPaths, { required: true }).assertions
  check('签发方拒绝：assertionFor 回 null', await refused.assertionFor({ waitMs: 2000 }), null)
  const started = Date.now()
  check('拒绝之后的冷却期内：不再去铸，立刻回 null', [await refused.assertionFor({ waitMs: 2000 }), Date.now() - started < 200], [null, true])
  await refusing.close()

  const broken = createProvider({ identity: { problem: '没有私钥' }, token: TOKEN, adapter: 'http://127.0.0.1:9', ...files(), session: async () => null, requiresNipFi: async () => true })
  check(
    '身份有问题：required / current / assertionFor 都回 null',
    [await broken.assertions.required(), broken.assertions.current(), await broken.assertions.assertionFor({ waitMs: 100 })],
    [null, null, null],
  )
}

rmSync(HOME, { recursive: true, force: true })
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
