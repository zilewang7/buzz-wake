#!/usr/bin/env node
// Tests for what the reconciliation poll and the realtime link say to people:
// doctor's 补拉 line, and the alert a session gets at start when the sidecar is
// down.
//
//   node tests/doctor-poll.mjs
//
// Runs the real doctor and the real SessionStart hook command against a
// throwaway HOME and BUZZWAKE_HOME. Neither poll may reach a relay from here:
// reactions are off, the mention poll's lease is held, and `buzz` is a stub
// that fails.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLI = join(ROOT, 'lib', 'cli.mjs')
const ME = 'b2'.repeat(32)
const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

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
const dirs = []
process.on('exit', () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

// A Buzz.app with nothing but the Info.plist that tells the generations apart.
const fakeApp = (home, bundleId, version) => {
  const app = join(home, 'Buzz.app')
  mkdirSync(join(app, 'Contents'), { recursive: true })
  writeFileSync(
    join(app, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>
`,
  )
  return app
}

const setup = ({ install = {}, poll = null, app = ['xyz.block.buzz.desktop', '1.0.4'] } = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'buzzwake-doctor-poll-home-'))
  const wake = mkdtempSync(join(tmpdir(), 'buzzwake-doctor-poll-wake-'))
  dirs.push(home, wake)
  const stub = join(wake, 'fake-buzz')
  writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(wake, 'install.json'), JSON.stringify({ buzz: stub, pubkey_hint: ME, root: ROOT, ...install }))
  writeFileSync(join(wake, 'routes.json'), JSON.stringify({ version: 1, default: 'newest', notify_desktop: false, reactions: { enabled: false }, rules: [] }))
  // Held lease: nothing here spawns a poll.
  writeFileSync(join(wake, 'mention-poll.json'), JSON.stringify({ last_started_at: now, ...poll }))
  return { home, wake, app: fakeApp(home, ...app) }
}

const envOf = ({ home, wake, app }) => ({ ...process.env, HOME: home, BUZZWAKE_HOME: wake, BUZZWAKE_BUZZ_APP: app })

const doctorLine = (box, name) => {
  let out = ''
  try {
    out = execFileSync(process.execPath, [CLI, 'doctor'], { env: envOf(box), encoding: 'utf8' })
  } catch (error) {
    out = error.stdout || ''
  }
  const lines = out.replace(/\x1b\[[0-9;]*m/g, '').split('\n')
  const at = lines.findIndex((line) => line.slice(2).startsWith(name))
  return at === -1 ? '' : [lines[at], lines[at + 1] || ''].join('\n')
}

const sessionStart = (box) => {
  const out = execFileSync(process.execPath, [CLI, 'internal-register'], {
    env: { ...envOf(box), CLAUDE_PID: String(process.pid) },
    input: JSON.stringify({ session_id: SESSION, cwd: box.wake, hook_event_name: 'SessionStart' }),
    encoding: 'utf8',
  })
  return out.trim() ? JSON.parse(out).hookSpecificOutput.additionalContext : ''
}

group('1. doctor 补拉 —— 还没跑过、正常、有补收、有错误', () => {
  check('还没跑过（没有开着的 session）：通过', doctorLine(setup(), '补拉').startsWith('✓ 补拉'), true)
  const fine = doctorLine(setup({ poll: { last_done_at: now - 20, last_ok_at: now - 20, channel_count: 6 } }), '补拉')
  check('正常：通过，报频道数', [fine.startsWith('✓'), fine.includes('6 个频道，')], [true, true])
  const recovered = doctorLine(
    setup({
      poll: {
        last_done_at: now - 20,
        last_ok_at: now - 20,
        channel_count: 6,
        recovered: [
          { id: 'a'.repeat(64), at: now - 3600, delivered: true },
          { id: 'b'.repeat(64), at: now - 600, delivered: false },
          { id: 'c'.repeat(64), at: now - 2 * 86400, delivered: true },
        ],
      },
    }),
    '补拉',
  )
  check('24 小时内补收过：警告，只数 24 小时内的', [recovered.startsWith('!'), recovered.includes('24 小时内补收 2 条（1 条是给你的）')], [true, true])
  check('给出排查方向', recovered.includes('断线记录'), true)
  const broken = doctorLine(setup({ poll: { last_done_at: now - 20, channel_count: 6, failures: 3, last_error: { at: now - 20, message: 'ch=11111111 exit timeout' } } }), '补拉')
  check('连着几轮报错、从没成功过：警告，带上错误', [broken.startsWith('!'), broken.includes('最近错误：ch=11111111 exit timeout')], [true, true])
  const blip = doctorLine(setup({ poll: { last_done_at: now - 20, last_ok_at: now - 60, channel_count: 6, failures: 1, last_error: { at: now - 20, message: 'ch=11111111 exit timeout' } } }), '补拉')
  check('刚报错、1 分钟前还成功过：不警告，照样带上错误', [blip.startsWith('!'), blip.includes('最近错误：ch=11111111 exit timeout')], [false, true])
  check('没有 pubkey_hint：警告', doctorLine(setup({ install: { pubkey_hint: null } }), '补拉').startsWith('! 补拉'), true)
})

group('2. SessionStart —— 实时通道没装：没有消息也告警', () => {
  const alert = sessionStart(setup())
  check('告警', alert.startsWith('[buzz-wake 告警] 实时通道（sidecar）没装（缺 launchd 服务）：新消息改由补拉送达，会晚几分钟。'), true)
  check('没有补投段', alert.includes('[buzz-wake 补投]'), false)
})

group('3. SessionStart —— 补拉也一直在报错：说收不到', () => {
  const alert = sessionStart(setup({ poll: { last_ok_at: now - 3600, failures: 20, last_error: { at: now - 30, message: 'channels list exit 2 network' } } }))
  check('告警说清两条都断了', alert.includes('补拉也在报错（channels list exit 2 network），新消息暂时收不到'), true)
})

group('4. SessionStart —— desktop 模式：1.0 下告警，0.5.x 下判断不了就不说', () => {
  check('1.0', sessionStart(setup({ install: { mode: 'desktop' } })).includes('不存在（desktop 模式在 Buzz 1.0 下没有接收端）'), true)
  check('0.5.x', sessionStart(setup({ install: { mode: 'desktop' }, app: ['xyz.block.buzz.app', '0.5.30'] })), '')
})

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
