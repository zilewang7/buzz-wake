#!/usr/bin/env node
// Tests for the Buzz Desktop plugin in tools/desktop-bridge: the records it
// writes and when it may, how it reads buzz-wake's snapshot into a status,
// what it registers, and how it answers Desktop's Delete.
//
//   node tests/desktop-bridge.mjs

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFakeReact, createFakeUi, findAll, render, textOf } from './fixtures/fake-react.mjs'
import { createFakeSpawn } from './fixtures/fake-spawn.mjs'
import { npubFromHex } from '../lib/nostr-key.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DIR = join(HERE, '..', 'tools', 'desktop-bridge')
const plugin = await import(join(DIR, 'plugin.js'))
const {
  PLUGIN_ID,
  TYPE_ID,
  RUNTIME,
  STRINGS,
  t,
  resolveLang,
  ago,
  span,
  headOf,
  profileOf,
  listingOf,
  planOf,
  refusalOf,
  waitDelivery,
  writeAndVerify,
  parseSnapshot,
  targetsOf,
  statusOf,
  describeStatus,
  workingOf,
  createSnapshotStore,
  createArchiveMemory,
  undoDecision,
  removeMessage,
  ARCHIVE_UNDO_WINDOW_S,
  inject,
  apply,
  canAct,
  createLineFramer,
  parseActLine,
  actOutcome,
  startAct,
  quietHoursText,
  ruleRequest,
  ruleDeleteRequest,
  defaultRequest,
  resumeRequest,
  accessRequest,
  actionRequest,
  undoRequest,
  createTasks,
  validateRoute,
  pageTarget,
  routedAgent,
  verdictOf,
  receivingOf,
  faOf,
  problemsOf,
  worstLevel,
  sessionTitle,
  sessionDetail,
  errorText,
  taskText,
  visibleSessions,
  doingOf,
  routingRows,
  channelName,
  selectorText,
  targetText,
  pickerChoices,
  channelsToAdd,
  pubkeyFrom,
  npubOf,
  shortNpub,
  AccessCard,
  ResumeCard,
  hourOptions,
  terminalOptions,
  stepProblems,
  alertOf,
  createAlerts,
  PageBadge,
} = plugin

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

const AGENT = 'a1'.repeat(32)
const OWNER = 'b2'.repeat(32)
const HOST = 'relay.example'
const TARGET = { agent: AGENT, owner: OWNER, host: HOST }
// The shape Buzz 0.5 wrote: no runtime tag.
const CONTENT = JSON.stringify({ name: 'frontend', persona_id: 'p', parallelism: 1, respond_to: 'anyone', respond_to_allowlist: ['c3'.repeat(32)] })
const record = (fields = {}) => ({ id: 'e1'.repeat(32), kind: 30177, pubkey: OWNER, created_at: 100, content: CONTENT, tags: [['d', AGENT]], ...fields })

console.log('1. 插件和类型的键')
{
  const manifest = JSON.parse(readFileSync(join(DIR, 'manifest.json'), 'utf8'))
  check('manifest id 就是插件 id', manifest.id, PLUGIN_ID)
  check('runtime = 插件 id/类型 id，正是 agent 记录里的那个', RUNTIME, 'buzzwake.bridge/terminal')
  check('类型 id', TYPE_ID, 'terminal')
  check('runtime 符合 Desktop 的格式', /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(RUNTIME), true)
  check('只声明一个本机命令：buzzwake desktop snapshot', manifest.host.commands.map(({ id, program, args }) => [id, program, args]), [['snapshot', 'buzzwake', ['desktop', 'snapshot']]])
  check('输出上限够放多个 profile', manifest.host.commands[0].maxOutputBytes >= 65536, true)
  check('不读文件、不连网：只有本机命令和本机进程', Object.keys(manifest.host), ['commands', 'processes'])
  check('只起一个进程：buzzwake desktop act，参数写死', manifest.host.processes.map(({ id, program, args }) => [id, program, args]), [['act', 'buzzwake', ['desktop', 'act']]])
  check('要求 1.0.19 起', manifest.minBuzzVersion, '1.0.19')
  check('manifest 没有 Desktop 不认的字段', Object.keys(manifest).every((key) => ['id', 'name', 'apiVersion', 'minBuzzVersion', 'description', 'host'].includes(key)), true)
}

console.log('2. 只认目标那条记录')
{
  const older = record({ id: 'f0'.repeat(32), created_at: 90 })
  const newest = record({ created_at: 100 })
  const otherAuthor = record({ pubkey: 'c3'.repeat(32), created_at: 200 })
  const otherAgent = record({ tags: [['d', 'd4'.repeat(32)]], created_at: 300 })
  const otherKind = record({ kind: 30175, created_at: 400 })
  check('只取 owner 写的、d 是目标 agent 的 30177 中最新的', headOf([older, newest, otherAuthor, otherAgent, otherKind], TARGET)?.created_at, 100)
  check('同一秒时取 id 较小的（NIP-01）', headOf([record({ id: 'ff'.repeat(32) }), record({ id: '00'.repeat(32) })], TARGET).id, '00'.repeat(32))
  check('没有记录时为空', headOf([otherAgent], TARGET), undefined)
}

console.log('3. 只在对的身份和社区里可写')
{
  const ready = { status: 'ready', session: {}, viewer: OWNER, origin: `https://${HOST}` }
  check('身份和社区都对：可写', refusalOf(ready, TARGET), null)
  check('wss 形式的 origin 也认', refusalOf({ ...ready, origin: `wss://${HOST}` }, TARGET), null)
  check('没连上：只读', refusalOf({ ...ready, status: 'connecting' }, TARGET).code, 'refuse.offline')
  check('别的身份：只读', refusalOf({ ...ready, viewer: 'c3'.repeat(32) }, TARGET).code, 'refuse.viewer')
  check('别的社区：只读', refusalOf({ ...ready, origin: 'https://other.example' }, TARGET), { code: 'refuse.community', params: { host: 'other.example', want: HOST } })
  check('buzz-wake 不知道 owner：只读', refusalOf(ready, { ...TARGET, owner: null }).code, 'refuse.noOwner')
}

console.log('4. 登记：只加 runtime，内容一字不改')
{
  const plan = planOf(record(), null, TARGET)
  check('旧记录给出「登记」', plan.action, 'list')
  check('content 原样', plan.event.content, CONTENT)
  check('tags = d + runtime', plan.event.tags, [['d', AGENT], ['runtime', RUNTIME]])
  const extra = listingOf(record({ tags: [['d', AGENT], ['client-id', 'x'], ['alt', 'agent']] }))
  check('其他标签照留，client-id 照 Desktop 去掉', extra.tags, [['d', AGENT], ['runtime', RUNTIME], ['alt', 'agent']])
  const bare = listingOf(record({ content: JSON.stringify({ name: 'x' }) }))
  check('缺 parallelism/respond_to 时按 Desktop 补默认值', JSON.parse(bare.content), { parallelism: 1, respond_to: 'owner-only', name: 'x' })
  check('内容读不懂就不动', planOf(record({ content: 'not json' }), null, TARGET), { action: 'none', reason: 'unreadable' })
  check('别的 runtime（Desktop 管的）不动', planOf(record({ tags: [['d', AGENT], ['runtime', 'buzz.goose/goose']] }), null, TARGET), { action: 'none', reason: 'other-runtime', runtime: 'buzz.goose/goose' })
}

console.log('5. 撤回：回到原来的 tags 和 content')
{
  // What the relay holds after listing: the outbox adds a client-id to every send.
  const listed = record({ tags: [['d', AGENT], ['runtime', RUNTIME], ['client-id', 'uuid-1']] })
  const plan = planOf(listed, null, TARGET)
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

console.log('6. 写入后读 relay 核对')
{
  const plan = planOf(record(), null, TARGET)
  const phases = []
  const options = { now: () => 1_000_000, wait: async () => {}, onPhase: (phase) => phases.push(phase) }
  const ok = fakeSession()
  const accepted = await writeAndVerify(ok.session, plan.event, record(), TARGET, options)
  check('relay 接受且已是新记录：成功', [accepted.landed, accepted.error], [true, null])
  check('成功后清掉本地队列里的这条', ok.dismissed.length, 1)
  check('进度依次是发送、等确认、回读', phases, ['sending', 'waiting', 'checking'])

  const refused = fakeSession({ delivery: 'failed', lands: false, reason: 'blocked: nope' })
  const failure = await writeAndVerify(refused.session, plan.event, record(), TARGET, options)
  check('被拒：失败并带上 relay 的理由', [failure.landed, failure.error], [false, { code: 'err.verify', params: { error: 'blocked: nope' } }])
  check('被拒的本地操作被清掉，不会被当成记录读回', refused.dismissed.length, 1)

  const unconfirmed = fakeSession({ delivery: 'unknown', lands: true })
  const unknown = await writeAndVerify(unconfirmed.session, plan.event, record(), TARGET, options)
  check('没等到回执但 relay 上已是新记录：按成功报', [unknown.landed, unknown.error], [true, null])

  const silent = fakeSession({ delivery: 'accepted', lands: false })
  const unchanged = await writeAndVerify(silent.session, plan.event, record(), TARGET, options)
  check('回执说收了但 relay 上没变：按失败报', [unchanged.landed, unchanged.error], [false, { code: 'err.unchanged' }])

  const waits = []
  const sameSecond = fakeSession()
  await writeAndVerify(sameSecond.session, plan.event, record({ created_at: 1000 }), TARGET, { now: () => 1_000_400, wait: async (ms) => waits.push(ms) })
  check('与现有记录同一秒：先等到下一秒再发', waits, [600])

  const future = await writeAndVerify(fakeSession().session, plan.event, record({ created_at: 2000 }), TARGET, options)
  check('现有记录比本机钟晚很多：不写', [future.landed, future.error], [false, { code: 'err.clock' }])

  const unsupported = await writeAndVerify({ outbox: { supports: () => false } }, plan.event, record(), TARGET, options)
  check('社区不支持 30177：不写', unsupported.error, { code: 'err.unsupported' })
}

console.log('7. 等待可以被取消')
{
  const stuck = { snapshot: () => [{ event: { id: 'x' }, delivery: 'sending' }], subscribe: () => () => {} }
  const controller = new AbortController()
  const waiting = waitDelivery(stuck, 'x', controller.signal)
  controller.abort()
  check('取消后不再挂着', await waiting.then(() => 'ok', (error) => error.code), 'err.timeout')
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

console.log('8. 新建：新 agent 还没有记录')
{
  const plan = planOf(undefined, profile(), TARGET)
  check('资料带着你的授权：给出「新建」', [plan.action, plan.name], ['create', '新助手'])
  check('content 和 Desktop 新建时一字不差', plan.event.content, '{"parallelism":1,"respond_to":"owner-only","name":"新助手"}')
  check('tags = d + runtime', plan.event.tags, [['d', AGENT], ['runtime', RUNTIME]])
  check('名字取资料的 display_name，没有时取 name', planOf(undefined, profile({ content: '{"name":"helper"}' }), TARGET).name, 'helper')
  check('资料没有名字：不动', planOf(undefined, profile({ content: '{}' }), TARGET), { action: 'none', reason: 'no-name' })
  check('查不到资料：不动', planOf(undefined, undefined, TARGET), { action: 'none', reason: 'no-profile' })
  check('资料没有授权标签：不动', planOf(undefined, profile({ tags: [] }), TARGET), { action: 'none', reason: 'not-attested' })
  check('授权的 owner 是别人：不动', planOf(undefined, profile({ tags: [['auth', 'c3'.repeat(32), '', 'ab'.repeat(64)]] }), TARGET).action, 'none')
  check('授权标签形状不对（照 Desktop 的判断）：不动', planOf(undefined, profile({ tags: [['auth', OWNER, '']] }), TARGET).action, 'none')
  check('已有记录时照旧登记，不看资料', planOf(record(), profile(), TARGET).action, 'list')
  const older = profile({ id: 'b0'.repeat(32), created_at: 10, tags: [] })
  const stranger = profile({ id: 'c0'.repeat(32), pubkey: 'c3'.repeat(32), created_at: 90 })
  check('资料取 agent 自己最新的一条', profileOf([older, profile(), stranger], AGENT)?.id, 'a0'.repeat(32))
}

console.log('9. 新建的写入与撤回')
{
  const plan = planOf(undefined, profile(), TARGET)
  const waits = []
  const empty = fakeSession({ initial: [] })
  const created = await writeAndVerify(empty.session, plan.event, undefined, TARGET, { now: () => 1_000_000, wait: async (ms) => waits.push(ms) })
  check('没有旧记录：不等，直接发，relay 上已是新记录', [created.landed, created.error, waits], [true, null, []])
  const listed = record({ content: plan.event.content, tags: [...plan.event.tags, ['client-id', 'uuid-1']] })
  const restore = planOf(listed, profile(), TARGET)
  check('新建的也能撤回：只剩 d，content 不变', [restore.action, restore.event.tags, restore.event.content], ['restore', [['d', AGENT]], plan.event.content])
}

// What `buzzwake desktop snapshot` prints for one healthy profile.
const healthy = (fields = {}) => ({
  slug: 'default',
  agent: AGENT,
  owner: OWNER,
  relay: `wss://${HOST}`,
  intake: 'subscribe',
  respond_to: 'anyone',
  peers: 0,
  provider: { running: true },
  sidecar: { running: false },
  subscription: { state: 'live', live: 4, members: 4, last_live_at: 990, reconnects_24h: 3, stale: false, problem: null },
  backfill: { last_ok_at: 950, error_at: null },
  receipts_24h: { added: 1, removed: 1, failed: 0 },
  fa: { grant: false, requires_nip_fi: false },
  channels: [{ id: 'c1', name: 'general', selectors: ['session:aaaa1111'], resume: 'auto', to: [{ session: 'aaaa1111', cwd: '~/w', state: 'live', working_since: null, pending: 0 }] }],
  default_route: { selector: 'newest', to: [] },
  sessions: { live: 1, dormant: 0 },
  resume: { mode: 'auto' },
  warnings: [],
  ...fields,
})

console.log('10. 读 buzz-wake 的快照')
{
  check('乱码：读不到', parseSnapshot('oops'), null)
  check('空：读不到', parseSnapshot(null), null)
  check('别的版本：读不到', parseSnapshot('{"version":2,"profiles":[]}'), null)
  check('命令自己报错：留下原因，profiles 为空', parseSnapshot('{"version":1,"error":"boom"}'), { version: 1, error: 'boom', profiles: [] })
  const snapshot = parseSnapshot(JSON.stringify({ version: 1, profiles: [healthy(), { slug: 'x', error: 'timeout' }, healthy({ agent: 'nope' })] }))
  check('只把有公钥的 profile 当写入目标', targetsOf(snapshot), [{ agent: AGENT, owner: OWNER, host: HOST, slug: 'default' }])
  check('owner 不像公钥时当作不知道', targetsOf({ profiles: [healthy({ owner: 'x' })] })[0].owner, null)
}

console.log('11. 一句话的状态')
{
  check('一切正常：在线', statusOf(healthy()), { tone: 'ok', code: 'online', params: { live: 4, members: 4 } })
  check('provider 没跑：故障', statusOf(healthy({ provider: { running: false } })).code, 'down')
  check('订阅被拒或熔断：注意（补拉还在）', statusOf(healthy({ subscription: { ...healthy().subscription, problem: 'auth-rejected' } })), { tone: 'warn', code: 'broken' })
  check('断线重连中：注意', statusOf(healthy({ subscription: { ...healthy().subscription, state: 'down' } })).code, 'connecting')
  check('状态来自上一个进程：当作重连中', statusOf(healthy({ subscription: { ...healthy().subscription, stale: true } })).code, 'connecting')
  check('部分频道在线：注意，带上数字', statusOf(healthy({ subscription: { ...healthy().subscription, live: 3 } })), { tone: 'warn', code: 'partial', params: { live: 3, members: 4 } })
  const busy = healthy({ default_route: { selector: 'newest', to: [{ session: 'bbbb2222', state: 'live', working_since: 900, pending: 0 }] } })
  check('有会话正在处理：正在处理', [statusOf(busy).code, statusOf(busy).target.session], ['working', 'bbbb2222'])
  check('正在处理的取开始得最早的', workingOf(healthy({ channels: [{ to: [{ session: 'late', working_since: 950 }, { session: 'early', working_since: 900 }] }] })).session, 'early')
  check('acp 模式看 sidecar', statusOf(healthy({ intake: 'acp', subscription: null, sidecar: { running: true } })).code, 'online-acp')
  check('acp 模式 sidecar 没跑：故障', statusOf(healthy({ intake: 'acp', subscription: null, sidecar: { running: false } })).code, 'down')
  check('profile 读失败：未知', statusOf({ error: 'timeout' }).tone, 'unknown')
  const read = { snapshot: { profiles: [healthy()] }, at: 1000, failedAt: 0 }
  check('这台 Mac 不跑它：说不在这台 Mac 上', describeStatus('en', read, 'c3'.repeat(32), 1000).title, t('en', 'status.elsewhere'))
  check('读不到快照：说读不到 buzz-wake', describeStatus('zh', { snapshot: null }, AGENT, 1000).title, '读不到 buzz-wake')
  check('命令报错的快照：也说读不到', describeStatus('en', { snapshot: { error: 'x', profiles: [] } }, AGENT, 1000).tone, 'unknown')
  check('正在处理的文案带时长', describeStatus('zh', { snapshot: { profiles: [busy] } }, AGENT, 1080).title, '正在处理 · 3 分钟')
}

console.log('12. 中英文案')
{
  const keys = (lang) => Object.keys(STRINGS[lang]).sort()
  check('中英文的键一一对应', keys('zh'), keys('en'))
  const holes = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
  const mismatched = Object.keys(STRINGS.en).filter((key) => JSON.stringify(holes(STRINGS.en[key])) !== JSON.stringify(holes(STRINGS.zh[key])))
  check('每条文案的占位符中英一致', mismatched, [])
  // The record dialog names the field it adds on purpose; nothing else shows config syntax.
  const jargon = ['en', 'zh'].flatMap((lang) => Object.entries(STRINGS[lang]).filter(([key, text]) => key !== 'dialog.content.defaults' && /\bnewest\b|selector|session:|respond_to/.test(text)).map(([key]) => `${lang}:${key}`))
  check('文案说用途和结果，不出现 newest、selector、session:、respond_to', jargon, [])
  check('自己选的语言优先', [resolveLang('en', ['zh-CN']), resolveLang('zh', ['en-US'])], ['en', 'zh'])
  check('跟随系统：中文系统用中文，其余用英文', [resolveLang('auto', ['zh-Hans-CN']), resolveLang('auto', ['en-GB', 'fr'])], ['zh', 'en'])
  check('占位符填进去', t('en', 'st.pending', { n: 2 }), '2 waiting')
  check('缺的值保持原样', t('en', 'st.pending'), '{n} waiting')
  check('时间：刚刚、分钟前、小时前、天前', [ago('en', 30), ago('zh', 120), ago('en', 7200), ago('zh', 90000)], ['just now', '2 分钟前', '2 h ago', '1 天前'])
  check('时长：分钟、小时、天（不足十天带一位小数）', [span('en', 59), span('zh', 7200), span('en', 3.3 * 86400)], ['1 min', '2 小时', '3.3 days'])
}

console.log('13. 快照的读取节奏')
{
  let runs = 0
  let answer = JSON.stringify({ version: 1, profiles: [healthy()] })
  const store = createSnapshotStore(async () => {
    runs += 1
    return answer
  }, { interval: 30, now: () => 1000 })
  check('没人看时不读', runs, 0)
  const stop = store.subscribe(() => {})
  await new Promise((resolve) => setTimeout(resolve, 5))
  check('有人看就读一次', [runs, store.get().snapshot.profiles.length], [1, 1])
  await new Promise((resolve) => setTimeout(resolve, 80))
  check('之后按间隔再读', runs >= 2, true)
  answer = null
  await store.refresh()
  check('读失败时保留上一次的结果，并记下失败时间', [Boolean(store.get().snapshot), store.get().failedAt], [true, 1000])
  stop()
  const after = runs
  await new Promise((resolve) => setTimeout(resolve, 80))
  check('没人看了就停', runs, after)
  let concurrent = 0
  let peak = 0
  const slow = createSnapshotStore(async () => {
    concurrent += 1
    peak = Math.max(peak, concurrent)
    await new Promise((resolve) => setTimeout(resolve, 20))
    concurrent -= 1
    return null
  })
  await Promise.all([slow.refresh(), slow.refresh(), slow.refresh()])
  check('同一时间只跑一次命令', peak, 1)

  let clock = 1000
  let hiddenRuns = 0
  const hidden = createSnapshotStore(async () => {
    hiddenRuns += 1
    return JSON.stringify({ version: 1, profiles: [] })
  }, { interval: 20, hiddenInterval: 60_000, visible: () => false, now: () => clock })
  const stopHidden = hidden.subscribe(() => {})
  await new Promise((resolve) => setTimeout(resolve, 90))
  check('Buzz 藏起来时：上次读完不到 60 秒就不读', hiddenRuns, 1)
  clock += 60
  await new Promise((resolve) => setTimeout(resolve, 40))
  check('满 60 秒再读一次', hiddenRuns, 2)
  stopHidden()
}

console.log('14. Delete 的隐藏：撤还是不撤')
{
  const memory = createArchiveMemory()
  memory.note(AGENT, 'not-archived', 1000)
  memory.note(AGENT, 'archived', 1005)
  memory.note(AGENT, 'unknown', 1006)
  check('只记最近一次「未隐藏」的时间', memory.lastClear(AGENT), 1000)
  check('没见过的 agent 没有记录', memory.lastClear('c3'.repeat(32)), null)
  check('刚才还没隐藏、现在隐藏了：是这次 Delete 干的，撤', undoDecision({ state: 'archived', lastClear: 1000, now: 1010, sameCommunity: true }), 'undo')
  check('一直是隐藏的：原来就有，不撤', undoDecision({ state: 'archived', lastClear: null, now: 1010, sameCommunity: true }), 'keep')
  check('很久以前没隐藏过：不算这次的，不撤', undoDecision({ state: 'archived', lastClear: 1000, now: 1000 + ARCHIVE_UNDO_WINDOW_S + 1, sameCommunity: true }), 'keep')
  check('没隐藏：什么都不用做', undoDecision({ state: 'not-archived', lastClear: 1000, now: 1010, sameCommunity: true }), 'none')
  check('不是当前社区：不碰', undoDecision({ state: 'archived', lastClear: 1000, now: 1010, sameCommunity: false }), 'none')
  for (const lang of ['en', 'zh']) {
    const text = removeMessage(lang, 'undone')
    check(`${lang}：拒绝原因点名别点 Remove from Buzz anyway`, text.includes('Remove from Buzz anyway'), true)
    check(`${lang}：拒绝原因说隐藏已撤销`, text.includes(t(lang, 'remote.remove.undone')), true)
    // As Desktop 1.0.19 shows it: name first, its own sentence after.
    const shown = `frontend was hidden in this community, but couldn't be shut down: ${text.replace(/\.$/, '')}. It may still be running.`
    check(`${lang}：放进 Desktop 的提示里，不会出现「。.」或「..」`, /[。.]\./.test(shown), false)
  }
  check('撤销失败时带上原因', removeMessage('en', 'failed', 'relay said no').includes('relay said no'), true)
}

// A Desktop stand-in: what apply registers, and the archive state it sees.
const fakeArchives = (initial) => {
  let state = initial
  const listeners = new Set()
  const requests = []
  return {
    supported: true,
    writable: true,
    state: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    refresh: async () => {
      for (const listener of listeners) listener()
    },
    ensure: async () => {},
    request: async (action, target) => {
      requests.push([action, target])
      if (action === 'unarchive' && fakeArchives.refuse) throw new Error('relay said no')
      state = action === 'archive' ? 'archived' : 'not-archived'
      for (const listener of listeners) listener()
    },
    set(next) {
      state = next
      for (const listener of listeners) listener()
    },
    requests,
  }
}

const makeDesktop = (archives, { react = {}, ui, snapshot = null, spawn = createFakeSpawn().spawn, readRemote = async () => [] } = {}) => {
  const types = []
  const cards = []
  const pages = []
  const opened = []
  const categories = []
  const alerts = []
  const cleanups = []
  let sends = 0
  let commands = 0
  const reads = []
  const relay = {
    status: 'ready',
    viewer: OWNER,
    origin: `https://${HOST}`,
    session: { archives, outbox: { send: () => (sends += 1) }, readRemote: async (filters, options) => (reads.push(filters), readRemote(filters, options)) },
  }
  const ctx = {
    react,
    relay: { snapshot: () => relay, subscribe: () => () => {} },
    agents: {
      register: (type) => types.push(type),
      snapshot: () => ({ agents: [{ pubkey: AGENT, name: 'frontend', type: RUNTIME, place: 'hosted', owner: OWNER, relay: `wss://${HOST}` }] }),
    },
    settingsCards: { register: (card) => cards.push(card) },
    pages: { register: (page) => pages.push(page) },
    notifications: {
      register: (category) => {
        categories.push(category)
        return { submit: async (input) => (alerts.push(input), true) }
      },
    },
    host: {
      runCommand: async () => {
        commands += 1
        return typeof snapshot === 'function' ? snapshot() : snapshot
      },
      spawn,
    },
    navigation: { open: async (target) => opened.push(target) },
    reflect: { get: (name) => (name === 'ui' ? ui : undefined) },
    effect: (start) => cleanups.push(start()),
  }
  apply(ctx)
  return { types, cards, pages, opened, reads, categories, alerts, sends: () => sends, commands: () => commands, stop: () => cleanups.forEach((cleanup) => typeof cleanup === 'function' && cleanup()) }
}

const LANG = resolveLang('auto', [...(globalThis.navigator?.languages ?? []), globalThis.navigator?.language].filter(Boolean))

console.log('15. 加载插件：注册了什么，写了什么')
{
  const archives = fakeArchives('not-archived')
  const desktop = makeDesktop(archives)
  const [type] = desktop.types
  check('需要的服务', inject, ['react', 'relay', 'agents', 'settingsCards', 'host', 'navigation', 'pages', 'notifications'])
  check('注册一个托管类型', [desktop.types.length, type.id, Boolean(type.remote)], [1, TYPE_ID, true])
  check('托管类型该有的四步都在', ['provision', 'activate', 'profile', 'remove'].map((step) => typeof type.remote[step]), ['function', 'function', 'function', 'function'])
  check('没有 Desktop 禁止托管类型带的东西', [type.run, type.models, type.timeoutMs], [undefined, undefined, undefined])
  check('卡片副标题', type.summary({}), t(LANG, 'type.summary'))
  check('改名换头像的入口藏起来', type.ProfileActions({ children: 'x' }), null)
  check('不挂底栏：Desktop 把它当浮层压在内容上，状态已在标签顶部', type.PanelFooter, undefined)
  check('标签：settings 角色的一个，再加概况页', type.tabs.map((tab) => [tab.id, tab.role ?? null]), [['identity', 'settings'], ['overview', null]])
  const [page] = desktop.pages
  check('注册一个页面：manager，固定在侧栏，铺满宽度', [desktop.pages.length, page.id, page.title, page.primary, page.layout], [1, 'manager', 'buzz-wake', true, 'workspace'])
  check('页面图标是 Desktop 认的 data:image', /^data:image\/[\w.+-]+(?:;[^,]*)?,/i.test(page.icon), true)
  check('图标是单色 currentColor 的 SVG：Desktop 会按主题着色', decodeURIComponent(page.icon).includes('stroke="currentColor"'), true)
  check('深链：route 版本 1，带校验函数', [page.route.version, typeof page.route.validate], [1, 'function'])
  check('侧栏那一行带徽标', typeof page.badge, 'function')
  check('注册通知类别 problems，Settings → Notifications 里能单独关', desktop.categories, [{ id: 'problems', label: t(LANG, 'notify.category') }])
  check('设置卡在 Plugins 分组', desktop.cards.map((card) => [card.id, card.title, card.group]), [['setup', 'buzz-wake', 'Plugins']])
  check('加载时没有发事件', desktop.sends(), 0)
  check('加载时没有动隐藏状态', archives.requests, [])
  check('加载时不跑本机命令（后台检查 10 秒后才开始）', desktop.commands(), 0)
  const refusals = await Promise.all([
    type.remote.provision({ name: 'x', community: `wss://${HOST}` }).then(() => 'ok', (error) => error.message),
    type.remote.profile({ pubkey: AGENT, name: 'y' }).then(() => 'ok', (error) => error.message),
  ])
  check('在 Desktop 里新建：拒绝，并说去终端', refusals[0], t(LANG, 'remote.create'))
  check('在 Desktop 里改名：拒绝', refusals[1], t(LANG, 'remote.profile', { name: 'frontend' }))
  desktop.stop()
}

console.log('16. Delete：撤销这次的隐藏，然后拒绝')
{
  const signal = new AbortController().signal
  const remove = (desktop) => desktop.types[0].remote.remove({ pubkey: AGENT, community: `wss://${HOST}`, signal }).then(() => 'removed', (error) => error.message)

  const archives = fakeArchives('not-archived')
  const desktop = makeDesktop(archives)
  archives.set('archived') // Desktop's Delete, a moment before it asks us
  const answer = await remove(desktop)
  check('拒绝删除', answer === 'removed', false)
  check('以你的身份撤销了这次隐藏', archives.requests, [['unarchive', AGENT]])
  check('现在不再隐藏', archives.state(), 'not-archived')
  check('原因说隐藏已撤销、别点 Remove from Buzz anyway', answer, removeMessage(LANG, 'undone'))
  desktop.stop()

  const before = fakeArchives('archived')
  const old = makeDesktop(before)
  const kept = await remove(old)
  check('早就隐藏的：不撤，照样拒绝', [before.requests, kept], [[], removeMessage(LANG, 'kept')])
  old.stop()

  const failing = fakeArchives('not-archived')
  const broken = makeDesktop(failing)
  failing.set('archived')
  fakeArchives.refuse = true
  const failedAnswer = await remove(broken)
  fakeArchives.refuse = false
  check('撤销失败：照样拒绝，并说怎么手动撤销', failedAnswer, removeMessage(LANG, 'failed', 'relay said no'))
  broken.stop()

  const plain = makeDesktop({ supported: false })
  check('社区不支持隐藏：直接拒绝', await remove(plain), removeMessage(LANG, 'none'))
  plain.stop()
}

const h = createFakeReact().createElement

console.log('17. 视图能渲染出来')
{
  const desktop = makeDesktop(fakeArchives('not-archived'), {
    react: createFakeReact(),
    ui: createFakeUi(),
    snapshot: JSON.stringify({ version: 1, profiles: [healthy()] }),
  })
  await plugin.store.refresh()
  const [type] = desktop.types
  const agent = { pubkey: AGENT, name: 'frontend', owner: OWNER, relay: `wss://${HOST}` }
  const identity = textOf(render(h(type.tabs[0].component, { agent })))
  check('Identity 标签：显示运行在这台 Mac 和撤回入口', [identity.includes(t(LANG, 'id.runsOn.here', { slug: 'default' })), identity.includes(t(LANG, 'action.restore'))], [true, true])
  const overview = textOf(render(h(type.tabs[1].component, { agent })))
  check('概况标签：显示一句话的状态', overview.includes(t(LANG, 'status.online')), true)
  desktop.stop()
}

// `buzzwake desktop snapshot` with act, every field the manager reads,
// with synthetic keys, ids and names.
const ACT_SNAPSHOT = JSON.parse(readFileSync(join(HERE, 'fixtures', 'desktop-snapshot-act.json'), 'utf8'))
const [FULL, TROUBLED] = ACT_SNAPSHOT.profiles
const sessionId = (n) => FULL.session_list[n - 1].id

console.log('18. act：只有 CLI 声明了才能改')
{
  check('快照带 act: 1：可以改', canAct(ACT_SNAPSHOT), true)
  check('旧 CLI 的快照没有 act：只读', canAct({ version: 1, profiles: [healthy()] }), false)
  check('别的 act 版本：只读', canAct({ ...ACT_SNAPSHOT, act: 2 }), false)
  check('读不到快照：只读', canAct(null), false)
}

console.log('19. act：按行读输出')
{
  const lines = []
  const framer = createLineFramer((line) => lines.push(line))
  framer.push('{"type":"progress","st')
  framer.push('ep":"restarting"}\n{"type":"res')
  framer.push('ult","ok":true}\n\n')
  check('一行被切成几块：拼回整行，空行跳过', lines, ['{"type":"progress","step":"restarting"}', '{"type":"result","ok":true}'])
  framer.push('{"type":"result"')
  framer.end()
  check('最后一行没有换行：结束时交出', lines.at(-1), '{"type":"result"')
  check('不是 JSON 或没有 type 的行：不算', [parseActLine('oops'), parseActLine('[1]'), parseActLine('{"ok":true}')], [null, null, null])
}

console.log('20. act：结果和错误码')
{
  const ok = { type: 'result', ok: true, changed: true, revision: 'r2' }
  check('有成功的 result 且退出 0：成功', actOutcome({ result: ok, exit: 0 }), { ok: true, result: ok })
  check('result 说失败：用它的 code 和 params', actOutcome({ result: { type: 'result', ok: false, error: { code: 'has-pending', params: { pending: 2 } } }, exit: 1 }), { ok: false, error: { code: 'has-pending', params: { pending: 2 } } })
  check('result 说成功但退出码不是 0：不算成功', actOutcome({ result: ok, exit: 1 }).error, { code: 'bad-exit', params: { exit: 1 } })
  check('没有 result 就退出了：no-result，带退出码', actOutcome({ exit: 1 }).error, { code: 'no-result', params: { exit: 1 } })
  check('没有 result、退出 2：请求不合法', actOutcome({ exit: 2 }).error.code, 'invalid')
  check('取消了：cancelled', actOutcome({ exit: null, cancelled: true }).error.code, 'cancelled')
  check('取消前已经给出 result：以 result 为准', actOutcome({ result: ok, exit: 0, cancelled: true }).ok, true)
  check('进程起不来：cannot-start，带宿主的原因', actOutcome({ spawnError: 'Process is not declared' }).error, { code: 'cannot-start', params: { message: 'Process is not declared' } })
}

console.log('21. act：跑一次请求')
{
  const request = { act: 1, profile: 'default', op: 'services.restart' }
  const progress = []
  const fake = createFakeSpawn((asked) => ({
    chunk: 7,
    lines: [
      { type: 'progress', step: 'restarting', params: {} },
      'not json',
      { type: 'progress', step: 'waiting-provider', params: {} },
      { type: 'result', ok: true, changed: true, running: true },
    ],
    exit: 0,
  }))
  const outcome = await startAct(fake.spawn, request, { onProgress: (line) => progress.push(line.step) }).done
  check('起的是 manifest 里的 act 进程', fake.runs[0].id, 'act')
  check('先写请求，再关 stdin', [JSON.parse(fake.runs[0].input), fake.runs[0].closed], [request, true])
  check('进度按顺序交给回调，坏行跳过', progress, ['restarting', 'waiting-provider'])
  check('最后的 result 就是结果', outcome, { ok: true, result: { type: 'result', ok: true, changed: true, running: true } })

  const checks = []
  const doctor = createFakeSpawn(() => ({
    lines: [
      { type: 'progress', step: 'checking', params: {} },
      { type: 'check', name: '后台服务', status: 'fail', detail: '没在运行', action: { op: 'services.restart' } },
      { type: 'check', name: '授权', status: 'ok', detail: '还剩 3 天', action: null },
      { type: 'result', ok: true, counts: { ok: 1, warn: 0, fail: 1 } },
    ],
  }))
  const ran = await startAct(doctor.spawn, { act: 1, profile: 'default', op: 'doctor.run' }, { onCheck: (line) => checks.push([line.name, line.status]) }).done
  check('体检：每一项交给 onCheck', checks, [['后台服务', 'fail'], ['授权', 'ok']])
  check('体检：有失败项也是成功，带计数', ran.result.counts, { ok: 1, warn: 0, fail: 1 })

  const silent = await startAct(createFakeSpawn(() => ({ lines: [{ type: 'progress', step: 'x' }], exit: 1 })).spawn, request).done
  check('没给 result 就退出：失败', silent.error, { code: 'no-result', params: { exit: 1 } })
  const refused = await startAct(createFakeSpawn(() => ({ reject: 'Process is not declared' })).spawn, request).done
  check('宿主拒绝启动：失败，带原因', refused.error, { code: 'cannot-start', params: { message: 'Process is not declared' } })

  const waiting = createFakeSpawn(() => ({ lines: [{ type: 'progress', step: 'waiting-browser', params: {} }], hold: true }))
  const steps = []
  const login = startAct(waiting.spawn, { act: 1, profile: 'default', op: 'fa.login' }, { onProgress: (line) => steps.push(line.step) })
  await new Promise((resolve) => setTimeout(resolve, 10))
  login.cancel()
  const cancelled = await login.done
  check('取消：杀掉进程，结果是 cancelled', [steps, waiting.runs[0].killed, cancelled.error.code], [['waiting-browser'], true, 'cancelled'])
}

console.log('22. act：每种操作的请求')
{
  const rule = FULL.routing.rules[0]
  check('换会话：整条规则写成目标状态，保留关窗后和 from', ruleRequest('default', 'r1', { ...rule, to: [`session:${sessionId(2)}`] }), {
    act: 1, profile: 'default', op: 'routing.rule.put', base: 'r1', channel: rule.channel, to: [`session:${sessionId(2)}`], resume: 'auto', from: null,
  })
  check('删规则：按频道原值', ruleDeleteRequest('default', 'r1', 'welcome team'), { act: 1, profile: 'default', op: 'routing.rule.delete', base: 'r1', channel: 'welcome team' })
  check('其他频道：改兜底', defaultRequest('default', 'r1', 'none'), { act: 1, profile: 'default', op: 'routing.default.put', base: 'r1', selector: 'none' })
  check('关窗后：只带要改的字段', resumeRequest('default', 'r1', { quiet_hours: null }), { act: 1, profile: 'default', op: 'routing.resume.put', base: 'r1', quiet_hours: null })
  check('门禁：整块写入，名字截到 64 字，没名字写 null', accessRequest('default', 'a1', { respond_to: 'allowlist', peers: [{ pubkey: 'c3'.repeat(32), name: 'x'.repeat(70) }, { pubkey: 'e5'.repeat(32), name: '' }] }), {
    act: 1, profile: 'default', op: 'access.put', base: 'a1', respond_to: 'allowlist', peers: [{ pubkey: 'c3'.repeat(32), name: 'x'.repeat(64) }, { pubkey: 'e5'.repeat(32), name: null }],
  })
  check('健康项的操作：加上 act 和 profile', TROUBLED.health.items.map((item) => actionRequest(TROUBLED.slug, item.action)), [
    { act: 1, profile: 'reviewer', op: 'services.restart' },
    { act: 1, profile: 'reviewer', op: 'fa.login' },
  ])
  check('免打扰：文件里的 ["22:00","08:00"] 写成 22:00-08:00', [quietHoursText(['22:00', '08:00']), quietHoursText('23:00-07:30'), quietHoursText(null), quietHoursText('soon')], ['22:00-08:00', '23:00-07:30', null, null])
}

console.log('23. 撤销：用旧值再提交一次')
{
  const done = { type: 'result', ok: true, changed: true, revision: 'r2' }
  const [first, , star] = FULL.routing.rules
  const changeTarget = ruleRequest('default', FULL.routing.revision, { ...first, to: ['newest'] })
  check('换了会话：撤销写回原来的会话，基于新的 revision', undoRequest(changeTarget, FULL, done), ruleRequest('default', 'r2', first))
  const added = ruleRequest('default', FULL.routing.revision, { channel: FULL.member_channels[3].id, to: ['newest'], resume: null, from: null })
  check('新加的规则：撤销就是删掉它', undoRequest(added, FULL, done), ruleDeleteRequest('default', 'r2', FULL.member_channels[3].id))
  check('删掉的规则：撤销把它原样加回', undoRequest(ruleDeleteRequest('default', FULL.routing.revision, '*'), FULL, done), ruleRequest('default', 'r2', star))
  check('兜底：撤销写回原来的选择', undoRequest(defaultRequest('default', FULL.routing.revision, 'none'), FULL, done), defaultRequest('default', 'r2', 'newest'))
  check('关窗后：只撤销改过的字段', undoRequest(resumeRequest('default', FULL.routing.revision, { quiet_hours: null }), FULL, done), resumeRequest('default', 'r2', { quiet_hours: '22:00-08:00' }))
  check('门禁：撤销写回原来的模式和白名单', undoRequest(accessRequest('default', FULL.access.revision, { respond_to: 'owner-only', peers: [] }), FULL, done), accessRequest('default', 'r2', FULL.access))
  check('门禁没配过：撤销写回它当时的实际效果', undoRequest(accessRequest('reviewer', TROUBLED.access.revision, { respond_to: 'anyone', peers: [] }), TROUBLED, done).respond_to, 'owner-only')
  check('没有改动：不给撤销', undoRequest(changeTarget, FULL, { ...done, changed: false }), null)
  check('重启这类操作：没有撤销', undoRequest({ op: 'services.restart' }, FULL, done), null)
}

const AT = ACT_SNAPSHOT.at
const AGENT2 = TROUBLED.agent
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))
const buttonsLabelled = (tree, label) => findAll(tree, 'ui.Button', (props) => textOf(props.children) === label)
const press = (tree, label) => buttonsLabelled(tree, label)[0].props.onClick()
const visit = (agent) => ({ navigation: { target: pageTarget(agent), openingId: 'o1' } })

console.log('24. 页面的深链')
{
  check('深链参数：只认 { agent: 64 位 hex }', [validateRoute({ agent: AGENT }), validateRoute({}), validateRoute({ agent: 'x' }), validateRoute({ agent: AGENT, extra: 1 }), validateRoute([AGENT]), validateRoute(null)], [true, false, false, false, false, false])
  check('带 agent 的深链', pageTarget(AGENT), { version: 1, kind: 'page', pluginId: PLUGIN_ID, pageId: 'manager', route: { version: 1, params: { agent: AGENT } } })
  check('不带 agent：只开页面', pageTarget(), { version: 1, kind: 'page', pluginId: PLUGIN_ID, pageId: 'manager' })
  check('从这次访问读出 agent，参数不对时为 null', [routedAgent({ target: pageTarget(AGENT) }), routedAgent({ target: { ...pageTarget(), route: { version: 1, params: { agent: 'x' } } } }), routedAgent(undefined)], [AGENT, null, null])
}

console.log('25. 结论、健康和会话的文字')
{
  const read = { snapshot: ACT_SNAPSHOT, at: AT }
  const busy = verdictOf('en', read, FULL, AT)
  check('正常且在处理：说哪个目录、哪个分支的会话在处理', [busy.tone, busy.detail, busy.action], ['ok', '~/.buzz-wake · main is handling a mention.', null])
  const trouble = verdictOf('zh', read, TROUBLED, AT)
  check('有问题：说最严重的那个，并给出修复操作', [trouble.tone, trouble.title, trouble.action], ['bad', t('zh', 'warn.provider-down'), { op: 'services.restart' }])
  const old = problemsOf(healthy({ warnings: [{ code: 'pending-stuck', fix: 'buzzwake sessions', params: { count: 2 } }, { code: 'provider-down', fix: 'buzzwake restart', params: {} }] }))
  check('旧 CLI 的 warnings：照样排出轻重，没有操作', old.map((item) => [item.code, item.level, item.action]), [['provider-down', 'bad', null], ['pending-stuck', 'warn', null]])
  check('收消息：结论加断开次数、最长一次和补收', [receivingOf('en', FULL).title, receivingOf('en', FULL).detail], ['Receiving normally', '4/4 channels live. 18 disconnects in 24 h, the longest 9 min. 3 mentions sent meanwhile were caught up.'])
  check('24 小时没断过：照实说', receivingOf('zh', { ...FULL, subscription: { ...FULL.subscription, outages_24h: { count: 0, longest_s: 0 } }, backfill: { ...FULL.backfill, recovered_24h: 0 } }).detail, '4/4 个频道在线。24 小时内没断过。')
  check('后台服务停了：收不到消息', [receivingOf('en', TROUBLED).tone, receivingOf('en', TROUBLED).title], ['bad', 'Not receiving'])
  check('NIP-FA：授权和登录各还剩多久', faOf('en', FULL, AT), { tone: 'ok', detail: '3.1 days left, renews by itself. Sign-in lasts 19 days more.' })
  check('NIP-FA 要重新登录：bad', faOf('en', TROUBLED, AT), { tone: 'bad', detail: 'Needs you to sign in again.' })
  check('没用 NIP-FA：不显示这一行', faOf('en', healthy(), AT), null)
  check('侧栏的点：取所有 agent 里最坏的', [worstLevel(ACT_SNAPSHOT), worstLevel({ profiles: [FULL] }), worstLevel({ profiles: [healthy({ subscription: { ...healthy().subscription, live: 3 } })] }), worstLevel(null)], ['bad', null, 'warn', null])
  const [working, , , waiting, , , named] = FULL.session_list
  check('会话的名字：目录 · 分支；没有分支只写目录', [sessionTitle(working), sessionTitle(FULL.session_list[4])], ['~/.buzz-wake · main', '~/notes'])
  check('关着的会话：多久前用过、名字、待投数', [sessionDetail('en', waiting, AT), sessionDetail('zh', named, AT)], ['Closed · used 33 d ago · 2 waiting', '关着 · 7 天前用过 · 名字 docs'])
  const detail = sessionDetail('en', working, AT, { prompt: 30 })
  check('最近一条提示截短，带省略号', [detail.startsWith('Working 9 min · “check why'), detail.endsWith('…”'), detail.length < 60], [true, true, true])
  check('会话列表：开着的全显示，关着的先显示 5 个', [visibleSessions(FULL.session_list, false).length, visibleSessions(FULL.session_list, true).length], [8, 9])
  check('错误的说法：先找这个操作自己的，再找通用的', [errorText('en', 'services.restart', { code: 'timeout' }), errorText('en', 'routing.rule.put', { code: 'timeout' })], ['It didn’t come back within 20 seconds.', 'It didn’t finish in time.'])
  check('没见过的错误码、没带说明的 failed', [errorText('en', 'x', { code: 'weird', params: {} }), errorText('zh', 'x', { code: 'failed', params: {} })], ['It didn’t work (weird).', '没有成功。'])
  check('进行中的步骤、结束后的结果', [
    taskText('en', { op: 'fa.login', running: true, step: 'waiting-browser' }, AT),
    taskText('en', { op: 'services.restart', running: false, outcome: { ok: true, result: { running: true } } }, AT),
    taskText('zh', { op: 'routing.rule.put', running: false, outcome: { ok: false, error: { code: 'conflict', params: {} } } }, AT),
  ], [t('en', 'step.fa.login.waiting-browser'), 'Running again.', t('zh', 'acterr.conflict')])
  check('概况：正在做什么', [doingOf('en', FULL, AT), doingOf('en', TROUBLED, AT)], ['~/.buzz-wake · main · working 9 min', 'Waiting for mentions'])
}

console.log('26. 任务：同一件事同时只跑一次')
{
  const fake = createFakeSpawn(() => ({ lines: [{ type: 'progress', step: 'restarting' }, { type: 'result', ok: true, changed: true, running: true }] }))
  const tasks = createTasks((request, callbacks) => startAct(fake.spawn, request, callbacks))
  const seen = []
  tasks.subscribe(() => seen.push(tasks.get()['default:services.restart']?.step ?? null))
  let reread = 0
  const first = tasks.start('default:services.restart', { act: 1, profile: 'default', op: 'services.restart' }, { after: async () => (reread += 1) })
  const second = await tasks.start('default:services.restart', { act: 1, profile: 'default', op: 'services.restart' })
  check('还在跑时再点：不再起第二个', [second, fake.runs.length], [null, 1])
  const outcome = await first
  check('跑完：结果留在任务里，之前先重读一次快照', [outcome.ok, tasks.get()['default:services.restart'].running, tasks.get()['default:services.restart'].outcome.ok, reread], [true, false, true, 1])
  check('进度一步步可见', seen.includes('restarting'), true)
}

const ACT_JSON = JSON.stringify(ACT_SNAPSHOT)
const actDesktop = (options = {}) =>
  makeDesktop(fakeArchives('not-archived'), { react: createFakeReact(), ui: createFakeUi(), snapshot: ACT_JSON, ...options })
const pageOf = (desktop, agent) => render(h(desktop.pages[0].component, visit(agent)))

console.log('27. buzz-wake 页面')
{
  const fake = createFakeSpawn((request) => ({
    lines: request?.op === 'doctor.run'
      ? [{ type: 'check', name: '后台服务', status: 'fail', detail: '没在运行', action: { op: 'services.restart' } }, { type: 'result', ok: true, counts: { ok: 0, warn: 0, fail: 1 } }]
      : [{ type: 'result', ok: true, changed: true, running: true, removed: 60, skipped: 4 }],
  }))
  const desktop = actDesktop({ spawn: fake.spawn })
  await plugin.store.refresh()
  const page = pageOf(desktop, AGENT)
  const text = textOf(page)
  check('切换 agent：每个 profile 一个，名字取 Agents 页上的', findAll(page, 'ui.Tabs')[0].props.items.map((item) => item.label), ['frontend', 'reviewer', 'broken'])
  check('收消息、后台服务、体检都在', [text.includes(t(LANG, 'recv.ok')), text.includes(t(LANG, 'svc.title')), text.includes(t(LANG, 'check.title'))], [true, true, true])
  check('会话：目录 · 分支，以及「显示全部」', [text.includes('~/projects/web-app · feat/signup'), text.includes(t(LANG, 'sess.more', { n: 9 }))], [true, true])
  check('已不存在的会话：说有几个，给出「忘掉」', [text.includes(t(LANG, 'sess.gone', { n: 64 })), buttonsLabelled(page, t(LANG, 'action.forgetGone')).length], [true, 1])
  check('有 act：给出重启、重新登录、体检按钮', [t(LANG, 'action.restart'), t(LANG, 'action.login'), t(LANG, 'action.checkup')].map((label) => buttonsLabelled(page, label).length > 0), [true, true, true])

  press(page, t(LANG, 'action.forgetGone'))
  await settle()
  check('点「忘掉」：给这个 profile 发 sessions.forget_gone', fake.runs.at(-1).request, { act: 1, profile: 'default', op: 'sessions.forget_gone' })
  check('完成后说忘掉几个、留下几个', textOf(pageOf(desktop, AGENT)).includes(t(LANG, 'done.sessions.forget_gone', { removed: 60, skipped: 4 })), true)

  press(pageOf(desktop, AGENT), t(LANG, 'action.checkup'))
  await settle()
  const checked = pageOf(desktop, AGENT)
  check('体检：逐项列出，失败项带修复按钮', [textOf(checked).includes('没在运行'), buttonsLabelled(checked, t(LANG, 'action.restart')).length], [true, 2])

  const troubled = pageOf(desktop, AGENT2)
  const [bar] = findAll(troubled, 'ui.Button', (props) => props.variant === 'prominent' && textOf(props.children) === t(LANG, 'action.restart'))
  check('深链指向出问题的 agent：状态条说问题本身，带修复按钮', [textOf(troubled).includes(t(LANG, 'warn.provider-down')), Boolean(bar)], [true, true])
  const before = desktop.commands()
  bar.props.onClick()
  await settle()
  check('点状态条的重启：给 reviewer 发 services.restart，完成后重读快照', [fake.runs.at(-1).request, desktop.commands() > before], [{ act: 1, profile: 'reviewer', op: 'services.restart' }, true])
  desktop.stop()

  const old = actDesktop({ snapshot: JSON.stringify({ ...ACT_SNAPSHOT, act: undefined }) })
  await plugin.store.refresh()
  const readOnly = pageOf(old, AGENT2)
  check('CLI 没有 act：只读，说明怎么才能改，没有任何操作按钮', [textOf(readOnly).includes(t(LANG, 'page.readOnly')), findAll(readOnly, 'ui.Button').length], [true, 0])
  old.stop()

  const v1 = actDesktop({ snapshot: JSON.stringify({ version: 1, profiles: [healthy()] }) })
  await plugin.store.refresh()
  check('只有旧字段的快照也能显示', textOf(pageOf(v1, AGENT)).includes(t(LANG, 'recv.ok')), true)
  v1.stop()

  const none = actDesktop({ snapshot: null })
  await plugin.store.refresh()
  check('buzzwake 不应答：说明并给重试', textOf(pageOf(none)).includes(t(LANG, 'card.noCli')), true)
  none.stop()
}

console.log('28. 概况标签和设置卡')
{
  const desktop = actDesktop()
  await plugin.store.refresh()
  const agent = { pubkey: AGENT, name: 'frontend', owner: OWNER, relay: `wss://${HOST}` }
  const overview = render(h(desktop.types[0].tabs[1].component, { agent }))
  check('概况：说正在做什么', textOf(overview).includes(t(LANG, 'ov.doing')), true)
  press(overview, t(LANG, 'action.manage'))
  check('「在 buzz-wake 中管理」：深链到页面并选中这个 agent', desktop.opened.at(-1), pageTarget(AGENT))
  const card = render(h(desktop.cards[0].component, {}))
  check('设置卡：语言、通知说明、打开 buzz-wake', [findAll(card, 'ui.Select').length, textOf(card).includes(t(LANG, 'card.notify.detail')), buttonsLabelled(card, t(LANG, 'action.open')).length], [1, true, 1])
  check('设置卡不再放登记：挪到了页面上', [t(LANG, 'action.list'), t(LANG, 'action.restore')].some((label) => textOf(card).includes(label)), false)
  press(card, t(LANG, 'action.open'))
  check('「打开 buzz-wake」：打开页面', desktop.opened.at(-1), pageTarget())
  desktop.stop()
}

// Every Menu item in a tree of groups and submenus, flattened.
const menuItems = (items) => items.flatMap((item) => (item.items ? menuItems(item.items) : [item]))
const routingSection = (page) => findAll(page, 'section').find((node) => textOf(node.props.children).startsWith(t(LANG, 'route.title')))
const rowOf = (page, title) => findAll(routingSection(page), 'ui.PreferenceRow', (props) => props.title === title)[0]
const lastToast = (ui) => ui.toasts.at(-1)

console.log('29. 路由：按文件顺序，看得懂')
{
  check('行：文件里的规则按顺序，最后是其他频道', routingRows(FULL).map((row) => row.kind), ['rule', 'rule', 'all', 'rule', 'default'])
  check('频道名：有名字用名字；只有编号时说「频道 xxxx」', [channelName('en', FULL.routing.rules[3]), channelName('en', { channel: FULL.member_channels[3].id, channel_name: null })], ['welcome team', 'Channel c4c4c4c4'])
  check('每种目标都说人话', ['newest', 'all', 'none', 'label:docs', 'cwd:~/w', `session:${sessionId(2)}`].map((selector) => selectorText('en', FULL, selector)), [
    'Most recently used session', 'Every open session', 'No session (mentions wait)', 'The session named docs', 'The session in ~/w', 'web-app · feat/signup',
  ])
  const stranger = 'abcdef01-2345-4678-9abc-def012345678'
  check('列表外的会话：还能叫醒就说最近没用过，否则说已不存在', [selectorText('en', FULL, `session:${stranger}`, [stranger]), selectorText('en', FULL, `session:${stranger}`, [])], ['Session abcdef01, not used lately', 'A session that no longer exists'])
  check('「最近用过的会话」：带上现在是哪个（buzz-wake 算的 picks）', targetText('en', FULL, ['newest'], [sessionId(1)]), 'Most recently used (now .buzz-wake)')
  const choices = pickerChoices('en', FULL, AT)
  check('选择器：自动、开着的、最近 5 个关着的、更早的', [choices.auto.length, choices.open.length, choices.closed.length, choices.older.length], [1, 3, 5, 1])
  check('「自动」那项说现在叫醒的是哪个', choices.auto[0].description, 'Now: ~/.buzz-wake · main')
  const labels = [...choices.auto, ...choices.open, ...choices.closed, ...choices.older].map((choice) => choice.label)
  check('每项的名字互不相同（目录和分支相同时带上编号）', [new Set(labels).size === labels.length, labels.includes('~/projects/web-app · main · 33333333')], [true, true])
  check('每项第二行：状态、最近用过、最近一条提示', choices.open[1].description, 'Open · used 38 min ago · “run the tests again”')
  check('可添加的频道：它在、但还没有单独一行的', channelsToAdd(FULL).map((channel) => channel.name), ['general'])
}

console.log('30. 路由：改、加、删，带撤销')
{
  const fake = createFakeSpawn((request) => ({
    lines: [request?.base === 'stale' ? { type: 'result', ok: false, error: { code: 'conflict', params: {} } } : { type: 'result', ok: true, changed: true, revision: 'r2' }],
    exit: request?.base === 'stale' ? 1 : 0,
  }))
  const ui = createFakeUi()
  const desktop = actDesktop({ spawn: fake.spawn, ui })
  await plugin.store.refresh()
  const page = pageOf(desktop, AGENT)
  const [review, notes, all, welcome, others] = ['design review', 'Release Notes', t(LANG, 'route.all'), 'welcome team', t(LANG, 'route.others')].map((title) => rowOf(page, title))
  check('五行都在', [review, notes, all, welcome, others].every(Boolean), true)
  check('「所有频道」那行说明会遮住下面的行', textOf(all.props.subtitle).includes(t(LANG, 'route.all.detail')), true)
  const welcomeMenu = findAll(welcome, 'ui.Menu')[0]
  check('被遮住的行：说明用不上，选择器锁住', [textOf(welcome.props.subtitle).includes(t(LANG, 'route.shadowed')), welcomeMenu.props.disabled], [true, true])
  check('其他频道：关着时只通知，并说明原因', [textOf(others).includes(t(LANG, 'route.fallbackClosed', { mode: t(LANG, 'mode.notify') })), textOf(others).includes(t(LANG, 'route.fallbackClosed.note'))], [true, true])

  const picker = findAll(review, 'ui.Menu')[0]
  check('选择器的按钮写着现在叫醒谁', picker.props.label, '.buzz-wake')
  check('分组：自动、开着的会话、关着的会话（更早的在子菜单）', [picker.props.items.map((item) => item.label), picker.props.items[2].items.at(-1).kind], [[t(LANG, 'picker.auto'), t(LANG, 'picker.open'), t(LANG, 'picker.closed')], 'submenu'])
  menuItems(picker.props.items).find((item) => item.label === '~/projects/web-app · feat/signup').onSelect()
  await settle()
  check('换会话：整条规则写成目标状态，基于快照的 revision', fake.runs.at(-1).request, {
    act: 1, profile: 'default', op: 'routing.rule.put', base: FULL.routing.revision, channel: FULL.routing.rules[0].channel, to: [`session:${sessionId(2)}`], resume: 'auto', from: null,
  })
  const saved = lastToast(ui)
  check('保存后：说现在叫醒谁，8 秒，带撤销', [saved.message, saved.duration, saved.action.label], [t(LANG, 'saved.rule', { channel: 'design review', target: '~/projects/web-app · feat/signup' }), 8000, t(LANG, 'action.undo')])
  saved.action.onClick()
  await settle()
  check('撤销：用原来的会话再提交一次，基于新的 revision', fake.runs.at(-1).request, ruleRequest('default', 'r2', FULL.routing.rules[0]))

  menuItems(findAll(others, 'ui.Menu')[0].props.items).find((item) => item.label.startsWith('~/projects/web-app · main · 3333')).onSelect()
  await settle()
  check('其他频道：改兜底', fake.runs.at(-1).request, { act: 1, profile: 'default', op: 'routing.default.put', base: FULL.routing.revision, selector: `session:${sessionId(3)}` })

  findAll(notes, 'ui.Select')[0].props.onValueChange('default')
  await settle()
  check('关窗后改成「跟下面的设置」：resume 写 null', [fake.runs.at(-1).request.op, fake.runs.at(-1).request.resume, fake.runs.at(-1).request.to], ['routing.rule.put', null, [`session:${sessionId(2)}`]])

  findAll(notes, 'ui.IconButton')[0].props.onClick()
  await settle()
  check('删一行：按频道原值删', fake.runs.at(-1).request, { act: 1, profile: 'default', op: 'routing.rule.delete', base: FULL.routing.revision, channel: FULL.routing.rules[1].channel })
  lastToast(ui).action.onClick()
  await settle()
  check('撤销删除：把原来的规则加回', fake.runs.at(-1).request, ruleRequest('default', 'r2', FULL.routing.rules[1]))

  const add = findAll(routingSection(page), 'ui.Menu', (props) => props.label === t(LANG, 'route.add'))[0]
  check('「添加频道」只列还没有单独一行的', add.props.items.map((item) => item.label), ['general'])
  add.props.items[0].onSelect()
  await settle()
  check('添加：新规则先沿用其他频道的目标', fake.runs.at(-1).request, { act: 1, profile: 'default', op: 'routing.rule.put', base: FULL.routing.revision, channel: FULL.member_channels[3].id, to: ['newest'], resume: null, from: null })
  lastToast(ui).action.onClick()
  await settle()
  check('撤销添加：删掉它', fake.runs.at(-1).request, ruleDeleteRequest('default', 'r2', FULL.member_channels[3].id))
  desktop.stop()

  const stale = { ...ACT_SNAPSHOT, profiles: [{ ...FULL, routing: { ...FULL.routing, revision: 'stale' } }] }
  const conflictUi = createFakeUi()
  const conflicted = actDesktop({ spawn: fake.spawn, ui: conflictUi, snapshot: JSON.stringify(stale) })
  await plugin.store.refresh()
  const reads = conflicted.commands()
  menuItems(findAll(rowOf(pageOf(conflicted, AGENT), 'design review'), 'ui.Menu')[0].props.items)[0].onSelect()
  await settle()
  check('别处改过（conflict）：重读快照，提示已刷新，不给撤销', [conflicted.commands() > reads, lastToast(conflictUi).message.includes(t(LANG, 'acterr.conflict')), lastToast(conflictUi).action], [true, true, undefined])
  conflicted.stop()

  const held = createFakeSpawn(() => ({ lines: [], hold: true }))
  const busy = actDesktop({ spawn: held.spawn })
  await plugin.store.refresh()
  menuItems(findAll(rowOf(pageOf(busy, AGENT), 'design review'), 'ui.Menu')[0].props.items)[0].onSelect()
  await settle()
  const during = routingSection(pageOf(busy, AGENT))
  check('保存进行中：路由的控件都锁住，不会拿旧 revision 再提交', findAll(during, 'ui.Menu').every((menu) => menu.props.disabled), true)
  busy.stop()

  const old = actDesktop({ snapshot: JSON.stringify({ ...ACT_SNAPSHOT, act: undefined }) })
  await plugin.store.refresh()
  const readOnly = routingSection(pageOf(old, AGENT))
  check('没有 act：路由照样显示，但没有选择器、下拉和删除', [textOf(readOnly).includes('.buzz-wake'), findAll(readOnly, 'ui.Menu').length + findAll(readOnly, 'ui.Select').length + findAll(readOnly, 'ui.IconButton').length], [true, 0])
  old.stop()
}

console.log('31. 公钥：npub 和 hex 都认')
{
  const hex = 'f6'.repeat(32)
  check('npub 和 buzz-wake 自己写的一致', npubOf(hex), npubFromHex(hex))
  check('粘贴 npub、nostr:npub、大写 hex：都解析成 hex', [pubkeyFrom(npubFromHex(hex)), pubkeyFrom(`nostr:${npubFromHex(AGENT)}`), pubkeyFrom(` ${OWNER.toUpperCase()} `)], [hex, AGENT, OWNER])
  const npub = npubFromHex(hex)
  const typo = `${npub.slice(0, -1)}${npub.at(-1) === 'q' ? 'p' : 'q'}`
  check('校验和不对、不是 npub、长度不对：不认', [pubkeyFrom(typo), pubkeyFrom('nsec1abc'), pubkeyFrom('abc'), pubkeyFrom('')], [null, null, null, null])
  check('没名字的人显示短 npub', shortNpub(hex), `${npub.slice(0, 9)}…${npub.slice(-4)}`)
}

// The card alone, with state that survives re-renders.
const accessView = (desktop, react, profile, editable = true) => () => {
  react.rendering()
  return render(react.createElement(AccessCard, { profile, editable }))
}

console.log('32. 谁能叫醒它')
{
  const fake = createFakeSpawn(() => ({ lines: [{ type: 'result', ok: true, changed: true, revision: 'a2', restarted: false }] }))
  const ui = createFakeUi()
  const react = createFakeReact({ stateful: true })
  const carol = 'f6'.repeat(32)
  const desktop = actDesktop({
    spawn: fake.spawn,
    ui,
    react,
    readRemote: async () => [{ id: '01'.repeat(32), kind: 0, pubkey: carol, created_at: 1, content: JSON.stringify({ name: 'carol' }), tags: [] }],
  })
  await plugin.store.refresh()

  const open = accessView(desktop, react, FULL)
  const tabs = findAll(open(), 'ui.Tabs')[0]
  check('三选一，当前是「任何人」', [tabs.props.items.map((item) => item.label), tabs.props.value], [['owner-only', 'allowlist', 'anyone'].map((mode) => t(LANG, `access.${mode}`)), 'anyone'])
  check('「任何人」时不列白名单', findAll(open(), 'form').length, 0)
  tabs.props.onValueChange('allowlist')
  await settle()
  check('改成「我和白名单」：整块写入，白名单原样带上', fake.runs.at(-1).request, {
    act: 1, profile: 'default', op: 'access.put', base: FULL.access.revision, respond_to: 'allowlist', peers: [{ pubkey: 'c3'.repeat(32), name: 'backend' }, { pubkey: 'e5'.repeat(32), name: null }],
  })
  ui.toasts.at(-1).action.onClick()
  await settle()
  check('撤销：写回「任何人」', [fake.runs.at(-1).request.respond_to, fake.runs.at(-1).request.base], ['anyone', 'a2'])

  const closed = accessView(desktop, react, TROUBLED)
  check('没配过：按实际效果显示「只有我」', findAll(closed(), 'ui.Tabs')[0].props.value, 'owner-only')
  const runs = fake.runs.length
  findAll(closed(), 'ui.Tabs')[0].props.onValueChange('anyone')
  const asking = closed()
  check('选「任何人」：先弹确认，不写', [findAll(asking, 'ui.AlertDialog').length, fake.runs.length], [1, runs])
  check('确认框说清后果', textOf(findAll(asking, 'ui.AlertDialog')[0]).includes(t(LANG, 'access.confirm.body', { name: 'reviewer' })), true)
  press(asking, t(LANG, 'action.cancel'))
  check('取消：关掉，什么都不写', [findAll(closed(), 'ui.AlertDialog').length, fake.runs.length], [0, runs])
  findAll(closed(), 'ui.Tabs')[0].props.onValueChange('anyone')
  press(closed(), t(LANG, 'access.confirm.go'))
  await settle()
  check('确认后才写入「任何人」', [fake.runs.at(-1).request.profile, fake.runs.at(-1).request.respond_to], ['reviewer', 'anyone'])

  const listed = { ...FULL, access: { ...FULL.access, respond_to: 'allowlist', effective: 'allowlist' } }
  const list = accessView(desktop, react, listed)
  const rows = findAll(list(), 'ui.PreferenceRow')
  check('白名单：有名字显示名字，没有的显示短 npub', rows.map((row) => row.props.title), ['backend', shortNpub('e5'.repeat(32))])
  findAll(rows[0], 'ui.IconButton')[0].props.onClick()
  await settle()
  check('移出一个人：其余照留', fake.runs.at(-1).request.peers, [{ pubkey: 'e5'.repeat(32), name: null }])

  findAll(list(), 'ui.Input')[0].props.onValueChange('not a key')
  findAll(list(), 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  check('不是公钥：在输入框下说怎么填，不写', [textOf(findAll(list(), 'ui.Field')[0].props.error), fake.runs.at(-1).request.peers.length], [t(LANG, 'access.add.invalid'), 1])
  const before = fake.runs.length
  findAll(list(), 'ui.Input')[0].props.onValueChange('c3'.repeat(32))
  findAll(list(), 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle()
  check('已经在名单里：提示，不写', [textOf(findAll(list(), 'ui.Field')[0].props.error), fake.runs.length], [t(LANG, 'access.add.exists'), before])
  findAll(list(), 'ui.Input')[0].props.onValueChange(npubOf(carol))
  findAll(list(), 'form')[0].props.onSubmit({ preventDefault() {} })
  await settle(40)
  check('粘贴 npub：查到名字后连名字一起保存', fake.runs.at(-1).request.peers.at(-1), { pubkey: carol, name: 'carol' })
  check('查名字只读 kind 0，什么都不发', [desktop.reads.at(-1), desktop.sends()], [[{ kinds: [0], authors: [carol], limit: 3 }], 0])
  check('保存的提示用查到的名字', ui.toasts.at(-1).message, t(LANG, 'saved.access.added', { name: 'carol' }))

  const readOnly = accessView(desktop, react, listed, false)()
  check('没有 act：只显示，不能改', [findAll(readOnly, 'ui.Tabs').length, findAll(readOnly, 'ui.IconButton').length, findAll(readOnly, 'form').length], [0, 0, 0])
  desktop.stop()
}

console.log('33. 会话关着时：默认做法、终端、免打扰')
{
  check('免打扰用整点下拉；已有的非整点时间保留为选项', [hourOptions(null).length, hourOptions('07:30').map((option) => option.value).slice(7, 9)], [24, ['07:00', '07:30']])
  check('终端：Warp 和 Terminal；自定义命令只在已设置时显示且不能选', [terminalOptions('en', 'warp').map((option) => option.value), terminalOptions('en', 'custom').map((option) => [option.value, option.disabled])], [['warp', 'terminal.app'], [['warp', false], ['terminal.app', false], ['custom', true]]])
  const fake = createFakeSpawn(() => ({ lines: [{ type: 'result', ok: true, changed: true, revision: 'r2' }] }))
  const ui = createFakeUi()
  const desktop = actDesktop({ spawn: fake.spawn, ui })
  await plugin.store.refresh()
  const card = () => render(h(ResumeCard, { profile: FULL, editable: true }))
  const selects = () => findAll(card(), 'ui.Select')
  check('显示上限：每小时几个窗口、冷却多久', textOf(card()).includes(t(LANG, 'resume.limits.detail', { max: 3, cooldown: span(LANG, 600) })), true)
  selects()[0].props.onValueChange('ask')
  await settle()
  check('改默认做法：只带 mode', fake.runs.at(-1).request, { act: 1, profile: 'default', op: 'routing.resume.put', base: FULL.routing.revision, mode: 'ask' })
  ui.toasts.at(-1).action.onClick()
  await settle()
  check('撤销：写回原来的 mode', fake.runs.at(-1).request, { act: 1, profile: 'default', op: 'routing.resume.put', base: 'r2', mode: 'auto' })
  selects()[1].props.onValueChange('terminal.app')
  await settle()
  check('改终端：只带 terminal', [fake.runs.at(-1).request.terminal, 'mode' in fake.runs.at(-1).request], ['terminal.app', false])
  findAll(card(), 'ui.SwitchPreferenceRow')[0].props.onCheckedChange(false)
  await settle()
  check('关掉免打扰：quiet_hours 写 null', fake.runs.at(-1).request.quiet_hours, null)
  ui.toasts.at(-1).action.onClick()
  await settle()
  check('撤销：写回 22:00-08:00', fake.runs.at(-1).request.quiet_hours, '22:00-08:00')
  selects()[2].props.onValueChange('23:00')
  await settle()
  check('改开始时间：结束时间不变', fake.runs.at(-1).request.quiet_hours, '23:00-08:00')
  const noQuiet = { ...FULL, routing: { ...FULL.routing, resume_defaults: { ...FULL.routing.resume_defaults, quiet_hours: null } } }
  findAll(render(h(ResumeCard, { profile: noQuiet, editable: true })), 'ui.SwitchPreferenceRow')[0].props.onCheckedChange(true)
  await settle()
  check('打开免打扰：先用 22:00-08:00', fake.runs.at(-1).request.quiet_hours, '22:00-08:00')
  const readOnly = render(h(ResumeCard, { profile: FULL, editable: false }))
  check('没有 act：只显示，不能改', [findAll(readOnly, 'ui.Select').length + findAll(readOnly, 'ui.SwitchPreferenceRow').length, textOf(readOnly).includes('22:00–08:00')], [0, true])
  desktop.stop()
}

console.log('34. 重新登录 NIP-FA')
{
  const faRow = (page) => findAll(page, 'ui.PreferenceRow', (props) => props.title === t(LANG, 'st.fa'))[0]
  const feedback = (row) => textOf(row.props.feedback?.props.children)
  const waiting = createFakeSpawn(() => ({ lines: [{ type: 'progress', step: 'opening-browser', params: {} }, { type: 'progress', step: 'waiting-browser', params: {} }], hold: true }))
  const desktop = actDesktop({ spawn: waiting.spawn })
  await plugin.store.refresh()
  press(faRow(pageOf(desktop, AGENT2)), t(LANG, 'action.login'))
  await settle()
  const during = faRow(pageOf(desktop, AGENT2))
  check('健康卡的 NIP-FA 一行发起 fa.login', waiting.runs[0].request, { act: 1, profile: 'reviewer', op: 'fa.login' })
  check('等浏览器时：说在浏览器里完成，最多 10 分钟', feedback(during), t(LANG, 'step.fa.login.waiting-browser'))
  check('等的时候按钮转圈，旁边有取消', [buttonsLabelled(during, t(LANG, 'action.login'))[0].props.loading, buttonsLabelled(during, t(LANG, 'action.cancel')).length], [true, 1])
  press(during, t(LANG, 'action.cancel'))
  await settle()
  const after = faRow(pageOf(desktop, AGENT2))
  check('取消：杀掉进程，说什么都没改，取消按钮消失', [waiting.runs[0].killed, feedback(after), buttonsLabelled(after, t(LANG, 'action.cancel')).length], [true, t(LANG, 'acterr.cancelled'), 0])
  desktop.stop()

  const expires = Math.floor(Date.now() / 1000) + 30 * 86400
  const signedIn = createFakeSpawn(() => ({ lines: [{ type: 'progress', step: 'issuing-grant', params: {} }, { type: 'result', ok: true, changed: true, grant_expires_at: expires }] }))
  const good = actDesktop({ spawn: signedIn.spawn })
  await plugin.store.refresh()
  press(faRow(pageOf(good, AGENT2)), t(LANG, 'action.login'))
  await settle()
  check('登录完成：说新授权的有效期', feedback(faRow(pageOf(good, AGENT2))), t(LANG, 'done.fa.login', { time: span(LANG, 30 * 86400) }))
  good.stop()

  const wrong = createFakeSpawn(() => ({ lines: [{ type: 'result', ok: false, error: { code: 'owner-mismatch', params: {} } }], exit: 1 }))
  const mismatch = actDesktop({ spawn: wrong.spawn })
  await plugin.store.refresh()
  press(faRow(pageOf(mismatch, AGENT2)), t(LANG, 'action.login'))
  await settle()
  check('登录的不是 owner：说用 owner 的账号登录', feedback(faRow(pageOf(mismatch, AGENT2))), t(LANG, 'acterr.owner-mismatch'))
  mismatch.stop()
}

console.log('35. 出问题时的系统通知')
{
  const down = (fields = {}) => ({ ...TROUBLED, health: { level: 'bad', items: [{ code: 'provider-down', level: 'bad', params: {}, action: { op: 'services.restart' } }] }, ...fields })
  const fine = { ...TROUBLED, health: { level: 'ok', items: [] }, warnings: [] }
  let seen = {}
  const step = (profiles, now) => {
    const next = stepProblems(seen, profiles, now)
    seen = next.seen
    return next.due.map((item) => [item.code, item.since])
  }
  check('刚出现：不通知', step([down()], 1000), [])
  check('持续 60 秒：还不通知', step([down()], 1060), [])
  check('持续满 120 秒：通知一次，带上开始的时间', step([down()], 1120), [['provider-down', 1000]])
  check('之后一直在：不再通知', [step([down()], 1180), step([down()], 1240)], [[], []])
  check('恢复：清掉', [step([fine], 1300), Object.keys(seen).length], [[], 0])
  step([down()], 1360)
  check('再出现：重新计时，满 120 秒再通知', step([down()], 1480), [['provider-down', 1360]])
  check('读不到这个 agent：记着的问题保留，不算恢复', [step([{ slug: 'reviewer', error: 'timeout' }], 1500), Object.keys(seen)], [[], [`${AGENT2}:provider-down`]])
  seen = {}
  const minor = { ...TROUBLED, health: { level: 'warn', items: [{ code: 'label-unclaimed', level: 'warn', params: {}, action: null }, { code: 'pending-stuck', level: 'warn', params: { count: 2 }, action: null }] } }
  step([minor], 1000)
  check('只通知严重的和卡住的 @，其余 warn 不通知', step([minor], 1200), [['pending-stuck', 1000]])

  const alert = alertOf('en', 'reviewer', { profile: TROUBLED, code: 'provider-down', params: {}, since: 1000 })
  check('通知：sourceKey 由 agent、问题、开始时间组成', alert.sourceKey, `${AGENT2}:provider-down:1000`)
  check('点开：打开页面并选中这个 agent', alert.target, pageTarget(AGENT2))
  check('标题点名 agent 和问题，正文说后果和去哪处理', [alert.title, alert.body], [`reviewer: ${t('en', 'warn.provider-down')}`, `${t('en', 'problem.provider-down')} Open buzz-wake to fix it.`])

  const submitted = []
  const watch = createAlerts({ submit: async (input) => submitted.push(input), lang: () => 'zh', nameOf: (profile) => profile.slug })
  watch({ ...ACT_SNAPSHOT, profiles: [FULL, down()] }, 1000)
  watch(null, 1100)
  watch({ ...ACT_SNAPSHOT, profiles: [FULL, down()] }, 1130)
  check('一路读快照：满 2 分钟发一条；读不到快照不算数', submitted.map((input) => [input.sourceKey, input.title]), [[`${AGENT2}:provider-down:1000`, `reviewer：${t('zh', 'warn.provider-down')}`]])

  const desktop = actDesktop()
  await plugin.store.refresh()
  const badge = render(h(PageBadge, {}))
  check('侧栏徽标：有 agent 出问题时是红点', [badge?.props.style.background, badge?.props['aria-label']], ['var(--text-danger)', t(LANG, 'badge.bad')])
  desktop.stop()
  const calm = actDesktop({ snapshot: JSON.stringify({ ...ACT_SNAPSHOT, profiles: [FULL] }) })
  await plugin.store.refresh()
  check('都正常：没有徽标', render(h(PageBadge, {})), null)
  calm.stop()

  // apply's own watcher, on a clock the test moves: it starts 10 s after
  // load, then judges each new read.
  const realNow = Date.now
  const realTimeout = globalThis.setTimeout
  let clock = AT * 1000
  Date.now = () => clock
  globalThis.setTimeout = (callback, ms, ...rest) => realTimeout(callback, ms === 10_000 ? 0 : ms, ...rest)
  try {
    const watched = actDesktop()
    check('加载时什么都没读', watched.commands(), 0)
    await settle()
    check('10 秒后开始后台检查：读一次快照，但问题刚出现，不通知', [watched.commands(), watched.alerts.length], [1, 0])
    clock += 130_000
    await plugin.store.refresh()
    await settle()
    check('问题持续过 2 分钟：每个问题发一条，点开到那个 agent', watched.alerts.map((input) => [input.sourceKey, input.target.route.params.agent]), [
      [`${AGENT2}:provider-down:${AT}`, AGENT2],
      [`${AGENT2}:fa-login:${AT}`, AGENT2],
    ])
    watched.stop()
  } finally {
    Date.now = realNow
    globalThis.setTimeout = realTimeout
  }
}

console.log('36. 体检排序、会话短名和句子拼接')
{
  const { orderChecks, sessionShortTitle, sessionName, sentences } = plugin
  const ordered = orderChecks([
    { name: 'a', status: 'ok' },
    { name: 'b', status: 'warn' },
    { name: 'c', status: 'fail' },
    { name: 'd', status: 'warn' },
  ])
  check('体检：失败在前、注意在后，正常的另放', [ordered.problems.map((item) => item.name), ordered.passed.map((item) => item.name)], [['c', 'b', 'd'], ['a']])
  check('会话短名：只留文件夹和分支', sessionShortTitle({ cwd: '~/projects/web-app', branch: 'main' }), 'web-app · main')
  check('会话短名：不是仓库时只有文件夹', sessionShortTitle({ cwd: '~/.buzz-wake', branch: null }), '.buzz-wake')
  const twins = { session_list: [{ id: '5e5e5e5e-0000-0000-0000-000000000000', cwd: '~/w', branch: 'main' }, { id: '6e6e6e6e-0000-0000-0000-000000000000', cwd: '~/w', branch: 'main' }] }
  check('文件夹和分支都相同：补上编号', sessionName(twins, twins.session_list[1]), 'w · 6e6e6e6e')
  const branches = { session_list: [{ id: '5e5e5e5e-0000-0000-0000-000000000000', cwd: '~/w', branch: 'main' }, { id: '6e6e6e6e-0000-0000-0000-000000000000', cwd: '~/w', branch: 'fix/a-very-long-branch-name-here' }] }
  check('同一文件夹、分支不同：写分支，太长截短', sessionName(branches, branches.session_list[1]), 'w · fix/a-very-long-branch-…')
  check('文件夹里只有它：只写文件夹', sessionName({ session_list: [twins.session_list[0]] }, twins.session_list[0]), 'w')
  check('中文句子直接相连，不加空格', sentences('zh', ['在线。', '断开 2 次。']), '在线。断开 2 次。')
  check('英文句子之间一个空格', sentences('en', ['Online.', 'Dropped twice.']), 'Online. Dropped twice.')
  const desktop = makeDesktop(fakeArchives('not-archived'))
  check('设置卡带自己的图标组件', typeof desktop.cards[0]?.icon, 'function')
  desktop.stop()
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
