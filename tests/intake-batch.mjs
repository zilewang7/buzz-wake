#!/usr/bin/env node
// Tests for the intake child (lib/intake-batch.mjs, `buzzwake internal-intake`)
// and the provider's side of it (lib/intake-runner.mjs): author gate, ingest,
// per-event reports, and what happens when a child dies, hangs or exits early.
//
//   node tests/intake-batch.mjs

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const HOME = mkdtempSync(join(tmpdir(), 'bw-intake-'))
process.env.BUZZWAKE_HOME = HOME

const { pubkeyFromPrivateKey, signEvent } = await import('../lib/nostr-key.mjs')
const { createIntakeRunner } = await import('../lib/intake-runner.mjs')
const { formatEvent } = await import('../lib/resume.mjs')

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
const group = async (name, body) => {
  console.log(name)
  try {
    await body()
  } catch (error) {
    failed += 1
    console.log(`  ✗ 用例抛错：${error?.stack || error}`)
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (predicate, ms = 8000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(20)
  }
  return predicate()
}

const ME_KEY = '22'.repeat(32)
const OWNER_KEY = '11'.repeat(32)
const ALICE_KEY = '55'.repeat(32)
const ME = pubkeyFromPrivateKey(ME_KEY)
const OWNER = pubkeyFromPrivateKey(OWNER_KEY)
const ALICE = pubkeyFromPrivateKey(ALICE_KEY)
const CH = '11111111-2222-4333-8444-555555555555'
const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const nowS = () => Math.floor(Date.now() / 1000)

// A live session for delivery to land in: `ps` must read its pid as claude.
const claudeDir = mkdtempSync(join(tmpdir(), 'bw-intake-claude-'))
symlinkSync('/bin/sleep', join(claudeDir, 'claude'))
const fakeClaude = spawn(join(claudeDir, 'claude'), ['120'], { stdio: 'ignore', detached: true })
fakeClaude.unref()

const fakeBuzz = join(HOME, 'fake-buzz')
writeFileSync(fakeBuzz, `#!${process.execPath}\nprocess.stdout.write('[]')\n`, { mode: 0o755 })
const install = (extra = {}) => writeFileSync(join(HOME, 'install.json'), JSON.stringify({ buzz: fakeBuzz, pubkey_hint: ME, respond_to: 'anyone', intake: 'subscribe', ...extra }))
install()
writeFileSync(join(HOME, 'env'), `BUZZ_PRIVATE_KEY='${ME_KEY}'\nBUZZ_AUTH_TAG='["auth","${OWNER}","","${'00'.repeat(64)}"]'\nBUZZ_RELAY_URL='https://relay.example'\n`, { mode: 0o600 })
writeFileSync(join(HOME, 'routes.json'), JSON.stringify({ version: 1, default: 'newest', notify_desktop: false, reactions: { enabled: false }, resume_defaults: { mode: 'off' }, rules: [] }))
mkdirSync(join(HOME, 'sessions', SESSION, 'pending'), { recursive: true })
writeFileSync(join(HOME, 'sessions', SESSION, 'meta.json'), JSON.stringify({ session_id: SESSION, cwd: HOME, claude_pid: fakeClaude.pid, last_seen: nowS() }))

const pending = () => readdirSync(join(HOME, 'sessions', SESSION, 'pending')).filter((name) => name.endsWith('.json')).map((name) => JSON.parse(readFileSync(join(HOME, 'sessions', SESSION, 'pending', name), 'utf8')))
const claimed = (id) => existsSync(join(HOME, 'seen', id))
const env = () => ({ ...process.env, BUZZWAKE_HOME: HOME })
const item = (key, content, extra = {}) => {
  const raw = signEvent({ kind: 9, content, tags: [['h', CH], ['p', ME]], created_at: extra.created_at ?? nowS() }, key)
  return { channel: { id: CH, name: 'general', type: extra.type === undefined ? 'stream' : extra.type }, raw, effectiveAuthor: null, isSibling: false, authorLabel: 'Alice', labels: { [ALICE]: 'Alice' }, backfilled: extra.backfilled === true }
}
const run = (items, options = {}) =>
  new Promise((resolve) => {
    const logs = []
    const runner = createIntakeRunner({ env, log: (line) => logs.push(line), timeoutMs: options.timeoutMs || (() => 20_000), cli: options.cli, onBatch: (result) => resolve({ result, logs, runner }) })
    for (const entry of items) runner.push(entry)
  })

await group('1. 一批：门禁、认领、投递，逐条报告', async () => {
  const hello = item(ALICE_KEY, '@frontend 你好')
  const mine = item(ME_KEY, '我自己发的')
  const { result } = await run([hello, mine])
  check('子进程正常结束，两条都有结论', [result.ok, result.outcomes], [true, ['delivered', 'self']])
  const queued = pending()
  check('投递进会话队列，via=subscribe，带作者名', [queued.length, queued[0]?.id, queued[0]?.via, queued[0]?.author_label], [1, hello.raw.id, 'subscribe', 'Alice'])
  check('认领了', claimed(hello.raw.id), true)
  check('事件带 thread_root 字段（顶层消息为 null）', queued[0]?.thread_root, null)
})

await group('2. 门禁：owner-only 拒陌生人；类型不明的频道按私聊只放 owner', async () => {
  install({ respond_to: 'owner-only' })
  const stranger = item(ALICE_KEY, '陌生人')
  const unknownType = item(ALICE_KEY, '类型不明', { type: null })
  const fromOwner = item(OWNER_KEY, 'owner 在类型不明的频道', { type: null })
  const { result } = await run([stranger, unknownType, fromOwner])
  check('陌生人被拒、类型不明按私聊拒、owner 放行', result.outcomes, ['refused', 'refused', 'delivered'])
  check('被拒的不认领（补拉以后也不会投）', [claimed(stranger.raw.id), claimed(fromOwner.raw.id)], [false, true])
  const sibling = { ...item(ALICE_KEY, 'sibling'), isSibling: true }
  const workflow = { ...item(ALICE_KEY, 'workflow'), effectiveAuthor: OWNER }
  const second = await run([sibling, workflow])
  check('sibling 和 owner 的 workflow 在 owner-only 下放行', second.result.outcomes, ['delivered', 'delivered'])
  install()
})

await group('3. 回补到的旧消息：标成回补，提示「连接恢复后补到」', async () => {
  const late = item(ALICE_KEY, '合盖时发的', { created_at: nowS() - 600, backfilled: true })
  const fresh = item(ALICE_KEY, '刚发的（回补重叠）', { created_at: nowS() - 30, backfilled: true })
  await run([late, fresh])
  const byId = Object.fromEntries(pending().map((event) => [event.id, event]))
  check('标记跟着事件进队列', [byId[late.raw.id]?.backfilled, byId[fresh.raw.id]?.backfilled], [true, true])
  check('晚了 10 分钟：提示补到', formatEvent(byId[late.raw.id]).includes('补收: 发出约 10 分钟后，连接恢复后补到'), true)
  check('只晚了 30 秒：不提示', formatEvent(byId[fresh.raw.id]).includes('补收'), false)
})

await group('4. 坏事件不影响同批其他事件', async () => {
  const good = item(ALICE_KEY, '好的')
  const broken = { channel: { id: CH, name: 'general', type: 'stream' }, raw: { id: 'ab'.repeat(32), pubkey: ALICE, kind: 9, created_at: 'soon', tags: [], content: 'x' } }
  const { result } = await run([broken, good])
  check('坏的 invalid，好的照样投递', result.outcomes, ['invalid', 'delivered'])
})

const fakeChild = (name, body) => {
  const file = join(HOME, `${name}.mjs`)
  writeFileSync(file, body)
  return file
}

await group('5. 子进程认领后死掉：撤销认领，重试一次；再死就放弃，交给补拉', async () => {
  // First run claims everything and dies; the second is the real child.
  const marker = join(HOME, 'flaky-ran')
  const flaky = fakeChild(
    'flaky-child',
    `import { existsSync, writeFileSync, writeSync, mkdirSync, closeSync, openSync } from 'node:fs'
import { join } from 'node:path'
if (existsSync(${JSON.stringify(marker)})) {
  await import(${JSON.stringify(join(ROOT, 'lib', 'cli.mjs'))})
} else {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const items = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  writeFileSync(${JSON.stringify(marker)}, '1')
  mkdirSync(join(process.env.BUZZWAKE_HOME, 'seen'), { recursive: true })
  for (const item of items) {
    closeSync(openSync(join(process.env.BUZZWAKE_HOME, 'seen', item.raw.id), 'w'))
    writeSync(1, JSON.stringify({ id: item.raw.id, claimed: true }) + '\\n')
  }
  process.exit(1)
}
`,
  )
  const a = item(ALICE_KEY, '第一次死掉的那批')
  const { result, logs } = await run([a], { cli: flaky })
  check('第二次投递成功', [result.ok, pending().some((event) => event.id === a.raw.id)], [true, true])
  check('日志记了失败', logs.some((line) => line.includes('intake 子进程失败')), true)

  const dead = fakeChild(
    'dead-child',
    `import { writeSync, mkdirSync, closeSync, openSync } from 'node:fs'
import { join } from 'node:path'
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
mkdirSync(join(process.env.BUZZWAKE_HOME, 'seen'), { recursive: true })
for (const item of JSON.parse(Buffer.concat(chunks).toString('utf8'))) {
  closeSync(openSync(join(process.env.BUZZWAKE_HOME, 'seen', item.raw.id), 'w'))
  writeSync(1, JSON.stringify({ id: item.raw.id, claimed: true }) + '\\n')
}
process.exit(3)
`,
  )
  const b = item(ALICE_KEY, '一直死')
  const gaveUp = await run([b], { cli: dead })
  check('两次都死：放弃，认领撤销（补拉还能投）', [gaveUp.result.ok, gaveUp.result.given_up, claimed(b.raw.id)], [false, [b.raw.id], false])

  // Claims A, then hangs; meanwhile the poll claims (and delivers) B. Only A
  // may be taken back, or B goes out twice.
  const stuckMarker = join(HOME, 'stuck-ran')
  const stuck = fakeChild(
    'stuck-child',
    `import { existsSync, writeFileSync, writeSync, mkdirSync, closeSync, openSync } from 'node:fs'
import { join } from 'node:path'
if (existsSync(${JSON.stringify(stuckMarker)})) {
  await import(${JSON.stringify(join(ROOT, 'lib', 'cli.mjs'))})
} else {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const [first] = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  writeFileSync(${JSON.stringify(stuckMarker)}, '1')
  mkdirSync(join(process.env.BUZZWAKE_HOME, 'seen'), { recursive: true })
  closeSync(openSync(join(process.env.BUZZWAKE_HOME, 'seen', first.raw.id), 'w'))
  writeSync(1, JSON.stringify({ id: first.raw.id, claimed: true }) + '\\n')
  setInterval(() => {}, 1000)
}
`,
  )
  const mineA = item(ALICE_KEY, '子进程认领后卡住的那条')
  const pollsB = item(ALICE_KEY, '这期间补拉认领的那条')
  const { claimOnce } = await import('../lib/claim.mjs')
  const before = pending().length
  const racing = run([mineA, pollsB], { cli: stuck, timeoutMs: () => 600 })
  await new Promise((resolve) => setTimeout(resolve, 300))
  check('补拉在子进程卡住时认领了 B', claimOnce(pollsB.raw.id), true)
  const raced = await racing
  const delivered = pending().slice(before).map((event) => event.id)
  check('只撤回子进程自己认领的 A：A 重投成功，B 不被子进程再投一次', [raced.result.ok, delivered.includes(mineA.raw.id), delivered.includes(pollsB.raw.id), claimed(pollsB.raw.id)], [true, true, false, true])
})

await group('6. 子进程卡住：超时杀掉；子进程不读 stdin 就退出：provider 不崩', async () => {
  const hang = fakeChild('hang-child', `setInterval(() => {}, 1000)\n`)
  const c = item(ALICE_KEY, '卡住')
  const started = Date.now()
  const { result, logs } = await run([c], { cli: hang, timeoutMs: () => 300 })
  check('超时被杀、两次都没做完，放弃', [result.ok, logs.filter((line) => line.includes('超时')).length, Date.now() - started < 5000], [false, 2, true])
  const quitter = fakeChild('quit-child', `process.exit(1)\n`)
  const huge = Array.from({ length: 40 }, () => ({ ...item(ALICE_KEY, 'x'), padding: 'p'.repeat(100_000) }))
  const quit = await run(huge, { cli: quitter })
  check('4 MB 写进一个已退出的子进程：EPIPE 被接住，照常收尾', [quit.result.ok, quit.result.count], [false, 40])
})

process.kill(fakeClaude.pid)
rmSync(HOME, { recursive: true, force: true })
rmSync(claudeDir, { recursive: true, force: true })
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
