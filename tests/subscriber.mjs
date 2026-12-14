#!/usr/bin/env node
// Tests for lib/subscriber.mjs against the local fake relay
// (tests/fixtures/fake-relay.mjs): order of subscriptions, watermarks and
// backfill, reconnects and close codes, membership, NIP-FI enforcement and
// rotation, shadow mode. Throwaway BUZZWAKE_HOME; nothing leaves 127.0.0.1.
//
//   node tests/subscriber.mjs

import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'bw-subscriber-'))
process.env.BUZZWAKE_HOME = HOME

const { pubkeyFromPrivateKey, signEvent, signSchnorr } = await import('../lib/nostr-key.mjs')
const { startSubscriber } = await import('../lib/subscriber.mjs')
const { fakeRelay } = await import('./fixtures/fake-relay.mjs')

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
const until = async (predicate, ms = 4000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(10)
  }
  return predicate()
}
const nowS = () => Math.floor(Date.now() / 1000)

const OWNER_KEY = '11'.repeat(32)
const AGENT_KEY = '22'.repeat(32)
const RELAY_KEY = '44'.repeat(32)
const ALICE_KEY = '55'.repeat(32)
const OTHER_AGENT_KEY = '66'.repeat(32)
const OWNER = pubkeyFromPrivateKey(OWNER_KEY)
const AGENT = pubkeyFromPrivateKey(AGENT_KEY)
const RELAY = pubkeyFromPrivateKey(RELAY_KEY)
const ALICE = pubkeyFromPrivateKey(ALICE_KEY)
const OTHER_AGENT = pubkeyFromPrivateKey(OTHER_AGENT_KEY)
// Signed once per agent: identity() runs on every event, as the provider's
// (which caches by the env file's mtime) can afford and a re-signing stub cannot.
const tags = new Map()
const tagFor = (agent) => {
  if (!tags.has(agent)) tags.set(agent, ['auth', OWNER, '', signSchnorr(createHash('sha256').update(`nostr:agent-auth:${agent}:`).digest(), OWNER_KEY)])
  return tags.get(agent)
}
const CH1 = '11111111-2222-4333-8444-555555555555'
const CH2 = '22222222-3333-4444-8555-666666666666'
const CH3 = '33333333-4444-4555-8666-777777777777'

const message = (key, ch, content, extra = {}) =>
  signEvent({ kind: 9, content, tags: [['h', ch], ['p', AGENT], ...(extra.tags || [])], created_at: extra.created_at ?? nowS() }, key)

const fakeAssertions = () => {
  const calls = { assertionFor: [], invalidate: [], refreshInfo: 0 }
  const box = { required: false, cached: null, lifetime: 3600, expiresIn: 3600, count: 0, fail: false }
  return {
    calls,
    box,
    required: () => box.required,
    current: () => box.cached,
    assertionFor: async ({ minRemaining }) => {
      calls.assertionFor.push(minRemaining(box.lifetime))
      if (box.fail) return null
      box.count += 1
      box.cached = { assertion: `jwt-${box.count}`, issuedAt: nowS(), expiresAt: nowS() + box.expiresIn }
      return box.cached
    },
    invalidate: (jwt) => {
      calls.invalidate.push(jwt)
      if (box.cached?.assertion === jwt) box.cached = null
    },
    refreshInfo: async () => {
      calls.refreshInfo += 1
      return box.required
    },
  }
}

let runs = 0
// NIP-11 probes as lib/subscription.mjs's probeInfo answers them.
const probes = {
  notRequired: async () => ({ status: 200, server: 'fake', info: { self: RELAY, requires_nip_fi: false }, line: 'HTTP 200 server=fake {"requires_nip_fi":false}' }),
  required: async () => ({ status: 200, server: 'fake', info: { self: RELAY, requires_nip_fi: true }, line: 'HTTP 200 server=fake {"requires_nip_fi":true}' }),
  cloudflare: async () => ({ status: 403, server: 'cloudflare', info: null, line: 'HTTP 403 server=cloudflare <html>' }),
  offline: async () => ({ status: null, server: null, info: null, line: '请求失败：fetch failed' }),
}

const harness = ({ relay, mode = 'subscribe', listing, state, assertions = fakeAssertions(), timing = {}, identity, fetchInfo, probeInfo }) => {
  runs += 1
  const stateFile = join(HOME, `subscribe-${runs}.json`)
  if (state) writeFileSync(stateFile, JSON.stringify(state))
  const seen = { items: [], own: [], logs: [], shadow: [] }
  const list = listing || { ok: true, channels: [{ id: CH1, name: 'general', type: 'stream' }] }
  const sub = startSubscriber({
    mode,
    identity: identity || (() => ({ privateKey: AGENT_KEY, agent: AGENT, owner: OWNER, attestation: JSON.stringify(tagFor(AGENT)), relay: `${relay.url}/` })),
    assertions,
    listChannels: async () => (typeof list === 'function' ? list() : list),
    fetchInfo: fetchInfo || (async () => ({ self: RELAY })),
    probeInfo: probeInfo || probes.notRequired,
    intake: { push: (item) => seen.items.push(item) },
    receipts: { onOwnEvent: (event, ch) => seen.own.push([event.kind, event.id, ch]) },
    shadowLog: (record) => seen.shadow.push(record),
    shadowVerdict: (item) => (item.raw.pubkey === ALICE ? null : '作者门禁 owner-only'),
    log: (line) => seen.logs.push(line),
    stateFile,
    timing: {
      link: { heartbeatMs: 150, heartbeatTimeoutMs: 120, reqSpacingMs: 1, authTimeoutMs: 1000 },
      backoffBaseMs: 40,
      backoffCapMs: 150,
      restartJitterMs: 40,
      policyBackoffMs: 1500,
      fillRetryMs: [120, 200],
      fillTimeoutMs: 300,
      saveEveryMs: 0,
      denialMinLifeMs: 100,
      ...timing,
    },
  })
  return { sub, seen, assertions, stateFile, state: () => JSON.parse(readFileSync(stateFile, 'utf8')) }
}
const reqsOf = (relay) => relay.state.connections.flatMap((conn) => conn.reqs)
const liveOf = (relay, ch) => reqsOf(relay).filter((req) => req.subId === `live-${ch}`)
const fillsOf = (relay, ch) => reqsOf(relay).filter((req) => req.subId.startsWith(`fill-${ch}`))

await group('1. 首次运行：先认证，再成员通知和每个频道的实时订阅；不回补', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const h = harness({ relay, listing: { ok: true, channels: [{ id: CH1, name: 'general', type: 'stream' }, { id: CH2, name: 'dm', type: 'dm' }] } })
  await until(() => h.sub.status().state === 'live' && h.sub.status().live_channels === 2)
  const conn = relay.live()[0]
  check('认证是第一件事，之后才有 REQ', [conn.frames[0][0], conn.authed], ['AUTH', AGENT])
  check('成员通知：#p 我 + 44100/44101，limit 0', conn.reqs.find((req) => req.subId === 'members')?.filters, [{ '#p': [AGENT], kinds: [44100, 44101], limit: 0 }])
  check('实时订阅：两个 filter，带 #h、不带 since、limit 0；第二个只收我自己的表情', liveOf(relay, CH1)[0]?.filters, [
    { '#h': [CH1], kinds: [9, 45001, 45003], limit: 0 },
    { '#h': [CH1], kinds: [7], authors: [AGENT], limit: 0 },
  ])
  check('首次运行不回补', fillsOf(relay, CH1).length, 0)
  check('水位从现在开始', Math.abs(h.state().channels[CH1].covered_until - nowS()) <= 2, true)
  check('状态：live，2/2 个频道', [h.sub.status().state, h.sub.status().live_channels, h.sub.status().member_channels], ['live', 2, 2])
  h.sub.stop()
  await relay.close()
})

await group('2. 实时：别人的消息交给 intake；自己的消息和表情交给回执；签名坏的、认领过的不交', async () => {
  const relay = await fakeRelay({ self: RELAY })
  relay.publish(signEvent({ kind: 0, content: '{"display_name":"Alice"}', tags: [], created_at: nowS() - 100 }, ALICE_KEY))
  const h = harness({ relay })
  await until(() => h.sub.status().state === 'live')
  const hello = message(ALICE_KEY, CH1, '@frontend 你好')
  relay.publish(hello)
  await until(() => h.seen.items.length === 1)
  const item = h.seen.items[0]
  check('交给 intake：频道、作者名、原始事件、不是回补', [item?.channel, item?.authorLabel, item?.raw.id, item?.backfilled], [{ id: CH1, name: 'general', type: 'stream' }, 'Alice', hello.id, false])
  const mine = message(AGENT_KEY, CH1, '@Alice 回 12345678：好')
  relay.publish(mine)
  const reaction = signEvent({ kind: 7, content: '👌', tags: [['e', hello.id], ['p', ALICE]] }, AGENT_KEY)
  relay.publish(reaction)
  await until(() => h.seen.own.length === 2)
  check('自己的消息和在频道里点的表情都到了回执', h.seen.own, [[9, mine.id, CH1], [7, reaction.id, CH1]])
  relay.publish(signEvent({ kind: 7, content: '👍', tags: [['e', hello.id], ['p', ALICE]] }, ALICE_KEY))
  const forged = { ...message(ALICE_KEY, CH1, 'forged'), content: 'tampered' }
  relay.publish(forged)
  const claimed = message(ALICE_KEY, CH1, 'already claimed')
  mkdirSync(join(HOME, 'seen'), { recursive: true })
  writeFileSync(join(HOME, 'seen', claimed.id), '')
  relay.publish(claimed)
  await sleep(300)
  check('别人的表情、签名坏的、已被认领的都不交', h.seen.items.map((entry) => entry.raw.id), [hello.id])
  check('签名坏的记了日志', h.seen.logs.some((line) => line.includes('签名不对')), true)
  h.sub.stop()
  await relay.close()
})

await group('3. 有水位时重启：从 covered_until − 900 回补，补到的标成回补', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const covered = nowS() - 3000
  const missed = message(ALICE_KEY, CH1, '断线期间的消息', { created_at: nowS() - 600 })
  const old = message(ALICE_KEY, CH1, '水位之前很久的', { created_at: covered - 2000 })
  relay.publish(old)
  relay.publish(missed)
  const h = harness({ relay, state: { channels: { [CH1]: { covered_until: covered } }, live_until: covered, known: [{ id: CH1, name: 'general', type: 'stream' }] } })
  await until(() => h.seen.items.length >= 1 && fillsOf(relay, CH1).length >= 1)
  await sleep(200)
  check('回补的 since = 水位 − 900', fillsOf(relay, CH1)[0]?.filters[0].since, covered - 900)
  check('补到断线期间的，没补更早的', h.seen.items.map((entry) => [entry.raw.id, entry.backfilled]), [[missed.id, true]])
  check('先实时、后回补', reqsOf(relay).findIndex((req) => req.subId === `live-${CH1}`) < reqsOf(relay).findIndex((req) => req.subId.startsWith(`fill-${CH1}`)), true)
  check('也补了自己的表情（fill7），带 #h', reqsOf(relay).find((req) => req.subId.startsWith(`fill7-${CH1}`))?.filters, [{ '#h': [CH1], kinds: [7], authors: [AGENT], since: covered - 900, limit: 500 }])
  check('补完水位前进', h.state().channels[CH1].covered_until >= nowS() - 2, true)
  h.sub.stop()
  await relay.close()
})

await group('4. 翻页与截断（这里一页 3 条、最多 2 页）', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const base = nowS() - 500
  const five = Array.from({ length: 5 }, (_, n) => message(ALICE_KEY, CH1, `m${n}`, { created_at: base + n }))
  for (const event of five) relay.publish(event)
  const h = harness({ relay, timing: { pageSize: 3, maxPages: 3 }, state: { channels: { [CH1]: { covered_until: base + 100 } }, live_until: base + 100, known: [{ id: CH1, name: 'general', type: 'stream' }] } })
  await until(() => h.seen.items.length === 5 && h.state().channels[CH1].covered_until > base + 100)
  const fills = fillsOf(relay, CH1)
  // until is inclusive, so each page repeats the second it ended on: 3, 3, 1.
  check('5 条：用 until 往前翻（含边界那一秒），三页补全', [h.seen.items.length, fills.length, fills[1]?.filters[0].until, fills[2]?.filters[0].until], [5, 3, base + 2, base])
  check('补完水位前进', h.state().channels[CH1].covered_until > base + 100, true)
  h.sub.stop()

  const crowded = await fakeRelay({ self: RELAY })
  for (let n = 0; n < 8; n += 1) crowded.publish(message(ALICE_KEY, CH1, `c${n}`, { created_at: base + n }))
  const t = harness({ relay: crowded, timing: { pageSize: 3, maxPages: 2 }, state: { channels: { [CH1]: { covered_until: base + 100 } }, live_until: base + 100, known: [{ id: CH1, name: 'general', type: 'stream' }] } })
  await until(() => t.seen.logs.some((line) => line.includes('fill truncated')))
  const truncated = t.state()
  check(
    // Pages: c7 c6 c5, then (until c5, inclusive) c5 c4 c3: the oldest in hand is c3.
    '8 条翻满 2 页：截断；最早那页之前的缺口记作断线窗口交给补拉，水位从回补开始时接着走',
    [truncated.channels[CH1].covered_until >= nowS() - 3, truncated.outages.some((window) => window.truncated === true && window.channel === CH1 && window.to === base + 3)],
    [true, true],
  )
  t.sub.stop()
  await relay.close()
  await crowded.close()
})

await group('5. 回补失败：既没 EOSE 也没 CLOSED → 超时，水位不动，退避后重试', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const covered = nowS() - 1000
  relay.publish(message(ALICE_KEY, CH1, 'gap', { created_at: nowS() - 100 }))
  relay.state.dropHistory = true
  const h = harness({ relay, state: { channels: { [CH1]: { covered_until: covered } }, live_until: covered, known: [{ id: CH1, name: 'general', type: 'stream' }] } })
  await until(() => h.seen.logs.some((line) => line.includes('fill failed')))
  check('超时记日志，水位不动', [h.seen.logs.find((line) => line.includes('fill failed'))?.includes('timeout'), h.state().channels[CH1].covered_until], [true, covered])
  relay.state.dropHistory = false
  await until(() => h.seen.items.length === 1)
  check('重试成功，补到缺口里的消息，水位前进', [h.seen.items.length, h.state().channels[CH1].covered_until > covered], [1, true])
  h.sub.stop()
  await relay.close()
})

await group('6. 心跳推进安静频道的水位', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const h = harness({ relay })
  await until(() => h.sub.status().state === 'live')
  const first = h.state().channels[CH1].covered_until
  await sleep(1300)
  check('安静频道的水位跟着心跳走，live_until 有值', [h.state().channels[CH1].covered_until > first, h.state().live_until >= first], [true, true])
  h.sub.stop()
  await relay.close()
})

await group('7. 断线重连（1012）：重订、从水位回补、记下断线窗口', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const h = harness({ relay })
  await until(() => h.sub.status().state === 'live')
  await sleep(400)
  relay.closeAll(1012, 'relay restarting')
  const during = message(ALICE_KEY, CH1, '断线时发的', { created_at: nowS() - 1 })
  relay.publish(during)
  await until(() => relay.live().length === 1 && h.sub.status().state === 'live' && h.seen.items.length === 1)
  check('重连后补到断线时的消息', h.seen.items.map((entry) => [entry.raw.id, entry.backfilled]), [[during.id, true]])
  check('第二次连接的回补从水位 − 900 开始', fillsOf(relay, CH1).at(-1)?.filters[0].since <= nowS() - 900, true)
  await until(() => h.state().outages.length === 2)
  check('断线窗口记进 subscribe.json（首次运行到订上那段，加这次断线）', h.state().outages.length, 2)
  check('日志里有 lost 1012', h.seen.logs.some((line) => line.startsWith('lost 1012')), true)
  h.sub.stop()
  await relay.close()
})

await group('8. relay 关掉订阅：撤销不重订；限流按它说的秒数重订；error 30 秒（这里 0.12 秒）后重订', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const listing = { ok: true, channels: [{ id: CH1, name: 'a', type: 'stream' }, { id: CH2, name: 'b', type: 'stream' }, { id: CH3, name: 'c', type: 'stream' }] }
  const h = harness({ relay, listing })
  await until(() => h.sub.status().live_channels === 3)
  const conn = relay.live()[0]
  listing.channels = listing.channels.filter((channel) => channel.id !== CH1)
  relay.closeSub(conn, `live-${CH1}`, 'restricted: channel access revoked')
  relay.closeSub(conn, `live-${CH2}`, 'rate-limited: slow down; retry in 1s')
  const limitedAt = Date.now()
  relay.closeSub(conn, `live-${CH3}`, 'error: database busy')
  await until(() => liveOf(relay, CH3).length === 2)
  check('error：很快重订', liveOf(relay, CH3).length, 2)
  await until(() => liveOf(relay, CH2).length === 2, 3000)
  check('限流：等够 1 秒才重订', liveOf(relay, CH2)[1]?.at - limitedAt >= 950, true)
  await sleep(200)
  check('撤销：不重订，移出订阅集', [liveOf(relay, CH1).length, h.sub.status().member_channels], [1, 2])
  h.sub.stop()
  await relay.close()
})

await group('9. 成员通知：44100 立即订阅并从入群时刻回补；44101 关掉；刚入群的频道列表里暂时没有也不删', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const listing = { ok: true, channels: [{ id: CH1, name: 'a', type: 'stream' }] }
  const h = harness({ relay, listing, timing: { relistMs: 300 } })
  await until(() => h.sub.status().state === 'live')
  const joinedAt = nowS() - 5
  const welcome = message(ALICE_KEY, CH3, '欢迎', { created_at: nowS() - 2 })
  relay.publish(welcome)
  relay.publish(signEvent({ kind: 44100, content: '', tags: [['p', AGENT], ['h', CH3], ['t', 'stream']], created_at: joinedAt }, RELAY_KEY))
  await until(() => h.seen.items.some((entry) => entry.raw.id === welcome.id))
  check('44100：订阅新频道，回补从入群时刻开始', [liveOf(relay, CH3).length, fillsOf(relay, CH3)[0]?.filters[0].since], [1, joinedAt])
  relay.publish(signEvent({ kind: 44100, content: '', tags: [['p', AGENT], ['h', CH2], ['t', 'stream']], created_at: nowS() }, ALICE_KEY))
  await sleep(700)
  check('不是 relay 自己签的 44100 不认', liveOf(relay, CH2).length, 0)
  check('列表里还没有它（relay 先发 44100 后更新列表）：不删', h.sub.status().member_channels, 2)
  relay.publish(signEvent({ kind: 44101, content: '', tags: [['p', AGENT], ['h', CH3]], created_at: nowS() }, RELAY_KEY))
  await until(() => relay.live()[0]?.frames.some((frame) => frame[0] === 'CLOSE' && frame[1] === `live-${CH3}`))
  check('44101：关掉这个频道的订阅', h.sub.status().member_channels, 1)
  h.sub.stop()
  await relay.close()
})

await group('10. 1008 按理由：切到强制 → 立即带断言重连；authorization denied → 立即重连一次，两次都没认证完就退避', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const h = harness({ relay })
  await until(() => h.sub.status().state === 'live')
  check('没强制：不等着铸断言', h.assertions.calls.assertionFor.length, 0)
  relay.closeAll(1008, 'community authentication upgraded')
  await until(() => relay.state.upgrades.length === 2)
  check('切到强制：重读 NIP-11，下一次连接带断言', [h.assertions.calls.refreshInfo, relay.state.upgrades[1].headers['nostr-federated-identity']], [1, 'Bearer jwt-1'])
  await until(() => h.sub.status().state === 'live')
  await sleep(300)
  const before = relay.state.upgrades.length
  relay.closeAll(1008, 'authorization denied')
  const deniedAt = Date.now()
  await until(() => relay.state.upgrades.length === before + 1)
  check('活够了的连接被拒：立即重连', Date.now() - deniedAt < 400, true)
  h.sub.stop()

  const strict = await fakeRelay({ self: RELAY })
  const s = harness({ relay: strict })
  await until(() => s.sub.status().state === 'live')
  strict.closeAll(1008, 'authorization denied')
  await until(() => strict.state.upgrades.length === 2)
  await until(() => strict.live().length === 1 && strict.live()[0].authed)
  strict.closeAll(1008, 'authorization denied')
  await sleep(700)
  check('认证后马上又被拒：第二次起退避 5 分钟（这里 1.5 秒）', [strict.state.upgrades.length, s.sub.status().policy_failure], [2, '1008 authorization denied'])
  s.sub.stop()
  await relay.close()
  await strict.close()
})

await group('11. NIP-FI 强制：必须带断言；到期前换连接，先连后断，重叠期间的事件只交一次', async () => {
  const deadlines = new Map()
  const assertions = fakeAssertions()
  assertions.box.required = true
  assertions.box.expiresIn = 4
  const relay = await fakeRelay({ self: RELAY, requiresNipFi: true, checkAssertion: (jwt) => ({ ok: jwt.startsWith('jwt-'), deadlineMs: deadlines.get(jwt) ?? null }) })
  const h = harness({ relay, assertions, timing: { minRotateGapSeconds: 1 } })
  await until(() => h.sub.status().state === 'live')
  check('最短剩余按相对值：寿命 3600 → 1800，1200 → 600', [h.assertions.calls.assertionFor[0], Math.min(1800, 1200 / 2)], [1800, 600])
  check('升级带断言', relay.state.upgrades[0].headers['nostr-federated-identity'], 'Bearer jwt-1')
  await until(() => relay.state.upgrades.length === 2, 5000)
  check('到期前（寿命的 1/4，这里 1 秒）换连接，新连接带新断言', relay.state.upgrades[1]?.headers['nostr-federated-identity'], 'Bearer jwt-2')
  const overlap = message(ALICE_KEY, CH1, '换连接时发的')
  relay.publish(overlap)
  await until(() => relay.live().length === 1, 3000)
  await sleep(300)
  check('旧连接关掉，只剩一条；重叠期间的事件只交一次', [relay.live().length, h.seen.items.filter((entry) => entry.raw.id === overlap.id).length], [1, 1])
  check('日志：rotate 完成', h.seen.logs.some((line) => line.startsWith('rotate 完成')), true)
  h.sub.stop()
  await relay.close()
})

await group('12. relay 比计划早断开：立即重连，L 改成实际时长（下限 600 秒，一天后忘掉）', async () => {
  const assertions = fakeAssertions()
  assertions.box.required = true
  const relay = await fakeRelay({ self: RELAY, requiresNipFi: true, checkAssertion: () => ({ ok: true, deadlineMs: Date.now() + 700 }) })
  const h = harness({ relay, assertions })
  await until(() => relay.state.upgrades.length >= 2, 5000)
  check('L 学到了（不低于 600），作废了还很新的断言', [h.state().lifetime_l, h.state().lifetime_l_at >= nowS() - 10, h.assertions.calls.invalidate[0]], [600, true, 'jwt-1'])
  check('下次换连接：至少隔 1 分钟（不会每几秒换一次）', h.sub.status().next_rotation_at - nowS() >= 55, true)
  h.sub.stop()
  await relay.close()

  // Learned a day ago: forgotten, back to the default.
  const old = await fakeRelay({ self: RELAY })
  const o = harness({ relay: old, state: { lifetime_l: 600, lifetime_l_at: nowS() - 90_000, known: [{ id: CH1, name: 'general', type: 'stream' }] } })
  await until(() => o.sub.status().state === 'live')
  check('一天前学到的 L：不再用，回到默认 3600', o.sub.status().lifetime_l, 3600)
  o.sub.stop()
  await old.close()

  // An early end on an assertion minted long before the connection may be the
  // assertion's age: nothing learned.
  const stale = fakeAssertions()
  stale.box.required = true
  const staleRelay = await fakeRelay({ self: RELAY, requiresNipFi: true, checkAssertion: () => ({ ok: true, deadlineMs: Date.now() + 700 }) })
  const realFor = stale.assertionFor
  stale.assertionFor = async (args) => {
    const minted = await realFor(args)
    return minted && { ...minted, issuedAt: nowS() - 3000 }
  }
  const sh = harness({ relay: staleRelay, assertions: stale })
  await until(() => staleRelay.state.upgrades.length >= 2, 5000)
  check('断言签发在连接前很久：不学 L', sh.state().lifetime_l ?? null, null)
  sh.sub.stop()
  await staleRelay.close()
})

await group('13. 握手连续失败、NIP-11 说社区要求 NIP-FI：没带断言就重读 NIP-11 并等断言；带了就作废重铸；整段只记一行', async () => {
  const relay = await fakeRelay({ self: RELAY })
  relay.state.rejectUpgrade = 401
  const assertions = fakeAssertions()
  const h = harness({ relay, assertions, probeInfo: probes.required })
  await until(() => assertions.calls.assertionFor.length >= 1, 4000)
  check('第 2 次失败后：重读 NIP-11，下一次去要断言', [assertions.calls.refreshInfo >= 1, assertions.calls.assertionFor.length >= 1], [true, true])
  await until(() => assertions.calls.invalidate.length >= 1, 4000)
  check('带着断言还失败：作废一次（5 分钟内不再作废）', assertions.calls.invalidate.length, 1)
  await until(() => relay.state.upgrades.length >= 6, 4000)
  const probed = h.seen.logs.filter((line) => line.startsWith('连续握手失败'))
  check('失败了好几次，探到的情况没变：只记一行', [relay.state.upgrades.length >= 6, probed], [true, ['连续握手失败，NIP-11：HTTP 200 server=fake {"requires_nip_fi":true}；社区要求 NIP-FI，可能是断言被拒']])
  h.sub.stop()
  await relay.close()
})

await group('14. 心跳判死后重连', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const h = harness({ relay })
  await until(() => h.sub.status().state === 'live')
  relay.state.echoHeartbeat = false
  await until(() => h.seen.logs.some((line) => line === 'lost heartbeat'))
  relay.state.echoHeartbeat = true
  await until(() => relay.live().length === 1 && h.sub.status().state === 'live')
  check('判死、重连上', [h.seen.logs.includes('lost heartbeat'), relay.state.upgrades.length >= 2], [true, true])
  h.sub.stop()
  await relay.close()
})

await group('15. 影子模式：只记录，不交 intake；自己的表情带目标和表情记下', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const h = harness({ relay, mode: 'shadow' })
  await until(() => h.sub.status().state === 'live')
  const hello = message(ALICE_KEY, CH1, 'hi')
  relay.publish(hello)
  relay.publish(signEvent({ kind: 7, content: '👀', tags: [['e', hello.id], ['p', ALICE]] }, AGENT_KEY))
  const stranger = message(OTHER_AGENT_KEY, CH1, 'who')
  relay.publish(stranger)
  await until(() => h.seen.shadow.filter((record) => record.verdict).length === 2)
  check('不交 intake，也不交回执', [h.seen.items.length, h.seen.own.length], [0, 0])
  check('每帧先记一行', h.seen.shadow.filter((record) => record.sub === 'live').map((record) => record.kind), [9, 7, 9])
  check('自己的表情记下目标和表情', h.seen.shadow.find((record) => record.kind === 7), { id: h.seen.shadow.find((record) => record.kind === 7).id, ch: CH1, kind: 7, created_at: h.seen.shadow.find((record) => record.kind === 7).created_at, recv_ms: h.seen.shadow.find((record) => record.kind === 7).recv_ms, sub: 'live', own: true, target: hello.id, emoji: '👀' })
  check('门禁结论各记一行', h.seen.shadow.filter((record) => record.verdict).map((record) => [record.id, record.verdict]), [[hello.id, 'pass'], [stranger.id, '作者门禁 owner-only']])
  h.sub.stop()
  await relay.close()
})

await group('16. 一批事件不卡事件循环', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const covered = nowS() - 1000
  for (let n = 0; n < 80; n += 1) relay.publish(message(ALICE_KEY, CH1, `burst ${n}`, { created_at: nowS() - 500 + n }))
  let worst = 0
  let last = Date.now()
  const probe = setInterval(() => {
    worst = Math.max(worst, Date.now() - last)
    last = Date.now()
  }, 5)
  const h = harness({ relay, state: { channels: { [CH1]: { covered_until: covered } }, live_until: covered, known: [{ id: CH1, name: 'general', type: 'stream' }] } })
  await until(() => h.seen.items.length === 80, 8000)
  clearInterval(probe)
  check('80 条全交出去', h.seen.items.length, 80)
  check(`期间定时器最长等了 ${worst} 毫秒（< 100）`, worst < 100, true)
  h.sub.stop()
  await relay.close()
})

await group('17. 身份换了：下一次心跳发现，用新身份重连', async () => {
  const relay = await fakeRelay({ self: RELAY })
  let key = AGENT_KEY
  const h = harness({
    relay,
    identity: () => {
      const agent = pubkeyFromPrivateKey(key)
      return { privateKey: key, agent, owner: OWNER, attestation: JSON.stringify(tagFor(agent)), relay: `${relay.url}/` }
    },
  })
  await until(() => h.sub.status().state === 'live')
  key = OTHER_AGENT_KEY
  await until(() => relay.live().some((conn) => conn.authed === OTHER_AGENT))
  check('新连接以新身份认证', relay.live().map((conn) => conn.authed), [OTHER_AGENT])
  h.sub.stop()
  await relay.close()
})

const SLOW_LINK = { heartbeatMs: 1000, heartbeatTimeoutMs: 800, reqSpacingMs: 400, authTimeoutMs: 1000 }
const enforcing = async () => {
  const assertions = fakeAssertions()
  assertions.box.required = true
  assertions.box.expiresIn = 8
  const relay = await fakeRelay({ self: RELAY, requiresNipFi: true, checkAssertion: () => ({ ok: true, deadlineMs: Date.now() + 3600_000 }) })
  return { assertions, relay }
}
const three = { ok: true, channels: [CH1, CH2, CH3].map((id) => ({ id, name: id.slice(0, 4), type: 'stream' })) }

await group('18. 换连接：新连接订阅到一半断了 → 旧连接接着用，不会两头落空', async () => {
  const { assertions, relay } = await enforcing()
  const h = harness({ relay, assertions, listing: three, timing: { minRotateGapSeconds: 1, link: SLOW_LINK } })
  await until(() => h.sub.status().state === 'live' && h.sub.status().live_channels === 3, 8000)
  assertions.box.expiresIn = 3600
  const killer = setInterval(() => {
    const second = relay.state.connections[1]
    if (second && !second.closed && second.reqs.some((req) => req.subId.startsWith('live-'))) {
      relay.closeConn(second, 1012, 'relay restarting')
      clearInterval(killer)
    }
  }, 5)
  await until(() => relay.state.connections.length >= 2 && relay.state.connections[1].closed, 15_000)
  await sleep(1500)
  const ping = message(ALICE_KEY, CH1, '还在吗')
  relay.publish(ping)
  await until(() => h.seen.items.some((entry) => entry.raw.id === ping.id), 3000)
  check(
    '旧连接还在、仍是 live，消息照收；下次换连接在 30 秒后',
    [relay.live().length, h.sub.status().state, h.seen.items.some((entry) => entry.raw.id === ping.id), h.sub.status().next_rotation_at - nowS() > 20],
    [1, 'live', true, true],
  )
  clearInterval(killer)
  h.sub.stop()
  await relay.close()
})

await group('19. 换连接期间加入的频道：新连接上也订上', async () => {
  const { assertions, relay } = await enforcing()
  let list = { ok: true, channels: [CH1, CH2].map((id) => ({ id, name: id.slice(0, 4), type: 'stream' })) }
  const h = harness({ relay, assertions, listing: () => list, timing: { minRotateGapSeconds: 1, relistMs: 2000, link: SLOW_LINK } })
  await until(() => h.sub.status().state === 'live' && h.sub.status().live_channels === 2, 8000)
  assertions.box.expiresIn = 3600
  let sent = false
  const watcher = setInterval(() => {
    const second = relay.state.connections[1]
    if (!sent && second && second.reqs.some((req) => req.subId === 'members')) {
      sent = true
      list = three
      relay.publish(signEvent({ kind: 44100, content: '', tags: [['p', AGENT], ['h', CH3], ['t', 'stream']], created_at: nowS() }, RELAY_KEY))
      clearInterval(watcher)
    }
  }, 5)
  await until(() => h.seen.logs.some((line) => line.startsWith('rotate 完成')), 15_000)
  await until(() => h.sub.status().live_channels === 3, 5000)
  const ping = message(ALICE_KEY, CH3, '新频道')
  relay.publish(ping)
  await until(() => h.seen.items.some((entry) => entry.raw.id === ping.id), 3000)
  check('新连接订上了 3 个频道，新频道的消息收得到', [relay.live().length, h.sub.status().live_channels, h.seen.items.some((entry) => entry.raw.id === ping.id)], [1, 3, true])
  clearInterval(watcher)
  h.sub.stop()
  await relay.close()
})

await group('20. 换连接时当前连接断了：换上的那条接手，不另开第二条', async () => {
  const { assertions, relay } = await enforcing()
  const mint = assertions.assertionFor
  let slow = false
  assertions.assertionFor = async (args) => {
    if (slow) await sleep(500)
    return mint(args)
  }
  const h = harness({ relay, assertions, listing: { ok: true, channels: [CH1, CH2].map((id) => ({ id, name: id.slice(0, 4), type: 'stream' })) }, timing: { minRotateGapSeconds: 1, backoffBaseMs: 1500, backoffCapMs: 1500 } })
  await until(() => h.sub.status().state === 'live', 8000)
  assertions.box.expiresIn = 3600
  slow = true
  await until(() => h.seen.logs.some((line) => line.startsWith('rotate：到期前换连接')), 15_000)
  relay.closeConn(relay.state.connections[0], null)
  await sleep(3000)
  check('只剩一条连接，2 个频道都在上面', [relay.live().length, relay.live().map((conn) => [...conn.subs.keys()].filter((subId) => subId.startsWith('live-')).length)], [1, [2]])
  h.sub.stop()
  await relay.close()
})

await group('21. 首次运行（没有缓存）：列到频道之前不算 live；一直列不到，记下从何时起没订全', async () => {
  const relay = await fakeRelay({ self: RELAY })
  let list = new Promise(() => {})
  const h = harness({ relay, listing: () => list })
  await until(() => relay.live().length === 1 && relay.live()[0].authed)
  await sleep(200)
  check('连上了但还没列到频道：不是 live 0/0', [h.sub.status().state, h.sub.status().partial_since > 0], ['connecting', true])
  list = { ok: true, channels: [{ id: CH1, name: 'general', type: 'stream' }] }
  h.sub.stop()
  const second = harness({ relay, listing: { ok: true, channels: [{ id: CH1, name: 'general', type: 'stream' }] } })
  await until(() => second.sub.status().state === 'live')
  check('列到之后：live 1/1，partial_since 清掉', [second.sub.status().live_channels, second.sub.status().partial_since], [1, null])
  second.sub.stop()
  await relay.close()
})

await group('22. 掉线的每条路都记 down_since；重启的空档记作断线窗口', async () => {
  const { assertions, relay } = await enforcing()
  assertions.box.fail = true
  const h = harness({ relay, assertions })
  await until(() => h.sub.status().state === 'down', 4000)
  check('强制但拿不到断言：down，带 down_since', [h.sub.status().reason, h.sub.status().down_since > 0], ['no-assertion', true])
  h.sub.stop()
  await relay.close()

  const plain = await fakeRelay({ self: RELAY })
  const gapFrom = nowS() - 600
  const r = harness({ relay: plain, state: { channels: { [CH1]: { covered_until: gapFrom } }, live_until: gapFrom, known: [{ id: CH1, name: 'general', type: 'stream' }] } })
  await until(() => r.state().outages.length === 1, 5000)
  check('重启：从上次确认健康到补完，记一个断线窗口', r.state().outages[0].from, gapFrom)
  r.sub.stop()
  await plain.close()
})

await group('23. 握手连续失败、relay 的 HTTP 也不通（断网）：不作废断言，整段只记一行', async () => {
  const relay = await fakeRelay({ self: RELAY })
  relay.state.rejectUpgrade = 401
  const assertions = fakeAssertions()
  assertions.box.cached = { assertion: 'jwt-held', issuedAt: nowS(), expiresAt: nowS() + 3600 }
  const h = harness({ relay, assertions, probeInfo: probes.offline })
  await until(() => relay.state.upgrades.length >= 5, 5000)
  check('断网时不作废、不强制去要断言', [assertions.calls.invalidate.length, assertions.calls.refreshInfo], [0, 0])
  check('失败 5 次，只记一行', h.seen.logs.filter((line) => line.includes('像是断网')).length, 1)
  h.sub.stop()
  await relay.close()
})

await group('24. 断线途中情况变了（Cloudflare 403 → 断网 → relay 回来了但不要求 NIP-FI）：每变一次记一行，断言一直不动', async () => {
  const relay = await fakeRelay({ self: RELAY })
  relay.state.rejectUpgrade = 403
  const assertions = fakeAssertions()
  assertions.box.cached = { assertion: 'jwt-held', issuedAt: nowS(), expiresAt: nowS() + 3600 }
  let probe = probes.cloudflare
  const h = harness({ relay, assertions, probeInfo: (url) => probe(url) })
  const probed = () => h.seen.logs.filter((line) => line.startsWith('连续握手失败'))
  await until(() => relay.state.upgrades.length >= 4, 5000)
  probe = probes.offline
  await until(() => probed().length >= 2, 5000)
  await until(() => relay.state.upgrades.length >= 8, 5000)
  probe = probes.notRequired
  await until(() => probed().length >= 3, 5000)
  await until(() => relay.state.upgrades.length >= 12, 5000)
  check(
    '三段各记一行，说清是谁回的',
    probed().map((line) => line.split('；')[1]),
    ['HTTP 有回应但不是 NIP-11，不是断网', '像是断网', '社区不要求 NIP-FI，不是断言的事'],
  )
  check('Cloudflare 那一行带状态码和 server', probed()[0].includes('HTTP 403 server=cloudflare'), true)
  check('社区不要求时：不作废、不重读、不另要断言', [assertions.calls.invalidate.length, assertions.calls.refreshInfo, assertions.calls.assertionFor.length], [0, 0, 0])
  relay.state.rejectUpgrade = null
  await until(() => h.sub.status().state === 'live', 5000)
  relay.state.rejectUpgrade = 403
  relay.closeAll(null)
  await until(() => probed().length >= 4, 5000)
  check('连上过以后再断：新的一段重新记，哪怕情况和上一段最后一样', probed().length, 4)
  h.sub.stop()
  await relay.close()
})

await group('25. 24 小时重连数存在 subscribe.json 里，重启不清零；没认证上就断的不算掉线', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const state = { reconnects: [nowS() - 100, nowS() - 2 * 86400], known: [{ id: CH1, name: 'general', type: 'stream' }] }
  const h = harness({ relay, state })
  await until(() => h.sub.status().state === 'live')
  check('重启后接着算：一天内的留下，更早的丢掉', [h.sub.status().reconnects_24h, h.state().reconnects.length], [1, 1])
  relay.state.echoHeartbeat = false
  await until(() => h.seen.logs.includes('lost heartbeat'))
  relay.state.echoHeartbeat = true
  await until(() => relay.live().length === 1 && h.sub.status().state === 'live')
  check('掉线一次：24 小时重连 +1，也存进文件', [h.sub.status().reconnects_24h, h.state().reconnects.length], [2, 2])
  h.sub.stop()
  await relay.close()

  const mute = await fakeRelay({ self: RELAY })
  mute.state.answerAuth = false
  mute.state.authTimeoutMs = 50
  const m = harness({ relay: mute })
  await until(() => m.seen.logs.some((line) => line.startsWith('lost ')), 5000)
  const lost = m.seen.logs.find((line) => line.startsWith('lost '))
  check('连上了但没认证上就被 relay 断开：标出来，不算掉线', [lost.endsWith('（没认证上）'), m.sub.status().reconnects_24h], [true, 0])
  m.sub.stop()
  await mute.close()
})

await group('26. 探 NIP-11 还没回来就已经连上：晚到的结果不记、不动断言', async () => {
  const relay = await fakeRelay({ self: RELAY })
  relay.state.rejectUpgrade = 401
  const assertions = fakeAssertions()
  assertions.box.cached = { assertion: 'jwt-held', issuedAt: nowS(), expiresAt: nowS() + 3600 }
  let started = 0
  const slowProbe = async () => {
    started += 1
    await sleep(600)
    return probes.required()
  }
  const h = harness({ relay, assertions, probeInfo: slowProbe })
  await until(() => started >= 1, 4000)
  relay.state.rejectUpgrade = null
  await until(() => h.sub.status().state === 'live', 4000)
  await sleep(800)
  check('连上以后才回来的探测：不记、不作废', [h.seen.logs.filter((line) => line.startsWith('连续握手失败')).length, assertions.calls.invalidate.length], [0, 0])
  h.sub.stop()
  await relay.close()
})

await group('27. 探测期间连上又断了：上一段的探测作废；同一时间只有一个探测在路上', async () => {
  const relay = await fakeRelay({ self: RELAY })
  relay.state.rejectUpgrade = 401
  const assertions = fakeAssertions()
  assertions.box.cached = { assertion: 'jwt-held', issuedAt: nowS(), expiresAt: nowS() + 3600 }
  let releaseFirst = () => {}
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve
  })
  let calls = 0
  let inFlight = 0
  let maxInFlight = 0
  const gatedProbe = async () => {
    calls += 1
    const first = calls === 1
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      if (first) {
        await firstGate
        return probes.required()
      }
      await sleep(30)
      return probes.offline()
    } finally {
      inFlight -= 1
    }
  }
  const h = harness({ relay, assertions, probeInfo: gatedProbe })
  await until(() => calls === 1, 4000)
  relay.state.rejectUpgrade = null
  await until(() => h.sub.status().state === 'live', 4000)
  const before = relay.state.upgrades.length
  relay.state.rejectUpgrade = 503
  relay.closeAll(1012, 'relay restarting')
  await until(() => relay.state.upgrades.length >= before + 4, 4000)
  releaseFirst()
  const probed = () => h.seen.logs.filter((line) => line.startsWith('连续握手失败'))
  await until(() => probed().length >= 1, 4000)
  await sleep(200)
  check('上一段的探测晚到：不记、不作废；这一段自己探到的照记', [probed().map((line) => line.split('；')[1]), assertions.calls.invalidate.length], [['像是断网'], 0])
  check('同一时间最多一个探测', maxInFlight, 1)
  h.sub.stop()
  await relay.close()
})

await group('28. 都是 503：relay 排空和 NIP-FI 暂不可用分开记', async () => {
  const relay = await fakeRelay({ self: RELAY })
  relay.state.rejectUpgrade = 503
  let probe = async () => ({ status: 503, server: 'cloudflare', unavailable: false, info: null, line: 'HTTP 503 server=cloudflare draining' })
  const h = harness({ relay, probeInfo: (url) => probe(url) })
  const probed = () => h.seen.logs.filter((line) => line.startsWith('连续握手失败'))
  await until(() => probed().length >= 1, 4000)
  probe = async () => ({ status: 503, server: 'cloudflare', unavailable: true, info: null, line: 'HTTP 503（NIP-FI 暂不可用） server=cloudflare authorization unavailable' })
  await until(() => probed().length >= 2, 4000)
  check('两种 503 各记一行', probed().map((line) => line.includes('NIP-FI 暂不可用')), [false, true])
  h.sub.stop()
  await relay.close()
})

await group('29. 首次运行不回补：从启动到每个频道都订上这段记作断线窗口', async () => {
  const relay = await fakeRelay({ self: RELAY })
  const startedAt = nowS()
  const h = harness({ relay })
  await until(() => h.sub.status().state === 'live' && h.state().outages.length === 1)
  const [window] = h.state().outages
  check('窗口从启动起、到订上止', [h.state().outages.length, window.from >= startedAt && window.from <= window.to, window.to <= nowS()], [1, true, true])
  h.sub.stop()
  await relay.close()
})

rmSync(HOME, { recursive: true, force: true })
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
