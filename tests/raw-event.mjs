#!/usr/bin/env node
// Tests for lib/raw-event.mjs and lib/author-gate.mjs — turning an event read
// off the relay into the shape the sidecar hands over, and the checks buzz-acp
// applies before it ever hands one over.
//
//   node tests/raw-event.mjs
//
// The decisive check is the round trip: a block written here, framed the way
// buzz-acp frames it and fed through parse-event, must come back as the same
// event — the gate, the router and formatEvent cannot tell the intakes apart.

import { parsePromptEvents } from '../lib/parse-event.mjs'
import { fromRelayEvent, rfc3339 } from '../lib/raw-event.mjs'
import { authorVerdict, ownerFromAuthTag, peerKeys, respondMode } from '../lib/author-gate.mjs'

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

const CHANNEL = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a'
// The author is NIP-19's own example pubkey, so its npub is checked against
// the spec rather than against our own encoder.
const BACKEND = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e'
const BACKEND_NPUB = 'npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg'
const ME = 'a1'.repeat(32)
const OWNER = 'b2'.repeat(32)
const ROOT = 'aa'.repeat(32)
const PARENT = 'bb'.repeat(32)
const NOW = 1794881114

const relayEvent = (overrides = {}) => ({
  content: '@frontend 回 abcdef12：看一下\n第二行  \n',
  created_at: 1794880766,
  id: 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3',
  kind: 9,
  pubkey: BACKEND,
  sig: 'f0'.repeat(64),
  tags: [['h', CHANNEL], ['p', ME], ['auth', OWNER, '', 'f1'.repeat(64)]],
  ...overrides,
})

const convert = (raw, extra = {}) =>
  fromRelayEvent(raw, { channelId: CHANNEL, channelName: 'dev-team', authorLabel: 'backend', labels: { [ME]: 'frontend' }, now: NOW, ...extra })

group('1. 顶层 @ —— 字段', () => {
  const event = convert(relayEvent())
  check('id / kind / 频道 / 作者', [event.id, event.kind, event.channel_id, event.channel_label, event.author_pubkey, event.author_label], [
    'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3',
    9,
    CHANNEL,
    'dev-team',
    BACKEND,
    'backend',
  ])
  check('时间按 chrono 的 rfc3339：+00:00，没有毫秒', [event.time, event.created_at], ['2026-11-17T01:59:26+00:00', 1794880766])
  check('content 去掉尾部空白（和 parse-event 一致）', event.content, '@frontend 回 abcdef12：看一下\n第二行')
  check('mention_pubkeys / parent_id', [event.mention_pubkeys, event.parent_id], [[ME], null])
  check('received_at 是认领时刻', event.received_at, NOW)
})

group('2. 顶层 @ —— 文本块逐行', () => {
  const lines = convert(relayEvent()).text.split('\n')
  check('前 5 行', lines.slice(0, 5), [
    'Event ID: c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3',
    `Channel: dev-team (#${CHANNEL})`,
    'Kind: 9',
    `From: backend (npub: ${BACKEND_NPUB}, hex: ${BACKEND})`,
    'Time: 2026-11-17T01:59:26+00:00',
  ])
  check('Content 原样（尾部空白和换行都留着）', lines.slice(5, 8), ['Content: @frontend 回 abcdef12：看一下', '第二行  ', ''])
  check('Tags 是紧凑 JSON', lines[8], `Tags: ${JSON.stringify(relayEvent().tags)}`)
  check('Parsed 只有 mentions，带上已知的名字', lines[9], `Parsed: mentions=[frontend (${ME})]`)
  check('没有多余的行', lines.length, 10)
})

group('3. 线程回复 —— Parsed 按 nip10，parent_id 按 parse-event', () => {
  const nested = convert(relayEvent({ tags: [['h', CHANNEL], ['e', ROOT, '', 'root'], ['e', PARENT, '', 'reply']] }))
  check('root + reply：parent≠root 时两个都写', nested.text.split('\n').at(-1), `Parsed: parent=${PARENT}, root=${ROOT}`)
  check('parent_id 是 reply', nested.parent_id, PARENT)
  const first = convert(relayEvent({ tags: [['h', CHANNEL], ['e', ROOT, '', 'reply']] }))
  check('只有 reply：它既是 root 也是 parent，只写 root', first.text.split('\n').at(-1), `Parsed: root=${ROOT}`)
  const rootOnly = convert(relayEvent({ tags: [['h', CHANNEL], ['e', ROOT, '', 'root']] }))
  check('只有 root：不算线程，没有 Parsed 行', rootOnly.text.includes('Parsed:'), false)
  check('只有 root：parent_id 仍按 parse-event 取唯一的 e', rootOnly.parent_id, ROOT)
})

group('4. 没有名字 —— From 用 npub，label 为 null；没见过的 p 只写 hex', () => {
  const event = convert(relayEvent({ tags: [['h', CHANNEL], ['p', 'cc'.repeat(32)]] }), { authorLabel: null, channelName: '' })
  const lines = event.text.split('\n')
  check('From 行', lines[3], `From: ${BACKEND_NPUB} (hex: ${BACKEND})`)
  check('Channel 行退到 unknown', lines[1], `Channel: unknown (#${CHANNEL})`)
  check('label 都是 null', [event.author_label, event.channel_label], [null, null])
  check('Parsed', lines.at(-1), `Parsed: mentions=[${'cc'.repeat(32)}]`)
})

group('5. 往返 —— 按 buzz-acp 的框交给 parse-event，解析回同一个事件', () => {
  for (const raw of [
    relayEvent(),
    relayEvent({ tags: [['h', CHANNEL], ['e', ROOT, '', 'root'], ['e', PARENT, '', 'reply'], ['p', ME]] }),
    relayEvent({ kind: 45003, content: 'forum comment' }),
  ]) {
    const event = convert(raw)
    const prompt = [
      '<context>',
      'Scope: channel',
      'Session scope: channel',
      `Channel: dev-team (#${CHANNEL})`,
      '</context>',
      '',
      '<buzz-event type="@mention">',
      event.text,
      '</buzz-event>',
    ].join('\n')
    const [parsed] = parsePromptEvents({ sessionId: 'spool-x', prompt: [{ type: 'text', text: prompt }] })
    const keys = ['id', 'kind', 'channel_id', 'channel_label', 'author_pubkey', 'author_label', 'time', 'created_at', 'content', 'mention_pubkeys', 'parent_id', 'text']
    const pick = (value) => Object.fromEntries(keys.map((key) => [key, value[key]]))
    check(`kind ${raw.kind}，${raw.tags.length} 个 tag`, pick(parsed), pick(event))
  }
})

group('6. 不像事件的 —— null', () => {
  check('id 不是 hex', convert(relayEvent({ id: 'xyz' })), null)
  check('pubkey 缺失', convert(relayEvent({ pubkey: undefined })), null)
  check('kind 不是整数', convert(relayEvent({ kind: '9' })), null)
  check('没有 created_at', convert(relayEvent({ created_at: undefined })), null)
  check('频道 id 不对', fromRelayEvent(relayEvent(), { channelId: 'general', now: NOW }), null)
  check('tags 不是数组时当作空', convert(relayEvent({ tags: 'x' })).mention_pubkeys, [])
})

group('7. rfc3339', () => {
  check('整秒、+00:00', rfc3339(0), '1970-01-01T00:00:00+00:00')
})

// The checks buzz-acp makes before handing anything to the spool.
const STRANGER = 'dd'.repeat(32)
const PEER = 'ee'.repeat(32)
const base = { me: ME, owner: OWNER, peers: [PEER], isDm: false }
const from = (author, extra = {}) => ({ author_pubkey: author, kind: 9, content: '@frontend 看下', mention_pubkeys: [ME], ...extra })

group('8. 作者门禁 —— 和 buzz-acp 同口径', () => {
  check('自己发的', authorVerdict(from(ME), { ...base, mode: 'anyone' }), 'self')
  check('anyone：陌生人放行', authorVerdict(from(STRANGER), { ...base, mode: 'anyone' }), null)
  check('owner-only：owner 放行', authorVerdict(from(OWNER), { ...base, mode: 'owner-only' }), null)
  check('owner-only：陌生人挡下', authorVerdict(from(STRANGER), { ...base, mode: 'owner-only' }), '作者门禁 owner-only')
  check('allowlist：白名单放行', authorVerdict(from(PEER), { ...base, mode: 'allowlist' }), null)
  check('allowlist：owner 永远在内', authorVerdict(from(OWNER), { ...base, mode: 'allowlist' }), null)
  check('allowlist：陌生人挡下', authorVerdict(from(STRANGER), { ...base, mode: 'allowlist' }), '作者门禁 allowlist')
  check('私聊：anyone 下陌生人也挡', authorVerdict(from(STRANGER), { ...base, mode: 'anyone', isDm: true }), '私聊只放 owner')
  check('私聊：白名单也挡', authorVerdict(from(PEER), { ...base, mode: 'allowlist', isDm: true }), '私聊只放 owner')
  check('私聊：owner 放行', authorVerdict(from(OWNER), { ...base, mode: 'anyone', isDm: true }), null)
  check('私聊：没有 owner 时全挡', authorVerdict(from(OWNER), { ...base, owner: null, mode: 'anyone', isDm: true }), '私聊只放 owner')
})

group('9. owner 的控制命令 —— buzz-acp 自己吃掉，不交出', () => {
  const command = (content, extra = {}) => from(OWNER, { content, ...extra })
  check('!shutdown', authorVerdict(command('  !shutdown \n'), { ...base, mode: 'anyone' }), '给 sidecar 的控制命令')
  check('!cancel', authorVerdict(command('!cancel'), { ...base, mode: 'anyone' }), '给 sidecar 的控制命令')
  check('!rotate', authorVerdict(command('!rotate'), { ...base, mode: 'anyone' }), '给 sidecar 的控制命令')
  check('别人发的同样内容只是普通消息', authorVerdict(from(STRANGER, { content: '!shutdown' }), { ...base, mode: 'anyone' }), null)
  check('没 @ 我就不是给我的命令', authorVerdict(command('!shutdown', { mention_pubkeys: [] }), { ...base, mode: 'anyone' }), null)
  check('不是 kind 9 也不是', authorVerdict(command('!shutdown', { kind: 45003 }), { ...base, mode: 'anyone' }), null)
  check('多一个字也不是', authorVerdict(command('!shutdown now'), { ...base, mode: 'anyone' }), null)
})

group('10. owner 和模式的来源', () => {
  const tag = (owner) => JSON.stringify(['auth', owner, '', 'f1'.repeat(64)])
  check('从 BUZZ_AUTH_TAG 取下标 1', ownerFromAuthTag(tag(OWNER), ME), OWNER)
  check('大写也认，统一小写', ownerFromAuthTag(tag(OWNER.toUpperCase()), ME), OWNER)
  check('不是 4 个元素', ownerFromAuthTag(JSON.stringify(['auth', OWNER, '']), ME), null)
  check('第一个不是 auth', ownerFromAuthTag(JSON.stringify(['p', OWNER, '', 'x']), ME), null)
  check('owner 就是自己', ownerFromAuthTag(tag(ME), ME), null)
  check('不是 JSON', ownerFromAuthTag('nope', ME), null)
  check('没设置', ownerFromAuthTag(undefined, ME), null)
  check('respond_to=anyone', respondMode({ respond_to: 'anyone', peers: [{ pubkey: PEER }] }), 'anyone')
  check('有白名单就是 allowlist（和 run-sidecar.sh 一样）', respondMode({ respond_to: 'owner-only', peers: [{ pubkey: PEER }] }), 'allowlist')
  check('没白名单就是 owner-only', respondMode({ respond_to: 'allowlist', peers: [] }), 'owner-only')
  check('白名单只留合法 hex', peerKeys({ peers: [{ pubkey: PEER.toUpperCase() }, { pubkey: 'x' }, null] }), [PEER])
})

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
