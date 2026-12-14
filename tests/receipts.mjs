#!/usr/bin/env node
// Tests for the receipts: the hooks' delivery
// records and idle markers (lib/receipt-record.mjs, through the real hook
// commands), and lib/receipts.mjs — when a 👀 goes on, what takes it off, and
// when typing starts and stops. Throwaway BUZZWAKE_HOME, stub CLI and socket.
//
//   node tests/receipts.mjs

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, '..', 'lib', 'cli.mjs')
const HOME = mkdtempSync(join(tmpdir(), 'bw-receipts-'))
process.env.BUZZWAKE_HOME = HOME

const { recordDeliveries } = await import('../lib/receipt-record.mjs')
const { createReceipts, conversationKey, repliedIds, typingTags } = await import('../lib/receipts.mjs')
const { performResume } = await import('../lib/resume.mjs')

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

const S1 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const S2 = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
const CH = '11111111-2222-4333-8444-555555555555'
const CH2 = '22222222-3333-4444-8555-666666666666'
const DM = '99999999-8888-4777-8666-555555555555'
const FORUM = '77777777-6666-4555-8444-333333333333'
const ME = 'b2'.repeat(32)
const ALICE = 'a1'.repeat(32)
const BOB = 'c3'.repeat(32)
const id = (n) => `${n.toString(16).padStart(8, '0')}${'e'.repeat(56)}`
const event = (n, extra = {}) => ({ id: id(n), kind: 9, channel_id: CH, author_pubkey: ALICE, created_at: 1_800_000_000, thread_root: null, ...extra })
const install = (intake) => writeFileSync(join(HOME, 'install.json'), JSON.stringify({ pubkey_hint: ME, intake, buzz: '/usr/bin/false' }))
const inbox = () => (existsSync(join(HOME, 'receipts', 'inbox')) ? readdirSync(join(HOME, 'receipts', 'inbox')).sort() : [])
const inboxRecord = (name) => JSON.parse(readFileSync(join(HOME, 'receipts', 'inbox', name), 'utf8'))
const clearInbox = () => rmSync(join(HOME, 'receipts'), { recursive: true, force: true })
const queue = (sessionId, events) => {
  const dir = join(HOME, 'sessions', sessionId, 'pending')
  mkdirSync(dir, { recursive: true })
  events.forEach((item, n) => writeFileSync(join(dir, `00000000000${n}-${item.id}.json`), JSON.stringify(item)))
}
const hook = (args, payload, env = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, BUZZWAKE_HOME: HOME, ...env }, timeout: 20_000 })

writeFileSync(join(HOME, 'routes.json'), JSON.stringify({ version: 1, default: 'newest', notify_desktop: false, reactions: { enabled: false }, resume_defaults: { mode: 'off' }, rules: [] }))
for (const sessionId of [S1, S2]) {
  mkdirSync(join(HOME, 'sessions', sessionId), { recursive: true })
  writeFileSync(join(HOME, 'sessions', sessionId, 'meta.json'), JSON.stringify({ session_id: sessionId, cwd: HOME, claude_pid: process.pid, last_seen: 1 }))
}

await group('1. hook 侧：谁送到、怎么送到的都记下；不该记的不记', async () => {
  install('subscribe')
  clearInbox()
  queue(S1, [event(1), event(2, { id: '1234abcd'.repeat(2), channel_id: null })])
  const drained = hook(['internal-drain', S1], {})
  check('PostToolUse 交出消息', drained.status, 0)
  check('只给有真 id 和频道的那条写记录（合成事件不写）', inbox(), [`${id(1)}-${S1}.json`])
  check('记录内容', (({ event_id, session_id, via, channel_id, kind, thread_root, author_pubkey }) => ({ event_id, session_id, via, channel_id, kind, thread_root, author_pubkey }))(inboxRecord(inbox()[0])), {
    event_id: id(1),
    session_id: S1,
    via: 'posttooluse',
    channel_id: CH,
    kind: 9,
    thread_root: null,
    author_pubkey: ALICE,
  })
  clearInbox()
  queue(S1, [event(3)])
  hook(['internal-register'], { session_id: S1, source: 'startup', cwd: HOME })
  queue(S1, [event(4)])
  hook(['internal-register'], { session_id: S1, source: 'compact', cwd: HOME })
  check('SessionStart：启动是 register，compact 是 register-compact', inbox().map((name) => inboxRecord(name).via), ['register', 'register-compact'])
  clearInbox()
  const acks = join(HOME, 'sessions', S1, 'acks')
  mkdirSync(acks, { recursive: true })
  writeFileSync(join(acks, `001-${'e1'.repeat(32)}.json`), JSON.stringify({ type: 'ack', id: 'e1'.repeat(32), emoji: '👌', channel_id: CH, author_pubkey: ALICE, target_id: id(1) }))
  hook(['internal-drain', S1], {})
  check('只有表情回执：不写记录', inbox(), [])
  install('acp')
  queue(S1, [event(5)])
  hook(['internal-drain', S1], {})
  check('intake 不是 subscribe：不写', inbox(), [])
  install('subscribe')
})

await group('2. Stop：watcher 锁已被占（直接返回那条路）也写 idle 标记', async () => {
  mkdirSync(join(HOME, 'locks', `watch-${S2}`), { recursive: true })
  writeFileSync(join(HOME, 'locks', `watch-${S2}`, 'pid'), String(process.pid))
  const before = Date.now()
  const result = hook(['internal-watch'], { session_id: S2, hook_event_name: 'Stop' }, { BUZZWAKE_WATCH_SECONDS: '1' })
  const marker = join(HOME, 'receipts', 'idle', S2)
  check('很快返回（已有 watcher）', result.status, 0)
  check('idle 标记写了，时刻是这次 Stop', [existsSync(marker), Number(readFileSync(marker, 'utf8')) >= before], [true, true])
  rmSync(join(HOME, 'locks', `watch-${S2}`), { recursive: true, force: true })
})

await group('3. 自动 resume：终端开起来才记；开不起来不记', async () => {
  clearInbox()
  queue(S1, [event(6)])
  const meta = { session_id: S1, cwd: HOME, last_auto_resume: 0 }
  const policy = { terminal: 'custom', launch_template: 'true {{cmd}}', command_template: 'true {{session_id}}', continue_template: 'true' }
  performResume(meta, policy)
  check('开终端成功：via=resume', inbox().map((name) => inboxRecord(name).via), ['resume'])
  clearInbox()
  queue(S1, [event(7)])
  let threw = false
  try {
    performResume(meta, { ...policy, launch_template: undefined })
  } catch {
    threw = true
  }
  check('开终端失败：没有记录', [threw, inbox()], [true, []])
})

// --------------------------------------------------------- lib/receipts.mjs

const makeReceipts = ({ sessions = {}, cliFails = 0, sendResult = () => ({ ok: true }), types = {}, pulseMs = 40 } = {}) => {
  const dir = mkdtempSync(join(HOME, 'r-'))
  const clock = { t: 1_800_000_000_000 }
  const cli = []
  const sent = []
  let fails = cliFails
  const info = { ...sessions }
  const receipts = createReceipts({
    sign: (template) => ({ ...template, id: `sig-${sent.length}` }),
    send: async (signed) => {
      sent.push(signed)
      return sendResult(signed)
    },
    runCli: async (args) => {
      cli.push(args.slice(0, 2).join(' ') + ' ' + args[3])
      if (fails > 0) {
        fails -= 1
        return { ok: false, message: 'relay said no' }
      }
      return { ok: true }
    },
    channelType: (channel) => types[channel] || null,
    sessionInfo: (sessionId) => ({ turnActiveMs: null, idleMs: null, alive: true, seenMs: null, ...(info[sessionId] || {}) }),
    now: () => clock.t,
    stateFile: join(dir, 'receipts.json'),
    inboxDir: join(dir, 'inbox'),
    timing: { tickMs: 3_600_000, pulseMs },
  })
  const deliver = (sessionId, events, via, at = clock.t) => {
    const keep = process.env.BUZZWAKE_HOME
    const record = (item) => ({ ...item })
    // The hook writes into paths.receiptsInbox; this instance reads its own dir.
    for (const item of events) {
      mkdirSync(join(dir, 'inbox'), { recursive: true })
      writeFileSync(
        join(dir, 'inbox', `${item.id}-${sessionId}.json`),
        JSON.stringify({ event_id: item.id, session_id: sessionId, via, channel_id: item.channel_id, kind: item.kind, thread_root: item.thread_root, author_pubkey: item.author_pubkey, created_at: item.created_at, delivered_at_ms: at, ...record({}) }),
      )
    }
    void keep
  }
  return { receipts, clock, cli, sent, info, deliver, dir }
}
const flush = () => sleep(5)

await group('4. 什么时候点 👀：一轮正在跑的立刻点；会话启动和 resume 等这一轮真开始', async () => {
  const r = makeReceipts()
  r.deliver(S1, [event(10)], 'posttooluse')
  r.deliver(S2, [event(11)], 'register')
  r.receipts.tick()
  await flush()
  check('PostToolUse 送到：立刻点', r.cli, [`reactions add ${id(10)}`])
  r.clock.t += 60_000
  r.info[S2] = { turnActiveMs: r.clock.t - 1000 }
  r.receipts.tick()
  await flush()
  check('register：用户开口（turn-active 晚于投递）后才点', r.cli, [`reactions add ${id(10)}`, `reactions add ${id(11)}`])
  r.receipts.stop()

  const late = makeReceipts()
  late.deliver(S1, [event(12)], 'resume')
  late.clock.t += 5 * 60_000
  late.receipts.tick()
  await flush()
  check('resume：会话还没起来，不点', late.cli, [])
  late.info[S1] = { seenMs: late.clock.t }
  late.receipts.tick()
  await flush()
  check('resume：会话起来了（SessionStart 晚于投递）就点', late.cli, [`reactions add ${id(12)}`])
  late.deliver(S2, [event(13)], 'resume')
  late.clock.t += 11 * 60_000
  late.receipts.tick()
  await flush()
  check('resume 等了 10 分钟还没起来：丢掉，不点', late.cli, [`reactions add ${id(12)}`])
  late.receipts.stop()
})

await group('5. 一条消息只点一次；读到时已回复就不点；读到太久之后不点；失败按 30 秒、2 分钟、10 分钟重试', async () => {
  const r = makeReceipts()
  r.deliver(S1, [event(20)], 'watcher')
  r.deliver(S2, [event(20)], 'posttooluse')
  r.receipts.tick()
  await flush()
  check('投给两个会话：只点一次', r.cli, [`reactions add ${id(20)}`])
  r.deliver(S1, [event(21)], 'register')
  r.receipts.onOwnEvent({ id: 'f1'.repeat(32), kind: 9, created_at: Math.floor(r.clock.t / 1000) + 5, content: `@Alice 回 ${id(21).slice(0, 8)}：好`, tags: [['h', CH]] }, CH)
  r.clock.t += 10_000
  r.info[S1] = { turnActiveMs: r.clock.t }
  r.receipts.tick()
  await flush()
  check('别处已经回复了它：轮到这个会话时不点', r.cli.includes(`reactions add ${id(21)}`), false)
  r.receipts.stop()

  const stale = makeReceipts()
  stale.deliver(S1, [event(22)], 'watcher', stale.clock.t - 31 * 60_000)
  stale.receipts.tick()
  await flush()
  check('provider 当时不在、读到已过 30 分钟：不点', stale.cli, [])
  stale.receipts.stop()

  const flaky = makeReceipts({ cliFails: 4 })
  flaky.deliver(S1, [event(23)], 'watcher')
  flaky.receipts.tick()
  await flush()
  for (const wait of [30_000, 120_000, 600_000]) {
    flaky.clock.t += wait - 1000
    flaky.receipts.tick()
    await flush()
    flaky.clock.t += 1000
    flaky.receipts.tick()
    await flush()
  }
  check('失败重试 3 次（共 4 次）后放弃', flaky.cli.length, 4)
  check('放弃记进 summary', flaky.receipts.summary().failed, 1)
  flaky.receipts.stop()
})

await group('6. 撤 👀：按顺序看首行 id、线程、私聊、第一个 @', async () => {
  const r = makeReceipts({ types: { [DM]: 'dm' } })
  const at = () => Math.floor(r.clock.t / 1000) + 1
  r.deliver(S1, [event(30), event(31), event(32, { author_pubkey: BOB }), event(33, { channel_id: CH2 }), event(34, { channel_id: DM }), event(35, { channel_id: DM, author_pubkey: BOB }), event(36, { channel_id: FORUM, kind: 45001 }), event(37, { channel_id: FORUM, kind: 45003, thread_root: id(36), author_pubkey: BOB })], 'watcher')
  r.receipts.tick()
  await flush()
  const removed = () => r.cli.filter((line) => line.startsWith('reactions remove')).map((line) => line.split(' ')[2].slice(0, 8))
  r.receipts.onOwnEvent({ id: 'f2'.repeat(32), kind: 7, content: '👀', created_at: at(), tags: [['e', id(30)]] }, CH)
  await flush()
  check('我们自己 👀 的回声：不算', removed(), [])
  r.receipts.onOwnEvent({ id: 'f3'.repeat(32), kind: 7, content: '👌', created_at: at(), tags: [['e', id(30)], ['p', ALICE]] }, CH)
  await flush()
  check('Claude 给它点了表情：撤', removed(), [id(30).slice(0, 8)])
  r.receipts.onOwnEvent({ id: 'f4'.repeat(32), kind: 9, created_at: at(), content: `@Alice 回 ${id(33).slice(0, 8)}：看过了\n顺带 @Bob`, tags: [['h', CH], ['p', ALICE], ['p', BOB]] }, CH)
  await flush()
  check('首行写了 id：只撤那一条，别的频道的也撤，不再按作者撤', removed(), [id(30).slice(0, 8), id(33).slice(0, 8)])
  r.receipts.onOwnEvent({ id: 'f5'.repeat(32), kind: 9, created_at: at(), content: '@Alice 好的\n抄送 @Bob', tags: [['h', CH], ['p', ALICE], ['p', BOB]] }, CH)
  await flush()
  check('没写 id：只按第一个 @ 撤（Alice 的 31），正文里的 Bob 不算', removed(), [id(30).slice(0, 8), id(33).slice(0, 8), id(31).slice(0, 8)])
  r.receipts.onOwnEvent({ id: 'f6'.repeat(32), kind: 9, created_at: at(), content: '嗯', tags: [['h', DM], ['p', ALICE]] }, DM)
  await flush()
  check('私聊里说了话：私聊里的全撤', removed().slice(3).sort(), [id(34).slice(0, 8), id(35).slice(0, 8)].sort())
  r.receipts.onOwnEvent({ id: 'f7'.repeat(32), kind: 45003, created_at: at(), content: '回复帖子', tags: [['h', FORUM], ['e', id(36), '', 'root'], ['e', id(37), '', 'reply'], ['p', BOB]] }, FORUM)
  await flush()
  check('论坛：按线程根撤（帖子和评论都撤）', removed().slice(5).sort(), [id(36).slice(0, 8), id(37).slice(0, 8)].sort())
  check('Bob 在 CH 的那条没被任何规则碰到', removed().includes(id(32).slice(0, 8)), false)
  r.deliver(S1, [event(38)], 'watcher', r.clock.t + 60_000)
  r.clock.t += 60_000
  r.receipts.tick()
  await flush()
  r.receipts.onOwnEvent({ id: 'f8'.repeat(32), kind: 9, created_at: Math.floor(r.clock.t / 1000) - 120, content: `@Alice 回 ${id(38).slice(0, 8)}：`, tags: [['h', CH], ['p', ALICE]] }, CH)
  r.receipts.tick()
  await flush()
  check('回复早于投递：不撤', removed().includes(id(38).slice(0, 8)), false)
  r.receipts.stop()
  check('repliedIds 只看首行', [repliedIds('@a 回 1a2b3c4d：x\n回 99999999'), repliedIds('回 1a2b3c4d5e')], [['1a2b3c4d'], []])
})

await group('7. 「正在输入」：形状、节奏、一个对话一路；回复、Stop、退出、30 分钟、连续 3 次失败都会停', async () => {
  check('形状：频道平铺；论坛带线程', [typingTags({ channel_id: CH, kind: 9, event_id: id(1) }), typingTags({ channel_id: FORUM, kind: 45003, thread_root: id(2), event_id: id(3) }), typingTags({ channel_id: FORUM, kind: 45001, event_id: id(2) })], [
    [['h', CH]],
    [['h', FORUM], ['e', id(2), '', 'root'], ['e', id(3), '', 'reply']],
    [['h', FORUM], ['e', id(2), '', 'reply']],
  ])
  check('对话：频道一个，论坛按帖子', [conversationKey({ channel_id: CH, kind: 9, event_id: id(1) }), conversationKey({ channel_id: FORUM, kind: 45003, thread_root: id(2), event_id: id(3) })], [`${CH}:`, `${FORUM}:${id(2)}`])

  const r = makeReceipts()
  r.deliver(S1, [event(40), event(41)], 'watcher')
  r.deliver(S2, [event(40)], 'posttooluse')
  r.receipts.tick()
  await sleep(170)
  check('同一个频道：一路，每 40 毫秒一条', [r.receipts.typingActive(), r.sent.length >= 4, r.sent.every((signed) => signed.kind === 20002 && signed.content === '')], [[`${CH}:`], true, true])
  r.info[S1] = { idleMs: r.clock.t + 1 }
  r.receipts.tick()
  check('S1 这一轮结束：S2 还在，继续发', r.receipts.typingActive(), [`${CH}:`])
  r.info[S2] = { alive: false }
  r.receipts.tick()
  check('S2 的 claude 退出：都停了', r.receipts.typingActive(), [])
  r.receipts.stop()

  const replied = makeReceipts()
  replied.deliver(S1, [event(42)], 'watcher')
  replied.receipts.tick()
  check('开始发', replied.receipts.typingActive(), [`${CH}:`])
  replied.receipts.onOwnEvent({ id: 'f9'.repeat(32), kind: 9, created_at: Math.floor(replied.clock.t / 1000), content: '回别人的', tags: [['h', CH], ['p', BOB]] }, CH)
  check('Claude 在这个频道发了任何消息：停', replied.receipts.typingActive(), [])
  replied.receipts.stop()

  const timeout = makeReceipts()
  timeout.deliver(S1, [event(43)], 'watcher')
  timeout.receipts.tick()
  timeout.clock.t += 30 * 60_000
  timeout.receipts.tick()
  check('满 30 分钟：停', timeout.receipts.typingActive(), [])
  timeout.receipts.stop()

  let mode = 'ok'
  const flaky = makeReceipts({ sendResult: () => (mode === 'offline' ? { ok: false, offline: true } : mode === 'fail' ? { ok: false, message: 'no OK' } : { ok: true }) })
  flaky.deliver(S1, [event(44)], 'watcher')
  flaky.receipts.tick()
  mode = 'offline'
  await sleep(200)
  check('断线期间跳过、不算失败', flaky.receipts.typingActive(), [`${CH}:`])
  mode = 'fail'
  await sleep(250)
  check('连续 3 次没收到 OK：停', flaky.receipts.typingActive(), [])
  flaky.receipts.stop()

  const many = makeReceipts()
  const channels = Array.from({ length: 6 }, (_, n) => `0000000${n}-2222-4333-8444-555555555555`)
  many.deliver(S1, channels.map((channel, n) => event(50 + n, { channel_id: channel })), 'watcher')
  many.receipts.tick()
  check('最多同时 5 个对话', many.receipts.typingActive().length, 5)
  many.receipts.stop()

  const already = makeReceipts()
  already.info[S1] = { idleMs: already.clock.t + 10 }
  already.deliver(S1, [event(60)], 'posttooluse', already.clock.t)
  already.clock.t += 20
  already.receipts.tick()
  await flush()
  check('处理到时这一轮已经结束：点 👀，但不发「正在输入」', [already.cli, already.receipts.typingActive()], [[`reactions add ${id(60)}`], []])
  already.receipts.stop()
})

await group('8. 重启：状态在盘上；中途的点 👀 重试；还在进行的接着发「正在输入」', async () => {
  const r = makeReceipts({ cliFails: 0 })
  r.deliver(S1, [event(70)], 'watcher')
  r.receipts.tick()
  await flush()
  r.receipts.stop()
  const state = JSON.parse(readFileSync(join(r.dir, 'receipts.json'), 'utf8'))
  check('写进 receipts.json', [state.events[id(70)].reaction, state.events[id(70)].sessions[S1].state], ['added', 'active'])
  state.events[id(70)].reaction = 'adding'
  writeFileSync(join(r.dir, 'receipts.json'), JSON.stringify(state))
  const cli = []
  const again = createReceipts({
    sign: (template) => template,
    send: async () => ({ ok: true }),
    runCli: async (args) => {
      cli.push(args[0] + ' ' + args[1])
      return { ok: true }
    },
    sessionInfo: () => ({ alive: true }),
    now: () => r.clock.t,
    stateFile: join(r.dir, 'receipts.json'),
    inboxDir: join(r.dir, 'inbox'),
    timing: { tickMs: 3_600_000, pulseMs: 1000 },
  })
  again.start()
  await flush()
  check('上次中途的点 👀 重试；进行中的接着发', [cli, again.typingActive()], [['reactions add'], [`${CH}:`]])
  again.stop()
})

await group('9. 一轮在两次检查之间就跑完了；撤 👀 的推断只看已经开读的', async () => {
  // The whole first turn fell between two ticks: turn-active already gone, its
  // Stop left behind. Read, so 👀; over, so no typing — not later, either.
  const quick = makeReceipts()
  quick.deliver(S1, [event(80)], 'register')
  quick.clock.t += 2000
  quick.info[S1] = { idleMs: quick.clock.t - 500 }
  quick.receipts.tick()
  await flush()
  check('短的一轮：点 👀，不发「正在输入」', [quick.cli, quick.receipts.typingActive()], [[`reactions add ${id(80)}`], []])
  quick.clock.t += 2 * 3600_000
  quick.info[S1] = { idleMs: quick.clock.t - 7200_000, turnActiveMs: quick.clock.t - 1000 }
  quick.receipts.tick()
  await flush()
  check('两小时后不相干的一轮：不再点，也不在那个频道显示「正在输入」', [quick.cli.length, quick.receipts.typingActive()], [1, []])
  quick.receipts.stop()

  // Another session talking in the same DM does not answer a message whose
  // session has not started reading it.
  const dm = makeReceipts({ types: { [DM]: 'dm' } })
  dm.deliver(S1, [event(81, { channel_id: DM })], 'register')
  dm.receipts.tick()
  dm.clock.t += 60_000
  dm.receipts.onOwnEvent({ id: 'f1'.repeat(32), kind: 9, content: '别的事', tags: [['h', DM]], created_at: Math.floor(dm.clock.t / 1000) }, DM)
  await flush()
  dm.clock.t += 60_000
  dm.info[S1] = { turnActiveMs: dm.clock.t - 1000 }
  dm.receipts.tick()
  await flush()
  check('S1 开读：照样点 👀、发「正在输入」', [dm.cli, dm.receipts.typingActive()], [[`reactions add ${id(81)}`], [`${DM}:`]])
  dm.receipts.onOwnEvent({ id: 'f2'.repeat(32), kind: 9, content: `回 ${id(81).slice(0, 8)}：好`, tags: [['h', DM]], created_at: Math.floor(dm.clock.t / 1000) + 5 }, DM)
  await flush()
  check('首行点名它的回复：撤 👀', dm.cli, [`reactions add ${id(81)}`, `reactions remove ${id(81)}`])
  dm.receipts.stop()

  // A turn that began before the reply, seen by no tick yet, still counts.
  const unseen = makeReceipts({ types: { [DM]: 'dm' } })
  unseen.deliver(S1, [event(82, { channel_id: DM })], 'register')
  unseen.receipts.tick()
  unseen.clock.t += 30_000
  unseen.info[S1] = { turnActiveMs: unseen.clock.t - 20_000 }
  unseen.receipts.onOwnEvent({ id: 'f3'.repeat(32), kind: 9, content: '收到', tags: [['h', DM]], created_at: Math.floor(unseen.clock.t / 1000) }, DM)
  unseen.receipts.tick()
  await flush()
  check('开读之后才回、tick 还没看到：算回复了，不点 👀、不发「正在输入」', [unseen.cli, unseen.receipts.typingActive()], [[], []])
  unseen.receipts.stop()
})

rmSync(HOME, { recursive: true, force: true })
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
