#!/usr/bin/env node
// Rehearses buzzwake fi login, status, test and forget end to end: the real
// commands in child processes, a throwaway BUZZWAKE_HOME, the local fake
// Builderlab (tests/fixtures/fake-builderlab.mjs) and a stand-in for
// /usr/bin/security that keeps the one session in a file. The test plays the
// browser. Nothing here reaches a real service, the login Keychain or a real
// launchd job.
//
//   node tests/fi-cmd.mjs

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(ROOT, 'lib', 'cli.mjs')
const HOME = mkdtempSync(join(tmpdir(), 'bw-fi-cmd-'))
// Not ~/.buzz-wake's basename, so its launchd labels are not the real profile's.
const WAKE = join(HOME, 'buzz-wake-fitest')
mkdirSync(WAKE)
const SECURITY = join(WAKE, 'fake-security')
process.env.BUZZWAKE_HOME = WAKE
process.env.BUZZWAKE_SECURITY_BIN = SECURITY

const { pubkeyFromPrivateKey, signSchnorr } = await import('../lib/nostr-key.mjs')
const { agentIdentity, createProvider, serveProvider } = await import('../lib/provider.mjs')
const { readStatus } = await import('../lib/fi-store.mjs')
const { cliSupportsProvider } = await import('../lib/provider-service.mjs')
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

const OWNER_KEY = '11'.repeat(32)
const AGENT_KEY = '22'.repeat(32)
const owner = pubkeyFromPrivateKey(OWNER_KEY)
const agent = pubkeyFromPrivateKey(AGENT_KEY)
const attestation = JSON.stringify(['auth', owner, '', signSchnorr(createHash('sha256').update(`nostr:agent-auth:${agent}:`).digest(), OWNER_KEY)])
writeFileSync(
  join(WAKE, 'env'),
  `export BUZZ_PRIVATE_KEY='${AGENT_KEY}'\nexport BUZZ_AUTH_TAG='${attestation}'\nexport BUZZ_RELAY_URL='https://community.example'\n`,
  { mode: 0o600 },
)

// One generic password, kept in a file; every command line is logged so the
// test can tell the session never rode on one.
const KEYCHAIN = join(WAKE, 'keychain')
const ARGV_LOG = join(WAKE, 'security-argv')
writeFileSync(
  SECURITY,
  `#!/bin/sh
printf '%s\\n' "$*" >> '${ARGV_LOG}'
case "$1" in
  -i) sed -n 's/^add-generic-password .* -w "\\(.*\\)"$/\\1/p' > '${KEYCHAIN}'
      [ -s '${KEYCHAIN}' ] ;;
  find-generic-password) [ -f '${KEYCHAIN}' ] || exit 44
      for arg in "$@"; do [ "$arg" = -w ] && cat '${KEYCHAIN}'; done
      exit 0 ;;
  delete-generic-password) [ -f '${KEYCHAIN}' ] || exit 44
      rm -f '${KEYCHAIN}' ;;
  *) exit 1 ;;
esac
`,
  { mode: 0o755 },
)

const strip = (text) => text.replace(/\x1b\[[0-9;]*m/g, '')
// Runs `buzzwake fi <args>` against `adapter`; onLine sees each stdout line as it comes.
const fi = (args, adapter, onLine = () => {}) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'fi', ...args], {
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME, BUZZWAKE_HOME: WAKE, BUZZWAKE_SECURITY_BIN: SECURITY, BUZZWAKE_FA_ADAPTER: adapter, BUZZWAKE_OPEN_BIN: '/usr/bin/true' },
    })
    let stdout = ''
    let stderr = ''
    let pending = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      pending += chunk
      const lines = pending.split('\n')
      pending = lines.pop()
      lines.forEach(onLine)
    })
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const timer = setTimeout(() => child.kill(), 60_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout: strip(stdout), stderr: strip(stderr) })
    })
  })
// fi login, with the test as the browser.
const login = async (fake) => {
  let browsing = null
  const result = await fi(['login'], fake.url, (line) => {
    if (!browsing && line.startsWith(`${fake.url}/v1/login/start`)) browsing = browse(line.trim())
  })
  await browsing
  return result
}
const GRANT = join(WAKE, 'fi-grant.json')

console.log('1. fi login：浏览器登录、会话存 Keychain、办授权')
const fake = await fakeBuilderlab({ agent, owner })
{
  const result = await login(fake)
  check('退出码 0', result.code, 0)
  if (result.code !== 0) console.log(`      stderr: ${result.stderr.slice(0, 300)}`)
  const grant = JSON.parse(readFileSync(GRANT, 'utf8'))
  check('授权写进 fi-grant.json，权限 600', [(statSync(GRANT).mode & 0o777).toString(8), grant.agent, grant.owner, grant.token === fake.state.grants[0], grant.adapter], ['600', agent, owner, true, fake.url])
  check('记下会话到期时间', grant.session_expires_at, Date.parse('2030-01-01T00:00:00Z') / 1000)
  const session = fake.state.sessions[0]
  check('会话经 stdin 交给 security，存进了 Keychain', readFileSync(KEYCHAIN, 'utf8').trim(), session)
  check('会话从没出现在 security 的命令行上', readFileSync(ARGV_LOG, 'utf8').includes(session), false)
  check('会话和授权都没出现在输出里', [session, grant.token].some((secret) => (result.stdout + result.stderr).includes(secret)), false)
  check('状态：不需要登录', readStatus().needs_login, false)
  check('说清办好了什么', [result.stdout.includes('办好授权'), result.stdout.includes('会话存进了 Keychain')], [true, true])
  check('假 Builderlab 没挑出毛病', fake.problems, [])
}

console.log('2. fi status')
{
  const result = await fi(['status'], fake.url)
  check('授权：还剩 8 天', result.stdout.includes('还剩 8.0 天'), true)
  check('会话：Keychain 里有', result.stdout.includes('Keychain 里有'), true)
  check('provider：没在跑', result.stdout.includes('没在跑（buzzwake fi enable）'), true)
}

console.log('3. fi test')
{
  const offline = await fi(['test'], fake.url)
  check('provider 没在跑：说清楚，退出码 1', [offline.code, offline.stderr.includes('provider 没在跑')], [1, true])
  const TOKEN = 'p'.repeat(43)
  const served = await serveProvider(createProvider({ identity: agentIdentity(), token: TOKEN, adapter: fake.url, requiresNipFi: async () => false }))
  writeFileSync(
    join(WAKE, 'provider.env'),
    `BUZZ_CREDENTIAL_PROVIDER='${JSON.stringify({ url: served.url, token: TOKEN })}'\nBUZZWAKE_PROVIDER_PID='${process.pid}'\nBUZZWAKE_PROVIDER_PORT='${served.port}'\n`,
    { mode: 0o600 },
  )
  const online = await fi(['test'], fake.url)
  check('社区不强制：第一次给空、后台铸，fi test 接着问，拿到断言', [online.code, online.stdout.includes('拿到断言'), online.stdout.includes('aud https://community.example')], [0, true, true])
  if (online.code !== 0) console.log(`      stderr: ${online.stderr.slice(0, 300)}`)
  const status = await fi(['status'], fake.url)
  check('fi status 看得到 provider 在跑、铸断言成功', [status.stdout.includes('provider 在跑'), /铸断言 .*成功/.test(status.stdout)], [true, true])
  served.close()
  rmSync(join(WAKE, 'provider.env'))
}

console.log('4. fi forget')
{
  const result = await fi(['forget'], fake.url)
  check('删掉本地授权和 Keychain 里的会话', [result.code, existsSync(GRANT), existsSync(KEYCHAIN)], [0, false, false])
  check('记下需要登录', readStatus().needs_login, true)
}

console.log('5. 登录的 Builderlab 账号绑的不是 owner')
{
  const stranger = await fakeBuilderlab({ agent, owner, bound: 'c3'.repeat(32) })
  const result = await login(stranger)
  check('拒绝，说清绑的是谁', [result.code, result.stderr.includes('c3'.repeat(32)), result.stderr.includes('没办授权')], [1, true, true])
  check('没存会话，也没办授权', [existsSync(KEYCHAIN), existsSync(GRANT), stranger.state.enrolled], [false, false, 0])
  await stranger.close()
}

console.log('6. buzz CLI 太旧时不启用 provider')
{
  const supported = join(WAKE, 'new-buzz')
  const old = join(WAKE, 'old-buzz')
  writeFileSync(supported, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0]), Buffer.from('PROVIDER_ENV BUZZ_CREDENTIAL_PROVIDER\0'), Buffer.alloc(64)]), { mode: 0o755 })
  writeFileSync(old, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  check('认得出新旧 CLI；文件不在也算不支持', [cliSupportsProvider(supported), cliSupportsProvider(old), cliSupportsProvider(join(WAKE, 'missing'))], [true, false, false])
  writeFileSync(join(WAKE, 'install.json'), JSON.stringify({ node: process.execPath, root: ROOT, buzz: old }))
  const refused = await fi(['enable'], fake.url)
  check('fi enable：CLI 太旧就拒绝，说明要升级，不碰 launchd', [refused.code, refused.stderr.includes('0.5.29'), existsSync(join(WAKE, 'provider.env'))], [1, true, false])
  rmSync(join(WAKE, 'install.json'))
}

await fake.close()
rmSync(HOME, { recursive: true, force: true })
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
