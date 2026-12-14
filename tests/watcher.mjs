#!/usr/bin/env node
// Tests for the Stop watcher's handling of acks/ (reactions on our messages).
//
//   node tests/watcher.mjs
//
// Two promises: a reaction alone never wakes a session, and a watcher is what
// keeps the reaction poll going. Drives the real `buzzwake internal-watch` with
// a 2s window against a throwaway BUZZWAKE_HOME. A wake with messages pops a
// real desktop notification, so that path is driven through the watcher's own
// drain(…, { onlyIfMessages: true }) instead of the whole process.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, '..', 'lib', 'cli.mjs')
const INTERNAL = pathToFileURL(join(HERE, '..', 'lib', 'cmd', 'internal.mjs')).href
const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const CHANNEL = '11111111-2222-4333-8444-555555555555'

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const makeHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'buzzwake-watcher-test-'))
  // A buzz that answers every call with an empty list: enough for a poll to run.
  const fake = join(home, 'fake-buzz')
  writeFileSync(fake, `#!${process.execPath}\nprocess.stdout.write('[]', () => process.exit(0))\n`, { mode: 0o755 })
  writeFileSync(join(home, 'install.json'), JSON.stringify({ buzz: fake, pubkey_hint: 'b2'.repeat(32) }))
  writeFileSync(join(home, 'routes.json'), JSON.stringify({ rules: [{ channel: CHANNEL, to: [`session:${SESSION}`] }] }))
  mkdirSync(join(home, 'sessions', SESSION, 'pending'), { recursive: true })
  writeFileSync(
    join(home, 'sessions', SESSION, 'meta.json'),
    JSON.stringify({ session_id: SESSION, cwd: home, claude_pid: process.pid, last_seen: Math.floor(Date.now() / 1000) }),
  )
  return home
}

const writeAck = (home) => {
  const dir = join(home, 'sessions', SESSION, 'acks')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `001792047693-${'e1'.repeat(32)}.json`),
    JSON.stringify({
      type: 'ack',
      id: 'e1'.repeat(32),
      emoji: '👌',
      created_at: 1792047693,
      channel_id: CHANNEL,
      channel_label: 'dev-team',
      author_pubkey: 'a1'.repeat(32),
      author_label: 'Alice',
      target_id: 'e2'.repeat(32),
      target_excerpt: '方案已改为全量导出',
    }),
  )
}

// The poll a watcher spawns runs detached; let it finish before the home goes.
const pollDone = async (home) => {
  const file = join(home, 'reactions.json')
  const done = () => existsSync(file) && Boolean(JSON.parse(readFileSync(file, 'utf8')).last_done_at)
  for (let i = 0; i < 50 && !done(); i += 1) await sleep(100)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
}

// Resolves with the exit code and whatever reached stderr (the wake text).
const watch = (home) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'internal-watch'], {
      env: { ...process.env, BUZZWAKE_HOME: home, BUZZWAKE_WATCH_SECONDS: '2', CLAUDE_PID: String(process.pid) },
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('exit', (code) => resolve({ code, stderr }))
    child.stdin.end(JSON.stringify({ session_id: SESSION, hook_event_name: 'Stop' }))
  })

console.log('1. 只有表情回应 —— 不叫醒，也不消费')
{
  const home = makeHome()
  writeAck(home)
  const run = await watch(home)
  check('到期正常退出（不是 exit 2）', run.code, 0)
  check('没有叫醒文本', run.stderr, '')
  check('回应还在 acks/', readdirSync(join(home, 'sessions', SESSION, 'acks')).length, 1)
  await pollDone(home)
  rmSync(home, { recursive: true, force: true })
}

console.log('2. watcher 在拉取到期时触发一次拉取')
{
  const home = makeHome()
  await watch(home)
  const state = await pollDone(home)
  check('拉取跑过（写了 last_done_at）', Number(state.last_done_at) > 0, true)
  check('拉了绑定的那个频道', state.channel_count, 1)
  rmSync(home, { recursive: true, force: true })
}

const MESSAGE_ID = 'e3'.repeat(32)
const writeMessage = (home) =>
  writeFileSync(
    join(home, 'sessions', SESSION, 'pending', `001792047700-${MESSAGE_ID}.json`),
    JSON.stringify({
      id: MESSAGE_ID,
      kind: 9,
      channel_id: CHANNEL,
      channel_label: 'dev-team',
      author_pubkey: 'a1'.repeat(32),
      author_label: 'Alice',
      text: `<buzz-event type="@mention">\nEvent ID: ${MESSAGE_ID}\nKind: 9\nContent: 能看一下吗\nTags: []\n</buzz-event>`,
    }),
  )

// The watcher's own call, without the desktop notification its wake would pop.
const watcherDrain = (home) => {
  const script = `import { drain } from ${JSON.stringify(INTERNAL)}; console.log(JSON.stringify(drain(${JSON.stringify(SESSION)}, { onlyIfMessages: true })))`
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, BUZZWAKE_HOME: home },
    encoding: 'utf8',
  })
  return JSON.parse(run.stdout || 'null')
}

console.log('3. 有消息时叫醒 —— 顺带交回应，排在消息后面')
{
  const home = makeHome()
  writeAck(home)
  writeMessage(home)
  const drained = watcherDrain(home)
  check('消息和回应都交了', [drained?.items.length, drained?.acks.length], [1, 1])
  check('回应排在消息正文后面', drained.text.indexOf('Buzz 表情回应') > drained.text.lastIndexOf('Tags:'), true)
  check('acks 清空', readdirSync(join(home, 'sessions', SESSION, 'acks')).length, 0)
  rmSync(home, { recursive: true, force: true })
}

// A consumer that takes no drain lock (performResume) can move pending/ between
// the read and the rename. Waking then would wake for acks alone.
console.log('4. 消息被别人抢走 —— 不叫醒，回应留着')
{
  const home = makeHome()
  writeAck(home)
  writeMessage(home)
  // A directory where the rename lands makes it fail, as losing the race does.
  mkdirSync(join(home, 'sessions', SESSION, 'consumed', `001792047700-${MESSAGE_ID}.json`), { recursive: true })
  check('返回空，不叫醒', watcherDrain(home), null)
  check('回应还在 acks/', readdirSync(join(home, 'sessions', SESSION, 'acks')).length, 1)
  rmSync(home, { recursive: true, force: true })
}

console.log('5. 新开 session（SessionStart）也触发一次拉取')
{
  const home = makeHome()
  await new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'internal-register'], {
      env: { ...process.env, BUZZWAKE_HOME: home, CLAUDE_PID: String(process.pid) },
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    child.on('exit', resolve)
    child.stdin.end(JSON.stringify({ session_id: SESSION, hook_event_name: 'SessionStart', cwd: home }))
  })
  const state = await pollDone(home)
  check('register 之后拉取跑过', Number(state.last_done_at) > 0, true)
  rmSync(home, { recursive: true, force: true })
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
