#!/usr/bin/env node
// End to end through lib/subscription.mjs, the wiring the provider loads:
// a local fake relay, a stub buzz CLI, and the
// real subscriber, intake child, ingest and receipts in between. A message
// arrives → ingested via=subscribe; a hook records its delivery → 👀 through
// the CLI and typing over the socket; Claude's reply arrives → 👀 comes off.
//
//   node tests/subscription-e2e.mjs

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const HOME = mkdtempSync(join(tmpdir(), 'bw-e2e-'))
process.env.BUZZWAKE_HOME = HOME

const { pubkeyFromPrivateKey, signEvent, signSchnorr } = await import('../lib/nostr-key.mjs')
const { fakeRelay } = await import('./fixtures/fake-relay.mjs')
const { agentIdentity } = await import('../lib/provider.mjs')
const { recordDeliveries } = await import('../lib/receipt-record.mjs')
const { probeInfo, startSubscription } = await import('../lib/subscription.mjs')
const { paths } = await import('../lib/paths.mjs')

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
const until = async (predicate, ms = 8000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(25)
  }
  return predicate()
}
const nowS = () => Math.floor(Date.now() / 1000)
const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])

const OWNER_KEY = '41'.repeat(32)
const AGENT_KEY = '42'.repeat(32)
const RELAY_KEY = '43'.repeat(32)
const OWNER = pubkeyFromPrivateKey(OWNER_KEY)
const AGENT = pubkeyFromPrivateKey(AGENT_KEY)
const RELAY = pubkeyFromPrivateKey(RELAY_KEY)
const CH = '5a5a5a5a-1111-4222-8333-444455556666'
const SESSION = '7e7e7e7e-aaaa-4bbb-8ccc-dddddddddddd'
const authTag = JSON.stringify(['auth', OWNER, '', signSchnorr(createHash('sha256').update(`nostr:agent-auth:${AGENT}:`).digest(), OWNER_KEY)])

const relay = await fakeRelay({ self: RELAY })

// The buzz CLI: lists one channel and no DMs, takes reactions, and records
// every call with whether it got a key or the provider.
const cliLog = join(HOME, 'cli-calls.jsonl')
writeFileSync(
  join(HOME, 'stub-buzz.mjs'),
  `import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2).filter((arg, index, all) => arg !== '--format' && all[index - 1] !== '--format')
appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify({ args, key: Boolean(process.env.BUZZ_PRIVATE_KEY), provider: Boolean(process.env.BUZZ_CREDENTIAL_PROVIDER) }) + '\\n')
if (args[0] === 'channels' && args[1] === 'list') console.log(JSON.stringify([{ channel_id: ${JSON.stringify(CH)}, name: 'general', channel_type: 'stream' }]))
else if (args[0] === 'dms' && args[1] === 'list') console.log('[]')
else if (args[0] === 'reactions') console.log('{}')
else process.exit(1)
`,
)
const stub = join(HOME, 'buzz')
writeFileSync(stub, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(HOME, 'stub-buzz.mjs'))} "$@"\n`, { mode: 0o755 })

writeFileSync(paths.env, `BUZZ_PRIVATE_KEY='${AGENT_KEY}'\nBUZZ_RELAY_URL='${relay.url}'\nBUZZ_AUTH_TAG='${authTag}'\n`, { mode: 0o600 })
writeFileSync(paths.install, JSON.stringify({ intake: 'subscribe', pubkey_hint: AGENT, buzz: stub, root: ROOT, node: process.execPath, respond_to: 'anyone', subscribe: 'mentions' }))
// Routes to a label nobody holds: ingest records, and no session gets touched.
writeFileSync(join(HOME, 'routes.json'), JSON.stringify({ version: 1, default: 'label:nobody', notify_desktop: false, reactions: { enabled: false }, rules: [] }))

const identity = agentIdentity()
check('身份从 env 读出来', [identity.agent, identity.owner], [AGENT, OWNER])
const assertions = { required: async () => false, current: () => null, assertionFor: async () => null, invalidate: () => {}, refreshInfo: async () => false }
const running = startSubscription({ mode: 'subscribe', assertions, identity: () => identity, provider: { url: 'http://127.0.0.1:9/v1', token: 't'.repeat(43) } })

console.log('1. 连上、列频道、订阅')
{
  const live = await until(() => running.subscriber.status().state === 'live' && running.subscriber.status().live_channels === 1)
  check('状态 live，1/1 个频道', live, true)
  const listCall = lines(cliLog).find((call) => call.args[0] === 'channels')
  check('列频道走 CLI：经 provider，不带私钥', [listCall?.provider, listCall?.key], [true, false])
}

console.log('2. 有人 @ 我：经 intake 子进程入库')
const message = signEvent({ kind: 9, content: 'hi', tags: [['h', CH], ['p', AGENT]], created_at: nowS() }, OWNER_KEY)
{
  relay.publish(message)
  const eventsLog = join(paths.logsDir, 'events.jsonl')
  const ingested = await until(() => lines(eventsLog).some((event) => event.id === message.id))
  const record = lines(eventsLog).find((event) => event.id === message.id)
  check('events.jsonl 记下这条，via=subscribe', [ingested, record?.via], [true, 'subscribe'])
  check('作者、频道都对', [record?.author_pubkey, record?.channel_id], [OWNER, CH])
}

console.log('3. hook 报告投递给了会话：👀 和正在输入')
{
  mkdirSync(paths.sessionDir(SESSION), { recursive: true })
  writeFileSync(paths.sessionMeta(SESSION), JSON.stringify({ session_id: SESSION, claude_pid: process.pid, last_seen: nowS(), cwd: HOME }))
  const written = recordDeliveries(SESSION, [{ id: message.id, channel_id: CH, kind: 9, thread_root: null, author_pubkey: OWNER, created_at: message.created_at }], 'watcher')
  check('hook 留下一条投递记录', written, 1)
  const added = await until(() => lines(cliLog).some((call) => call.args.join(' ') === `reactions add --event ${message.id} --emoji 👀`))
  check('👀 经 CLI 点上', added, true)
  const typed = await until(() => relay.live().some((conn) => conn.published.some((event) => event.kind === 20002 && event.pubkey === AGENT)))
  const typing = relay.live().flatMap((conn) => conn.published).find((event) => event.kind === 20002)
  check('正在输入：走订阅的连接，agent 签名，带频道', [typed, typing?.tags], [true, [['h', CH]]])
}

console.log('4. Claude 回了这条：👀 撤下、不再输入')
{
  const reply = signEvent({ kind: 9, content: `@owner 回 ${message.id.slice(0, 8)}：收到`, tags: [['h', CH], ['p', OWNER]], created_at: nowS() }, AGENT_KEY)
  relay.publish(reply)
  const removed = await until(() => lines(cliLog).some((call) => call.args.join(' ') === `reactions remove --event ${message.id} --emoji 👀`))
  check('👀 经 CLI 撤下', removed, true)
  await sleep(3500)
  const before = relay.live().flatMap((conn) => conn.published).filter((event) => event.kind === 20002).length
  await sleep(3500)
  const after = relay.live().flatMap((conn) => conn.published).filter((event) => event.kind === 20002).length
  check('之后不再发正在输入', after, before)
}

console.log('5. 握手连续失败时探 NIP-11：分清读到了、HTTP 回了别的、根本连不上')
{
  const httpUrl = relay.httpUrl
  const fine = await probeInfo(httpUrl)
  check('读到 NIP-11：带出文档', [fine.status, fine.info?.self, fine.info?.requires_nip_fi], [200, RELAY, false])
  relay.state.info = { status: 403, body: '<html><title>Attention Required! | Cloudflare</title></html>' }
  const blocked = await probeInfo(httpUrl)
  check('HTTP 回 403 网页：有状态码、没有文档', [blocked.status, blocked.info, blocked.line.startsWith('HTTP 403 server=')], [403, null, true])
  relay.state.info = { status: 200, body: 'not json' }
  const garbled = await probeInfo(httpUrl)
  check('200 但不是 JSON：没有文档', [garbled.status, garbled.info], [200, null])
  relay.state.info = { status: 503, body: 'authorization unavailable' }
  const unavailable = await probeInfo(httpUrl)
  check('503 authorization unavailable：单独标出', [unavailable.status, unavailable.unavailable, unavailable.line.includes('（NIP-FI 暂不可用）')], [503, true, true])
  relay.state.info = null
  // A port that was just free: a real refusal, not fetch's bad-port list.
  const spare = createServer()
  await new Promise((resolve) => spare.listen(0, '127.0.0.1', resolve))
  const { port } = spare.address()
  await new Promise((resolve) => spare.close(resolve))
  const offline = await probeInfo(`http://127.0.0.1:${port}`)
  check('连不上：status 为 null，带上底层原因', [offline.status, offline.info, offline.line], [null, null, '请求失败：fetch failed（ECONNREFUSED）'])
}

running.stop()
await relay.close()
const log = existsSync(paths.subscriberLog) ? readFileSync(paths.subscriberLog, 'utf8') : ''
check('subscriber.log 里没有出错', /出错|TypeError|ReferenceError/.test(log) ? log.split('\n').filter((line) => /出错|Error/.test(line)).slice(0, 3) : [], [])
rmSync(HOME, { recursive: true, force: true })
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
