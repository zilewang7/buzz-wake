#!/usr/bin/env node
// Tests for lib/sidecar-log.mjs — where the relay connection stands, read off
// buzz-acp's log.
//
//   node tests/sidecar-log.mjs
//
// Lines are copied from this machine's sidecar.log (buzz-acp 0.5.30), colour
// codes included, because that is what the file holds.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { linkState, readLogTail } from '../lib/sidecar-log.mjs'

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
    console.log(`  ✗ 用例抛错：${error?.message || error}`)
  }
}

// tracing's compact format with ANSI colour, as buzz-acp writes it.
const line = (stamp, level, target, message) =>
  `\x1b[2m${stamp}\x1b[0m \x1b[32m ${level}\x1b[0m \x1b[2m${target}\x1b[0m\x1b[2m:\x1b[0m ${message}`
const at = (stamp) => Math.floor(Date.parse(stamp) / 1000)

const STARTED = line('2026-11-16T02:59:28.100000Z', 'INFO', 'buzz_acp', 'buzz-acp starting: subscribe=Mentions dedup=Queue ignore_self=true respond_to=anyone')
const CONNECTED = line('2026-11-16T02:59:30.500000Z', 'INFO', 'buzz_acp', 'connected to relay at wss://relay.example')
const SUBSCRIBED = line('2026-11-16T02:59:31.000000Z', 'INFO', 'buzz_acp', 'discovered 4 channel(s)')

// The false alarm this module replaces: a routine reconnect after the startup
// "connected" line read as three errors.
const ROUTINE_RECONNECT = [
  line('2026-11-17T02:07:39.527895Z', ' WARN', 'buzz_acp::relay', 'no pong received within 10s — connection dead, reconnecting'),
  line('2026-11-17T02:07:39.532062Z', ' WARN', 'buzz_acp', 'relay event stream ended — requesting reconnect'),
  line('2026-11-17T02:07:39.532335Z', ' WARN', 'buzz_acp::relay', 'relay connection lost — reconnecting…'),
  line('2026-11-17T02:07:39.532466Z', 'INFO', 'buzz_acp::relay', 'autonomous reconnect attempt 1/5 to wss://relay.example…'),
  line('2026-11-17T02:07:41.111065Z', 'INFO', 'buzz_acp::relay', 'autonomous reconnect succeeded (attempt 1)'),
  line('2026-11-17T02:07:41.111219Z', 'INFO', 'buzz_acp::relay', 'resubscribing to 4 channel(s) after reconnect'),
]

const LOST = [
  line('2026-11-17T01:59:38.000000Z', ' WARN', 'buzz_acp::relay', 'no pong received within 10s — connection dead, reconnecting'),
  line('2026-11-17T01:59:38.100000Z', 'INFO', 'buzz_acp::relay', 'autonomous reconnect attempt 1/5 to wss://relay.example…'),
  line('2026-11-17T02:00:08.000000Z', ' WARN', 'buzz_acp::relay', 'autonomous reconnect attempt 1 failed: Connection closed'),
  line('2026-11-17T02:02:54.257028Z', 'INFO', 'buzz_acp::relay', 'attempting relay reconnect to wss://relay.example…'),
  line('2026-11-17T02:03:24.260448Z', ' WARN', 'buzz_acp::relay', 'relay reconnect failed: WebSocket error: HTTP error: 403 Forbidden'),
  line('2026-11-17T02:03:24.260759Z', ' WARN', 'buzz_acp::relay', 'retrying reconnect in 1.9s'),
]

group('1. 启动后连上，之后安静 —— up', () => {
  const state = linkState([STARTED, CONNECTED, SUBSCRIBED, ''])
  check('state / at', [state.state, state.at], ['up', at('2026-11-16T02:59:30.500000Z')])
  check('颜色码已去掉', state.line.startsWith('2026-11-16T02:59:30.500000Z'), true)
})

group('2. 例行重连之后 —— up（原来的 doctor 在这里报 3 条错误）', () => {
  check('state', linkState([STARTED, CONNECTED, ...ROUTINE_RECONNECT]).state, 'up')
})

group('3. 断线还在重连 —— down，since 是断线那一刻', () => {
  const state = linkState([STARTED, CONNECTED, ...LOST])
  check('state', state.state, 'down')
  check('since 是第一条断线行，不是最后一次重试', state.since, at('2026-11-17T01:59:38.000000Z'))
  check('at 是最后一条', state.at, at('2026-11-17T02:03:24.260759Z'))
})

group('4. 重连成功后又被作废 —— down', () => {
  const voided = [
    line('2026-11-17T03:00:00.000000Z', 'INFO', 'buzz_acp::relay', 'autonomous reconnect succeeded (attempt 2)'),
    line('2026-11-17T03:00:00.100000Z', ' WARN', 'buzz_acp::relay', 'handshake buffer drop signal after autonomous reconnect (attempt 2)'),
  ]
  const state = linkState([STARTED, CONNECTED, ...LOST, ...voided])
  check('state', state.state, 'down')
  check('since 从作废那行算（之前那次成功打断了旧的断线段）', state.since, at('2026-11-17T03:00:00.100000Z'))
  const resubscribeFailed = line('2026-11-17T03:00:01.000000Z', ' WARN', 'buzz_acp::relay', 'resubscribe failed after reconnect — will retry with backoff')
  check('resubscribe 失败也算断', linkState([CONNECTED, voided[0], resubscribeFailed]).state, 'down')
})

group('5. 启动失败退出 —— exited（Error: 行没有时间戳）', () => {
  const fatal = [
    STARTED,
    line('2026-11-16T03:00:00.000000Z', ' WARN', 'buzz_acp', 'initial relay connect failed with terminal error: WebSocket error: HTTP error: 403 Forbidden'),
    'Error: relay connect error: WebSocket error: HTTP error: 403 Forbidden',
  ]
  const state = linkState(fatal)
  check('state / at', [state.state, state.at], ['exited', null])
  check('line', state.line, 'Error: relay connect error: WebSocket error: HTTP error: 403 Forbidden')
  check('收到 SIGTERM 正常退出', linkState([CONNECTED, line('2026-11-17T04:00:00.000000Z', 'INFO', 'buzz_acp', 'shutting down')]).state, 'exited')
})

group('6. 刚启动还没连上 —— starting；新进程盖过上一个进程的结局', () => {
  const previous = ['Error: relay connect error: Connection closed']
  const state = linkState([...previous, STARTED])
  check('state / at', [state.state, state.at], ['starting', at('2026-11-16T02:59:28.100000Z')])
  check('首次连接在重试 —— down', linkState([STARTED, line('2026-11-16T03:00:01.000000Z', ' WARN', 'buzz_acp', 'initial relay connect attempt 1 failed: IO error')]).state, 'down')
})

group('7. 没有任何状态行 —— unknown', () => {
  check('空', linkState([]).state, 'unknown')
  check('只有无关的行', linkState([SUBSCRIBED, 'random noise']).state, 'unknown')
})

group('8. readLogTail —— 只读末尾，丢掉被切断的第一行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'buzzwake-sidecar-log-'))
  try {
    const file = join(dir, 'sidecar.log')
    writeFileSync(file, 'first line is long\nsecond\nthird\n')
    check('整份读得下时原样', readLogTail(file, 1024), ['first line is long', 'second', 'third', ''])
    check('只读最后 12 字节：半行丢掉', readLogTail(file, 12), ['third', ''])
    check('文件不在', readLogTail(join(dir, 'missing.log')), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// sidecar.log 2026-10-21 02:01–02:06: DNS gone, each process gave up after its
// retries, launchd started the next a tenth of a second later. Counting from the
// latest start, the outage never got past half a minute and never alerted.
group('9. 崩溃循环 —— 断线从第一次失败算起，跨过 launchd 的重启', () => {
  const retry = (stamp, attempt) => line(stamp, ' WARN', 'buzz_acp::relay', `initial relay connect attempt ${attempt} failed: WebSocket error: IO error: failed to lookup address information: nodename nor servname provided, or not known`)
  const start = (stamp) => line(stamp, 'INFO', 'buzz_acp', 'buzz-acp starting: relay=wss://relay.example pubkey=a1a1a1a1')
  const gaveUp = 'Error: relay connect error: WebSocket error: IO error: failed to lookup address information: nodename nor servname provided, or not known'
  const loop = [
    CONNECTED,
    line('2026-10-21T02:00:50.000000Z', ' WARN', 'buzz_acp::relay', 'relay connection lost — reconnecting…'),
    line('2026-10-21T02:00:55.000000Z', 'INFO', 'buzz_acp', 'shutting down'),
    start('2026-10-21T02:01:23.879254Z'),
    retry('2026-10-21T02:01:53.916347Z', 0),
    retry('2026-10-21T02:02:20.085760Z', 5),
    gaveUp,
    start('2026-10-21T02:02:20.197864Z'),
    retry('2026-10-21T02:02:46.396713Z', 5),
    gaveUp,
    start('2026-10-21T02:02:46.511430Z'),
    retry('2026-10-21T02:03:13.199809Z', 5),
    gaveUp,
    start('2026-10-21T02:03:13.312512Z'),
  ]
  const starting = linkState(loop)
  check('刚重启的进程：starting，但从第一次断线算', [starting.state, starting.since, starting.starts], ['starting', at('2026-10-21T02:00:50.000000Z'), 4])
  const retrying = linkState([...loop, retry('2026-10-21T02:03:14.186766Z', 1)])
  check('重试中：down，同样从第一次断线算', [retrying.state, retrying.since, retrying.starts], ['down', at('2026-10-21T02:00:50.000000Z'), 4])
  check('at 仍是最后一行', retrying.at, at('2026-10-21T02:03:14.186766Z'))
})

group('10. 停了很久再启动 —— 从这次启动算，不把停着的时间算成断线', () => {
  const stopped = [CONNECTED, line('2026-11-10T08:00:00.000000Z', 'INFO', 'buzz_acp', 'shutting down')]
  const fresh = linkState([...stopped, STARTED])
  check('starting，since 是这次启动', [fresh.state, fresh.since, fresh.starts], ['starting', at('2026-11-16T02:59:28.100000Z'), 1])
  const restarted = [CONNECTED, line('2026-11-16T02:59:27.000000Z', 'INFO', 'buzz_acp', 'shutting down'), STARTED]
  check('正常重启：从关掉那一刻算（1 秒前）', linkState(restarted).since, at('2026-11-16T02:59:27.000000Z'))
  check('连上了就是 up，不带 since', [linkState([...restarted, CONNECTED.replace('02:59:30', '02:59:31')]).state, linkState([...restarted, CONNECTED.replace('02:59:30', '02:59:31')]).since], ['up', null])
})

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
