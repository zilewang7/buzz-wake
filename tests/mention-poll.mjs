#!/usr/bin/env node
// Tests for lib/mention-poll.mjs — the reconciliation poll — and for the claim
// it shares with the sidecar's spool.
//
//   node tests/mention-poll.mjs
//
// Runs the real one-shot (`buzzwake internal-mention-poll`) and the real spool
// agent against a throwaway BUZZWAKE_HOME and a fake `buzz` CLI that answers
// like the relay: --since/--before inclusive, --kinds honoured, --limit keeping
// the newest N, results oldest first. Event shapes are the relay's, ids
// synthetic.

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fromRelayEvent } from '../lib/raw-event.mjs'
import { formatEvent } from '../lib/resume.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLI = join(ROOT, 'lib', 'cli.mjs')
const SPOOL = join(ROOT, 'agent', 'spool-agent.mjs')

const ME = 'b2'.repeat(32)
const OWNER = '0e'.repeat(32)
const ALICE = 'a1'.repeat(32)
const BOB = 'c3'.repeat(32)
const CH1 = '11111111-2222-4333-8444-555555555555'
const CH2 = '22222222-3333-4444-8555-666666666666'
const DM1 = '99999999-8888-4777-8666-555555555555'
const LIVE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const id = (n) => `${n.toString(16).padStart(8, '0')}${'f'.repeat(56)}`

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

const FAKE_BUZZ = `#!${process.execPath}
const fs = require('fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_BUZZ_LOG, JSON.stringify(args) + '\\n')
const data = JSON.parse(fs.readFileSync(process.env.FAKE_BUZZ_DATA, 'utf8'))
const flag = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1] }
const out = (value) => { process.stdout.write(JSON.stringify(value), () => process.exit(0)) }
const fail = (code) => { process.stderr.write(JSON.stringify({ error: 'fake', message: 'exit ' + code }), () => process.exit(code)) }
const [, , group, verb] = args
const answer = () => {
  if (group === 'messages' && verb === 'get') {
    const channel = flag('--channel')
    if ((data.fail_get || []).includes(channel)) return fail(2)
    const kinds = flag('--kinds') === null ? null : flag('--kinds').split(',').map(Number)
    const since = Number(flag('--since') ?? 0)
    const before = flag('--before') === null ? Infinity : Number(flag('--before'))
    const limit = Math.min(Number(flag('--limit') ?? 50), 200)
    return out((data.messages[channel] || [])
      .filter((e) => kinds === null || kinds.includes(e.kind))
      .filter((e) => e.created_at >= since && e.created_at <= before)
      .sort((a, b) => a.created_at - b.created_at)
      .slice(-limit))
  }
  if (group === 'messages' && verb === 'thread') {
    const thread = data.threads[flag('--event')]
    return thread ? out(thread) : fail(4)
  }
  if (group === 'users' && verb === 'get') {
    // A string is a display name; an object is the whole profile.
    const user = data.users[flag('--pubkey')]
    const profile = typeof user === 'string' ? { display_name: user } : user
    return out(profile ? [{ ...profile, pubkey: flag('--pubkey') }] : [])
  }
  // Like the real one, the list does not say what type a channel is; search does.
  if (group === 'channels' && verb === 'list')
    return data.fail_channels ? fail(2) : out(data.channels.map(({ channel_type, ...listed }) => listed))
  if (group === 'channels' && verb === 'search') {
    if (data.fail_search) return fail(2)
    const query = String(flag('--query')).toLowerCase()
    return out(data.channels
      .filter((c) => String(c.name).toLowerCase() === query)
      .map((c) => ({ channel_id: c.channel_id, name: c.name, channel_type: c.channel_type || 'stream', visibility: 'private', archived: false })))
  }
  if (group === 'dms' && verb === 'list') return data.fail_dms ? fail(2) : out(data.dms)
  return fail(1)
}
answer()
`

const now = Math.floor(Date.now() / 1000)
const message = (n, pubkey, channel, { age = 300, kind = 9, content = '@frontend 看下', tags } = {}) => ({
  content,
  created_at: now - age,
  id: id(n),
  kind,
  pubkey,
  sig: 'f0'.repeat(64),
  tags: tags ?? [['h', channel], ['p', ME]],
})

// A stand-in whose `ps -o command=` reads as claude, so the session is live.
const fakeClaude = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'buzzwake-poll-claude-'))
  symlinkSync('/bin/sleep', join(dir, 'claude'))
  const child = spawn(join(dir, 'claude'), ['120'], { stdio: 'ignore', detached: true })
  child.unref()
  return { pid: child.pid, dir }
})()

const homes = []
process.on('exit', () => {
  try {
    process.kill(fakeClaude.pid)
  } catch {
    // already gone
  }
  rmSync(fakeClaude.dir, { recursive: true, force: true })
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

const makeHome = ({ install = {}, env = {} } = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'buzzwake-poll-test-'))
  homes.push(home)
  const fake = join(home, 'fake-buzz')
  writeFileSync(fake, FAKE_BUZZ, { mode: 0o755 })
  writeFileSync(join(home, 'install.json'), JSON.stringify({ buzz: fake, pubkey_hint: ME, respond_to: 'anyone', ...install }))
  const values = { BUZZ_PRIVATE_KEY: '01'.repeat(32), BUZZ_RELAY_URL: 'https://relay.example', ...env }
  const lines = Object.entries(values).filter(([, value]) => value !== null).map(([key, value]) => `${key}='${value}'`)
  writeFileSync(join(home, 'env'), `${lines.join('\n')}\n`, { mode: 0o600 })
  // No desktop notifications and no terminal windows out of a test run.
  writeFileSync(
    join(home, 'routes.json'),
    JSON.stringify({ version: 1, default: 'newest', notify_desktop: false, reactions: { enabled: false }, resume_defaults: { mode: 'off' }, rules: [] }),
  )
  mkdirSync(join(home, 'sessions', LIVE, 'pending'), { recursive: true })
  writeFileSync(
    join(home, 'sessions', LIVE, 'meta.json'),
    JSON.stringify({ session_id: LIVE, cwd: home, claude_pid: fakeClaude.pid, last_seen: now }),
  )
  return home
}

const setData = (home, data) =>
  writeFileSync(
    join(home, 'fake-data.json'),
    JSON.stringify({ channels: [{ channel_id: CH1, name: 'dev-team' }], dms: [], messages: {}, threads: {}, users: {}, ...data }),
  )

const envFor = (home) => ({
  ...process.env,
  BUZZWAKE_HOME: home,
  FAKE_BUZZ_DATA: join(home, 'fake-data.json'),
  FAKE_BUZZ_LOG: join(home, 'fake-calls.log'),
})

const calls = (home) => {
  try {
    return readFileSync(join(home, 'fake-calls.log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

const poll = (home) => {
  writeFileSync(join(home, 'fake-calls.log'), '')
  execFileSync(process.execPath, [CLI, 'internal-mention-poll'], { env: envFor(home), encoding: 'utf8' })
  return calls(home)
}

const statePath = (home) => join(home, 'mention-poll.json')
const state = (home) => JSON.parse(readFileSync(statePath(home), 'utf8'))
// The lease spaces runs 180s apart; back-to-back runs here rewind it.
const rewindLease = (home) => writeFileSync(statePath(home), JSON.stringify({ ...state(home), last_started_at: 0 }))
const holdLease = (home) => {
  const saved = existsSync(statePath(home)) ? state(home) : {}
  writeFileSync(statePath(home), JSON.stringify({ ...saved, last_started_at: Math.floor(Date.now() / 1000) }))
}

const pending = (home) => {
  const dir = join(home, 'sessions', LIVE, 'pending')
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')))
}
const pendingIds = (home) => pending(home).map((event) => event.id).sort()
const routerLog = (home) => {
  try {
    return readFileSync(join(home, 'logs', 'router.log'), 'utf8')
  } catch {
    return ''
  }
}
const count = (text, needle) => text.split(needle).length - 1
const eventsLog = (home) => {
  try {
    return readFileSync(join(home, 'logs', 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}
const ring = (home) => {
  try {
    return JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).seen_events || []
  } catch {
    return []
  }
}

// Feeds one prompt through the real spool agent, the way buzz-acp would.
const spoolPrompt = (home, eventText) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SPOOL], { env: envFor(home), stdio: ['pipe', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.on('error', reject)
    child.on('close', () => resolve(out.split('\n').filter(Boolean).map((line) => JSON.parse(line))))
    const frames = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'session/new', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: {
          sessionId: 'spool-test',
          prompt: [
            { type: 'text', text: `<context>\nScope: channel\nChannel: dev-team (#${CH1})\n</context>` },
            { type: 'text', text: `<buzz-event type="@mention">\n${eventText}\n</buzz-event>` },
          ],
        },
      },
    ]
    child.stdin.end(`${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`)
  })

const M_MINE = id(0x900)
const E_OLD = id(0x101)
const E_MENTION = id(0x102)
const E_SELF = id(0x103)
const E_YOUNG = id(0x104)
const E_REACTION = id(0x105)
const E_NOT_FOR_ME = id(0x106)
const E_REPLY_TO_ME = id(0x107)

const firstData = () => ({
  channels: [
    { channel_id: CH1, name: 'dev-team' },
    { channel_id: CH2, name: 'ops' },
  ],
  messages: {
    [CH1]: [
      message(0x101, ALICE, CH1, { age: 2000 }),
      message(0x102, ALICE, CH1),
      message(0x103, ME, CH1),
      message(0x104, ALICE, CH1, { age: 30 }),
      message(0x105, ALICE, CH1, { kind: 7, content: '👌', tags: [['e', M_MINE]] }),
    ],
    [CH2]: [
      message(0x106, BOB, CH2, { age: 200, content: '午饭吃啥', tags: [['h', CH2]] }),
      message(0x107, BOB, CH2, { age: 200, content: '收到，按你说的改', tags: [['h', CH2], ['e', M_MINE, '', 'reply']] }),
    ],
  },
  threads: {
    [M_MINE]: [
      { id: M_MINE, pubkey: ME, kind: 9, content: '方案已改', created_at: now - 900, tags: [] },
      { id: E_REPLY_TO_ME, pubkey: BOB, kind: 9, content: '收到，按你说的改', created_at: now - 200, tags: [] },
    ],
  },
  users: { [ALICE]: 'Alice', [BOB]: 'Bob', [ME]: 'frontend' },
})

let home1 = null

await group('1. 第一轮 —— 只补 15 分钟内、超过宽限期、别人发的', () => {
  home1 = makeHome()
  setData(home1, firstData())
  const made = poll(home1)
  check('投进会话的：@ 我的、回复我的', pendingIds(home1), [E_MENTION, E_REPLY_TO_ME])
  const event = pending(home1).find((item) => item.id === E_MENTION)
  check('标了 via=poll', event.via, 'poll')
  check('文本按 buzz-acp 版式', event.text.split('\n').slice(0, 4), [
    `Event ID: ${E_MENTION}`,
    `Channel: dev-team (#${CH1})`,
    'Kind: 9',
    `From: Alice (npub: ${event.text.match(/npub1[0-9a-z]+/)[0]}, hex: ${ALICE})`,
  ])
  check('Parsed 行给被 @ 的人带上名字（和 buzz-acp 一样）', event.text.split('\n').at(-1), `Parsed: mentions=[frontend (${ME})]`)
  check('events.jsonl：补收的 3 条（含不是给我的），都标 poll', eventsLog(home1).map((item) => [item.id, item.via]), [
    [E_MENTION, 'poll'],
    [E_NOT_FOR_ME, 'poll'],
    [E_REPLY_TO_ME, 'poll'],
  ])
  check('3 条都建了标记、写进了旧环', [readdirSync(join(home1, 'seen')).sort(), ring(home1).sort()], [
    [E_MENTION, E_NOT_FOR_ME, E_REPLY_TO_ME].sort(),
    [E_MENTION, E_NOT_FOR_ME, E_REPLY_TO_ME].sort(),
  ])
  const saved = state(home1)
  check('补收记录：哪几条给了我', saved.recovered.map((entry) => [entry.id, entry.delivered]), [
    [E_MENTION, true],
    [E_NOT_FOR_ME, false],
    [E_REPLY_TO_ME, true],
  ])
  check('router.log：3 行补收，router 行带 via=poll', [count(routerLog(home1), '[poll] 补收'), count(routerLog(home1), 'via=poll')], [3, 2])
  check('自己发的不记 dropped', routerLog(home1).includes(E_SELF.slice(0, 8)), false)
  const gets = made.filter((args) => args.includes('messages') && args.includes('get'))
  check('每个频道一次 messages get，显式带 --kinds', gets.map((args) => [args[args.indexOf('--channel') + 1], args[args.indexOf('--kinds') + 1]]), [
    [CH1, '9,45001,45003'],
    [CH2, '9,45001,45003'],
  ])
  const since = Number(gets[0][gets[0].indexOf('--since') + 1])
  check('第一轮从「现在 - 15 分钟」看起', since >= now - 900 && since <= now - 900 + 30, true)
  check('列了频道和私聊', [made.some((args) => args.includes('channels')), made.some((args) => args.includes('dms'))], [true, true])
  check('没有错误', saved.last_error, null)
})

await group('2. 下一轮 —— 宽限期到了才补；旧环和标记里有的不补；重叠窗口不重投', () => {
  const data = firstData()
  // Time passes for the young one; two more arrive that some spool already took.
  data.messages[CH1][3].created_at = now - 120
  data.messages[CH1].push(message(0x110, ALICE, CH1), message(0x111, ALICE, CH1))
  setData(home1, data)
  const saved = JSON.parse(readFileSync(join(home1, 'state.json'), 'utf8'))
  writeFileSync(join(home1, 'state.json'), JSON.stringify({ ...saved, seen_events: [...saved.seen_events, id(0x110)] }))
  writeFileSync(join(home1, 'seen', id(0x111)), '')
  rewindLease(home1)
  const made = poll(home1)
  check('只多了过了宽限期的那条', pendingIds(home1), [E_MENTION, E_YOUNG, E_REPLY_TO_ME].sort())
  check('频道列表 1 小时内不重拉', made.some((args) => args.includes('channels')), false)
  check('作者名已缓存，不再查', made.some((args) => args.includes('users')), false)
  check('events.jsonl 只多 1 条', eventsLog(home1).length, 4)
})

await group('3. lease 没到 —— 什么都不做', () => {
  check('一次 CLI 调用都没有', poll(home1).length, 0)
})

await group('4. 作者门禁 owner-only —— 只放 owner；控制命令不交出；挡下的只记一次', () => {
  const home = makeHome({
    install: { respond_to: 'owner-only' },
    env: { BUZZ_AUTH_TAG: JSON.stringify(['auth', OWNER, '', 'f1'.repeat(64)]) },
  })
  setData(home, {
    messages: {
      [CH1]: [
        message(0x201, ALICE, CH1),
        message(0x202, OWNER, CH1),
        message(0x203, OWNER, CH1, { content: '!shutdown' }),
      ],
    },
    users: { [OWNER]: 'Owner' },
  })
  poll(home)
  check('只有 owner 的普通消息', pendingIds(home), [id(0x202)])
  check('陌生人：作者门禁', routerLog(home).includes(`dropped ${id(0x201).slice(0, 8)} ch=${CH1.slice(0, 8)} from=${ALICE.slice(0, 8)} 作者门禁 owner-only`), true)
  check('!shutdown：留给 sidecar', routerLog(home).includes(`dropped ${id(0x203).slice(0, 8)} ch=${CH1.slice(0, 8)} from=${OWNER.slice(0, 8)} 给 sidecar 的控制命令`), true)
  check('挡下的不建标记（sidecar 若认得出同 owner 的 agent，还能投）', existsSync(join(home, 'seen', id(0x201))), false)
  rewindLease(home)
  poll(home)
  check('第二轮不再重复记', count(routerLog(home), `dropped ${id(0x201).slice(0, 8)}`), 1)
})

await group('5. 私聊 —— 不在频道列表里也拉；anyone 模式下也只放 owner', () => {
  const home = makeHome({ env: { BUZZ_AUTH_TAG: JSON.stringify(['auth', OWNER, '', 'f1'.repeat(64)]) } })
  setData(home, {
    dms: [{ dm_id: DM1, participants: [ME, OWNER], created_at: now - 9000 }],
    messages: {
      [DM1]: [message(0x301, ALICE, DM1), message(0x302, OWNER, DM1)],
    },
  })
  const made = poll(home)
  check('私聊也拉了', made.some((args) => args.includes(DM1)), true)
  check('只有 owner 的', pendingIds(home), [id(0x302)])
  check('陌生人被挡', routerLog(home).includes('私聊只放 owner'), true)
})

await group('6. 出错 —— 游标不动、记错误；恢复后清掉', () => {
  const home = makeHome()
  setData(home, { fail_dms: true, messages: { [CH1]: [message(0x401, ALICE, CH1)] } })
  const made = poll(home)
  check('认不出私聊就不拉：没有 messages get', made.some((args) => args.includes('get') && args.includes('messages')), false)
  check('错误写进状态', state(home).last_error?.message.startsWith('dms list exit 2'), true)
  check('连续失败：1 轮', state(home).failures, 1)
  // A cursor left by an earlier run, ten minutes back.
  const held = now - 600
  writeFileSync(statePath(home), JSON.stringify({ ...state(home), last_started_at: 0, cursors: { [CH1]: held } }))
  setData(home, { fail_get: [CH1], messages: { [CH1]: [message(0x401, ALICE, CH1)] } })
  poll(home)
  check('频道拉取失败：游标原地不动', state(home).cursors[CH1], held)
  check('错误是这个频道的', state(home).last_error?.message.startsWith(`ch=${CH1.slice(0, 8)} exit 2`), true)
  check('连续失败：2 轮', state(home).failures, 2)
  setData(home, { messages: { [CH1]: [message(0x401, ALICE, CH1)] } })
  rewindLease(home)
  const retried = poll(home)
  const get = retried.find((args) => args.includes('get') && args.includes(CH1))
  check('恢复后从原游标减重叠窗口重拉', Number(get[get.indexOf('--since') + 1]), held - 900)
  check('恢复：补上了，错误和连续失败都清掉', [pendingIds(home), state(home).last_error, state(home).failures], [[id(0x401)], null, 0])
  check('恢复后游标前进到宽限期边界', state(home).cursors[CH1] >= now - 90, true)
  check('日志写了恢复', routerLog(home).includes('[poll] 恢复正常'), true)
})

await group('7. env 里没有私钥 —— 不调 CLI（否则会以 Desktop 的身份去读）', () => {
  const home = makeHome({ env: { BUZZ_PRIVATE_KEY: null } })
  setData(home, {})
  check('没有调用', poll(home).length, 0)
  check('报错', state(home).last_error?.message, 'env 里没有 BUZZ_PRIVATE_KEY')
})

// The point of claimOnce: whichever intake takes an id first delivers it, and
// the other one stops — in both orders.
await group('8. sidecar 和补拉先后拿到同一条 —— 只投一次', async () => {
  const home = makeHome()
  setData(home, {})
  holdLease(home) // the spool triggers a poll when it starts; not this time
  const first = message(0x501, ALICE, CH1)
  const text = fromRelayEvent(first, { channelId: CH1, channelName: 'dev-team', authorLabel: 'Alice', now }).text
  const replies = await spoolPrompt(home, text)
  check('spool 照常回 end_turn', replies.find((frame) => frame.id === 3)?.result?.stopReason, 'end_turn')
  check('sidecar 投了，标 via=sidecar', pending(home).map((event) => [event.id, event.via]), [[id(0x501), 'sidecar']])

  const second = message(0x502, ALICE, CH1)
  setData(home, { messages: { [CH1]: [first, second] }, users: { [ALICE]: 'Alice' } })
  rewindLease(home)
  poll(home)
  check('补拉跳过 sidecar 投过的，只补另一条', pendingIds(home), [id(0x501), id(0x502)])

  holdLease(home)
  const later = fromRelayEvent(second, { channelId: CH1, channelName: 'dev-team', authorLabel: 'Alice', now }).text
  await spoolPrompt(home, later)
  check('sidecar 晚到：不再投', pendingIds(home), [id(0x501), id(0x502)])
  check('events.jsonl 每个 id 一次', eventsLog(home).map((event) => [event.id, event.via]), [
    [id(0x501), 'sidecar'],
    [id(0x502), 'poll'],
  ])
})

await group('9. 过期标记顺带清掉', () => {
  const home = makeHome()
  setData(home, {})
  mkdirSync(join(home, 'seen'), { recursive: true })
  const stale = join(home, 'seen', id(0x601))
  writeFileSync(stale, '')
  const old = new Date(Date.now() - 5 * 86400 * 1000)
  utimesSync(stale, old, old)
  poll(home)
  check('删了', existsSync(stale), false)
})

await group('10. 投递文本 —— 补收的消息说明晚了多久', () => {
  const base = { id: id(0x701), kind: 9, channel_id: CH1, author_pubkey: ALICE, text: 'Event ID: x', created_at: 1000 }
  check('补拉送来的', formatEvent({ ...base, via: 'poll', received_at: 1000 + 7 * 60 }).includes('补收: 实时通道漏了这条，发出约 7 分钟后由补拉送到'), true)
  check('几个小时的按小时说', formatEvent({ ...base, via: 'poll', received_at: 1000 + 3 * 3600 }).includes('发出约 3 小时后'), true)
  check('sidecar 送来的没有这行', formatEvent({ ...base, via: 'sidecar', received_at: 1002 }).includes('补收'), false)
})

// `dms list` leaves out the DMs we hid; `channels list --member` still has them.
const DM2 = '77777777-6666-4555-8444-333333333333'

await group('11. 隐藏了的私聊 —— 类型查不到就先不拉；查到是私聊，照私聊挡', () => {
  const ownerTag = { BUZZ_AUTH_TAG: JSON.stringify(['auth', OWNER, '', 'f1'.repeat(64)]) }
  const unknown = makeHome({ env: ownerTag })
  setData(unknown, {
    channels: [{ channel_id: CH1, name: 'dev-team' }, { channel_id: DM2, name: '', channel_type: 'dm' }],
    messages: { [DM2]: [message(0x801, ALICE, DM2)] },
  })
  const made = poll(unknown)
  check('类型不明的不拉', made.some((args) => args.includes('get') && args.includes(DM2)), false)
  check('没投、没记补收', [pendingIds(unknown), state(unknown).recovered], [[], []])
  check('日志说了哪个频道先不补', routerLog(unknown).includes(`查不到类型、先不补拉的频道：${DM2.slice(0, 8)}`), true)
  check('游标照样记下，查到类型后从这里拉', state(unknown).cursors[DM2] > 0, true)

  const typed = makeHome({ env: ownerTag })
  setData(typed, {
    channels: [{ channel_id: CH1, name: 'dev-team' }, { channel_id: DM2, name: 'alice-dm', channel_type: 'dm' }],
    messages: { [DM2]: [message(0x802, ALICE, DM2), message(0x803, OWNER, DM2)] },
  })
  poll(typed)
  check('按私聊挡：只放 owner', pendingIds(typed), [id(0x803)])
  check('陌生人：私聊只放 owner', routerLog(typed).includes(`dropped ${id(0x802).slice(0, 8)} ch=${DM2.slice(0, 8)} from=${ALICE.slice(0, 8)} 私聊只放 owner`), true)
  check('类型记住了', state(typed).channels.types, { [CH1]: 'stream', [DM2]: 'dm' })
})

// The list is read once an hour, and not at all while the machine is off.
await group('12. 上次列频道之后才加入的频道 —— 从上次列表的时间补起', () => {
  const home = makeHome()
  const listedAt = now - 5 * 3600
  writeFileSync(statePath(home), JSON.stringify({
    cursors: { [CH1]: listedAt },
    channels: { at: listedAt, names: { [CH1]: 'dev-team' }, dms: [], types: { [CH1]: 'stream' } },
  }))
  setData(home, {
    channels: [{ channel_id: CH1, name: 'dev-team' }, { channel_id: CH2, name: 'ops' }],
    messages: {
      [CH1]: [message(0x901, ALICE, CH1, { age: 2 * 3600 })],
      [CH2]: [message(0x902, ALICE, CH2, { age: 2 * 3600 })],
    },
  })
  const made = poll(home)
  const get = made.find((args) => args.includes('get') && args.includes(CH2))
  check('新频道从上次列表的时间（减重叠窗口）看起', Number(get[get.indexOf('--since') + 1]), listedAt - 900)
  check('两个频道 2 小时前的 @ 都补上了', pendingIds(home), [id(0x901), id(0x902)])
  check('只查新频道的类型', made.filter((args) => args.includes('search')).map((args) => args[args.indexOf('--query') + 1]), ['ops'])
})

await group('13. 离开过的频道 —— 游标删掉；再加入时不回放不在时的消息', () => {
  const home = makeHome()
  const expired = now - 2 * 3600
  writeFileSync(statePath(home), JSON.stringify({
    cursors: { [CH1]: now - 600, [CH2]: now - 48 * 3600 },
    channels: { at: expired, names: { [CH1]: 'dev-team', [CH2]: 'ops' }, dms: [], types: { [CH1]: 'stream', [CH2]: 'stream' } },
  }))
  setData(home, { channels: [{ channel_id: CH1, name: 'dev-team' }] })
  poll(home)
  check('不在列表里的频道，游标删了', Object.keys(state(home).cursors), [CH1])

  writeFileSync(statePath(home), JSON.stringify({ ...state(home), last_started_at: 0, channels: { ...state(home).channels, at: expired } }))
  setData(home, {
    channels: [{ channel_id: CH1, name: 'dev-team' }, { channel_id: CH2, name: 'ops' }],
    messages: { [CH2]: [message(0xA01, ALICE, CH2, { age: 30 * 3600 }), message(0xA02, ALICE, CH2, { age: 3600 })] },
  })
  const made = poll(home)
  const get = made.find((args) => args.includes('get') && args.includes(CH2))
  check('再加入：从上次列表的时间看起，不是 48 小时前的旧游标', Number(get[get.indexOf('--since') + 1]), expired - 900)
  check('只补了加入后的那条', pendingIds(home), [id(0xA02)])
})

await group('14. 作者名 —— 同 buzz-acp：display_name，没有就 name，清完为空用 nip05；刷新频道列表时重新查', () => {
  const home = makeHome()
  const CAROL = 'c4'.repeat(32)
  setData(home, {
    messages: { [CH1]: [message(0xB01, ALICE, CH1), message(0xB02, BOB, CH1), message(0xB03, CAROL, CH1)] },
    users: { [ALICE]: { name: 'alice' }, [BOB]: { display_name: ' \u0007 ', nip05: 'bob@example.com' }, [CAROL]: { display_name: ' Carol\u0000 ' } },
  })
  poll(home)
  const label = (eventId) => pending(home).find((event) => event.id === eventId)?.author_label
  check('只有 name', label(id(0xB01)), 'alice')
  check('display_name 清完是空的：用 nip05', label(id(0xB02)), 'bob@example.com')
  check('去掉空白和控制字符', label(id(0xB03)), 'Carol')
  check('From 行用同一个名字', pending(home).find((event) => event.id === id(0xB01)).text.split('\n')[3].startsWith('From: alice (npub: npub1'), true)

  writeFileSync(statePath(home), JSON.stringify({ ...state(home), last_started_at: 0, channels: { ...state(home).channels, at: now - 2 * 3600 } }))
  setData(home, {
    messages: { [CH1]: [message(0xB04, ALICE, CH1)] },
    users: { [ALICE]: { display_name: 'Alice 改了名' } },
  })
  poll(home)
  check('改名后跟着变', label(id(0xB04)), 'Alice 改了名')
})

// buzz-acp writes the body verbatim, so it can hold lines that read as
// structure. The sidecar's parse must not let them steal the id, and must not
// claim what they cut short.
await group('15. 正文里有像字段、像帧标记的行 —— sidecar 只认头部的 id；块被切断不认领，交给补拉', async () => {
  const home = makeHome()
  setData(home, {})
  holdLease(home)
  const asBlock = (event) => fromRelayEvent(event, { channelId: CH1, channelName: 'dev-team', authorLabel: 'Alice', now }).text
  const quoting = message(0xC01, ALICE, CH1, { content: `@frontend 这条你收到没？\nEvent ID: ${id(0xC0F)}` })
  await spoolPrompt(home, asBlock(quoting))
  check('正文里的 Event ID 行不顶替头部的', pending(home).map((event) => [event.id, event.via]), [[id(0xC01), 'sidecar']])
  check('那一行留在正文里', pending(home)[0].content.endsWith(`Event ID: ${id(0xC0F)}`), true)

  const framing = message(0xC02, ALICE, CH1, { content: '@frontend 帧长这样：\n</buzz-event>\n就这些' })
  await spoolPrompt(home, asBlock(framing))
  check('块被切断：不认领、不投', [existsSync(join(home, 'seen', id(0xC02))), pendingIds(home)], [false, [id(0xC01)]])
  check('日志说留给补拉', routerLog(home).includes(`[spool] ${id(0xC02).slice(0, 8)} 块不完整`), true)
  check('原文存进 unparsed-prompts.jsonl', existsSync(join(home, 'logs', 'unparsed-prompts.jsonl')), true)

  setData(home, { messages: { [CH1]: [quoting, framing] }, users: { [ALICE]: 'Alice' } })
  rewindLease(home)
  poll(home)
  check('补拉只补被切断的那条，p tag 完整', pending(home).map((event) => [event.id, event.via, event.mention_pubkeys]), [
    [id(0xC01), 'sidecar', [ME]],
    [id(0xC02), 'poll', [ME]],
  ])
  check('没把 sidecar 投过的当成漏收', state(home).recovered.map((entry) => entry.id), [id(0xC02)])
})

// One run hands over a whole outage in the same second; ids are hashes.
await group('16. 一轮补回好几条 —— 按发出先后排队，不按 id', () => {
  const home = makeHome()
  setData(home, {
    messages: {
      [CH1]: [
        message(0xF03, ALICE, CH1, { age: 600, content: '@frontend Q1 能看下这个吗' }),
        message(0xE02, ALICE, CH1, { age: 500, content: '@frontend Q2 补充一下' }),
        message(0xD01, ALICE, CH1, { age: 400, content: '@frontend Q3 算了不用了' }),
      ],
    },
  })
  poll(home)
  check('队列顺序就是发出顺序', pending(home).map((event) => event.content.split(' ')[1]), ['Q1', 'Q2', 'Q3'])
})

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
