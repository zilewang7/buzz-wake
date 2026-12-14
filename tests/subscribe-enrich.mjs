#!/usr/bin/env node
// Tests for lib/subscribe-enrich.mjs and the author gate's two new inputs: the
// checks buzz-acp 0.5.30 makes before an event reaches its agent — signature,
// workflow attribution, owner's other agents — so the subscription admits
// exactly whom buzz-acp would.
//
//   node tests/subscribe-enrich.mjs

import { createHash } from 'node:crypto'
import { pubkeyFromPrivateKey, signEvent, signSchnorr } from '../lib/nostr-key.mjs'
import { createEnricher, profileName, siblingOf, signatureValid, workflowOwner } from '../lib/subscribe-enrich.mjs'
import { authorVerdict } from '../lib/author-gate.mjs'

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

const OWNER_KEY = '11'.repeat(32)
const ME_KEY = '22'.repeat(32)
const SIBLING_KEY = '33'.repeat(32)
const RELAY_KEY = '44'.repeat(32)
const STRANGER_KEY = '55'.repeat(32)
const OTHER_OWNER_KEY = '66'.repeat(32)
const OWNER = pubkeyFromPrivateKey(OWNER_KEY)
const ME = pubkeyFromPrivateKey(ME_KEY)
const SIBLING = pubkeyFromPrivateKey(SIBLING_KEY)
const RELAY = pubkeyFromPrivateKey(RELAY_KEY)
const STRANGER = pubkeyFromPrivateKey(STRANGER_KEY)
const OTHER_OWNER = pubkeyFromPrivateKey(OTHER_OWNER_KEY)
const CH = '11111111-2222-4333-8444-555555555555'

const authTag = (agent, ownerKey, conditions = '') => [
  'auth',
  pubkeyFromPrivateKey(ownerKey),
  conditions,
  signSchnorr(createHash('sha256').update(`nostr:agent-auth:${agent}:${conditions}`).digest(), ownerKey),
]
const profile = (pubkey, tags, content = '{"display_name":"Sib"}', created_at = 100) => ({ kind: 0, pubkey, created_at, tags, content })

console.log('1. 验签')
{
  const event = signEvent({ kind: 9, content: '你好 @frontend', tags: [['h', CH], ['p', ME]], created_at: 1_800_000_000 }, STRANGER_KEY)
  check('签名对的事件通过', signatureValid(event), true)
  check('改了正文就不过', signatureValid({ ...event, content: `${event.content}!` }), false)
  check('改了 tags 就不过', signatureValid({ ...event, tags: [['h', CH]] }), false)
  check('签名被换掉不过', signatureValid({ ...event, sig: signEvent({ kind: 9, content: 'x', tags: [] }, STRANGER_KEY).sig }), false)
  check('作者换成别人不过', signatureValid({ ...event, pubkey: ME }), false)
  check('缺字段不过', [signatureValid({ ...event, sig: undefined }), signatureValid(null), signatureValid({ ...event, kind: '9' })], [false, false, false])
  const control = signEvent({ kind: 9, content: 'a\u0001b\n"c"\\', tags: [['h', CH]], created_at: 1_800_000_000 }, STRANGER_KEY)
  check('控制字符和转义字符照 NIP-01 序列化', signatureValid(control), true)
}

console.log('2. workflow 归属（照 buzz-acp verified_workflow_owner）')
{
  const base = [['h', CH], ['buzz:workflow', 'true'], ['buzz:workflow-owner', OWNER], ['buzz:workflow-mention', ME], ['p', OWNER]]
  const wf = (tags, kind = 9, key = RELAY_KEY) => signEvent({ kind, content: 'workflow says hi', tags, created_at: 1_800_000_000 }, key)
  check('正例：relay 签名、标记齐全、点名了我', workflowOwner(wf(base), RELAY, ME), OWNER)
  check('不是 relay 签的', workflowOwner(wf(base, 9, STRANGER_KEY), RELAY, ME), null)
  check('relay 的 self 不知道', workflowOwner(wf(base), null, ME), null)
  check('不是 kind 9', workflowOwner(wf(base, 45001), RELAY, ME), null)
  check('没有 workflow 标记', workflowOwner(wf(base.filter((t) => t[0] !== 'buzz:workflow')), RELAY, ME), null)
  check('标记重复', workflowOwner(wf([...base, ['buzz:workflow', 'true']]), RELAY, ME), null)
  check('标记值不是 true', workflowOwner(wf(base.map((t) => (t[0] === 'buzz:workflow' ? ['buzz:workflow', 'yes'] : t))), RELAY, ME), null)
  check('标记多一个字段', workflowOwner(wf(base.map((t) => (t[0] === 'buzz:workflow' ? ['buzz:workflow', 'true', 'x'] : t))), RELAY, ME), null)
  check('owner 标记缺', workflowOwner(wf(base.filter((t) => t[0] !== 'buzz:workflow-owner')), RELAY, ME), null)
  check('owner 标记两个', workflowOwner(wf([...base, ['buzz:workflow-owner', STRANGER]]), RELAY, ME), null)
  check('owner 不是规范 hex（大写）', workflowOwner(wf(base.map((t) => (t[0] === 'buzz:workflow-owner' ? [t[0], OWNER.toUpperCase()] : t))), RELAY, ME), null)
  check('owner 不在曲线上', workflowOwner(wf(base.map((t) => (t[0] === 'buzz:workflow-owner' ? [t[0], 'ff'.repeat(32)] : t))), RELAY, ME), null)
  check('没点名我（只有 p 标签不算）', workflowOwner(wf(base.map((t) => (t[0] === 'buzz:workflow-mention' ? [t[0], STRANGER] : t))), RELAY, ME), null)
  check('点名重复', workflowOwner(wf([...base, ['buzz:workflow-mention', ME]]), RELAY, ME), null)
  check('点名里有坏值', workflowOwner(wf([...base, ['buzz:workflow-mention', 'zz']]), RELAY, ME), null)
  check('点名了多个人，其中有我', workflowOwner(wf([...base, ['buzz:workflow-mention', STRANGER]]), RELAY, ME), OWNER)
}

console.log('3. sibling（照 buzz-acp check_sibling_via_profile）')
{
  check('同一 owner 签的授权标签', siblingOf(profile(SIBLING, [authTag(SIBLING, OWNER_KEY)]), SIBLING, OWNER), true)
  check('带条件的授权也认', siblingOf(profile(SIBLING, [authTag(SIBLING, OWNER_KEY, 'kind=9&created_at<4000000000')]), SIBLING, OWNER), true)
  check('别的 owner 签的', siblingOf(profile(SIBLING, [authTag(SIBLING, OTHER_OWNER_KEY)]), SIBLING, OWNER), false)
  check('前一个标签是别的 owner，后一个是我们的', siblingOf(profile(SIBLING, [authTag(SIBLING, OTHER_OWNER_KEY), authTag(SIBLING, OWNER_KEY)]), SIBLING, OWNER), true)
  check('签给别的 agent 的标签挪过来', siblingOf(profile(STRANGER, [authTag(SIBLING, OWNER_KEY)]), STRANGER, OWNER), false)
  const broken = authTag(SIBLING, OWNER_KEY)
  broken[3] = `${broken[3].slice(0, 127)}${broken[3].endsWith('0') ? '1' : '0'}`
  check('签名坏了', siblingOf(profile(SIBLING, [broken]), SIBLING, OWNER), false)
  check('作者就是 owner（自签）不算 sibling', siblingOf(profile(OWNER, [authTag(OWNER, OWNER_KEY)]), OWNER, OWNER), false)
  check('没有授权标签', siblingOf(profile(SIBLING, [['client', 'x']]), SIBLING, OWNER), false)
  check('不知道我们的 owner', siblingOf(profile(SIBLING, [authTag(SIBLING, OWNER_KEY)]), SIBLING, null), false)
  check('名字：display_name，其次 name，再其次 nip05', [profileName(profile(SIBLING, [], '{"display_name":" A\\u0007b ","name":"n"}')), profileName(profile(SIBLING, [], '{"name":"n"}')), profileName(profile(SIBLING, [], '{"nip05":"x@y"}')), profileName(profile(SIBLING, [], 'not json'))], ['Ab', 'n', 'x@y', ''])
}

console.log('4. 缓存：名字 1 小时；sibling 通过 24 小时、不通过 10 分钟；查询失败和查不到资料不缓存')
{
  let clock = 1_000_000
  const asked = []
  let answer = () => []
  const enricher = createEnricher({
    me: ME,
    owner: () => OWNER,
    relaySelf: () => RELAY,
    now: () => clock,
    queryProfiles: async (pubkeys) => {
      asked.push([...pubkeys].sort())
      return answer(pubkeys)
    },
  })
  const from = (key, tags = [['h', CH], ['p', ME]]) => signEvent({ kind: 9, content: 'x', tags, created_at: 1_800_000_000 }, key)

  answer = () => [profile(SIBLING, [authTag(SIBLING, OWNER_KEY)])]
  let result = await enricher.enrich(from(SIBLING_KEY))
  check('第一次：查一次 kind 0，判出 sibling，带上名字', [result.isSibling, result.authorLabel, result.effectiveAuthor, asked.length], [true, 'Sib', null, 1])
  result = await enricher.enrich(from(SIBLING_KEY))
  check('再来一条：sibling 不重判；我的名字查不到也记住了（10 分钟），不再问', [result.isSibling, asked.length], [true, 1])
  clock += 3600_000 + 1
  answer = () => [profile(SIBLING, [authTag(SIBLING, OWNER_KEY)]), profile(ME, [], '{"name":"frontend"}')]
  result = await enricher.enrich(from(SIBLING_KEY))
  check('1 小时后名字过期再查；sibling 还在 24 小时内，不重判', [asked.at(-1), result.isSibling, result.labels[ME]], [[ME, SIBLING].sort(), true, 'frontend'])

  answer = () => [profile(STRANGER, [], '{"name":"路人"}')]
  result = await enricher.enrich(from(STRANGER_KEY))
  check('不是 sibling：判一次、记 10 分钟', [result.isSibling, result.authorLabel], [false, '路人'])
  const before = asked.length
  await enricher.enrich(from(STRANGER_KEY))
  check('10 分钟内不再查', asked.length, before)
  clock += 600_000 + 1
  await enricher.enrich(from(STRANGER_KEY))
  check('10 分钟后再判一次', asked.length, before + 1)

  const NEWBIE_KEY = '77'.repeat(32)
  answer = () => null
  result = await enricher.enrich(from(NEWBIE_KEY))
  const failedAsks = asked.length
  await enricher.enrich(from(NEWBIE_KEY))
  check('查询失败：判「不是」，不缓存，下一条接着查', [result.isSibling, asked.length], [false, failedAsks + 1])
  answer = () => []
  await enricher.enrich(from(NEWBIE_KEY))
  const missingAsks = asked.length
  const missing = await enricher.enrich(from(NEWBIE_KEY))
  check('查到了但没有资料：判「不是」，记 10 分钟（每条都查要一个 REQ）', [missing.isSibling, asked.length], [false, missingAsks])
  clock += 600_000 + 1
  await enricher.enrich(from(NEWBIE_KEY))
  check('10 分钟后再查', asked.length, missingAsks + 1)

  const workflowEvent = signEvent(
    { kind: 9, content: 'wf', tags: [['h', CH], ['buzz:workflow', 'true'], ['buzz:workflow-owner', OWNER], ['buzz:workflow-mention', ME]], created_at: 1_800_000_000 },
    RELAY_KEY,
  )
  answer = () => []
  result = await enricher.enrich(workflowEvent)
  check('workflow 消息：生效作者是 owner，不用判 sibling', [result.effectiveAuthor, result.isSibling], [OWNER, false])
  check('名字最多查 10 个人', (await (async () => {
    const many = Array.from({ length: 14 }, (_, n) => ['p', pubkeyFromPrivateKey((n + 0x80).toString(16).repeat(32))])
    asked.length = 0
    await enricher.enrich(from(OWNER_KEY, [['h', CH], ...many]))
    return asked[0].length
  })()), 10)
}

console.log('5. 作者门禁的两个新输入（R 不传，行为不变）')
{
  const gate = (mode, extra = {}, event = {}) =>
    authorVerdict({ author_pubkey: STRANGER, kind: 9, content: 'x', mention_pubkeys: [ME], ...event }, { me: ME, owner: OWNER, mode, peers: [], isDm: false, ...extra })
  check('R 的老行为：陌生人在 owner-only 被拒', gate('owner-only'), '作者门禁 owner-only')
  check('sibling 在 owner-only 放行', gate('owner-only', { isSibling: true }), null)
  check('sibling 在 allowlist 放行（不在名单里）', gate('allowlist', { isSibling: true }), null)
  check('私聊：sibling 放行，陌生人拒', [gate('anyone', { isDm: true, isSibling: true }), gate('anyone', { isDm: true })], [null, '私聊只放 owner'])
  check('workflow 消息按 owner 算：owner-only 放行', gate('owner-only', { effectiveAuthor: OWNER }, { author_pubkey: RELAY }), null)
  check('workflow 消息按 owner 算：私聊放行', gate('owner-only', { effectiveAuthor: OWNER, isDm: true }, { author_pubkey: RELAY }), null)
  check('名单里的人发起的 workflow：allowlist 放行', authorVerdict({ author_pubkey: RELAY, kind: 9, content: 'x', mention_pubkeys: [] }, { me: ME, owner: OWNER, mode: 'allowlist', peers: [STRANGER], isDm: false, effectiveAuthor: STRANGER }), null)
  check('自己发的仍是 self', authorVerdict({ author_pubkey: ME, kind: 9 }, { me: ME, owner: OWNER, mode: 'anyone', peers: [], isDm: false, isSibling: true }), 'self')
  check('owner 的控制命令仍被丢', authorVerdict({ author_pubkey: OWNER, kind: 9, content: '!shutdown', mention_pubkeys: [ME] }, { me: ME, owner: OWNER, mode: 'anyone', peers: [], isDm: false }), '给 sidecar 的控制命令')
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
