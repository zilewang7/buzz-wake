#!/usr/bin/env node
// Tests for lib/session-identity.mjs and `buzzwake scrub`: a Claude session gets
// its Buzz identity through wrappers, never the private key itself.
//
//   node tests/session-identity.mjs
//
// Everything runs against a throwaway HOME, BUZZWAKE_HOME and Buzz.app, with a
// fake key and stub binaries that print what they were handed. Neither poll may
// reach a relay from here: reactions are off and the mention poll's lease is
// held.

import { execFileSync } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLI = join(ROOT, 'lib', 'cli.mjs')
const HOOK = join(ROOT, 'hooks', 'buzz-session.sh')
const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
// Fake, but shaped like the real thing: the redaction keeps its length.
const KEY = 'nsec1fakefakefakefakefakefakefakefakefakefakefakefakefakefakefak'
const TAG = '["auth","0e0e","","f1f1"]'
const RELAY = 'https://relay.example'
const PLACEHOLDER = 'use-the-buzzwake-wrapper'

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
    console.log(`  ✗ 用例抛错：${error?.stack || error}`)
  }
}

const now = Math.floor(Date.now() / 1000)
const dirs = []
process.on('exit', () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

// Stubs print what they were given — the key is fake, so printing it is fine.
const STUB = `#!/bin/sh
printf 'key=%s|tag=%s|nostr=%s|args=' "$BUZZ_PRIVATE_KEY" "$BUZZ_AUTH_TAG" "$NOSTR_PRIVATE_KEY"
for a in "$@"; do printf '[%s]' "$a"; done
`

const setup = () => {
  const home = mkdtempSync(join(tmpdir(), 'buzzwake-identity-home-'))
  const wake = mkdtempSync(join(tmpdir(), 'buzzwake-identity-wake-'))
  dirs.push(home, wake)
  // A Buzz.app without binaries, so nothing real is found in /Applications.
  const app = join(home, 'Buzz.app')
  mkdirSync(join(app, 'Contents'), { recursive: true })
  writeFileSync(
    join(app, 'Contents', 'Info.plist'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>xyz.block.buzz.desktop</string><key>CFBundleShortVersionString</key><string>1.0.4</string></dict></plist>\n',
  )
  const cli = join(wake, 'real-buzz')
  writeFileSync(cli, STUB, { mode: 0o755 })
  // Where install.json's lookup finds the helper: VENDOR_DIR under HOME.
  const vendor = join(home, '.buzz-wake', 'vendor', 'buzz-desktop-0.5.30')
  mkdirSync(vendor, { recursive: true })
  writeFileSync(join(vendor, 'git-credential-nostr'), STUB, { mode: 0o755 })
  writeFileSync(join(wake, 'install.json'), JSON.stringify({ buzz: cli, pubkey_hint: 'b2'.repeat(32), root: ROOT }))
  writeFileSync(join(wake, 'env'), `export BUZZ_PRIVATE_KEY='${KEY}'\nexport BUZZ_RELAY_URL='${RELAY}'\nexport BUZZ_AUTH_TAG='${TAG}'\n`, { mode: 0o600 })
  writeFileSync(join(wake, 'routes.json'), JSON.stringify({ version: 1, default: 'newest', notify_desktop: false, reactions: { enabled: false }, rules: [] }))
  writeFileSync(join(wake, 'mention-poll.json'), JSON.stringify({ last_started_at: now }))
  return { home, wake, app, cli, vendor }
}

const envOf = ({ home, wake, app }, extra = {}) => ({
  ...process.env,
  HOME: home,
  BUZZWAKE_HOME: wake,
  BUZZWAKE_BUZZ_APP: app,
  CLAUDE_PID: String(process.pid),
  // The test itself may run inside a Claude session that holds the real key.
  BUZZ_PRIVATE_KEY: PLACEHOLDER,
  ...extra,
})

const sessionStart = (box, envFile) =>
  execFileSync('/bin/bash', [HOOK], {
    env: envOf(box, { CLAUDE_ENV_FILE: envFile }),
    input: JSON.stringify({ session_id: SESSION, cwd: box.wake, hook_event_name: 'SessionStart' }),
    encoding: 'utf8',
  })

// What a Bash call in the session would see after Claude Code applies the file.
const sourced = (envFile, name) =>
  execFileSync('/bin/bash', ['-c', `. "$1"; printf %s "\${${name}}"`, 'x', envFile], { env: { PATH: process.env.PATH }, encoding: 'utf8' })

const mode = (file) => (statSync(file).mode & 0o777).toString(8)

group('1. SessionStart —— 写进会话环境的只有 PATH、relay 和占位值，没有私钥', () => {
  const box = setup()
  const envFile = join(box.home, 'session-env.sh')
  writeFileSync(envFile, '')
  sessionStart(box, envFile)
  const text = readFileSync(envFile, 'utf8')
  check('没有私钥', text.includes(KEY), false)
  check('没有 auth tag', text.includes('BUZZ_AUTH_TAG'), false)
  check('PATH 先找包装', sourced(envFile, 'PATH').startsWith(`${join(box.wake, 'bin')}:`), true)
  check('BUZZ_PRIVATE_KEY 是占位值', sourced(envFile, 'BUZZ_PRIVATE_KEY'), PLACEHOLDER)
  check('BUZZ_RELAY_URL 照给', sourced(envFile, 'BUZZ_RELAY_URL'), RELAY)
  sessionStart(box, envFile)
  check('compact 再跑一次不重复追加', readFileSync(envFile, 'utf8'), text)
  check('包装脚本只有自己能读写执行', [mode(join(box.wake, 'bin', 'buzz')), mode(join(box.wake, 'bin', 'git-credential-nostr'))], ['700', '700'])
  check('包装脚本里也没有私钥', readFileSync(join(box.wake, 'bin', 'buzz'), 'utf8').includes(KEY), false)
})

// A session that started under the old hook has the key in its file already.
group('2. 旧 hook 留下过私钥的文件 —— 追加在后面，生效的是占位值', () => {
  const box = setup()
  const envFile = join(box.home, 'old-session-env.sh')
  writeFileSync(envFile, readFileSync(join(box.wake, 'env'), 'utf8').repeat(3))
  sessionStart(box, envFile)
  check('生效的是占位值', sourced(envFile, 'BUZZ_PRIVATE_KEY'), PLACEHOLDER)
  check('PATH 先找包装', sourced(envFile, 'PATH').startsWith(`${join(box.wake, 'bin')}:`), true)
})

group('3. buzz 包装 —— 运行时从 env 文件读身份，盖过会话里的占位值；参数原样传过去', () => {
  const box = setup()
  const envFile = join(box.home, 'session-env.sh')
  writeFileSync(envFile, '')
  sessionStart(box, envFile)
  const out = execFileSync(join(box.wake, 'bin', 'buzz'), ['messages', 'send', '--content', "it's 两个 词"], { env: envOf(box), encoding: 'utf8' })
  check('拿到的是 env 文件里的私钥和 auth tag，参数完整', out, `key=${KEY}|tag=${TAG}|nostr=|args=[messages][send][--content][it's 两个 词]`)
  const other = setup()
  const viaOther = execFileSync(join(box.wake, 'bin', 'buzz'), [], { env: envOf(box, { BUZZWAKE_HOME: other.wake }), encoding: 'utf8' })
  check('BUZZWAKE_HOME 指向别的 profile 时读那个 profile 的 env', viaOther.startsWith(`key=${KEY}|`), true)
  rmSync(join(other.wake, 'env'))
  let refused = null
  try {
    execFileSync(join(box.wake, 'bin', 'buzz'), [], { env: envOf(box, { BUZZWAKE_HOME: other.wake }), encoding: 'utf8', stdio: 'pipe' })
  } catch (error) {
    refused = [error.status, String(error.stderr).includes('没有身份可用')]
  }
  check('读不到 env 文件：退出 3，说清楚', refused, [3, true])
})

group('4. git 凭证助手包装 —— NOSTR_PRIVATE_KEY 由它自己设好', () => {
  const box = setup()
  const envFile = join(box.home, 'session-env.sh')
  writeFileSync(envFile, '')
  sessionStart(box, envFile)
  const out = execFileSync(join(box.wake, 'bin', 'git-credential-nostr'), ['get'], { env: envOf(box), encoding: 'utf8' })
  check('helper 拿到 NOSTR_PRIVATE_KEY', out, `key=${KEY}|tag=${TAG}|nostr=${KEY}|args=[get]`)
})

const scrubBox = () => {
  const box = setup()
  const claude = join(box.home, '.claude')
  const files = {
    sessionEnv: join(claude, 'session-env', SESSION, 'sessionstart-hook-2.sh'),
    transcript: join(claude, 'projects', '-Users-x-proj', 'old.jsonl'),
    active: join(claude, 'projects', '-Users-x-proj', 'active.jsonl'),
    backup: join(claude, 'settings.json.bak'),
    clean: join(claude, 'projects', '-Users-x-proj', 'clean.jsonl'),
  }
  for (const file of Object.values(files)) mkdirSync(dirname(file), { recursive: true })
  writeFileSync(files.sessionEnv, readFileSync(join(box.wake, 'env'), 'utf8').repeat(2))
  const line = (text) => JSON.stringify({ type: 'tool_result', content: text })
  writeFileSync(files.transcript, `${[line(`ps: zsh -c export BUZZ_PRIVATE_KEY='${KEY}'; ls`), line('nothing here'), line(`again ${KEY} and ${KEY}`)].join('\n')}\n`)
  writeFileSync(files.active, `${line(`live ${KEY}`)}\n`)
  writeFileSync(files.backup, JSON.stringify({ env: { BUZZ_PRIVATE_KEY: KEY } }))
  writeFileSync(files.clean, `${line('no key')}\n`)
  const old = new Date(Date.now() - 86400 * 1000)
  for (const name of ['sessionEnv', 'transcript', 'backup', 'clean']) utimesSync(files[name], old, old)
  return { box, files, old }
}

const scrub = (box, ...args) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [CLI, 'scrub', ...args], { env: envOf(box), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
  } catch (error) {
    return { code: error.status, out: String(error.stdout || '') }
  }
}

group('5. buzzwake scrub —— 原地等长覆盖，跳过正在写的，从不打印私钥', () => {
  const { box, files, old } = scrubBox()
  const before = Object.fromEntries(Object.entries(files).map(([name, file]) => [name, readFileSync(file)]))

  const dry = scrub(box, '--dry-run')
  check('--dry-run 只数不改', Object.entries(files).every(([name, file]) => readFileSync(file).equals(before[name])), true)
  check('--dry-run 报了 3 处位置，都标着没改', (dry.out.match(/没改/g) || []).length, 3)

  const run = scrub(box)
  const plain = run.out.replace(/\x1b\[[0-9;]*m/g, '')
  check('退出 0', run.code, 0)
  check('输出里没有私钥', plain.includes(KEY), false)
  check('按位置报次数', [/session-env\s+1 个文件\s+2 处/.test(plain), /projects（会话 transcript）\s+1 个文件\s+3 处/.test(plain), /~\/\.claude 下的文件\s+1 个文件\s+1 处/.test(plain)], [true, true, true])
  for (const name of ['sessionEnv', 'transcript', 'backup']) {
    const after = readFileSync(files[name])
    check(`${name}：私钥没了，大小不变`, [after.includes(KEY), after.length], [false, before[name].length])
  }
  check('transcript 每行仍是合法 JSON', readFileSync(files.transcript, 'utf8').trim().split('\n').every((text) => { try { JSON.parse(text); return true } catch { return false } }), true)
  check('修改时间没动（不会跳到 claude -r 列表最前面）', Math.round(statSync(files.transcript).mtimeMs / 1000), Math.round(old.getTime() / 1000))
  check('session-env 里留下的是无效值（CLI 会拒绝，不会退回 Desktop 身份）', sourced(files.sessionEnv, 'BUZZ_PRIVATE_KEY').startsWith('[REDACTED-BUZZ-PRIVATE-KEY]'), true)
  check('正在写的文件跳过，并列出来', [readFileSync(files.active).equals(before.active), plain.includes('projects/-Users-x-proj/active.jsonl')], [true, true])
  check('没有私钥的文件不碰', readFileSync(files.clean).equals(before.clean), true)
  check('再跑一次：只剩那个跳过的', /跳过 1 个/.test(scrub(box).out.replace(/\x1b\[[0-9;]*m/g, '')), true)
})

group('6. scrub —— env 文件里没有私钥就不动手', () => {
  const box = setup()
  writeFileSync(join(box.wake, 'env'), `export BUZZ_RELAY_URL='${RELAY}'\n`)
  check('退出 1', scrub(box).code, 1)
})

const doctorLine = (box, extra = {}) => {
  let out = ''
  try {
    out = execFileSync(process.execPath, [CLI, 'doctor'], { env: envOf(box, extra), encoding: 'utf8' })
  } catch (error) {
    out = error.stdout || ''
  }
  const lines = out.replace(/\x1b\[[0-9;]*m/g, '').split('\n')
  const at = lines.findIndex((text) => text.slice(2).startsWith('会话身份'))
  return at === -1 ? '' : [lines[at], lines[at + 1] || ''].join('\n')
}

group('7. doctor「会话身份」', () => {
  const box = setup()
  check('还没生成包装：警告', doctorLine(box).startsWith('! 会话身份'), true)
  const envFile = join(box.home, 'session-env.sh')
  writeFileSync(envFile, '')
  sessionStart(box, envFile)
  check('生成之后：通过', doctorLine(box, { CLAUDECODE: '1' }).startsWith('✓ 会话身份'), true)
  const stale = doctorLine(box, { CLAUDECODE: '1', BUZZ_PRIVATE_KEY: KEY })
  check('修复前开始的会话：警告，说 compact 或重开', [stale.startsWith('! 会话身份'), stale.includes('compact 或重开')], [true, true])
  check('终端里自己 export 了私钥：不算', doctorLine(box, { CLAUDECODE: '', BUZZ_PRIVATE_KEY: KEY }).startsWith('✓ 会话身份'), true)
  const { box: dirty } = scrubBox()
  writeFileSync(join(dirty.home, 'session-env.sh'), '')
  sessionStart(dirty, join(dirty.home, 'session-env.sh'))
  const leftover = doctorLine(dirty)
  check('session-env 里还有私钥：提示 scrub', [leftover.includes('1 个会话 env 文件里还有私钥'), leftover.includes('buzzwake scrub')], [true, true])
  rmSync(box.cli)
  check('包装指向的 CLI 没了：失败', doctorLine(box).startsWith('✗ 会话身份'), true)
})

// Stands in for a live provider's port: the kernel accepts the wrapper's probe
// even while execFileSync blocks this process.
const listener = createServer()
await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))
listener.unref()
const PROVIDER_PORT = listener.address().port

group('8. credential provider 在跑时，bin/buzz 交给它，不带私钥', () => {
  const box = setup()
  // A target that shows what the CLI would be handed.
  writeFileSync(box.cli, `#!/bin/sh\nprintf 'key=%s|provider=%s' "$BUZZ_PRIVATE_KEY" "$BUZZ_CREDENTIAL_PROVIDER"\n`, { mode: 0o755 })
  const envFile = join(box.home, 'session-env.sh')
  writeFileSync(envFile, '')
  sessionStart(box, envFile)
  const run = (extra = {}) => execFileSync(join(box.wake, 'bin', 'buzz'), [], { env: envOf(box, extra), encoding: 'utf8' })
  const provider = `{"url":"http://127.0.0.1:9/v1","token":"tok"}`
  check('没有 provider：照旧带私钥', run(), `key=${KEY}|provider=`)
  const providerEnv = (pid, port) =>
    writeFileSync(join(box.wake, 'provider.env'), `BUZZ_CREDENTIAL_PROVIDER='${provider}'\nBUZZWAKE_PROVIDER_PID='${pid}'\nBUZZWAKE_PROVIDER_PORT='${port}'\n`, { mode: 0o600 })
  providerEnv(process.pid, PROVIDER_PORT)
  check('provider 在跑：不带私钥，带 BUZZ_CREDENTIAL_PROVIDER', run(), `key=|provider=${provider}`)
  check('会话里继承来的 provider 变量不作数', run({ BUZZ_CREDENTIAL_PROVIDER: 'stale' }), `key=|provider=${provider}`)
  providerEnv(999999, PROVIDER_PORT)
  check('provider 进程已不在：退回私钥', run({ BUZZ_CREDENTIAL_PROVIDER: 'stale' }), `key=${KEY}|provider=`)
  providerEnv(process.pid, 1)
  check('pid 还活着但端口没人听（pid 被复用）：退回私钥', run(), `key=${KEY}|provider=`)
  writeFileSync(join(box.wake, 'provider.env'), `BUZZ_CREDENTIAL_PROVIDER='${provider}'\nBUZZWAKE_PROVIDER_PID='${process.pid}'\n`, { mode: 0o600 })
  check('旧版 provider.env 没写端口：退回私钥', run(), `key=${KEY}|provider=`)
  const buzzgit = join(box.wake, 'bin', 'buzzgit')
  check('生成了 buzzgit，只有自己能读写执行', mode(buzzgit), '700')
  check('没有断言时 buzzgit 就是 git', execFileSync(buzzgit, ['--version'], { env: envOf(box), encoding: 'utf8' }).startsWith('git version'), true)
})

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
