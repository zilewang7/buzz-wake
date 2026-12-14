#!/usr/bin/env node
// Tests for doctor's NIP-FI and NIP-FA lines: it reads the relay's NIP-11 and
// fails once the relay requires NIP-FI, unless this profile can get assertions
// (a grant, the Keychain session that renews it, a running provider).
//
//   node tests/doctor-nipfi.mjs
//
// Runs the real doctor against a throwaway HOME and BUZZWAKE_HOME. The NIP-11
// documents come from a local server in a child process (doctor blocks while it
// runs), so nothing here reaches a real relay.

import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { pubkeyFromPrivateKey, signSchnorr } from '../lib/nostr-key.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLI = join(ROOT, 'lib', 'cli.mjs')
const ME = 'b2'.repeat(32)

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

const dirs = []
let server = null
process.on('exit', () => {
  server?.kill()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

// Answers by path; without the NIP-11 Accept header it serves a web page instead,
// as a relay does.
const SERVER = `
const http = require('node:http')
const docs = {
  '/required': JSON.stringify({ requires_nip_fi: true }),
  '/open': JSON.stringify({ requires_nip_fi: false, limitation: { federated_identity: true } }),
  '/absent': JSON.stringify({ name: 'old relay' }),
  '/array': '[]',
  '/html': '<html>not nip-11</html>',
}
const server = http.createServer((req, res) => {
  if (req.headers.accept !== 'application/nostr+json') return res.end('<html>web app</html>')
  res.end(docs[req.url] ?? '{}')
})
server.listen(0, '127.0.0.1', () => console.log(server.address().port))
`

const startServer = () =>
  new Promise((resolve, reject) => {
    server = spawn(process.execPath, ['-e', SERVER], { stdio: ['ignore', 'pipe', 'inherit'] })
    server.stdout.once('data', (data) => resolve(Number(String(data).trim())))
    server.once('error', reject)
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

// A test agent of a test owner, with the owner's attestation.
const OWNER_KEY = '11'.repeat(32)
const AGENT_KEY = '22'.repeat(32)
const OWNER = pubkeyFromPrivateKey(OWNER_KEY)
const AGENT = pubkeyFromPrivateKey(AGENT_KEY)
const TAG = JSON.stringify(['auth', OWNER, '', signSchnorr(createHash('sha256').update(`nostr:agent-auth:${AGENT}:`).digest(), OWNER_KEY)])

// fa: { grant: {...} | null, session: bool, provider: bool, intake? }; without it the env
// holds only the relay, as before.
const setup = (relay, fa) => {
  const home = mkdtempSync(join(tmpdir(), 'buzzwake-doctor-nipfi-home-'))
  const wake = mkdtempSync(join(tmpdir(), 'buzzwake-doctor-nipfi-wake-'))
  dirs.push(home, wake)
  const stub = join(wake, 'fake-buzz')
  writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(wake, 'install.json'), JSON.stringify({ buzz: stub, pubkey_hint: ME, root: ROOT, ...(fa?.intake ? { intake: fa.intake } : {}) }))
  writeFileSync(join(wake, 'routes.json'), JSON.stringify({ version: 1, default: 'newest', notify_desktop: false, reactions: { enabled: false }, rules: [] }))
  // Held lease: nothing here spawns a poll.
  writeFileSync(join(wake, 'mention-poll.json'), JSON.stringify({ last_started_at: Math.floor(Date.now() / 1000) }))
  const identity = fa ? `export BUZZ_PRIVATE_KEY='${AGENT_KEY}'\nexport BUZZ_AUTH_TAG='${TAG}'\n` : ''
  if (relay || fa) writeFileSync(join(wake, 'env'), `${relay ? `export BUZZ_RELAY_URL='${relay}'\n` : ''}${identity}`, { mode: 0o600 })
  // The Keychain stand-in: a stored session is a successful lookup.
  const security = join(wake, 'fake-security')
  writeFileSync(security, `#!/bin/sh\nexit ${fa?.session ? 0 : 44}\n`, { mode: 0o755 })
  if (fa?.grant) writeFileSync(join(wake, 'fi-grant.json'), JSON.stringify(fa.grant), { mode: 0o600 })
  if (fa?.provider) writeFileSync(join(wake, 'provider.env'), `BUZZ_CREDENTIAL_PROVIDER='{"url":"http://127.0.0.1:${PROVIDER_PORT}/v1","token":"t"}'\nBUZZWAKE_PROVIDER_PID='${process.pid}'\nBUZZWAKE_PROVIDER_PORT='${PROVIDER_PORT}'\n`, { mode: 0o600 })
  return { home, wake, app: fakeApp(home), security }
}

const doctorOutput = (relay, fa) => {
  const box = setup(relay, fa)
  let out = ''
  try {
    out = execFileSync(process.execPath, [CLI, 'doctor'], {
      env: { ...process.env, HOME: box.home, BUZZWAKE_HOME: box.wake, BUZZWAKE_BUZZ_APP: box.app, BUZZWAKE_SECURITY_BIN: box.security },
      encoding: 'utf8',
    })
  } catch (error) {
    out = error.stdout || ''
  }
  return out.replace(/\x1b\[[0-9;]*m/g, '').split('\n')
}

const lineOf = (lines, name) => {
  const at = lines.findIndex((line) => line.slice(2).startsWith(`${name} `))
  return at === -1 ? '' : `${lines[at]}\n${lines[at + 1] || ''}`
}

const nipFiLine = (relay) => lineOf(doctorOutput(relay), 'NIP-FI')

const port = await startServer()
const base = `http://127.0.0.1:${port}`
// Stands in for a live provider's port: the kernel accepts doctor's probe even
// while execFileSync blocks this process.
const listener = createServer()
await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))
listener.unref()
const PROVIDER_PORT = listener.address().port

console.log('1. doctor「NIP-FI」')
check('relay 要求 NIP-FI：失败', nipFiLine(`${base}/required`).startsWith('✗ NIP-FI'), true)
check('失败时说清后果', nipFiLine(`${base}/required`).includes('401'), true)
check('requires_nip_fi=false：通过', nipFiLine(`${base}/open`).startsWith('✓ NIP-FI'), true)
check('没有这个字段（旧 relay）：通过', nipFiLine(`${base}/absent`).startsWith('✓ NIP-FI'), true)
check('wss 地址按 https 去读', nipFiLine(`ws://127.0.0.1:${port}/required`).startsWith('✗ NIP-FI'), true)
check('不是 NIP-11 的对象：警告', nipFiLine(`${base}/array`).startsWith('! NIP-FI'), true)
check('返回网页：警告', nipFiLine(`${base}/html`).startsWith('! NIP-FI'), true)
check('连不上：警告', nipFiLine('http://127.0.0.1:1/').startsWith('! NIP-FI'), true)
check('没有 relay 地址：警告', nipFiLine(null).startsWith('! NIP-FI'), true)

console.log('2. doctor「NIP-FA」')
{
  const now = Math.floor(Date.now() / 1000)
  const grant = (fields = {}) => ({ version: 1, adapter: 'https://issuer.example', owner: OWNER, agent: AGENT, issuer: 'https://issuer.example', token: 'g'.repeat(43), expires_in: 691200, enrolled_at: now - 3600, session_expires_at: now + 20 * 86_400, ...fields })
  const healthy = { grant: grant(), session: true, provider: true }

  const bare = doctorOutput(`${base}/required`, { grant: null, session: false, provider: false })
  check('强制、什么都没做：NIP-FA 失败', lineOf(bare, 'NIP-FA').startsWith('✗ NIP-FA'), true)
  check('提示 buzzwake fi login', lineOf(bare, 'NIP-FA').includes('buzzwake fi login'), true)
  check('强制、什么都没做：NIP-FI 仍是失败', lineOf(bare, 'NIP-FI').startsWith('✗ NIP-FI'), true)

  const early = lineOf(doctorOutput(`${base}/open`, { grant: null, session: false, provider: false }), 'NIP-FA')
  check('没强制、什么都没做：只是警告，说明暂不影响', [early.startsWith('! NIP-FA'), early.includes('暂不影响使用')], [true, true])

  const ready = doctorOutput(`${base}/required`, healthy)
  check('强制、授权会话 provider 都在：NIP-FA 通过', lineOf(ready, 'NIP-FA').startsWith('✓ NIP-FA'), true)
  check('强制但准备好了：NIP-FI 降为警告，说明补拉照常', [lineOf(ready, 'NIP-FI').startsWith('! NIP-FI'), lineOf(ready, 'NIP-FI').includes('补拉照常')], [true, true])
  check('强制但准备好了：提示切到自研订阅', lineOf(ready, 'NIP-FI').includes('buzzwake intake subscribe'), true)
  const subscribed = lineOf(doctorOutput(`${base}/required`, { ...healthy, intake: 'subscribe' }), 'NIP-FI')
  check('强制、intake=subscribe：NIP-FI 通过，不再说实时推送停了', [subscribed.startsWith('✓ NIP-FI'), subscribed.includes('停了')], [true, false])

  const expiringOut = doctorOutput(`${base}/required`, { ...healthy, grant: grant({ session_expires_at: now + 86_400 }) })
  const expiring = lineOf(expiringOut, 'NIP-FA')
  check('会话 1 天内过期：授权还能用，只警告并提示重新登录', [expiring.startsWith('! NIP-FA'), expiring.includes('天内过期'), expiring.includes('buzzwake fi login')], [true, true, true])
  check('会话快过期不算挡路：NIP-FI 仍是警告，不是失败', lineOf(expiringOut, 'NIP-FI').startsWith('! NIP-FI'), true)

  const lapsed = lineOf(doctorOutput(`${base}/required`, { ...healthy, grant: grant({ enrolled_at: now - 691_300 }) }), 'NIP-FA')
  check('授权已过期、社区强制：失败', [lapsed.startsWith('✗ NIP-FA'), lapsed.includes('授权已过期')], [true, true])

  const stranger = lineOf(doctorOutput(`${base}/open`, { ...healthy, grant: grant({ agent: 'c3'.repeat(32) }) }), 'NIP-FA')
  check('授权是别的 agent 的：指出来', stranger.includes('不是这个 agent 的'), true)

  const down = lineOf(doctorOutput(`${base}/open`, { ...healthy, provider: false }), 'NIP-FA')
  check('provider 没在跑：提示 buzzwake fi enable', [down.includes('provider 没在跑'), down.includes('buzzwake fi enable')], [true, true])
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
