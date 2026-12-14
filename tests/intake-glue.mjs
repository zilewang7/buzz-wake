#!/usr/bin/env node
// Tests for what holds the subscription in place around the existing code:
// hooks never import it, the crash breaker, the hook
// side of receipts, health and alerts under intake=subscribe, the shadow-run
// report, and the refusals of `buzzwake intake`. Nothing here touches launchd
// or the network.
//
//   node tests/intake-glue.mjs

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const HOME = mkdtempSync(join(tmpdir(), 'bw-glue-'))
process.env.BUZZWAKE_HOME = HOME

const { codeStamp, recordCrash, resetCrashes, subscriberAllowed } = await import('../lib/crash-guard.mjs')
const { markIdle, recordDeliveries } = await import('../lib/receipt-record.mjs')
const { realtimeDown, sessionAlert } = await import('../lib/health.mjs')
const { buildReport, cmdIntakeReport, windowFrom } = await import('../lib/intake-report.mjs')
const { cmdIntake } = await import('../lib/cmd/intake-cmd.mjs')
const { cmdPeer } = await import('../lib/cmd/peer.mjs')
const { cmdStart } = await import('../lib/cmd/service.mjs')
const { paths } = await import('../lib/paths.mjs')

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

const writeJson = (file, value) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value)}\n`)
}
const readJsonFile = (file) => JSON.parse(readFileSync(file, 'utf8'))
const setInstall = (install) => writeJson(paths.install, install)

// Runs fn with console output captured: { result, out }.
const quietly = async (fn) => {
  const lines = []
  const original = { log: console.log, error: console.error }
  console.log = (...parts) => lines.push(parts.join(' '))
  console.error = (...parts) => lines.push(parts.join(' '))
  try {
    return { result: await fn(), out: lines.join('\n') }
  } finally {
    console.log = original.log
    console.error = original.error
  }
}

// The static import graph from entry, as paths relative to lib/.
const staticGraph = (entry) => {
  const seen = new Set()
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.pop()
    if (seen.has(file) || !existsSync(file)) continue
    seen.add(file)
    for (const match of readFileSync(file, 'utf8').matchAll(/\bfrom\s+'(\.[^']+)'/g)) queue.push(resolve(dirname(file), match[1]))
  }
  return new Set([...seen].map((file) => relative(join(ROOT, 'lib'), file)))
}

console.log('1. hook 不加载订阅')
{
  const SUBSCRIPTION_ONLY = [
    'relay-link.mjs',
    'subscriber.mjs',
    'subscribe-enrich.mjs',
    'subscribe-channels.mjs',
    'subscription.mjs',
    'receipts.mjs',
    'typing.mjs',
    'intake-batch.mjs',
    'intake-runner.mjs',
    'intake-report.mjs',
    'crash-guard.mjs',
    'sidecar-service.mjs',
    'cmd/intake-cmd.mjs',
  ]
  const hooks = staticGraph(join(ROOT, 'lib', 'cli.mjs'))
  check('lib/cli.mjs 的静态 import 图里没有订阅的模块', SUBSCRIPTION_ONLY.filter((name) => hooks.has(name)), [])
  const spool = staticGraph(join(ROOT, 'agent', 'spool-agent.mjs'))
  check('spool agent 的也没有', SUBSCRIPTION_ONLY.filter((name) => spool.has(name) || spool.has(`../agent/${name}`)), [])
  const provider = staticGraph(join(ROOT, 'lib', 'provider.mjs'))
  check('provider.mjs 静态也不带（订阅按 intake 动态加载）', SUBSCRIPTION_ONLY.filter((name) => provider.has(name)), [])
  // The two the hooks do load stay tiny: paths and util only.
  for (const name of ['receipt-record.mjs', 'subscribe-state.mjs']) {
    const imports = [...readFileSync(join(ROOT, 'lib', name), 'utf8').matchAll(/\bfrom\s+'(\.[^']+)'/g)].map((match) => match[1]).sort()
    check(`hook 会加载的 ${name} 只 import paths 和 util`, imports, ['./paths.mjs', './util.mjs'])
  }
}

console.log('2. 崩溃熔断')
{
  const file = join(HOME, 'crashes.json')
  const T = 1_800_000_000_000
  check('没有记录：放行', subscriberAllowed({ file, stamp: 1, now: T }), { allowed: true, recent: 0, retryAtMs: null })
  recordCrash({ file, stamp: 1, now: T })
  check('第二次崩溃：recordCrash 报 2', recordCrash({ file, stamp: 1, now: T + 1000 }), 2)
  check('两次：还放行', subscriberAllowed({ file, stamp: 1, now: T + 2000 }), { allowed: true, recent: 2, retryAtMs: null })
  recordCrash({ file, stamp: 1, now: T + 2000 })
  check('一小时内三次：熔断，到最早那次满一小时再试', subscriberAllowed({ file, stamp: 1, now: T + 3000 }), { allowed: false, recent: 3, retryAtMs: T + 3600_000 })
  check('最早那次过了一小时：又放行', subscriberAllowed({ file, stamp: 1, now: T + 3600_000 + 1 }), { allowed: true, recent: 2, retryAtMs: null })
  check('代码改了（stamp 变了）：立即放行', subscriberAllowed({ file, stamp: 2, now: T + 3000 }), { allowed: true, recent: 0, retryAtMs: null })
  check('新代码再崩：从 1 数起', recordCrash({ file, stamp: 2, now: T + 4000 }), 1)
  resetCrashes({ file })
  check('reset 之后：放行', subscriberAllowed({ file, stamp: 2, now: T + 5000 }), { allowed: true, recent: 0, retryAtMs: null })
  writeFileSync(file, 'not json')
  check('文件坏了：当没有记录', subscriberAllowed({ file, stamp: 2, now: T }), { allowed: true, recent: 0, retryAtMs: null })

  const dir = join(HOME, 'stamp')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'a.mjs'), "import { b } from './b.mjs'\nexport const a = b\n")
  writeFileSync(join(dir, 'b.mjs'), 'export const b = 1\n')
  utimesSync(join(dir, 'a.mjs'), 1000, 1000)
  utimesSync(join(dir, 'b.mjs'), 2000, 2000)
  check('codeStamp：取 import 图里最新的 mtime', codeStamp(join(dir, 'a.mjs')), 2_000_000)
  utimesSync(join(dir, 'a.mjs'), 3000, 3000)
  check('入口改了也算', codeStamp(join(dir, 'a.mjs')), 3_000_000)
}

console.log('3. hook 这边的回执记录')
{
  const SESSION = '0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e'
  const event = { id: 'ab'.repeat(32), channel_id: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c', kind: 9, thread_root: null, author_pubkey: 'cd'.repeat(32), created_at: 1_800_000_000 }
  setInstall({ intake: 'acp' })
  check('intake=acp：不记', recordDeliveries(SESSION, [event], 'watcher'), 0)
  markIdle(SESSION)
  check('intake=acp：Stop 也不留标记', existsSync(join(paths.receiptsIdle, SESSION)), false)
  setInstall({ intake: 'subscribe' })
  const written = recordDeliveries(SESSION, [event, { ...event, id: 'synthetic' }, { ...event, id: 'ef'.repeat(32), channel_id: 'test' }], 'register', 1_800_000_000_500)
  check('intake=subscribe：只记 id 和频道都真实的', written, 1)
  const files = readdirSync(paths.receiptsInbox)
  check('一条消息一个会话一个文件', files, [`${event.id}-${SESSION}.json`])
  check(
    '记下投递方式、会话和对话位置',
    readJsonFile(join(paths.receiptsInbox, files[0])),
    { event_id: event.id, session_id: SESSION, via: 'register', channel_id: event.channel_id, kind: 9, thread_root: null, author_pubkey: event.author_pubkey, created_at: event.created_at, delivered_at_ms: 1_800_000_000_500 },
  )
  check('会话 id 不像样：不记', recordDeliveries('../etc', [event], 'watcher'), 0)
  markIdle(SESSION, 1_800_000_001_000)
  check('Stop：写下这一轮结束的时刻', readFileSync(join(paths.receiptsIdle, SESSION), 'utf8'), '1800000001000')
}

console.log('4. 会话告警跟着 intake 走')
{
  const now = Math.floor(Date.now() / 1000)
  setInstall({ intake: 'subscribe' })
  const status = (patch) => writeJson(paths.subscribeState, { status: { pid: process.pid, ...patch } })
  writeFileSync(paths.providerEnv, `BUZZWAKE_PROVIDER_PID=${process.pid}\n`)
  status({ state: 'live', last_live_at: now })
  check('订阅在线：不告警', [realtimeDown(), sessionAlert()], [null, null])
  status({ state: 'down', down_since: now - 60 })
  check('断线一分钟：算抖动，不告警', realtimeDown(), null)
  status({ state: 'down', down_since: now - 200 })
  check('断线超过 3 分钟：告警', realtimeDown(), '断线 3 分钟，还在重连')
  check('告警文字说的是订阅，并指出补拉兜底', sessionAlert(), '[buzz-wake 告警] 实时通道（订阅）断线 3 分钟，还在重连：新消息改由补拉送达，会晚几分钟。跑 buzzwake doctor 看详情。')
  status({ state: 'down', down_since: now - 200, auth_rejected: 'blocked: invalid federated identity' })
  check('AUTH 被拒：直说', realtimeDown(), '连不上：AUTH 被拒（blocked: invalid federated identity）')
  status({ state: 'disabled', crashes: 3 })
  check('熔断：直说', realtimeDown(), '已熔断（订阅反复崩溃，暂停加载）')
  status({ state: 'connecting', partial_since: now - 60, live_channels: 2, member_channels: 3 })
  check('连上了、频道没订全一分钟：不告警', realtimeDown(), null)
  status({ state: 'connecting', partial_since: now - 400, live_channels: 2, member_channels: 3 })
  check('没订全超过 3 分钟：告警', realtimeDown(), '只订上了 2/3 个频道（已 7 分钟）')
  const gone = spawnSync('/usr/bin/true').pid
  writeFileSync(paths.providerEnv, `BUZZWAKE_PROVIDER_PID=${gone}\n`)
  status({ state: 'live', last_live_at: now })
  check('provider 不在了：状态块再好看也算没在跑', realtimeDown(), '没在跑（provider 没在运行）')
  rmSync(paths.providerEnv, { force: true })
  rmSync(paths.subscribeState, { force: true })
}

console.log('5. 影子并跑的对账')
{
  const from = 1_800_000_000
  const until = from + 7 * 86400
  const CH = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c'
  const id = (letter) => letter.repeat(64)
  const frame = (letter, patch = {}) => ({ id: id(letter), ch: CH, kind: 9, created_at: from + 100, recv_ms: (from + 100) * 1000, sub: 'live', ...patch })
  const shadow = [
    frame('a'),
    { id: id('a'), verdict: 'pass', ready_ms: (from + 100) * 1000 + 500 },
    frame('b', { sub: 'fill', created_at: from + 200 }),
    frame('b', { sub: 'live', created_at: from + 200 }),
    { id: id('b'), verdict: 'pass', ready_ms: (from + 260) * 1000 },
    frame('c', { created_at: from + 300 }),
    { id: id('c'), verdict: '作者门禁 allowlist', ready_ms: (from + 300) * 1000 },
    frame('d', { created_at: from + 400 }),
    { id: id('d'), verdict: 'pass', ready_ms: (from + 400) * 1000 },
    frame('e', { created_at: from + 450 }),
    { id: id('e'), verdict: 'pass', ready_ms: (from + 450) * 1000 },
    frame('0', { own: true, created_at: from + 460 }),
    frame('1', { kind: 7, own: true, target: id('a'), emoji: '👀' }),
    frame('2', { kind: 7, own: true, target: id('a'), emoji: '💬' }),
  ]
  const events = [
    { id: id('a'), via: 'sidecar', received_at: from + 100 },
    { id: id('b'), via: 'sidecar', received_at: from + 200 },
    { id: id('c'), via: 'sidecar', received_at: from + 300 },
    { id: id('f'), via: 'sidecar', received_at: from + 470 },
    { id: id('e'), via: 'poll', received_at: from + 600 },
  ]
  const relayEvent = (letter, createdAt) => ({ ch: CH, event: { id: id(letter), created_at: createdAt } })
  const relay = [relayEvent('a', from + 100), relayEvent('b', from + 200), relayEvent('9', from + 550), relayEvent('8', from - 10)]
  // Ours as the relay has them: a 👀 still there (heard), one deleted (heard),
  // one deleted unheard inside the outage, a 👌 unheard, one before the window.
  const ownEvent = (letter, patch) => ({ ch: CH, event: { id: id(letter), kind: 7, created_at: from + 100, tags: [], ...patch } })
  const own = [
    ownEvent('1'),
    ownEvent('k', { kind: 5, created_at: from + 105, tags: [['e', id('2')]] }),
    ownEvent('4', { created_at: from + 300 }),
    ownEvent('m', { kind: 5, created_at: from + 550, tags: [['e', id('3')], ['k', '7']] }),
    ownEvent('5', { created_at: from - 10 }),
  ]
  // subscriber.log: only lines inside the window count; an earlier run's (and
  // an undated continuation line) do not.
  const logAt = (seconds, text) => `${new Date(seconds * 1000).toISOString()} ${text}`
  const logLines = [
    logAt(from - 900, 'started（pid 0）'),
    logAt(from - 800, 'lost heartbeat'),
    logAt(from - 700, 'fill truncated 0c0c0c0c：上一轮的'),
    logAt(from + 1, 'started（pid 1）'),
    logAt(from + 10, 'lost code=1006'),
    logAt(from + 20, 'lost heartbeat'),
    logAt(from + 30, 'lost 1006（握手没成）'),
    logAt(from + 31, 'lost 1006（握手没成）'),
    logAt(from + 40, 'lost 1006（没认证上）'),
    logAt(from + 50, 'lost auth rejected auth timeout'),
    '    at stack (frame.js:1:1) lost auth rejected',
    logAt(from + 3600, 'started（pid 2）'),
    logAt(until + 60, 'started（pid 3，窗口之后）'),
  ]
  const report = buildReport({ shadow, events, relay, own, outages: [{ from: from + 500, to: from + 600 }], logLines, from, until })
  check('relay 上窗口内的条数（窗口外的不算）', report.relay_count, 3)
  check('漏收：列出来，并标出是否在断线窗口里', report.missed, [{ id: id('9'), ch: CH, created_at: from + 550, during_outage: true }])
  check('buzz-acp 投了、订阅没见过的', report.unseen_sidecar, [id('f')])
  check(
    '门禁不一致：buzz-acp 投了而订阅会拒；订阅放行而两条路都没投（补拉投了的不算）',
    report.disagreements,
    [
      { id: id('c'), buzz_acp: 'delivered', subscription: '作者门禁 allowlist' },
      { id: id('d'), buzz_acp: 'not delivered', subscription: 'pass' },
    ],
  )
  check('实时到达差：只算两边都实时收到的（b 是回补到的，不算）', report.lag, { count: 2, p50: 0, p95: 0.5, max: 0.5 })
  check('靠回补第一次收到的', report.backfill_first, 1)
  check(
    '自己的表情按 relay 记的算：还在的、撤了的（kind 5 指向的）；窗口外的不算；没收到的列出来',
    report.own_reactions,
    {
      kept: 2,
      deleted: 2,
      unheard: [
        { id: id('4'), ch: CH, at: from + 300, deleted: false, during_outage: false },
        { id: id('3'), ch: CH, at: from + 550, deleted: true, during_outage: true },
      ],
    },
  )
  check('运行记录：掉线重连只算连上过的，握手没成、没认证上、AUTH 被拒另算', report.running, { reconnects: 2, failed_attempts: 4, starts: 2, auth_rejected: 1, truncated: 0, breaker: 0 })
  const met = Object.fromEntries(report.criteria)
  check('切换标准：满 7 天、漏收、重启过、表情没收全', [met['并跑满 7 天'], met['新订阅漏收 0 条'], met['至少重启过一次 provider'], met['自己点的表情（含已撤的）全收到']], [true, false, true, false])
  const reactionsMet = (ownList) => Object.fromEntries(buildReport({ shadow, events, relay, own: ownList, outages: [], logLines, from, until }).criteria)['自己点的表情（含已撤的）全收到']
  check('表情全收到才算满足；relay 上一个都没有也不算', [reactionsMet(own.slice(0, 2)), reactionsMet([])], [true, false])
  const outageMet = (ownList) => Object.fromEntries(buildReport({ shadow, events, relay, own: ownList, outages: [{ from: from + 500, to: from + 600 }], logLines, from, until }).criteria)['自己点的表情（含已撤的）全收到']
  check(
    '断线期间发出又撤掉的没收到：回补拿不到，不算漏；断线以外撤掉的没收到照算',
    [outageMet([own[0], own[3]]), outageMet([own[0], ownEvent('n', { kind: 5, created_at: from + 300, tags: [['e', id('6')]] })])],
    [true, false],
  )
  const now = from + 3 * 86400
  const opened = (install, firstShadowMs) => windowFrom({ now, days: 7, install, firstShadowMs })
  check(
    '窗口起点：影子模式从 intake_since 起（哪怕头一条事件晚到）；最多回看 days 天；不在影子模式才看第一条记录；什么都没有就是空窗口',
    [
      opened({ intake: 'shadow', intake_since: from }, (from + 86400) * 1000),
      opened({ intake: 'shadow', intake_since: from - 30 * 86400 }, null),
      opened({ intake: 'subscribe', intake_since: from + 2 * 86400 }, (from + 100) * 1000 + 999),
      opened({ intake: 'shadow' }, null),
    ],
    [from, now - 7 * 86400, from + 100, now],
  )
}

console.log('6. buzzwake intake 拒绝的情形（不碰 launchd）')
{
  setInstall({ intake: 'acp' })
  const missing = await quietly(() => cmdIntake({ _: ['intake', 'shadow'] }))
  check('前提不满足（没装好、CLI 不认 provider、provider 没在跑）：拒绝', [missing.result, missing.out.includes('provider 没在跑')], [1, true])
  check('拒绝时 intake 不动', readJsonFile(paths.install).intake, 'acp')
  setInstall({ intake: 'subscribe' })
  const back = await quietly(() => cmdIntake({ _: ['intake', 'shadow'] }))
  check('subscribe 不能直接回 shadow（没有 buzz-acp 在跑）', [back.result, back.out.includes('先 buzzwake intake acp')], [1, true])
  setInstall({ intake: 'shadow' })
  const again = await quietly(() => cmdIntake({ _: ['intake', 'shadow'] }))
  check('已经是 shadow 但 provider 没在跑：要修，先要确认（非终端没 --yes 不动手）', [again.result, again.out.includes('provider 没在跑：启动它'), readJsonFile(paths.install).intake], [1, true, 'shadow'])
  writeJson(paths.subscribeState, { status: { state: 'disabled', reason: 'breaker', crashes: 3, pid: 999999 } })
  const tripped = await quietly(() => cmdIntake({ _: ['intake', 'shadow'] }))
  check('已经是 shadow 且熔断了：说要清计数重启（同样先确认）', [tripped.result, tripped.out.includes('订阅熔断了')], [1, true])
  rmSync(paths.subscribeState, { force: true })
  setInstall({ intake: 'acp' })
  check('已经是 acp：什么也不做', (await quietly(() => cmdIntake({ _: ['intake', 'acp'] }))).result, 0)
  setInstall({ intake: 'shadow', buzz_acp: join(HOME, 'no-such-buzz-acp') })
  const toAcp = await quietly(() => cmdIntake({ _: ['intake', 'acp'] }))
  check('回 acp 而没有 --yes、不是终端（或找不到 buzz-acp）：不动手', [toAcp.result, readJsonFile(paths.install).intake], [1, 'shadow'])
  check('不认识的子命令：给用法', (await quietly(() => cmdIntake({ _: ['intake', 'bogus'] }))).result, 1)
}

console.log('7. subscribe 下的 peer 与 start')
{
  const peer = 'ab'.repeat(32)
  setInstall({ intake: 'subscribe', respond_to: 'allowlist', peers: [{ pubkey: peer, name: 'carol' }] })
  const removed = await quietly(() => cmdPeer({ _: ['peer', 'rm', 'carol'] }))
  check('peer rm：改了白名单，不重启任何服务', [removed.result, readJsonFile(paths.install).peers, removed.out.includes('不用重启')], [0, [], true])
  const started = await quietly(() => cmdStart())
  check('start：subscribe 下启动的是 provider，没装就直说', [started.result, started.out.includes('buzzwake fi enable')], [1, true])
  const { cmdFi } = await import('../lib/cmd/fi.mjs')
  const disabled = await quietly(() => cmdFi({ _: ['fi', 'disable'] }))
  check('fi disable：subscribe 下拒绝（provider 也是实时通道）', [disabled.result, disabled.out.includes('先 buzzwake intake acp')], [1, true])
}

console.log('8. intake report 整条走一遍（假 buzz CLI）：两次取数、只认自己的表情、窗口从 intake_since 起')
{
  const now = Math.floor(Date.now() / 1000)
  const since = now - 3600
  const CH = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c'
  const ME = 'ab'.repeat(32)
  const OTHER = 'cd'.repeat(32)
  const hex = (letter) => letter.repeat(64)
  const said = { id: hex('a'), kind: 9, pubkey: OTHER, created_at: now - 1800, tags: [['h', CH]], content: 'hi' }
  const relayHas = {
    '9,45001,45003': [said],
    '5,7': [
      { id: hex('b'), kind: 7, pubkey: ME, created_at: now - 1700, tags: [['e', said.id]], content: '👌' },
      { id: hex('c'), kind: 5, pubkey: ME, created_at: now - 1600, tags: [['e', hex('d')]], content: '' },
      { id: hex('e'), kind: 7, pubkey: OTHER, created_at: now - 1500, tags: [['e', said.id]], content: '👍' },
      { id: hex('f'), kind: 5, pubkey: OTHER, created_at: now - 1400, tags: [['e', hex('9')]], content: '' },
    ],
  }
  writeFileSync(
    join(HOME, 'report-buzz.mjs'),
    `const args = process.argv.slice(2)
const kinds = args[args.indexOf('--kinds') + 1]
const answers = ${JSON.stringify(relayHas)}
if (args.includes('messages') && args.includes('get') && answers[kinds]) console.log(JSON.stringify(answers[kinds]))
else process.exit(1)
`,
  )
  const stub = join(HOME, 'report-buzz')
  writeFileSync(stub, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(HOME, 'report-buzz.mjs'))} "$@"\n`, { mode: 0o755 })
  setInstall({ intake: 'shadow', intake_since: since, pubkey_hint: ME.toUpperCase(), buzz: stub })
  writeJson(paths.subscribeState, { known: [{ id: CH, name: 'general', type: 'stream' }], outages: [] })
  mkdirSync(paths.logsDir, { recursive: true })
  const heard = (id, patch) => JSON.stringify({ id, ch: CH, kind: 7, created_at: now - 1700, recv_ms: (now - 1700) * 1000, sub: 'live', own: true, ...patch })
  writeFileSync(
    paths.subscribeShadowLog,
    [
      heard(said.id, { kind: 9, own: undefined, created_at: said.created_at }),
      JSON.stringify({ id: said.id, verdict: 'pass', ready_ms: (now - 1800) * 1000 }),
      heard(hex('b')),
      heard(hex('d'), { created_at: now - 1603 }),
    ].join('\n') + '\n',
  )
  writeFileSync(join(paths.logsDir, 'events.jsonl'), '')
  const at = (seconds, text) => `${new Date(seconds * 1000).toISOString()} ${text}`
  writeFileSync(paths.subscriberLog, [at(since - 7200, 'started（shadow），上一轮'), at(since - 7100, 'lost heartbeat'), at(since, 'started（shadow），缓存里 0 个频道'), at(now - 3000, 'lost heartbeat'), at(now - 2999, 'lost 1006（握手没成）')].join('\n') + '\n')
  const ran = await quietly(() => cmdIntakeReport({}))
  const out = ran.out.replace(/\x1b\[[0-9;]*m/g, '')
  check(
    '跑通：窗口从 intake_since 起；relay 1 条全收到；表情只认自己的（1 个还在、1 个已撤，都收到）；运行记录不含上一轮',
    [
      ran.result,
      out.includes(`${new Date(since * 1000).toLocaleString()} 起`),
      out.includes('1. relay 上 1 条，新订阅漏收 0 条'),
      out.includes('relay 上 1 个还在、1 个已撤，新订阅没收到 0 个'),
      out.includes('6. 掉线重连 1（另有 1 次没连上），进程启动 1，'),
      out.includes('✓ 自己点的表情（含已撤的）全收到'),
    ],
    [0, true, true, true, true, true],
  )
}

rmSync(HOME, { recursive: true, force: true })
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
