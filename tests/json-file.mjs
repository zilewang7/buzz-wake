#!/usr/bin/env node
// updateJsonFile, the one writer for routes.json, install.json and meta.json:
// two writers at once both keep their change, a
// stale revision is refused, a held lock makes the caller wait or give up, and
// an abandoned lock is taken over. The CLI commands that write those files go
// through it, so a command racing another writer keeps both changes too.
//
//   node tests/json-file.mjs

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(ROOT, 'lib', 'cli.mjs')
const SANDBOX = mkdtempSync(join(tmpdir(), 'bw-json-file-'))
const WAKE = join(SANDBOX, 'buzz-wake-jsontest')
mkdirSync(WAKE)
process.env.BUZZWAKE_HOME = WAKE

const { updateJsonFile, fileRevision, revisionOf } = await import('../lib/json-file.mjs')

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

const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const LOCKS = join(WAKE, 'locks')
const GONE_PID = 999_999

// A child that adds one key under the lock, holding it for `holdMs` first: the
// shape of a write whose read and rename are far apart.
const WRITER = join(SANDBOX, 'writer.mjs')
writeFileSync(
  WRITER,
  `const { updateJsonFile } = await import(${JSON.stringify(join(ROOT, 'lib', 'json-file.mjs'))})
const [file, key, holdMs] = process.argv.slice(2)
const result = updateJsonFile(file, (current) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs))
  return { ...(current || {}), [key]: true }
})
process.stdout.write(JSON.stringify(result))
`,
)
const writer = (file, key, holdMs) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [WRITER, file, key, String(holdMs)], { env: { ...process.env, BUZZWAKE_HOME: WAKE } })
    let out = ''
    child.stdout.on('data', (chunk) => (out += chunk))
    child.on('close', () => resolve(JSON.parse(out || 'null')))
  })

const cli = (args) => {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, HOME: SANDBOX, BUZZWAKE_HOME: WAKE, CLAUDE_CODE_SESSION_ID: '' }, timeout: 20_000 })
  return { code: result.status, out: `${result.stdout}${result.stderr}`.replace(/\x1b\[[0-9;]*m/g, '') }
}

try {
  console.log('1. 两个写者同时改同一个文件，两边的改动都在')
  {
    const file = join(WAKE, 'routes.json')
    writeFileSync(file, '{"version":1}\n')
    const results = await Promise.all([writer(file, 'first', 300), writer(file, 'second', 300)])
    check('两个都成功', results.map((result) => [result.ok, result.changed]), [[true, true], [true, true]])
    check('first 和 second 都在，原有的键也在', [read(file).version, read(file).first, read(file).second], [1, true, true])
    check('锁放掉了', existsSync(join(LOCKS, 'json-routes.json')), false)
  }

  console.log('2. revision：比对、冲突、没变化就不写')
  {
    const file = join(WAKE, 'install.json')
    check('文件不存在时 revision 是 none', fileRevision(file), 'none')
    const created = updateJsonFile(file, () => ({ peers: [] }), { base: 'none' })
    check('base 是 none 时可以新建', [created.ok, created.changed], [true, true])
    check('revision 是文件字节 sha256 的前 16 位', [created.revision, created.revision === fileRevision(file), /^[0-9a-f]{16}$/.test(created.revision)], [revisionOf(readFileSync(file)), true, true])
    const before = readFileSync(file, 'utf8')
    const stale = updateJsonFile(file, () => ({ peers: ['x'] }), { base: '0000000000000000' })
    check('旧 revision：返回 conflict，文件不动', [stale.ok, stale.code, readFileSync(file, 'utf8') === before], [false, 'conflict', true])
    const old = new Date(Date.now() - 60_000)
    utimesSync(file, old, old)
    const same = updateJsonFile(file, (current) => ({ ...current }), { base: created.revision })
    check('改完和原来一样：changed=false，文件没被重写', [same.ok, same.changed, same.revision, statSync(file).mtimeMs === old.getTime()], [true, false, created.revision, true])
    const skipped = updateJsonFile(file, () => undefined)
    check('change 返回 undefined：不写', [skipped.ok, skipped.changed], [true, false])
  }

  console.log('3. 锁：有人拿着就等，等不到返回 busy；拿锁的进程死了或拿太久就接管')
  {
    const file = join(WAKE, 'routes.json')
    const lock = join(LOCKS, 'json-routes.json')
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'pid'), String(process.pid))
    const started = Date.now()
    const busy = updateJsonFile(file, (current) => ({ ...current, blocked: true }), { waitMs: 300 })
    check('活着的进程拿着：等满 waitMs 后返回 busy', [busy.ok, busy.code, Date.now() - started >= 300, read(file).blocked], [false, 'busy', true, undefined])
    writeFileSync(join(lock, 'pid'), String(GONE_PID))
    const dead = updateJsonFile(file, (current) => ({ ...current, after_dead: true }), { waitMs: 300 })
    check('拿锁的进程已死：接管', [dead.ok, read(file).after_dead], [true, true])
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'pid'), String(process.pid))
    const old = new Date(Date.now() - 11_000)
    utimesSync(lock, old, old)
    const aged = updateJsonFile(file, (current) => ({ ...current, after_aged: true }), { waitMs: 300 })
    check('锁拿了超过 10 秒：接管', [aged.ok, read(file).after_aged], [true, true])
  }

  console.log('4. 命令也走这把锁：和另一个写者交错时两边都保留')
  {
    const routes = join(WAKE, 'routes.json')
    writeFileSync(routes, JSON.stringify({ version: 1, default: 'newest', rules: [] }))
    const other = writer(routes, 'other_writer', 800)
    await new Promise((resolve) => setTimeout(resolve, 200))
    const policy = cli(['resume-policy', '--mode', 'off'])
    await other
    check('resume-policy 成功', policy.code, 0)
    check('routes.json 里两边的改动都在', [read(routes).other_writer, read(routes).resume_defaults?.mode], [true, 'off'])

    const install = join(WAKE, 'install.json')
    writeFileSync(install, JSON.stringify({ respond_to: 'anyone', intake: 'subscribe', peers: [] }))
    const slow = writer(install, 'other_writer', 800)
    await new Promise((resolve) => setTimeout(resolve, 200))
    const peer = cli(['peer', 'add', 'ab'.repeat(32)])
    await slow
    check('peer add 成功', peer.code, 0)
    check('install.json 里两边的改动都在', [read(install).other_writer, read(install).peers.map((entry) => entry.pubkey)], [true, ['ab'.repeat(32)]])
  }
} finally {
  rmSync(SANDBOX, { recursive: true, force: true })
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
