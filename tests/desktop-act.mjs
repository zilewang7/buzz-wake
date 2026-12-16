#!/usr/bin/env node
// `buzzwake desktop act`, the Desktop plugin's write channel:
// the real command in child processes against a
// throwaway home, with stand-ins for launchctl, the browser, the Keychain and
// Builderlab. Every op run twice leaves the same files, a stale revision is a
// conflict, a bad request exits 2 with a result line, and no output ever
// carries the private key, the grant token or the Builderlab session.
//
//   node tests/desktop-act.mjs

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(ROOT, 'lib', 'cli.mjs')
const HOME = mkdtempSync(join(tmpdir(), 'bw-act-'))
const WAKE = join(HOME, '.buzz-wake-acttest')
const OTHER = join(HOME, '.buzz-wake-other')
mkdirSync(WAKE)
process.env.BUZZWAKE_HOME = WAKE

const { pubkeyFromPrivateKey, signSchnorr } = await import('../lib/nostr-key.mjs')
const { restartServices } = await import('../lib/act/service-ops.mjs')
const { fakeBuilderlab, browse } = await import('./fixtures/fake-builderlab.mjs')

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

const write = (file, text, mode) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, mode === undefined ? undefined : { mode })
}
const read = (file) => readFileSync(file, 'utf8')
const revisionOf = (file) => createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16)

// --- the profile --------------------------------------------------------------

const OWNER_KEY = '11'.repeat(32)
const AGENT_KEY = '22'.repeat(32)
const owner = pubkeyFromPrivateKey(OWNER_KEY)
const agent = pubkeyFromPrivateKey(AGENT_KEY)
const attestation = JSON.stringify(['auth', owner, '', signSchnorr(createHash('sha256').update(`nostr:agent-auth:${agent}:`).digest(), OWNER_KEY)])
const GRANT_TOKEN = 'grant-token-that-must-never-leak-0123456789'
const GENERAL = 'c0ffee00-0000-0000-0000-000000000000'
const OPS = '0b5e0b5e-0000-0000-0000-000000000000'
const ALICE = 'd4'.repeat(32)
const S = {
  dormant: '10000000-0000-0000-0000-000000000001',
  live: '20000000-0000-0000-0000-000000000002',
  gone: '30000000-0000-0000-0000-000000000003',
  goneQueued: '40000000-0000-0000-0000-000000000004',
  queued: '50000000-0000-0000-0000-000000000005',
}

const makeProfile = (home, intake = 'subscribe') => {
  write(join(home, 'install.json'), JSON.stringify({ pubkey_hint: agent, intake, root: ROOT, node: process.execPath, respond_to: 'owner-only', peers: [] }))
  write(join(home, 'env'), `export BUZZ_PRIVATE_KEY='${AGENT_KEY}'\nexport BUZZ_AUTH_TAG='${attestation}'\nexport BUZZ_RELAY_URL='https://relay.invalid'\n`, 0o600)
  write(join(home, 'fi-grant.json'), JSON.stringify({ version: 1, token: GRANT_TOKEN, issuer: 'https://issuer.invalid', agent, owner, enrolled_at: 1000, expires_in: 100 }), 0o600)
  write(
    join(home, 'routes.json'),
    `${JSON.stringify({ version: 1, default: 'newest', rules: [{ channel: GENERAL, to: ['newest'], note: 'kept' }, { channel: '*', to: ['none'] }] }, null, 2)}\n`,
  )
}
makeProfile(WAKE)
makeProfile(OTHER)

// A process the session check takes for a running claude.
const CLAUDE = join(HOME, 'bin', 'claude')
mkdirSync(dirname(CLAUDE), { recursive: true })
symlinkSync('/bin/sleep', CLAUDE)
const liveClaude = spawn(CLAUDE, ['600'], { stdio: 'ignore' })

const addSession = (id, { transcript = true, pid = 999_999, pending = 0 } = {}) => {
  const transcriptPath = join(HOME, 'transcripts', `${id}.jsonl`)
  if (transcript) write(transcriptPath, '{}\n')
  write(join(WAKE, 'sessions', id, 'meta.json'), JSON.stringify({ session_id: id, cwd: join(HOME, 'work'), transcript: transcriptPath, label: null, claude_pid: pid, last_seen: 100 }))
  mkdirSync(join(WAKE, 'sessions', id, 'pending'), { recursive: true })
  for (let index = 0; index < pending; index += 1) write(join(WAKE, 'sessions', id, 'pending', `${index}.json`), '{"text":"queued message body"}')
}
addSession(S.dormant)
addSession(S.live, { pid: liveClaude.pid })
addSession(S.gone, { transcript: false })
addSession(S.goneQueued, { transcript: false, pending: 1 })
addSession(S.queued, { pending: 1 })

// --- stand-ins ------------------------------------------------------------------

// launchctl: `print` answers from launchd/<label>, kickstart fails while
// launchd/kickstart-fails exists, bootstrap always fails. Every call is logged.
const LAUNCHD = join(HOME, 'launchd')
mkdirSync(LAUNCHD)
const LAUNCHCTL = join(HOME, 'fake-launchctl')
write(
  LAUNCHCTL,
  `#!/bin/sh
echo "$*" >> '${LAUNCHD}/calls'
case "$1" in
  print) label="\${2##*/}"; [ -f '${LAUNCHD}'/"$label" ] || exit 113; cat '${LAUNCHD}'/"$label" ;;
  kickstart) [ -f '${LAUNCHD}/kickstart-fails' ] && exit 1; exit 0 ;;
  bootout) exit 0 ;;
  *) exit 5 ;;
esac
`,
  0o755,
)
// The browser: records the sign-in URL where the run's OPENED_FILE says.
const OPEN = join(HOME, 'fake-open')
write(OPEN, `#!/bin/sh\nprintf '%s' "$1" > "$OPENED_FILE"\n`, 0o755)
// The Keychain: one generic password in a file.
const KEYCHAIN = join(HOME, 'keychain')
const SECURITY = join(HOME, 'fake-security')
write(
  SECURITY,
  `#!/bin/sh
case "$1" in
  -i) sed -n 's/^add-generic-password .* -w "\\(.*\\)"$/\\1/p' > '${KEYCHAIN}'; [ -s '${KEYCHAIN}' ] ;;
  find-generic-password) [ -f '${KEYCHAIN}' ] || exit 44; for arg in "$@"; do [ "$arg" = -w ] && cat '${KEYCHAIN}'; done; exit 0 ;;
  *) exit 1 ;;
esac
`,
  0o755,
)

// --- running act ----------------------------------------------------------------

let everything = ''
const ENV = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME, BUZZWAKE_HOME: WAKE, BUZZWAKE_LAUNCHCTL_BIN: LAUNCHCTL, BUZZWAKE_OPEN_BIN: OPEN, BUZZWAKE_SECURITY_BIN: SECURITY }

// One request (an object, or raw text); onLine sees each line as it arrives.
const act = (request, { env = {}, onLine = () => {} } = {}) =>
  new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(process.execPath, [CLI, 'desktop', 'act'], { env: { ...ENV, ...env } })
    let stdout = ''
    let stderr = ''
    let pending = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      pending += chunk
      const lines = pending.split('\n')
      pending = lines.pop()
      for (const line of lines) onLine(JSON.parse(line), child)
    })
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const timer = setTimeout(() => child.kill(), 60_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      everything += stdout + stderr
      const lines = stdout.split('\n').filter(Boolean)
      let parsed = null
      try {
        parsed = lines.map((line) => JSON.parse(line))
      } catch {}
      resolve({ code, lines: parsed, last: parsed?.at(-1) ?? null, stderr, ms: Date.now() - started })
    })
    child.stdin.end(typeof request === 'string' ? request : JSON.stringify(request))
  })

const req = (op, fields = {}) => ({ act: 1, profile: 'acttest', op, ...fields })
const routesBase = () => revisionOf(join(WAKE, 'routes.json'))
const installBase = () => revisionOf(join(WAKE, 'install.json'))
const routes = () => JSON.parse(read(join(WAKE, 'routes.json')))

// Every file of the profile that an op could change, as one digest.
const filesOf = (home) => {
  const digest = createHash('sha256')
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      if (['logs', 'locks', 'cache'].includes(relative(home, path))) continue
      if (statSync(path).isDirectory()) walk(path)
      else digest.update(`${relative(home, path)}\0`).update(readFileSync(path))
    }
  }
  walk(home)
  return digest.digest('hex')
}

// Runs the same request twice, the second with whatever base the first left.
const twice = async (op, fields = {}, { base } = {}) => {
  const first = await act(req(op, { ...fields, ...(base ? { base: base() } : {}) }))
  const after = filesOf(WAKE)
  const second = await act(req(op, { ...fields, ...(base ? { base: base() } : {}) }))
  return { first, second, same: filesOf(WAKE) === after }
}

const fake = await fakeBuilderlab({ agent, owner })
const stranger = await fakeBuilderlab({ agent, owner, bound: 'ab'.repeat(32) })

try {
  console.log('1. 不合法的请求：退出 2，最后一行是 invalid 的 result')
  {
    const cases = [
      ['不是 JSON', 'not json', null, 'json'],
      ['不是对象', '[]', null, 'object'],
      ['协议版本不对', { ...req('doctor.run'), act: 2 }, 'act', 'version'],
      ['没有 profile', { act: 1, op: 'doctor.run' }, 'profile', 'slug'],
      ['不认识的 op', req('routes.wipe'), 'op', 'unknown'],
      ['op 是原型上的名字', req('constructor'), 'op', 'unknown'],
      ['多出来的字段', req('doctor.run', { extra: 1 }), 'extra', 'unknown'],
      ['没有这个 profile', { ...req('doctor.run'), profile: 'nobody' }, 'profile', 'unknown'],
      ['超过 64 KiB', JSON.stringify({ ...req('doctor.run'), pad: 'x'.repeat(70_000) }), null, 'too-large'],
      ['缺 base', req('routing.rule.put', { channel: GENERAL, to: ['newest'] }), 'base', 'missing'],
      ['to 为空', req('routing.rule.put', { base: 'none', channel: GENERAL, to: [] }), 'to', 'selectors'],
      ['to 超过 8 个', req('routing.rule.put', { base: 'none', channel: GENERAL, to: Array.from({ length: 9 }, (_, index) => `label:r${index}`) }), 'to', 'selectors'],
      ['选择器不认识', req('routing.rule.put', { base: 'none', channel: GENERAL, to: ['session:abc'] }), 'to', 'selector'],
      ['选择器重复', req('routing.rule.put', { base: 'none', channel: GENERAL, to: ['newest', 'newest'] }), 'to', 'duplicate'],
      ['from 不是 64 位 hex', req('routing.rule.put', { base: 'none', channel: GENERAL, to: ['newest'], from: 'abc' }), 'from', 'pubkey'],
      ['免打扰时段格式不对', req('routing.resume.put', { base: 'none', quiet_hours: '25:00-01:00' }), 'quiet_hours', 'quiet-hours'],
      ['白名单超过 64 人', req('access.put', { base: 'none', respond_to: 'allowlist', peers: Array.from({ length: 65 }, (_, index) => ({ pubkey: index.toString(16).padStart(64, '0') })) }), 'peers', 'peers'],
      ['名字超过 64 字', req('access.put', { base: 'none', respond_to: 'allowlist', peers: [{ pubkey: ALICE, name: 'n'.repeat(65) }] }), 'peers', 'name'],
      ['discard_pending 不是布尔', req('session.forget', { session: S.queued, discard_pending: 'yes' }), 'discard_pending', 'boolean'],
    ]
    const before = filesOf(WAKE)
    const results = await Promise.all(cases.map(([, request]) => act(request)))
    for (const [index, [name, , field, reason]] of cases.entries()) {
      const result = results[index]
      check(name, [result.code, result.lines?.length, result.last], [2, 1, { type: 'result', ok: false, error: { code: 'invalid', params: { field, reason } } }])
    }
    check('文件一个都没动', filesOf(WAKE), before)
  }

  console.log('2. routing.rule.put：新规则插在 * 前，同频道就地替换，重复执行文件不变')
  {
    const put = await twice('routing.rule.put', { channel: OPS, to: [`session:${S.dormant}`, 'cwd:~/work'], resume: 'auto' }, { base: routesBase })
    check('第一次：changed，revision 是写完后文件的', [put.first.code, put.first.last.changed, put.first.last.revision], [0, true, revisionOf(join(WAKE, 'routes.json'))])
    check('第二次：changed=false，文件不变', [put.second.code, put.second.last.changed, put.same], [0, false, true])
    check('插在第一条 * 规则之前', routes().rules.map((rule) => rule.channel), [GENERAL, OPS, '*'])
    check('~/ 展开成绝对路径', routes().rules[1], { channel: OPS, to: [`session:${S.dormant}`, `cwd:${HOME}/work`], resume: { mode: 'auto' } })
    check('session: 目标的会话记下和 bind --pin 一样的 bind_kind', JSON.parse(read(join(WAKE, 'sessions', S.dormant, 'meta.json'))).bind_kind, 'session')
    const replace = await twice('routing.rule.put', { channel: GENERAL, to: ['label:reviewer'], from: ALICE }, { base: routesBase })
    check('已有的频道：就地替换 to、resume、from，其他字段不动', [replace.first.last.changed, routes().rules[0]], [true, { channel: GENERAL, to: ['label:reviewer'], note: 'kept', from: ALICE }])
    check('重复执行文件不变', [replace.second.last.changed, replace.same], [false, true])
    const before = read(join(WAKE, 'routes.json'))
    const stale = await act(req('routing.rule.put', { base: '0123456789abcdef', channel: GENERAL, to: ['newest'] }))
    check('旧 revision：conflict，退出 1，带上现在的 revision，文件不动', [stale.code, stale.last.error, read(join(WAKE, 'routes.json')) === before], [1, { code: 'conflict', params: { revision: routesBase() } }, true])
    const missing = await act(req('routing.rule.put', { base: routesBase(), channel: GENERAL, to: ['session:99999999-0000-0000-0000-000000000000'] }))
    check('session: 指向不存在的会话：not-found，文件不动', [missing.code, missing.last.error.code, read(join(WAKE, 'routes.json')) === before], [1, 'not-found', true])
  }

  console.log('3. routing.rule.delete / default.put / resume.put')
  {
    const deleted = await twice('routing.rule.delete', { channel: OPS }, { base: routesBase })
    check('删掉这个频道的规则；再删一次 changed=false，文件不变', [deleted.first.last.changed, routes().rules.map((rule) => rule.channel), deleted.second.last.changed, deleted.same], [true, [GENERAL, '*'], false, true])
    const fallback = await twice('routing.default.put', { selector: 'none' }, { base: routesBase })
    check('兜底改成 none；重复执行文件不变', [fallback.first.last.changed, routes().default, fallback.second.last.changed, fallback.same], [true, 'none', false, true])
    const resume = await twice('routing.resume.put', { mode: 'notify', terminal: 'terminal.app', quiet_hours: '22:30-08:00' }, { base: routesBase })
    check('关窗后的默认做法：只写请求里的字段，免打扰按 resume-policy 的格式存', routes().resume_defaults, { mode: 'notify', terminal: 'terminal.app', quiet_hours: ['22:30', '08:00'] })
    check('重复执行文件不变', [resume.first.last.changed, resume.second.last.changed, resume.same], [true, false, true])
    await act(req('routing.resume.put', { base: routesBase(), quiet_hours: null }))
    check('quiet_hours: null 关掉免打扰', routes().resume_defaults.quiet_hours, null)
  }

  console.log('4. access.put：整块写入门禁，subscribe 下不用重启，acp 下重启 sidecar')
  {
    const peers = [{ pubkey: ALICE.toUpperCase(), name: 'Alice' }, { pubkey: 'e5'.repeat(32) }]
    const put = await twice('access.put', { respond_to: 'allowlist', peers }, { base: installBase })
    const install = JSON.parse(read(join(WAKE, 'install.json')))
    check('写进 install.json，其他字段不动', [install.respond_to, install.peers, install.intake], ['allowlist', [{ pubkey: ALICE, name: 'Alice' }, { pubkey: 'e5'.repeat(32), name: null }], 'subscribe'])
    check('subscribe：不重启', [put.first.code, put.first.last.changed, put.first.last.restarted], [0, true, false])
    check('重复执行文件不变', [put.second.last.changed, put.same], [false, true])
    write(join(WAKE, 'install.json'), JSON.stringify({ ...install, intake: 'acp' }))
    const acp = await act(req('access.put', { base: installBase(), respond_to: 'anyone', peers: [] }))
    check('acp：先说在重启 sidecar，再写明重启了', [acp.lines.map((line) => line.step || line.type), acp.last.restarted], [['restarting-sidecar', 'result'], true])
    check('重启走的是 kickstart', read(join(LAUNCHD, 'calls')).includes('kickstart -k'), true)
    write(join(WAKE, 'install.json'), JSON.stringify({ ...install, intake: 'subscribe' }))
  }

  console.log('5. sessions.forget_gone / session.forget')
  {
    const gone = await twice('sessions.forget_gone')
    check('删掉已不存在的，有待投的跳过并计数', [gone.first.last, existsSync(join(WAKE, 'sessions', S.gone)), existsSync(join(WAKE, 'sessions', S.goneQueued))], [{ type: 'result', ok: true, changed: true, removed: 1, skipped: 1 }, false, true])
    check('再跑一次：changed=false，文件不变', [gone.second.last.changed, gone.same], [false, true])
    const live = await act(req('session.forget', { session: S.live }))
    check('开着的会话：live，不删', [live.code, live.last.error.code, existsSync(join(WAKE, 'sessions', S.live))], [1, 'live', true])
    const queued = await act(req('session.forget', { session: S.queued }))
    check('有待投消息：has-pending 带个数，不删', [queued.code, queued.last.error, existsSync(join(WAKE, 'sessions', S.queued))], [1, { code: 'has-pending', params: { pending: 1 } }, true])
    const discard = await twice('session.forget', { session: S.queued, discard_pending: true })
    check('带 discard_pending：删掉', [discard.first.last, existsSync(join(WAKE, 'sessions', S.queued))], [{ type: 'result', ok: true, changed: true }, false])
    check('再删一次：not-found，文件不变', [discard.second.last.error.code, discard.same], ['not-found', true])
  }

  console.log('6. services.restart：重启 provider，等它和订阅起来')
  {
    // The provider as launchd would report it: this test's own pid, listening.
    const server = createServer().listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    write(join(LAUNCHD, 'xyz.buzz.wake.acttest.provider'), `pid = ${process.pid}\n`)
    write(join(WAKE, 'provider.env'), `BUZZ_CREDENTIAL_PROVIDER='{"url":"http://127.0.0.1:1/v1","token":"provider-token-never-printed"}'\nBUZZWAKE_PROVIDER_PID='${process.pid}'\nBUZZWAKE_PROVIDER_PORT='${server.address().port}'\n`, 0o600)
    write(join(WAKE, 'subscribe.json'), JSON.stringify({ status: { state: 'live', pid: process.pid, live_channels: 1, member_channels: 1 } }))
    const restart = await twice('services.restart')
    check('依次报 restarting、waiting-provider、waiting-subscription，最后在跑', [restart.first.code, restart.first.lines.map((line) => line.step || line.type), restart.first.last], [0, ['restarting', 'waiting-provider', 'waiting-subscription', 'result'], { type: 'result', ok: true, changed: true, running: true }])
    check('重启不改任何文件', restart.same, true)
    server.close()
    write(join(LAUNCHD, 'kickstart-fails'), '')
    const broken = await act(req('services.restart'))
    check('kickstart 和重新加载都失败：failed，说明是 buzz-wake 自己的话', [broken.code, broken.last.error.code, broken.last.error.params.message], [1, 'failed', 'provider 没能重启，看 buzzwake doctor'])
    rmSync(join(LAUNCHD, 'kickstart-fails'))

    // The waits themselves, on a clock the test moves.
    const steps = []
    let clock = 0
    const deps = (overrides) => ({ subscribed: true, restart: () => ({ ok: true }), providerUp: () => true, subscription: () => ({ pid: 7, status: { pid: 7, state: 'live' } }), sidecarUp: () => true, sleep: async (ms) => (clock += ms), now: () => clock, ...overrides })
    const progress = async (step) => steps.push(step)
    const slow = await restartServices(progress, deps({ providerUp: () => false }))
    check('provider 20 秒内没起来：timeout，指明卡在哪一步', [slow, clock >= 20_000], [{ ok: false, error: { code: 'timeout', params: { step: 'waiting-provider' } } }, true])
    clock = 0
    const stale = await restartServices(progress, deps({ subscription: () => ({ pid: 8, status: { pid: 7, state: 'live' } }) }))
    check('订阅状态还是旧进程写的：不算起来了，等到 timeout', stale.error, { code: 'timeout', params: { step: 'waiting-subscription' } })
    clock = 0
    const tripped = await restartServices(progress, deps({ subscription: () => ({ pid: 7, status: { pid: 7, state: 'disabled' } }) }))
    check('订阅熔断：failed，不等满 20 秒', [tripped.error.code, clock < 20_000], ['failed', true])
    const sidecar = await restartServices(progress, deps({ subscribed: false }))
    check('acp：只等 sidecar 有 pid', sidecar, { ok: true, changed: true, running: true })
  }

  console.log('7. fa.login：浏览器登录、办授权；中途被杀什么都不写')
  {
    let runs = 0
    const opened = () => join(HOME, `opened-${runs}`)
    const env = () => ({ BUZZWAKE_FA_ADAPTER: fake.url, OPENED_FILE: join(HOME, `opened-${(runs += 1)}`) })
    // Plays the browser once act has opened it (open runs detached, so wait for it).
    const playBrowser = async (line) => {
      if (line.step !== 'waiting-browser') return
      const file = opened()
      for (let tries = 0; tries < 100 && !existsSync(file); tries += 1) await new Promise((resolve) => setTimeout(resolve, 50))
      await browse(read(file)).catch(() => {})
    }
    const login = await act(req('fa.login'), { env: env(), onLine: playBrowser })
    const grant = JSON.parse(read(join(WAKE, 'fi-grant.json')))
    check('依次报 opening-browser、waiting-browser、issuing-grant', [login.code, login.lines.map((line) => line.step || line.type)], [0, ['opening-browser', 'waiting-browser', 'issuing-grant', 'result']])
    check('结果带新授权的到期时间，授权写进文件', [login.last.changed, login.last.grant_expires_at, grant.token === fake.state.grants[0]], [true, grant.enrolled_at + grant.expires_in, true])
    check('不用终端：打开浏览器用的是 open', existsSync(opened()), true)
    check('假 Builderlab 没挑出毛病', fake.problems, [])
    const NEW_TOKEN = grant.token
    const SESSION = read(KEYCHAIN).trim()

    const before = filesOf(WAKE)
    const keychainBefore = read(KEYCHAIN)
    const killed = await act(req('fa.login'), {
      env: env(),
      onLine: (line, child) => {
        if (line.step === 'waiting-browser') child.kill('SIGTERM')
      },
    })
    check('等浏览器时被杀：没有 result，文件和 Keychain 都没变', [killed.last?.type, filesOf(WAKE) === before, read(KEYCHAIN) === keychainBefore], ['progress', true, true])

    const mismatch = await act(req('fa.login'), { env: { ...env(), BUZZWAKE_FA_ADAPTER: stranger.url }, onLine: playBrowser })
    check('账号绑定的不是这个 agent 的 owner：owner-mismatch，授权不动', [mismatch.code, mismatch.last.error, JSON.parse(read(join(WAKE, 'fi-grant.json'))).token], [1, { code: 'owner-mismatch', params: {} }, NEW_TOKEN])
    check('新授权和 Builderlab 会话也没出现在任何输出里', [everything.includes(NEW_TOKEN), everything.includes(SESSION)], [false, false])
  }

  console.log('8. doctor.run：逐项给出 check，有失败也退出 0')
  {
    const first = await act(req('doctor.run'))
    const after = filesOf(WAKE)
    const second = await act(req('doctor.run'))
    const checks = first.lines.filter((line) => line.type === 'check')
    const counts = { ok: 0, warn: 0, fail: 0 }
    for (const line of checks) counts[line.status] += 1
    check('先报 checking，最后是 result，退出 0', [first.code, first.lines[0].step, first.last.ok], [0, 'checking', true])
    check('每项都是 name、status、detail、action', checks.every((line) => Object.keys(line).join() === 'type,name,status,detail,action' && ['ok', 'warn', 'fail'].includes(line.status)), true)
    check('result 里的计数和逐项一致，确有失败项', [first.last.counts, counts.fail > 0], [counts, true])
    check('按钮只会是管理页能执行的操作', checks.every((line) => line.action === null || ['services.restart', 'fa.login', 'sessions.forget_gone'].includes(line.action.op)), true)
    check('体检不改文件', [second.code, filesOf(WAKE) === after], [0, true])
  }

  console.log('9. 别的 profile：用它自己的 BUZZWAKE_HOME 执行')
  {
    const other = await act({ ...req('routing.default.put', { selector: 'all', base: revisionOf(join(OTHER, 'routes.json')) }), profile: 'other' })
    check('写进那个 profile 的 routes.json，本 profile 不动', [other.code, JSON.parse(read(join(OTHER, 'routes.json'))).default, routes().default], [0, 'all', 'none'])
  }

  console.log('10. 快照和帮助都宣布了 act')
  {
    const snapshot = spawnSync(process.execPath, [CLI, 'desktop', 'snapshot'], { env: ENV, encoding: 'utf8' })
    everything += snapshot.stdout + snapshot.stderr
    const help = spawnSync(process.execPath, [CLI, 'help'], { env: ENV, encoding: 'utf8' })
    check('快照顶层 act: 1，version 仍是 1', [JSON.parse(snapshot.stdout).act, JSON.parse(snapshot.stdout).version], [1, 1])
    check('帮助里有 desktop act', help.stdout.includes('buzzwake desktop act'), true)
  }

  console.log('11. 所有输出里都没有私钥、授权 token 和消息正文')
  {
    check('私钥', everything.includes(AGENT_KEY), false)
    check('原来的授权 token', everything.includes(GRANT_TOKEN), false)
    check('provider 的 token', everything.includes('provider-token-never-printed'), false)
    check('待投消息的正文', everything.includes('queued message body'), false)
  }
} finally {
  liveClaude.kill()
  await fake.close()
  await stranger.close()
  rmSync(HOME, { recursive: true, force: true })
}

console.log('体检的修复：几条命令之一能直接跑，就给按钮')
{
  const { fixAction } = await import('../lib/act/service-ops.mjs')
  const fix = '不急可以不管 —— watcher 投完一条就退；buzzwake restart（几秒内 buzz CLI 退回私钥直签，订阅断开后回补）'
  check('代码版本那条：第二段是 buzzwake restart，给重启', fixAction({ status: 'warn', fix }), { op: 'services.restart' })
  check('通过的检查不给按钮', fixAction({ status: 'ok', fix: 'buzzwake restart' }), null)
  check('跑不了的修复不给按钮', fixAction({ status: 'warn', fix: 'buzzwake logs --router' }), null)
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
