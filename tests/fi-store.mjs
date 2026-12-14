#!/usr/bin/env node
// Tests for lib/fi-store.mjs: the grant file (0600, atomic), the status file,
// and the Keychain calls, run against a stand-in for /usr/bin/security so the
// real login Keychain is never touched.
//
//   node tests/fi-store.mjs

import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'bw-fi-store-'))
process.env.BUZZWAKE_HOME = HOME
const { readGrant, writeGrant, removeGrant, grantExpiry, readStatus, updateStatus, saveSession, loadSession, hasSession, removeSession, KEYCHAIN_SERVICE } =
  await import('../lib/fi-store.mjs')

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

console.log('1. 授权文件')
{
  const file = join(HOME, 'grant.json')
  check('没有文件：null', readGrant(file), null)
  writeGrant({ version: 1, issuer: 'https://i', token: 'g'.repeat(43), expires_in: 100, enrolled_at: 1000 }, file)
  check('写入后权限 600', (statSync(file).mode & 0o777).toString(8), '600')
  check('读回来', readGrant(file)?.token, 'g'.repeat(43))
  check('到期时间 = 办理时间 + 寿命', grantExpiry(readGrant(file)), 1100)
  check('没给寿命：null', grantExpiry({ token: 'x', issuer: 'y', enrolled_at: 1 }), null)
  writeFileSync(file, JSON.stringify({ issuer: 'https://i' }))
  check('缺 token：当作没有', readGrant(file), null)
  removeGrant(file)
  check('删掉后：null', readGrant(file), null)
}

console.log('2. 状态文件')
{
  const file = join(HOME, 'status.json')
  check('没有文件：空对象', readStatus(file), {})
  updateStatus({ requires_nip_fi: false }, file)
  updateStatus({ last_mint_error: 'x' }, file)
  check('逐次合并', readStatus(file), { requires_nip_fi: false, last_mint_error: 'x' })
}

console.log('3. Keychain（用替身，不碰真 Keychain）')
{
  const calls = []
  const store = new Map()
  const fake = (args, input) => {
    calls.push({ args, input })
    if (args[0] === '-i') {
      const match = /-a "([^"]+)" -s "([^"]+)" -w "([^"]+)"/.exec(input)
      store.set(`${match[1]}|${match[2]}`, match[3])
      return { status: 0 }
    }
    const account = args[args.indexOf('-a') + 1]
    const key = `${account}|${args[args.indexOf('-s') + 1]}`
    if (args[0] === 'delete-generic-password') return { status: store.delete(key) ? 0 : 44 }
    if (!store.has(key)) return { status: 44, stdout: '' }
    return { status: 0, stdout: args.includes('-w') ? `${store.get(key)}\n` : 'attributes' }
  }
  const session = 'session.token-0123456789_abc'
  check('存会话：成功', saveSession(AGENT, session, fake), true)
  check('会话只经 stdin 传给 security，不在命令行参数里', [calls[0].args, calls[0].input.includes(session)], [['-i'], true])
  check('服务名和账户', calls[0].input.includes(`-a "${AGENT}" -s "${KEYCHAIN_SERVICE}"`), true)
  check('读回会话', loadSession(AGENT, fake), session)
  check('只问有没有，不读出来', [hasSession(AGENT, fake), calls.at(-1).args.includes('-w')], [true, false])
  check('删掉', removeSession(AGENT, fake), true)
  check('删掉后读不到', loadSession(AGENT, fake), null)
  check('会话里有引号：拒存，不去转义', saveSession(AGENT, 'a"b-0123456789', fake), false)
  check('会话里有空格：拒存', saveSession(AGENT, 'a b-0123456789', fake), false)
  check('账户不是公钥：拒存', saveSession('someone', session, fake), false)
}

rmSync(HOME, { recursive: true, force: true })
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
