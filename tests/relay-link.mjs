#!/usr/bin/env node
// Tests for lib/relay-link.mjs — one relay connection — against the local fake
// relay (tests/fixtures/fake-relay.mjs).
//
//   node tests/relay-link.mjs

import { createHash } from 'node:crypto'
import { pubkeyFromPrivateKey, signEvent, signSchnorr } from '../lib/nostr-key.mjs'
import { openLink, USER_AGENT } from '../lib/relay-link.mjs'
import { fakeRelay } from './fixtures/fake-relay.mjs'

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
const group = async (name, body) => {
  console.log(name)
  try {
    await body()
  } catch (error) {
    failed += 1
    console.log(`  ✗ 用例抛错：${error?.stack || error}`)
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (predicate, ms = 3000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(10)
  }
  return predicate()
}

const OWNER_KEY = '11'.repeat(32)
const AGENT_KEY = '22'.repeat(32)
const OTHER_KEY = '55'.repeat(32)
const AGENT = pubkeyFromPrivateKey(AGENT_KEY)
const OWNER = pubkeyFromPrivateKey(OWNER_KEY)
const AUTH_TAG = ['auth', OWNER, '', signSchnorr(createHash('sha256').update(`nostr:agent-auth:${AGENT}:`).digest(), OWNER_KEY)]
const CH = '11111111-2222-4333-8444-555555555555'

const connect = (relay, extra = {}) => {
  const seen = { events: [], closed: [], notices: [], end: null, heartbeats: 0 }
  const link = openLink({
    url: relay.url,
    relayTag: relay.url,
    privateKey: AGENT_KEY,
    authTag: AUTH_TAG,
    onEvent: (subId, event) => seen.events.push([subId, event.id]),
    onClosed: (subId, message) => seen.closed.push([subId, message]),
    onNotice: (text) => seen.notices.push(text),
    onHeartbeat: () => (seen.heartbeats += 1),
    onEnd: (info) => (seen.end = info),
    ...extra,
  })
  return { link, seen }
}

await group('1. 认证、订阅、收事件', async () => {
  const relay = await fakeRelay()
  const { link, seen } = connect(relay, { headers: { 'Nostr-Federated-Identity': 'Bearer abc' } })
  await link.ready
  const conn = relay.live()[0]
  check('认证通过，relay 记下的是 agent', conn.authed, AGENT)
  check('AUTH 带 relay、challenge 和原样的授权标签', [conn.auth.tags[0][0], conn.auth.tags[1][1] === conn.challenge, JSON.stringify(conn.auth.tags[2]) === JSON.stringify(AUTH_TAG)], ['relay', true, true])
  check('升级请求带 User-Agent 和断言头，不带 Accept: nostr+json', [relay.state.upgrades[0].headers['user-agent'], relay.state.upgrades[0].headers['nostr-federated-identity'], relay.state.upgrades[0].headers.accept === 'application/nostr+json'], [USER_AGENT, 'Bearer abc', false])
  const live = await link.request('live-1', [{ '#h': [CH], kinds: [9], limit: 0 }])
  check('limit 0 的实时订阅立即 EOSE', live.status, 'eose')
  const message = signEvent({ kind: 9, content: 'hi', tags: [['h', CH]] }, OTHER_KEY)
  relay.publish(message)
  await until(() => seen.events.length === 1)
  check('实时推送到达', seen.events, [['live-1', message.id]])
  const page = await link.request('fill-1', [{ '#h': [CH], kinds: [9], since: 0, limit: 500 }])
  check('回补读到历史并 EOSE', [page.status, seen.events.at(-1)], ['eose', ['fill-1', message.id]])
  link.shutdown()
  await relay.close()
})

await group('2. 认证失败、超时', async () => {
  const relay = await fakeRelay({ authRefusal: 'restricted: not a relay member' })
  const { link, seen } = connect(relay)
  const outcome = await link.ready.then(() => 'ready', (error) => error.message)
  check('OK false：ready 失败，理由带出来', outcome, 'restricted: not a relay member')
  check('onEnd 报 authRejected、没认证上', [seen.end?.authRejected, seen.end?.authed, seen.end?.opened], ['restricted: not a relay member', false, true])
  await relay.close()

  const silent = await fakeRelay()
  silent.state.answerAuth = false
  const quiet = connect(silent, { authTimeoutMs: 200 })
  const started = Date.now()
  const timedOut = await quiet.link.ready.then(() => 'ready', (error) => error.message)
  check('5 秒（这里 0.2 秒）内没有 OK：放弃这个连接', [timedOut, Date.now() - started < 1500], ['auth timeout', true])
  await silent.close()

  const refusing = await fakeRelay()
  refusing.state.rejectUpgrade = 401
  const rejected = connect(refusing)
  await rejected.link.ready.catch(() => {})
  check('握手被拒：只看得到 1006，没打开过', [rejected.seen.end?.code, rejected.seen.end?.opened], [1006, false])
  await refusing.close()
})

await group('3. 心跳：CLOSE 回声；收不到就判死；事件循环被堵时不误判', async () => {
  const relay = await fakeRelay()
  const { link, seen } = connect(relay, { heartbeatMs: 150, heartbeatTimeoutMs: 100 })
  await link.ready
  await until(() => seen.heartbeats >= 2)
  check('回声按时到，连接活着', [seen.heartbeats >= 2, link.ended], [true, false])
  relay.state.echoHeartbeat = false
  await until(() => link.ended, 2000)
  check('回声不来：判死，原因是心跳', [link.ended, seen.end?.heartbeat, seen.end?.code], [true, true, 4000])
  await relay.close()

  const busy = await fakeRelay()
  const blocked = connect(busy, { heartbeatMs: 1000, heartbeatTimeoutMs: 100 })
  await blocked.link.ready
  await until(() => busy.live()[0]?.frames.some((frame) => frame[0] === 'CLOSE' && frame[1] === 'hb-1'), 3000)
  const stop = Date.now() + 400
  while (Date.now() < stop) {
    // the echo arrives while the loop is busy
  }
  await sleep(300)
  check('堵住 0.4 秒、回声已到：不判死', [blocked.link.ended, blocked.seen.heartbeats >= 1], [false, true])
  blocked.link.shutdown()
  await busy.close()
})

await group('4. 发布：等 OK；不回 OK 或回 false 都算失败', async () => {
  const relay = await fakeRelay()
  const { link } = connect(relay, { okTimeoutMs: 200 })
  await link.ready
  const typing = signEvent({ kind: 20002, content: '', tags: [['h', CH]] }, AGENT_KEY)
  check('relay 回 OK true', await link.publish(typing), { ok: true, message: '' })
  relay.state.acceptEvents = false
  check('relay 回 OK false', (await link.publish(signEvent({ kind: 20002, content: '', tags: [['h', CH]] }, AGENT_KEY))).ok, false)
  relay.state.answerEvents = false
  const started = Date.now()
  const silent = await link.publish(signEvent({ kind: 20002, content: '', tags: [['h', CH]] }, AGENT_KEY))
  check('不回 OK：超时后算失败', [silent, Date.now() - started >= 180], [{ ok: false, message: 'no OK' }, true])
  link.shutdown()
  check('连接关了再发：直接失败', (await link.publish(typing)).ok, false)
  await relay.close()
})

await group('5. 关闭码和 NIP-FI 的终止拒绝', async () => {
  const relay = await fakeRelay()
  const { link, seen } = connect(relay)
  await link.ready
  const conn = relay.live()[0]
  relay.closeConn(conn, 1012, 'relay restarting')
  await until(() => seen.end !== null)
  check('1012 带理由', [seen.end.code, seen.end.reason, seen.end.authed], [1012, 'relay restarting', true])

  const second = connect(relay)
  await second.link.ready
  const conn2 = relay.live()[0]
  relay.notice(conn2, 'restricted: authorization denied')
  relay.closeConn(conn2, 1008, 'authorization denied')
  await until(() => second.seen.end !== null)
  check('1008 authorization denied，之前有终止 NOTICE', [second.seen.end.code, second.seen.end.reason, second.seen.end.denialNotice], [1008, 'authorization denied', true])
  check('持续时长记下来了', second.seen.end.durationMs >= 0, true)

  const deadlineRelay = await fakeRelay({ requiresNipFi: true, checkAssertion: () => ({ ok: true, deadlineMs: Date.now() + 300 }) })
  const timed = connect(deadlineRelay, { headers: { 'Nostr-Federated-Identity': 'Bearer jwt' } })
  await timed.link.ready
  await until(() => timed.seen.end !== null, 2000)
  check('强制下到截止时间：NOTICE + 1008', [timed.seen.end?.code, timed.seen.end?.denialNotice], [1008, true])
  const bare = connect(deadlineRelay)
  await bare.link.ready.catch(() => {})
  check('强制下不带断言：升级被拒', [bare.seen.end?.opened, deadlineRelay.state.upgrades.at(-1).refused], [false, 401])
  await deadlineRelay.close()
  await relay.close()
})

await group('6. REQ 节流、订阅被关、请求超时', async () => {
  const relay = await fakeRelay()
  const { link, seen } = connect(relay, { reqSpacingMs: 50 })
  await link.ready
  await Promise.all(Array.from({ length: 6 }, (_, n) => link.request(`live-${n}`, [{ '#h': [CH], kinds: [9], limit: 0 }])))
  const conn = relay.live()[0]
  const gaps = conn.reqs.slice(1).map((req, n) => req.at - conn.reqs[n].at)
  check('6 条 REQ 间隔都不小于约 50 毫秒', gaps.every((gap) => gap >= 40), true)
  relay.closeSub(conn, 'live-2', 'restricted: channel access revoked')
  await until(() => seen.closed.length === 1)
  check('relay 关掉订阅：理由交给上层', seen.closed, [['live-2', 'restricted: channel access revoked']])
  relay.state.dropHistory = true
  const stuck = await link.request('fill-x', [{ '#h': [CH], kinds: [9], since: 0, limit: 500 }], { timeoutMs: 150 })
  await until(() => conn.frames.some((frame) => frame[0] === 'CLOSE' && frame[1] === 'fill-x'))
  check('既没 EOSE 也没 CLOSED：超时并发 CLOSE', [stuck.status, conn.frames.some((frame) => frame[0] === 'CLOSE' && frame[1] === 'fill-x')], ['timeout', true])
  link.shutdown()
  const gone = await link.request('late', [{ kinds: [9], limit: 0 }])
  check('连接关了再订：gone', gone.status, 'gone')
  await relay.close()
})

await group('7. 排队中的 REQ：超时从发出算起；关掉或超时的不会再发出去；优先的插到队首', async () => {
  const relay = await fakeRelay()
  const { link } = connect(relay, { reqSpacingMs: 200 })
  await link.ready
  const conn = relay.live()[0]
  // Five queued at 200 ms each: the last goes out ~800 ms in, past a 300 ms
  // timeout counted from the queue — which must not count.
  const results = await Promise.all(Array.from({ length: 5 }, (_, n) => link.request(`q-${n}`, [{ '#h': [CH], kinds: [9], limit: 0 }], { timeoutMs: 300 })))
  check('排在后面的也等到 EOSE（不在队里就超时）', results.map((result) => result.status), ['eose', 'eose', 'eose', 'eose', 'eose'])
  check('没有多余的 CLOSE', conn.frames.filter((frame) => frame[0] === 'CLOSE' && String(frame[1]).startsWith('q-')).length, 0)
  const first = link.request('a', [{ kinds: [9], limit: 0 }])
  const second = link.request('b', [{ kinds: [9], limit: 0 }])
  link.close('b')
  const profile = link.request('k0-1', [{ kinds: [0], authors: [AGENT], limit: 3 }], { priority: true })
  check('关掉还没发出的：立刻 gone', (await second).status, 'gone')
  await Promise.all([first, profile])
  await sleep(500)
  const order = conn.frames.filter((frame) => ['a', 'b', 'k0-1'].includes(frame[1])).map((frame) => `${frame[0]}:${frame[1]}`)
  // a is still queued behind the spacing when k0 arrives: k0 goes first.
  check('b 从没发出去（也不用 CLOSE）；k0 插到队首，先于还在排队的 a', order, ['REQ:k0-1', 'REQ:a'])
  link.shutdown()
  await relay.close()
})

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
