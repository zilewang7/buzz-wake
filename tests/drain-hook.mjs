#!/usr/bin/env node
// Regression tests for hooks/buzz-drain.sh — the PostToolUse courier.
//
//   node tests/drain-hook.mjs
//
// The hook runs inside subagents too, with the MAIN session's session_id, so
// without a guard it hands the message to a context that is thrown away. These
// cases drive the real script with real hook payloads against a throwaway
// BUZZWAKE_HOME, and assert on what survives in pending/.
//
// Payload shapes are copied from a live capture on Claude Code 2.1.258: the
// subagent one differs only by agent_id / agent_type sitting in the header.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parsePromptEvents } from '../lib/parse-event.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const HOOK = join(ROOT, 'hooks', 'buzz-drain.sh')
const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

// Same anchor as the other two suites: derived from a real frame, not invented.
const real = JSON.parse(readFileSync(join(HERE, 'fixtures', 'quoted-frame.json'), 'utf8'))
const CHANNEL = 'dev-team (#11111111-2222-4333-8444-555555555555)'
const [EVENT] = parsePromptEvents({
  prompt: [
    '<context>',
    'Scope: channel',
    `Channel: ${CHANNEL}`,
    '</context>',
    '',
    '<buzz-event type="@mention">',
    `Event ID: ${real.id}`,
    `Channel: ${CHANNEL}`,
    `Kind: ${real.kind}`,
    `From: frontend (npub: npub1x, hex: ${real.pubkey})`,
    'Time: 2026-09-07T06:59:08+00:00',
    `Content: ${real.content}`,
    `Tags: ${JSON.stringify(real.tags)}`,
    '</buzz-event>',
  ].join('\n'),
})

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
  body()
}

// The header fields are emitted before tool_name in the real payload; the guard
// must not depend on that, so keep the order here and vary only the extras.
const payload = ({ agent, toolCommand }) =>
  JSON.stringify({
    session_id: SESSION,
    transcript_path: `/Users/x/.claude/projects/p/${SESSION}.jsonl`,
    cwd: ROOT,
    prompt_id: '00000000-0000-4000-8000-000000000000',
    permission_mode: 'bypassPermissions',
    ...(agent ? { agent_id: 'a0000000000000001', agent_type: 'general-purpose' } : {}),
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: toolCommand || 'echo hi' },
    tool_response: { stdout: 'hi', stderr: '', interrupted: false },
  })

// A reaction on one of our messages, as lib/acks.mjs files it under acks/.
const ACK = {
  type: 'ack',
  id: 'e1'.repeat(32),
  emoji: '👌',
  created_at: 1788764400,
  channel_id: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c',
  channel_label: 'dev-team',
  author_pubkey: 'a1'.repeat(32),
  author_label: 'Alice',
  target_id: real.id,
  target_excerpt: '方案已改为全量导出',
}

// Each case gets its own state dir so nothing leaks between them.
const runHook = ({ agent = false, toolCommand = null, queued = 1, acks = 0 } = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'buzzwake-drain-test-'))
  const pending = join(home, 'sessions', SESSION, 'pending')
  mkdirSync(pending, { recursive: true })
  for (let i = 0; i < queued; i += 1) {
    writeFileSync(join(pending, `00178876434${i}-${real.id}.json`), JSON.stringify(EVENT))
  }
  const ackDir = join(home, 'sessions', SESSION, 'acks')
  mkdirSync(ackDir, { recursive: true })
  for (let i = 0; i < acks; i += 1) {
    writeFileSync(join(ackDir, `00178876440${i}-${ACK.id}.json`), JSON.stringify(ACK))
  }
  let stdout = ''
  let status = 0
  try {
    stdout = execFileSync('/bin/bash', [HOOK], {
      input: payload({ agent, toolCommand }),
      env: { ...process.env, BUZZWAKE_HOME: home },
      encoding: 'utf8',
    })
  } catch (error) {
    status = error.status
    stdout = error.stdout || ''
  }
  const left = readdirSync(pending)
  const acksLeft = readdirSync(ackDir).length
  const consumed = (() => {
    try {
      return readdirSync(join(home, 'sessions', SESSION, 'consumed'))
    } catch {
      return []
    }
  })()
  rmSync(home, { recursive: true, force: true })
  const context = (() => {
    try {
      return JSON.parse(stdout).hookSpecificOutput.additionalContext
    } catch {
      return ''
    }
  })()
  return { stdout, status, left: left.length, acksLeft, consumed: consumed.length, context }
}

group('1. 主线程调用 —— 照常投递', () => {
  const run = runHook()
  check('退出码 0', run.status, 0)
  check('交出了 additionalContext', run.stdout.includes('"additionalContext"'), true)
  check('正文在里面', run.stdout.includes(real.id.slice(0, 8)), true)
  check('pending 清空', run.left, 0)
  check('进了 consumed', run.consumed, 1)
})

// The bug this file exists for: without the guard the subagent eats the message
// and the main thread finds pending empty. Losing it is silent — the router log
// says "delivered".
group('2. 子 agent 调用 —— 留在队列里，不投给它', () => {
  const run = runHook({ agent: true })
  check('退出码 0', run.status, 0)
  check('没有输出', run.stdout, '')
  check('pending 原封不动', run.left, 1)
  check('没进 consumed', run.consumed, 0)
})

// JSON escapes every quote inside a string value, so a body that spells the
// field out cannot look like the field. This is what lets the guard match the
// raw payload instead of parsing it — the same hazard that ate a real message on the
// parser side, closed here by the encoding rather than by a line rule.
group('3. 正文里写出 "agent_id" —— 不误判', () => {
  const run = runHook({ toolCommand: 'echo \'{"agent_id":"fake"}\' && grep "agent_id" x.log' })
  check('退出码 0', run.status, 0)
  check('照常投递', run.stdout.includes('"additionalContext"'), true)
  check('pending 清空', run.left, 0)
})

group('4. 队列为空 —— 连 node 都不起', () => {
  const run = runHook({ queued: 0 })
  check('退出码 0', run.status, 0)
  check('没有输出', run.stdout, '')
})

// A reaction never wakes anyone, so a tool call is where most of them land. On
// their own they must not carry the reply convention — it invites a reply.
group('5. 只有表情回应 —— 照样交出，但不带回复约定', () => {
  const run = runHook({ queued: 0, acks: 1 })
  check('退出码 0', run.status, 0)
  check('有表情回应的段头', run.context.includes('Buzz 表情回应'), true)
  check('一行写清谁对哪条点了什么', run.context.includes(`Alice 对你的 ${real.id.slice(0, 8)}「方案已改为全量导出」点了 👌`), true)
  check('不带回复约定', run.context.includes('回复约定'), false)
  check('不带对话规则提示', run.context.includes('对话规则'), false)
  check('不带「N 条新消息」段头', run.context.includes('条新消息'), false)
  check('acks 清空', run.acksLeft, 0)
  check('进了 consumed', run.consumed, 1)
})

// truncate() cuts from the end, so the low-value part goes last. The anchor is
// the message body's own last line (its raw Tags), not the header above it.
group('6. 消息和表情回应一起 —— 消息在前，回应在后', () => {
  const run = runHook({ queued: 1, acks: 1 })
  const message = run.context.lastIndexOf('Tags:')
  const ack = run.context.indexOf('Buzz 表情回应')
  check('两段都在', message >= 0 && ack >= 0, true)
  check('回应排在消息后面', ack > message, true)
  check('pending 和 acks 都清空', [run.left, run.acksLeft], [0, 0])
  check('两条都进了 consumed', run.consumed, 2)
})

group('7. 子 agent 调用 —— 表情回应也留给主线程', () => {
  const run = runHook({ agent: true, queued: 0, acks: 1 })
  check('没有输出', run.stdout, '')
  check('acks 原封不动', run.acksLeft, 1)
})

group('8. 一次积了很多 —— 最多列 10 行，其余一句带过，全部消费', () => {
  const run = runHook({ queued: 0, acks: 12 })
  check('列出 10 行', run.context.split('点了 👌').length - 1, 10)
  check('另有 2 条', run.context.includes('另有 2 条'), true)
  check('12 条都进了 consumed', [run.acksLeft, run.consumed], [0, 12])
})

// A batch the poll hands over after an outage can be far larger than one hook
// output. Moving it all and letting truncate() cut the text lost the tail: the
// files sat in consumed/, the reader never saw them.
group('9. 一批太大 —— 放得下的先交，其余留着下一轮', () => {
  const home = mkdtempSync(join(tmpdir(), 'buzzwake-drain-test-'))
  try {
    const pending = join(home, 'sessions', SESSION, 'pending')
    mkdirSync(pending, { recursive: true })
    // Just under formatEvent's own 4000-char cap per message, so any truncation
    // marker below could only come from the drain — and measured at ~4300 per
    // block against a ~8000 budget, so exactly one fits per drain.
    const big = (n) => ({ ...EVENT, id: `${n}${real.id.slice(1)}`, text: `Event ID: ${n}${real.id.slice(1)}\n${'长'.repeat(3900)}` })
    for (const n of [1, 2, 3]) writeFileSync(join(pending, `00178876434${n}-${n}${real.id.slice(1)}.json`), JSON.stringify(big(n)))
    const drainOnce = () => {
      const stdout = execFileSync('/bin/bash', [HOOK], { input: payload({}), env: { ...process.env, BUZZWAKE_HOME: home }, encoding: 'utf8' })
      return stdout ? JSON.parse(stdout).hookSpecificOutput.additionalContext : ''
    }
    const first = drainOnce()
    check('第一轮没被截断', first.includes('…[截断'), false)
    check('第一轮说清后面还有', first.includes('（另有 2 条排在后面，下一轮送到）'), true)
    check('第一轮只交最早的一条', [first.includes('事件: 1'), first.includes('事件: 2')], [true, false])
    check('其余两条还在 pending', readdirSync(pending).length, 2)
    const second = drainOnce()
    check('第二轮接着交下一条', [second.includes('事件: 2'), second.includes('另有 1 条')], [true, true])
    const third = drainOnce()
    check('第三轮交完，不再说「另有」', [third.includes('事件: 3'), third.includes('另有')], [true, false])
    check('pending 清空', readdirSync(pending).length, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// No sidecar is installed for a throwaway home, which is exactly the state the
// alert is for. Reactions alone never carry it: they invite nothing.
group('10. 实时通道没装 —— 消息段头带一行告警，单独的表情回应不带', () => {
  const messages = runHook()
  check('有告警', messages.context.includes('[buzz-wake 告警] 实时通道（sidecar）没装'), true)
  check('告警在回复约定之前（截断砍不到）', messages.context.indexOf('[buzz-wake 告警]') < messages.context.indexOf('回复约定'), true)
  check('只有表情回应时不带', runHook({ queued: 0, acks: 1 }).context.includes('告警'), false)
})

// Acks went whole into consumed/ even when the messages had used up the space,
// and truncate() then cut them off: consumed, never read.
group('11. 消息占满了 —— 表情回应不跟着截断，留到下一轮', () => {
  const home = mkdtempSync(join(tmpdir(), 'buzzwake-drain-test-'))
  try {
    const pending = join(home, 'sessions', SESSION, 'pending')
    const ackDir = join(home, 'sessions', SESSION, 'acks')
    mkdirSync(pending, { recursive: true })
    mkdirSync(ackDir, { recursive: true })
    // Measured: two ~3960-char blocks fit under the budget, and leave less
    // room than three acks need.
    const big = (n) => ({ ...EVENT, id: `${n}${real.id.slice(1)}`, text: `Event ID: ${n}${real.id.slice(1)}\n${'长'.repeat(3500)}` })
    for (const n of [1, 2]) writeFileSync(join(pending, `00178876434${n}-${n}${real.id.slice(1)}.json`), JSON.stringify(big(n)))
    for (const n of [1, 2, 3]) writeFileSync(join(ackDir, `00178876440${n}-${ACK.id}.json`), JSON.stringify(ACK))
    const drainOnce = () => {
      const stdout = execFileSync('/bin/bash', [HOOK], { input: payload({}), env: { ...process.env, BUZZWAKE_HOME: home }, encoding: 'utf8' })
      return stdout ? JSON.parse(stdout).hookSpecificOutput.additionalContext : ''
    }
    const first = drainOnce()
    check('两条消息都交了', [first.includes('事件: 1'), first.includes('事件: 2'), first.includes('另有')], [true, true, false])
    check('没截断', first.includes('…[截断'), false)
    check('表情回应这轮不交，还在 acks/', [first.includes('Buzz 表情回应'), readdirSync(ackDir).length], [false, 3])
    const second = drainOnce()
    check('下一轮交出 3 条回应', [second.split('点了 👌').length - 1, readdirSync(ackDir).length], [3, 0])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
