#!/usr/bin/env node
// Tests for doctor under intake shadow/subscribe:
// the lines that change with the road messages take, and the new 订阅 / Node /
// 回执 lines.
//
//   node tests/doctor-intake.mjs
//
// Runs the real doctor against a throwaway HOME and BUZZWAKE_HOME, as
// tests/doctor-poll.mjs does: `buzz` is a stub that fails, the poll's lease is
// held, and no provider runs for this home, so nothing reaches a relay.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLI = join(ROOT, 'lib', 'cli.mjs')
const ME = 'b2'.repeat(32)

process.env.BUZZWAKE_HOME = mkdtempSync(join(tmpdir(), 'buzzwake-doctor-intake-self-'))
const { subscriptionCheck } = await import('../lib/cmd/doctor.mjs')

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
const group = (name, body) => {
  console.log(name)
  try {
    body()
  } catch (error) {
    failed += 1
    console.log(`  ✗ 用例抛错：${error?.message || error}`)
  }
}

const now = Math.floor(Date.now() / 1000)
const dirs = [process.env.BUZZWAKE_HOME]
process.on('exit', () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const fakeApp = (home) => {
  const app = join(home, 'Buzz.app')
  mkdirSync(join(app, 'Contents'), { recursive: true })
  writeFileSync(
    join(app, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>xyz.block.buzz.desktop</string><key>CFBundleShortVersionString</key><string>1.0.11</string></dict></plist>
`,
  )
  return app
}

const setup = ({ install = {}, subscribe = null, poll = null, receipts = null } = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'buzzwake-doctor-intake-home-'))
  const wake = mkdtempSync(join(tmpdir(), 'buzzwake-doctor-intake-wake-'))
  dirs.push(home, wake)
  const stub = join(wake, 'fake-buzz')
  writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(wake, 'install.json'), JSON.stringify({ buzz: stub, pubkey_hint: ME, root: ROOT, node: process.execPath, intake: 'subscribe', respond_to: 'anyone', ...install }))
  writeFileSync(join(wake, 'routes.json'), JSON.stringify({ version: 1, default: 'newest', notify_desktop: false, reactions: { enabled: false }, rules: [] }))
  writeFileSync(join(wake, 'mention-poll.json'), JSON.stringify({ last_started_at: now, ...poll }))
  if (subscribe) writeFileSync(join(wake, 'subscribe.json'), JSON.stringify(subscribe))
  if (receipts) {
    mkdirSync(join(wake, 'receipts'), { recursive: true })
    writeFileSync(join(wake, 'receipts', 'receipts.json'), JSON.stringify(receipts))
  }
  return { home, wake, app: fakeApp(home) }
}

const doctorLine = (box, name) => {
  let out = ''
  try {
    out = execFileSync(process.execPath, [CLI, 'doctor'], { env: { ...process.env, HOME: box.home, BUZZWAKE_HOME: box.wake, BUZZWAKE_BUZZ_APP: box.app }, encoding: 'utf8' })
  } catch (error) {
    out = error.stdout || ''
  }
  const lines = out.replace(/\x1b\[[0-9;]*m/g, '').split('\n')
  const at = lines.findIndex((line) => line.slice(2).startsWith(name))
  return at === -1 ? '' : [lines[at], lines[at + 1] || ''].join('\n')
}

group('1. subscribe 下不再要 buzz-acp 和 sidecar', () => {
  const binaries = doctorLine(setup(), '二进制')
  check('没有 buzz-acp 也通过', [binaries.startsWith('✓'), binaries.includes('不需要 buzz-acp')], [true, true])
  const sidecar = doctorLine(setup(), 'sidecar')
  check('sidecar 卸下了：通过', [sidecar.startsWith('✓'), sidecar.includes('已卸下')], [true, true])
  const acp = doctorLine(setup({ install: { intake: 'acp' } }), '二进制')
  check('acp 下照旧要 buzz-acp', acp.startsWith('✗'), true)
})

group('2. 订阅范围按订阅的状态块', () => {
  const full = doctorLine(setup({ subscribe: { status: { state: 'live', live_channels: 3, member_channels: 3 } } }), '订阅范围')
  check('全部频道都订上：通过', [full.startsWith('✓'), full.includes('全部 3 个成员频道')], [true, true])
  const partial = doctorLine(setup({ subscribe: { status: { state: 'live', live_channels: 2, member_channels: 3 } } }), '订阅范围')
  check('少订了一个：警告', [partial.startsWith('!'), partial.includes('2/3')], [true, true])
})

group('3. 订阅、Node、回执三行', () => {
  const box = setup({ subscribe: { status: { state: 'live', pid: 1 } } })
  check('provider 没在跑：订阅这一行失败', doctorLine(box, '订阅 ').startsWith('✗ 订阅 '), true)
  check('Node 24 起：通过', doctorLine(box, 'Node').startsWith('✓'), Number(process.versions.node.split('.')[0]) >= 24)
  check('Node 不对：失败', doctorLine(setup({ install: { node: '/usr/bin/false' } }), 'Node').startsWith('✗'), true)
  const ms = Date.now()
  const receipts = doctorLine(
    setup({ receipts: { events: { a: { reacted_at: ms - 1000, removed_at: ms - 500 }, b: { reacted_at: ms - 1000, failed_at: ms - 100 }, c: { reacted_at: ms - 2 * 86400_000 } } } }),
    '回执',
  )
  check('回执：数 24 小时内的，有失败就警告', [receipts.startsWith('!'), receipts.includes('点 👀 2、撤 1、失败 1')], [true, true])
  check('shadow 下没有回执这一行', doctorLine(setup({ install: { intake: 'shadow' } }), '回执'), '')
  check('acp 下没有订阅这一行', doctorLine(setup({ install: { intake: 'acp' } }), '订阅 '), '')
})

group('4. 补拉：订阅断线期间补到的算兜底，健康时补到的算漏', () => {
  const recovered = (createdAt) => ({ id: 'a'.repeat(64), created_at: createdAt, at: now - 600, delivered: true })
  const outages = [{ from: now - 3000, to: now - 2000 }]
  const covered = doctorLine(
    setup({ poll: { last_done_at: now - 20, last_ok_at: now - 20, channel_count: 4, recovered: [recovered(now - 2500), recovered(now - 1900)] }, subscribe: { outages, live_until: now - 30, status: { state: 'live' } } }),
    '补拉',
  )
  check('都在断线窗口（含之后 3 分钟）里：通过', [covered.startsWith('✓'), covered.includes('都不是订阅健康时漏的')], [true, true])
  const missed = doctorLine(
    setup({ poll: { last_done_at: now - 20, last_ok_at: now - 20, channel_count: 4, recovered: [recovered(now - 2500), recovered(now - 900)] }, subscribe: { outages, live_until: now - 30, status: { state: 'live' } } }),
    '补拉',
  )
  check('有一条在订阅健康时：警告并点出条数', [missed.startsWith('!'), missed.includes('其中 1 条是订阅健康时漏的')], [true, true])
  const stalled = doctorLine(setup({ poll: { last_done_at: now - 1000, last_ok_at: now - 1000, channel_count: 4 } }), '补拉')
  check('补拉停了：subscribe 下指向 provider', [stalled.startsWith('!'), stalled.includes('provider 每 30 秒触发')], [true, true])
  const beforeSwitch = doctorLine(
    setup({ install: { intake_since: now - 1000 }, poll: { last_done_at: now - 20, last_ok_at: now - 20, channel_count: 4, recovered: [recovered(now - 5000)] }, subscribe: { status: { state: 'live' } } }),
    '补拉',
  )
  check('切到 subscribe 之前补到的：不算订阅漏的', beforeSwitch.startsWith('✓'), true)
  const whileDown = doctorLine(
    setup({ poll: { last_done_at: now - 20, last_ok_at: now - 20, channel_count: 4, recovered: [recovered(now - 300)] }, subscribe: { live_until: now - 900, status: { state: 'disabled' } } }),
    '补拉',
  )
  check('订阅此刻不在线：自上次健康以来补到的都不算漏', whileDown.startsWith('✓'), true)
})

group('5. 订阅这一行的各种状态（纯函数）', () => {
  const at = 1_800_000_000
  const line = (status, pid = 42, mode = 'subscribe') => {
    const result = subscriptionCheck({ pid: 42, ...status }, { pid, mode, now: at })
    return `${result.status} ${result.detail}`
  }
  check('没有 provider', line({}, null), 'fail provider 没在跑，订阅也就没在跑')
  check('状态块是上一个进程的', line({ pid: 7, state: 'live' }), 'warn provider 刚启动，订阅还没报状态')
  check('加载失败', line({ state: 'disabled', reason: 'load', error: 'SyntaxError: x' }), 'fail provider 没能加载订阅：SyntaxError: x，消息由补拉送达')
  check('熔断', line({ state: 'disabled', reason: 'breaker', crashes: 3 }), 'fail 已熔断：1 小时内崩溃 3 次，订阅暂停，消息由补拉送达')
  check('AUTH 被拒', line({ state: 'down', auth_rejected: 'blocked: x' }), 'fail AUTH 被拒：blocked: x')
  check('relay 拒绝', line({ state: 'down', policy_failure: 'community archived' }), 'fail relay 拒绝：community archived')
  check('刚断线', line({ state: 'down', down_since: at - 30, last_end: { code: 1006, reason: '' } }), 'warn 30s 前断线，正在重连（最后：1006）')
  check('断线超过 3 分钟', line({ state: 'down', down_since: at - 600, last_end: { heartbeat: true } }), 'fail 断线 10 分钟，还在重连（最后：心跳超时）')
  check('连接中', line({ state: 'connecting', live_channels: 1, member_channels: 3 }), 'warn 连接中：1/3 个频道，24 小时重连 0 次')
  check('在线（影子模式注明只记录）', line({ state: 'live', live_channels: 3, member_channels: 3, reconnects_24h: 2 }, 42, 'shadow'), 'ok 在线，3/3 个频道，24 小时重连 2 次；影子模式，只记录')
  check('连上了但没订全超过 3 分钟：失败', line({ state: 'connecting', partial_since: at - 600, live_channels: 2, member_channels: 3 }).startsWith('fail 连上了，但 10 分钟只订上 2/3 个频道'), true)
  const withIntake = (intake) => {
    const result = subscriptionCheck({ pid: 42, state: 'live', live_channels: 3, member_channels: 3 }, { pid: 42, mode: 'subscribe', now: at, intake })
    return `${result.status} ${result.detail}`
  }
  check('intake 子进程失败过但重试成功：警告', withIntake({ failed: 2, gaveUp: 0 }).startsWith('warn 在线') && withIntake({ failed: 2, gaveUp: 0 }).includes('失败 2 次（重试成功）'), true)
  check('有批次交给了补拉：警告并说明补拉拒 sibling', withIntake({ failed: 2, gaveUp: 1 }).includes('1 批交给了补拉（补拉不认 sibling'), true)
  const breaker = subscriptionCheck({ pid: 42, state: 'disabled', reason: 'breaker', crashes: 3, retry_at: at + 1800 }, { pid: 42, mode: 'subscribe', now: at })
  check('熔断：写出自动再试的时刻，修法是 buzzwake intake subscribe', [breaker.detail.includes('自动再试'), breaker.fix.includes('buzzwake intake subscribe 立即再试')], [true, true])
})

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
