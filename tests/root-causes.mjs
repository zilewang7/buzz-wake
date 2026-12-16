#!/usr/bin/env node
// The root causes the Desktop manager would otherwise show wrong or undo:
// which session "newest" means, what an automatic
// resume writes back, and the CLI paths that never worked. Each case runs the
// real code against a throwaway BUZZWAKE_HOME.
//
//   node tests/root-causes.mjs

import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(ROOT, 'lib', 'cli.mjs')
const SANDBOX = mkdtempSync(join(tmpdir(), 'bw-root-causes-'))
// Not ~/.buzz-wake's basename, so no launchd label here is the real profile's.
const WAKE = join(SANDBOX, 'buzz-wake-roottest')
process.env.BUZZWAKE_HOME = WAKE

const { route } = await import('../lib/router.mjs')
const { loadConfig } = await import('../lib/config.mjs')
const { performResume } = await import('../lib/resume.mjs')
const { readMeta, touchSession } = await import('../lib/sessions.mjs')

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

const GONE_PID = 999_999
const write = (file, text) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
const at = (file, seconds) => utimesSync(file, seconds, seconds)
const now = Math.floor(Date.now() / 1000)

// A closed session: its transcript exists, its claude process does not.
const addSession = (id, { lastSeen, transcriptAt, transcript = true, extra = {} }) => {
  const transcriptPath = join(SANDBOX, 'transcripts', `${id}.jsonl`)
  if (transcript) {
    write(transcriptPath, '{}\n')
    at(transcriptPath, transcriptAt)
  }
  write(
    join(WAKE, 'sessions', id, 'meta.json'),
    JSON.stringify({ session_id: id, cwd: join(SANDBOX, 'work'), transcript: transcriptPath, label: null, claude_pid: GONE_PID, last_seen: lastSeen, ...extra }),
  )
  mkdirSync(join(WAKE, 'sessions', id, 'pending'), { recursive: true })
}

const cli = (args, env = {}) => {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: SANDBOX, BUZZWAKE_HOME: WAKE, CLAUDE_CODE_SESSION_ID: '', ...env },
    timeout: 20_000,
  })
  return { code: result.status, stdout: result.stdout.replace(/\x1b\[[0-9;]*m/g, ''), stderr: result.stderr.replace(/\x1b\[[0-9;]*m/g, '') }
}

const IDLE = 'aaaaaaaa-0000-0000-0000-000000000001'
const BUSY = 'bbbbbbbb-0000-0000-0000-000000000002'

try {
  write(join(WAKE, 'routes.json'), JSON.stringify({ version: 1, default: 'newest', rules: [] }))

  console.log('1. newest 挑最近真正有动静的会话，不看 last_seen')
  {
    // IDLE re-armed a watcher recently (last_seen) but has said nothing for an
    // hour; BUSY has been talking all along, its last_seen stuck at start.
    addSession(IDLE, { lastSeen: now - 60, transcriptAt: now - 3600 })
    addSession(BUSY, { lastSeen: now - 86400, transcriptAt: now - 30 })
    const { targets } = route(loadConfig(), { id: 'e1', channel_id: null, channel_label: 'x' })
    check('兜底 newest 叫醒刚写过 transcript 的那个', targets.map((target) => target.session.session_id), [BUSY])
    const listed = JSON.parse(cli(['sessions', '--json']).stdout)
    check('sessions --json 按最近活动排序', listed.map((session) => session.session_id), [BUSY, IDLE])
    check('sessions --json 带 last_active_at，取 transcript 时间', listed[0].last_active_at, now - 30)
    // A Stop stamp (milliseconds) newer than everything else counts too.
    write(join(WAKE, 'receipts', 'idle', IDLE), String((now - 5) * 1000))
    const again = route(loadConfig(), { id: 'e2', channel_id: null, channel_label: 'x' })
    check('Stop 的时间也算活动', again.targets.map((target) => target.session.session_id), [IDLE])
  }

  console.log('2. 自动开窗只写它自己的字段，不把路由那一刻的 meta 副本写回')
  {
    const id = 'cccccccc-0000-0000-0000-000000000003'
    addSession(id, { lastSeen: now - 600, transcriptAt: now - 600, extra: { label: 'old', state: 'dormant' } })
    write(join(WAKE, 'sessions', id, 'pending', '000000000001-000000000001-e3.json'), JSON.stringify({ id: 'e3', kind: 9, text: 'hi' }))
    // What route() handed to deliver: a described copy taken before the label changed.
    const routed = { ...readMeta(id), state: 'dormant', pending: 1 }
    write(join(WAKE, 'sessions', id, 'meta.json'), JSON.stringify({ ...readMeta(id), label: 'renamed' }))
    const policy = { ...loadConfig().resume_defaults, terminal: 'custom', launch_template: 'true' }
    const result = performResume(routed, policy)
    const meta = readMeta(id)
    check('开了窗', result.opened, true)
    check('期间改的 label 没被改回去', meta.label, 'renamed')
    check('记下了自动开窗的时间', meta.last_auto_resume >= now, true)
    check('路由时派生的 state、pending 没写进 meta', ['state', 'pending'].filter((key) => key in meta), [])
  }

  console.log('3. meta 里以前写进去的 state，下一次写入时去掉')
  {
    const id = 'dddddddd-0000-0000-0000-000000000004'
    addSession(id, { lastSeen: now - 600, transcriptAt: now - 600, extra: { state: 'dormant' } })
    touchSession(id)
    check('touch 之后没有 state', 'state' in readMeta(id), false)
  }

  console.log('4. forget --gone 删掉已不存在的会话，有待投消息的留下')
  {
    const empty = 'eeeeeeee-0000-0000-0000-000000000005'
    const queued = 'ffffffff-0000-0000-0000-000000000006'
    addSession(empty, { lastSeen: now, transcript: false })
    addSession(queued, { lastSeen: now, transcript: false })
    write(join(WAKE, 'sessions', queued, 'pending', '1.json'), '{}')
    const first = cli(['forget', '--gone'])
    check('退出码 0', first.code, 0)
    check('没有待投的删掉了，有待投的留着，其他会话不动', [existsSync(join(WAKE, 'sessions', empty)), existsSync(join(WAKE, 'sessions', queued)), existsSync(join(WAKE, 'sessions', BUSY))], [false, true, true])
    check('说清留下了哪个、为什么', first.stdout.includes(queued) && first.stdout.includes('1 条待投'), true)
    const second = cli(['forget', '--gone'])
    check('再跑一次：退出码 0，什么都不删', [second.code, existsSync(join(WAKE, 'sessions', queued))], [0, true])
  }

  console.log('5. bind --session 只认已有的会话，--label 必须带名字')
  {
    const CHANNEL = 'c0ffee00-0000-0000-0000-000000000000'
    const routes = () => JSON.parse(readFileSync(join(WAKE, 'routes.json'), 'utf8'))
    const byPrefix = cli(['bind', '--session', 'aaaaaaaa', '--channel', CHANNEL, '--pin'])
    check('唯一前缀：绑到那个会话的完整 id', [byPrefix.code, routes().rules.find((rule) => rule.channel === CHANNEL)?.to], [0, [`session:${IDLE}`]])
    const unknown = cli(['bind', '--session', '99999999', '--channel', CHANNEL])
    check('没有这个会话：退出 1，不登记假会话', [unknown.code, existsSync(join(WAKE, 'sessions', '99999999'))], [1, false])
    addSession('aaaaaaaa-0000-0000-0000-000000000007', { lastSeen: now, transcriptAt: now })
    const ambiguous = cli(['bind', '--session', 'aaaaaaaa', '--channel', CHANNEL])
    check('前缀匹配到两个：退出 1', ambiguous.code, 1)
    const before = JSON.stringify(routes())
    const bare = cli(['bind', '--session', IDLE, '--label', '--channel', CHANNEL])
    check('--label 后面没跟名字：退出 1，routes.json 不动', [bare.code, JSON.stringify(routes()) === before, bare.stderr.includes('--label')], [1, true, true])
    const blank = cli(['bind', '--session', IDLE, '--label=', '--channel', CHANNEL])
    check('--label= 空名字：退出 1', blank.code, 1)
    check('也没有给会话记上 label "true"', readMeta(IDLE).label, null)
  }

  console.log('6. profiles：intake=subscribe 时看 provider，不再误报未加载')
  {
    write(join(WAKE, 'install.json'), JSON.stringify({ intake: 'subscribe', pubkey_hint: 'a1'.repeat(32) }))
    const launchctl = join(SANDBOX, 'fake-launchctl')
    write(launchctl, `#!/bin/sh\ncase "$2" in */xyz.buzz.wake.roottest.provider) echo "pid = 4242"; exit 0 ;; esac\nexit 113\n`)
    chmodSync(launchctl, 0o755)
    const listed = cli(['profiles'], { BUZZWAKE_LAUNCHCTL_BIN: launchctl })
    check('provider 在跑就显示运行中', [listed.code, listed.stdout.includes('provider 运行中 pid 4242'), listed.stdout.includes('未加载')], [0, true, false])
  }
} finally {
  rmSync(SANDBOX, { recursive: true, force: true })
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
