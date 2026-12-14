#!/usr/bin/env node
// Tests for the one-off Desktop plugin in tools/desktop-listing: which record it
// acts on, the records it would write (including a new agent's first one), the
// write-then-verify path, and that loading it writes nothing.
//
//   node tests/desktop-listing.mjs

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const plugin = await import(join(HERE, '..', 'tools', 'desktop-listing', 'plugin.js'))
const { TARGET, RUNTIME, headOf, profileOf, listingOf, restoreOf, refusalOf, planOf, waitDelivery, writeAndVerify, inject, apply } =
  plugin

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

// plugin.js ships with placeholders in TARGET; these tests list a made-up agent.
Object.assign(TARGET, { agent: 'a1'.repeat(32), owner: 'b2'.repeat(32), host: 'relay.example' })
const { agent: AGENT, owner: OWNER, host: HOST } = TARGET
// The shape Buzz 0.5 wrote for an agent: no runtime tag.
const CONTENT = JSON.stringify({ name: 'frontend', persona_id: 'p', parallelism: 1, respond_to: 'anyone', respond_to_allowlist: ['c3'.repeat(32)] })
const record = (fields = {}) => ({ id: 'e1'.repeat(32), kind: 30177, pubkey: OWNER, created_at: 100, content: CONTENT, tags: [['d', AGENT]], ...fields })

console.log('1. 只认目标那条记录')
{
  const older = record({ id: 'f0'.repeat(32), created_at: 90 })
  const newest = record({ created_at: 100 })
  const otherAuthor = record({ pubkey: 'c3'.repeat(32), created_at: 200 })
  const otherAgent = record({ tags: [['d', 'd4'.repeat(32)]], created_at: 300 })
  const otherKind = record({ kind: 30175, created_at: 400 })
  check('只取 owner 写的、d 是目标 agent 的 30177 中最新的', headOf([older, newest, otherAuthor, otherAgent, otherKind])?.created_at, 100)
  check('同一秒时取 id 较小的（NIP-01）', headOf([record({ id: 'ff'.repeat(32) }), record({ id: '00'.repeat(32) })]).id, '00'.repeat(32))
  check('没有记录时为空', headOf([otherAgent]), undefined)
}

console.log('2. 只在对的身份和社区里可写')
{
  const ready = { status: 'ready', session: {}, viewer: OWNER, origin: `https://${HOST}` }
  check('身份和社区都对：可写', refusalOf(ready), null)
  check('wss 形式的 origin 也认', refusalOf({ ...ready, origin: `wss://${HOST}` }), null)
  check('没连上：只读', refusalOf({ ...ready, status: 'connecting' }), '社区还没连上')
  check('别的身份：只读', refusalOf({ ...ready, viewer: 'c3'.repeat(32) }).includes('不是这条记录的 owner'), true)
  check('别的社区：只读', refusalOf({ ...ready, origin: 'https://other.example' }).includes('不是'), true)
}

console.log('3. 登记：只加 runtime，内容一字不改')
{
  const plan = planOf(record())
  check('旧记录给出「登记」', plan.action, 'list')
  check('content 原样', plan.event.content, CONTENT)
  check('tags = d + runtime', plan.event.tags, [['d', AGENT], ['runtime', RUNTIME]])
  check('runtime 符合 Desktop 的格式', /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(RUNTIME), true)
  const extra = listingOf(record({ tags: [['d', AGENT], ['client-id', 'x'], ['alt', 'agent']] }))
  check('其他标签照留，client-id 照 Desktop 去掉', extra.tags, [['d', AGENT], ['runtime', RUNTIME], ['alt', 'agent']])
  const bare = listingOf(record({ content: JSON.stringify({ name: 'x' }) }))
  check('缺 parallelism/respond_to 时按 Desktop 补默认值', JSON.parse(bare.content), { parallelism: 1, respond_to: 'owner-only', name: 'x' })
  check('内容读不懂就不动', planOf(record({ content: 'not json' })).action, 'none')
  check('别的 runtime（Desktop 管的）不动', planOf(record({ tags: [['d', AGENT], ['runtime', 'buzz.goose/goose']] })).action, 'none')
  check('没有记录时不动', planOf(undefined).action, 'none')
}

console.log('4. 撤回：回到原来的 tags 和 content')
{
  // What the relay holds after listing: the outbox adds a client-id to every send.
  const listed = record({ tags: [['d', AGENT], ['runtime', RUNTIME], ['client-id', 'uuid-1']] })
  const plan = planOf(listed)
  check('已登记的给出「撤回」', plan.action, 'restore')
  check('撤回去掉 runtime 和旧 client-id', plan.event.tags, [['d', AGENT]])
  check('撤回后 content 不变', plan.event.content, CONTENT)
}

// A fake session: the outbox records sends and dismissals; readRemote answers
// from `relay`, which an accepted send replaces.
const fakeSession = ({ delivery = 'accepted', lands = true, reason, initial = [record()] } = {}) => {
  const relay = [...initial]
  const listeners = new Set()
  const ops = []
  const dismissed = []
  const session = {
    readRemote: async () => [...relay],
    outbox: {
      supports: (kind) => kind === 30177,
      ready: async () => {},
      send: (event) => {
        const id = `new${ops.length}`.padEnd(64, '0')
        const signed = { ...event, id, pubkey: OWNER, created_at: 200, tags: [...event.tags, ['client-id', 'uuid']] }
        ops.push({ event: signed, delivery: 'sending' })
        setTimeout(() => {
          ops[ops.length - 1] = { event: signed, delivery, ...(reason ? { error: reason } : {}) }
          if (lands) relay.push(signed)
          for (const listener of listeners) listener()
        }, 5)
        return id
      },
      snapshot: () => ops,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      dismiss: async (id) => dismissed.push(id),
    },
  }
  return { session, dismissed }
}

console.log('5. 写入后读 relay 核对')
{
  const plan = planOf(record())
  const options = { now: () => 1_000_000, wait: async () => {} }
  const ok = fakeSession()
  const accepted = await writeAndVerify(ok.session, plan.event, record(), options)
  check('relay 接受且已是新记录：成功', [accepted.landed, accepted.error], [true, null])
  check('成功后清掉本地队列里的这条', ok.dismissed.length, 1)

  const refused = fakeSession({ delivery: 'failed', lands: false, reason: 'blocked: nope' })
  const failure = await writeAndVerify(refused.session, plan.event, record(), options)
  check('被拒：失败并带上 relay 的理由', [failure.landed, failure.error], [false, 'blocked: nope'])
  check('被拒的本地操作被清掉，不会被当成记录读回', refused.dismissed.length, 1)

  const unconfirmed = fakeSession({ delivery: 'unknown', lands: true })
  const unknown = await writeAndVerify(unconfirmed.session, plan.event, record(), options)
  check('没等到回执但 relay 上已是新记录：按成功报', [unknown.landed, unknown.error], [true, null])

  const waits = []
  const sameSecond = fakeSession()
  await writeAndVerify(sameSecond.session, plan.event, record({ created_at: 1000 }), { now: () => 1_000_400, wait: async (ms) => waits.push(ms) })
  check('与现有记录同一秒：先等到下一秒再发', waits, [600])

  const future = await writeAndVerify(fakeSession().session, plan.event, record({ created_at: 2000 }), options)
  check('现有记录比本机钟晚很多：不写', future.landed, false)
}

console.log('6. 等待可以被取消')
{
  const stuck = { snapshot: () => [{ event: { id: 'x' }, delivery: 'sending' }], subscribe: () => () => {} }
  const controller = new AbortController()
  const waiting = waitDelivery(stuck, 'x', controller.signal)
  controller.abort()
  check('取消后不再挂着', await waiting.then(() => 'ok', (e) => e.message), '等待超时或页面已变化')
}

// A new agent's profile as buzz-wake's installer publishes it: signed by the
// agent, with your attestation as BUZZ_AUTH_TAG.
const ATTESTATION = ['auth', OWNER, '', 'ab'.repeat(64)]
const profile = (fields = {}) => ({
  id: 'a0'.repeat(32),
  kind: 0,
  pubkey: AGENT,
  created_at: 50,
  content: JSON.stringify({ display_name: '新助手', about: 'x' }),
  tags: [ATTESTATION],
  ...fields,
})

console.log('7. 新建：新 agent 还没有记录')
{
  const plan = planOf(undefined, profile())
  check('资料带着你的授权：给出「新建」', plan.action, 'create')
  check('content 和 Desktop 新建时一字不差', plan.event.content, '{"parallelism":1,"respond_to":"owner-only","name":"新助手"}')
  check('tags = d + runtime', plan.event.tags, [['d', AGENT], ['runtime', RUNTIME]])
  check('名字取资料的 display_name，没有时取 name', JSON.parse(planOf(undefined, profile({ content: '{"name":"helper"}' })).event.content).name, 'helper')
  check('TARGET.name 优先（去掉首尾空白）', JSON.parse(planOf(undefined, profile(), { ...TARGET, name: ' 自定义 ' }).event.content).name, '自定义')
  check('资料和 TARGET 都没有名字：不动', planOf(undefined, profile({ content: '{}' })).action, 'none')
  check('查不到资料：不动', planOf(undefined, undefined).action, 'none')
  check('资料没有授权标签：不动', planOf(undefined, profile({ tags: [] })).action, 'none')
  check('授权的 owner 是别人：不动', planOf(undefined, profile({ tags: [['auth', 'c3'.repeat(32), '', 'ab'.repeat(64)]] })).action, 'none')
  check('授权标签形状不对（照 Desktop 的判断）：不动', planOf(undefined, profile({ tags: [['auth', OWNER, '']] })).action, 'none')
  check('已有记录时照旧登记，不看资料', planOf(record(), profile()).action, 'list')
  const older = profile({ id: 'b0'.repeat(32), created_at: 10, tags: [] })
  const stranger = profile({ id: 'c0'.repeat(32), pubkey: 'c3'.repeat(32), created_at: 90 })
  check('资料取 agent 自己最新的一条', profileOf([older, profile(), stranger])?.id, 'a0'.repeat(32))
}

console.log('8. 新建的写入与撤回')
{
  const plan = planOf(undefined, profile())
  const waits = []
  const empty = fakeSession({ initial: [] })
  const created = await writeAndVerify(empty.session, plan.event, undefined, { now: () => 1_000_000, wait: async (ms) => waits.push(ms) })
  check('没有旧记录：不等，直接发，relay 上已是新记录', [created.landed, created.error, waits], [true, null, []])
  check('成功后清掉本地队列里的这条', empty.dismissed.length, 1)
  // What the relay then holds: the outbox added a client-id.
  const listed = record({ content: plan.event.content, tags: [...plan.event.tags, ['client-id', 'uuid-1']] })
  const restore = planOf(listed, profile())
  check('新建的也能撤回：只剩 d，content 不变', [restore.action, restore.event.tags, restore.event.content], ['restore', [['d', AGENT]], plan.event.content])
}

console.log('9. 加载插件不写任何东西')
{
  const registered = []
  let sends = 0
  const ctx = {
    react: {},
    pages: { register: (page) => registered.push(page) },
    relay: { snapshot: () => ({ session: { outbox: { send: () => (sends += 1) } } }), subscribe: () => () => {} },
  }
  apply(ctx)
  check('只注册一个页面', registered.map((page) => [page.id, page.title]), [['main', 'buzz-wake 登记']])
  check('没有发事件', sends, 0)
  check('需要的服务', inject, ['react', 'pages', 'relay'])
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
