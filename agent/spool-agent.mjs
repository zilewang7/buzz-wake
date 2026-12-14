#!/usr/bin/env node
// Fake ACP agent for buzz-acp.
//
// It never thinks and never replies to Buzz. Every session/prompt is spooled
// to disk and immediately answered with end_turn, which turns buzz-acp into a
// clean "relay WebSocket -> local file" push pipe.
//
// Protocol: newline-delimited JSON-RPC 2.0 over stdio.

import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { paths } from '../lib/paths.mjs'
import { appendJsonl, logLine, nowSeconds } from '../lib/util.mjs'
import { parsePromptEvents } from '../lib/parse-event.mjs'
import { ingest } from '../lib/ingest.mjs'
import { maybeTriggerMentionPoll } from '../lib/mention-poll.mjs'

const CAPTURE_RAW = process.env.BUZZWAKE_CAPTURE_RAW === '1'
const POLL_CHECK_MS = 30_000

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`)

const reply = (id, result) => send({ jsonrpc: '2.0', id, result })

const log = (message) => logLine(paths.routerLog, `[spool] ${message}`)

const INITIALIZE_RESULT = {
  protocolVersion: 2,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: false, audio: false, embeddedContext: true },
  },
  authMethods: [],
}

const unparsedLog = join(paths.logsDir, 'unparsed-prompts.jsonl')

const handlePrompt = (params) => {
  const parsed = parsePromptEvents(params)
  const complete = parsed.filter((event) => !event.incomplete)
  // A buzz-acp upgrade can change the prompt layout (0.5.22 did). Keep the raw
  // params so the new shape can be read off disk instead of guessed.
  if (complete.length < parsed.length || parsed.length === 0) appendJsonl(unparsedLog, { at: nowSeconds(), params })
  if (parsed.length === 0) {
    log(`prompt contained no parseable Buzz event; raw params appended to ${unparsedLog}`)
    return
  }
  // Claiming one would keep the poll from ever delivering it (lib/parse-event.mjs).
  for (const event of parsed)
    if (event.incomplete) log(`${event.id.slice(0, 8)} 块不完整（缺 Tags 行，正文里多半有帧标记行），不认领，留给补拉；原文在 ${unparsedLog}`)
  if (complete.length === 0) return

  // The sidecar hands over the whole channel, so "is this for me" is decided in
  // ingest (lib/gate.mjs) instead of by the relay's #p filter. buzz-acp has
  // already dropped our own events and the authors its --respond-to refuses.
  ingest(complete, { via: 'sidecar' })
}

const handleRequest = (message) => {
  const { id, method, params } = message

  switch (method) {
    case 'initialize':
      return reply(id, INITIALIZE_RESULT)

    case 'session/new':
      return reply(id, { sessionId: `spool-${randomUUID()}` })

    case 'session/load':
      return reply(id, {})

    case 'session/prompt':
      handlePrompt(params || {})
      return reply(id, { stopReason: 'end_turn' })

    default:
      // Be permissive: unknown requests (set_config_option, steering, ...)
      // get an empty success so buzz-acp never tears the session down.
      return reply(id, {})
  }
}

const main = () => {
  logLine(paths.routerLog, `[spool] started pid=${process.pid}`)
  // The one process that runs whether or not any session is open, so the one
  // that keeps the reconciliation poll going while nobody is at the terminal.
  // The poll is spawned detached with stdio ignored: our stdout is JSON-RPC.
  // Checked well inside the lease: the lease is stamped by the poll a moment
  // after the trigger, so a timer of exactly one lease finds it a second short
  // and waits a whole second lease. A check is one small file read.
  maybeTriggerMentionPoll()
  setInterval(maybeTriggerMentionPoll, POLL_CHECK_MS).unref()
  const rl = createInterface({ input: process.stdin })

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return

    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      log(`unparseable line: ${trimmed.slice(0, 200)}`)
      return
    }

    if (CAPTURE_RAW) appendJsonl(paths.rawLog, { at: nowSeconds(), frame: message })

    // Notifications carry no id and must not be answered.
    if (message.id === undefined || message.id === null) return

    try {
      handleRequest(message)
    } catch (error) {
      log(`handler failed for ${message.method}: ${error?.stack || error}`)
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error) } })
    }
  })

  rl.on('close', () => {
    logLine(paths.routerLog, '[spool] stdin closed, exiting')
    process.exit(0)
  })
}

main()
