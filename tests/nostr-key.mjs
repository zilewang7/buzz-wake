#!/usr/bin/env node
// The installer works out pubkey_hint from the private key itself.
//
//   node tests/nostr-key.mjs
//
// It used to ask the relay, and keep the last install's pubkey when the relay was
// down. After a key change that kept the old identity: the gate then dropped
// every @ for the new one. Vectors: BIP-340 test vectors 0 and 1, and NIP-19's
// nsec/npub example pair.
//
// It also makes a new agent's key and checks the owner attestation pasted for
// it, the way the buzz CLI will before it connects. Vectors: the NIP-OA spec's,
// and an attestation a made-up owner signs in the test, the way Desktop does.
//
// Signing (for NIP-98 proofs the agent makes itself) is checked against BIP-340
// test vectors 0-3, and event ids against one the buzz CLI signed. NIP-44 v2 and
// engram d tags against block/buzz docs/nips/NIP-AE.md's vectors (keys 1 and 2).

import { createHash } from 'node:crypto'
import {
  checkAuthTag,
  conversationKey,
  engramDTag,
  engramSlugValid,
  eventId,
  nip44Decrypt,
  nip44Encrypt,
  generatePrivateKey,
  npubFromHex,
  pubkeyFromPrivateKey,
  signEvent,
  signSchnorr,
  verifySchnorr,
} from '../lib/nostr-key.mjs'

let passed = 0
let failed = 0

const check = (name, got, want) => {
  if (got === want) {
    passed += 1
    console.log(`  ✓ ${name}`)
    return
  }
  failed += 1
  console.log(`  ✗ ${name}\n      得到 ${JSON.stringify(got)}\n      期望 ${JSON.stringify(want)}`)
}

const NIP19_NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5'
const NIP19_HEX = '67dea2ed018072d675f5415ecfaed7d2597555e202d85b3d65ea4e58d2d92ffa'
const NIP19_PUBKEY = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e'

console.log('1. hex')
check(
  'BIP-340 #0',
  pubkeyFromPrivateKey('0000000000000000000000000000000000000000000000000000000000000003'),
  'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9',
)
check(
  'BIP-340 #1（大写 hex）',
  pubkeyFromPrivateKey('B7E151628AED2A6ABF7158809CF4F3C762E7160F38B4DA56A784D9045190CFEF'),
  'dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659',
)
check('NIP-19 hex', pubkeyFromPrivateKey(NIP19_HEX), NIP19_PUBKEY)
check('前后空白', pubkeyFromPrivateKey(`  ${NIP19_HEX}\n`), NIP19_PUBKEY)

console.log('2. nsec')
check('NIP-19 nsec', pubkeyFromPrivateKey(NIP19_NSEC), NIP19_PUBKEY)
check('全大写 nsec', pubkeyFromPrivateKey(NIP19_NSEC.toUpperCase()), NIP19_PUBKEY)
check('校验和不对', pubkeyFromPrivateKey(`${NIP19_NSEC.slice(0, -1)}q`), null)
check('少一位', pubkeyFromPrivateKey(NIP19_NSEC.slice(0, -1)), null)

console.log('3. 不是私钥')
check('全 0', pubkeyFromPrivateKey('0'.repeat(64)), null)
check(
  '等于曲线阶',
  pubkeyFromPrivateKey('FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141'),
  null,
)
check('63 位 hex', pubkeyFromPrivateKey(NIP19_HEX.slice(1)), null)
check('npub', pubkeyFromPrivateKey('npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg'), null)
check('空', pubkeyFromPrivateKey(''), null)
check('undefined', pubkeyFromPrivateKey(undefined), null)

// The poll writes a From line's npub itself; buzz-acp's must come out the same.
console.log('4. npub 编码')
check('NIP-19 npub', npubFromHex(NIP19_PUBKEY), 'npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg')
check('大写 hex', npubFromHex(NIP19_PUBKEY.toUpperCase()), 'npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg')
check('不是 64 位 hex', npubFromHex(NIP19_PUBKEY.slice(1)), null)

console.log('5. 生成私钥')
{
  const first = generatePrivateKey()
  check('64 位小写 hex', /^[0-9a-f]{64}$/.test(first), true)
  check('是有效私钥', pubkeyFromPrivateKey(first) !== null, true)
  check('两次不同', generatePrivateKey() === first, false)
}

const sha256 = (text) => createHash('sha256').update(text).digest()
const hex = (text) => Buffer.from(text, 'hex')
// NIP-OA spec vector: owner is G (key 1), agent is 2G.
const SPEC = {
  owner: '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  agent: 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
  conditions: 'kind=1&created_at<1713957000',
  sig: '8b7df2575caf0a108374f8471722b233c53f9ff827a8b0f91861966c3b9dd5cb2e189eae9f49d72187674c2f5bd244145e10ff86c9f257ffe65a1ee5f108b369',
}
const SPEC_MESSAGE = sha256(`nostr:agent-auth:${SPEC.agent}:${SPEC.conditions}`)
// A made-up owner and agent: the owner signs the agent's attestation here,
// with no conditions, as Desktop does.
const OWNER_KEY = '41'.repeat(32)
const AGENT_KEY = '42'.repeat(32)
const OWNER = pubkeyFromPrivateKey(OWNER_KEY)
const AGENT = pubkeyFromPrivateKey(AGENT_KEY)
const AGENT_AUTH = ['auth', OWNER, '', signSchnorr(sha256(`nostr:agent-auth:${AGENT}:`), OWNER_KEY)]
const flip = (text, at) => `${text.slice(0, at)}${text[at] === '0' ? '1' : '0'}${text.slice(at + 1)}`

console.log('6. BIP-340 验签')
check('NIP-OA 规范向量', verifySchnorr(SPEC.sig, SPEC_MESSAGE, SPEC.owner), true)
check('owner 签的授权', verifySchnorr(AGENT_AUTH[3], sha256(`nostr:agent-auth:${AGENT}:`), OWNER), true)
check('签名的 r 改一位', verifySchnorr(flip(SPEC.sig, 10), SPEC_MESSAGE, SPEC.owner), false)
check('签名的 s 改一位', verifySchnorr(flip(SPEC.sig, 100), SPEC_MESSAGE, SPEC.owner), false)
check('消息不同', verifySchnorr(SPEC.sig, sha256('other'), SPEC.owner), false)
check('换一个公钥', verifySchnorr(SPEC.sig, SPEC_MESSAGE, SPEC.agent), false)
check('公钥不在曲线上', verifySchnorr(SPEC.sig, SPEC_MESSAGE, `${'0'.repeat(63)}5`), false)
check(
  'r 等于 p',
  verifySchnorr(`fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f${SPEC.sig.slice(64)}`, SPEC_MESSAGE, SPEC.owner),
  false,
)
check(
  's 等于 n',
  verifySchnorr(`${SPEC.sig.slice(0, 64)}fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141`, SPEC_MESSAGE, SPEC.owner),
  false,
)
check('大写 hex 不认（同 CLI）', verifySchnorr(SPEC.sig.toUpperCase(), SPEC_MESSAGE, SPEC.owner), false)
check('消息不是 32 字节', verifySchnorr(SPEC.sig, Buffer.alloc(31), SPEC.owner), false)

console.log('7. owner 授权（BUZZ_AUTH_TAG）')
{
  const signed = checkAuthTag(JSON.stringify(AGENT_AUTH), AGENT)
  check('owner 签的授权：认出 owner', signed.owner, OWNER)
  check('owner 签的授权：没有条件', signed.conditions, '')
  check('写进 env 的是紧凑 JSON', signed.json, JSON.stringify(AGENT_AUTH))
  check('带空白和换行也认', checkAuthTag(`  ${JSON.stringify(AGENT_AUTH, null, 2)}\n`, AGENT).json, JSON.stringify(AGENT_AUTH))
  check('带条件的授权（规范向量）', checkAuthTag(JSON.stringify(['auth', SPEC.owner, SPEC.conditions, SPEC.sig]), SPEC.agent).conditions, SPEC.conditions)
  const elsewhere = checkAuthTag(JSON.stringify(AGENT_AUTH), SPEC.agent).problem
  check('给别的公钥签的：拒绝', elsewhere.startsWith('签名对不上'), true)
  check('条件被改：拒绝', checkAuthTag(JSON.stringify(['auth', SPEC.owner, 'kind=9', SPEC.sig]), SPEC.agent).problem.startsWith('签名对不上'), true)
  for (const conditions of ['kind=01', 'kind=65536', 'created_at<', 'kind=1&', ' kind=1', 'created_at<4294967296', 'tag=x'])
    check(`条件 ${JSON.stringify(conditions)} 不合写法`, checkAuthTag(JSON.stringify(['auth', SPEC.owner, conditions, SPEC.sig]), SPEC.agent).problem.startsWith('条件'), true)
  const problem = (text, agent = AGENT) => checkAuthTag(text, agent).problem?.split('：')[0]
  check('去掉引号的简写不认', problem(`[auth,${OWNER},,${AGENT_AUTH[3]}]`), '不是 JSON 数组')
  check('空', problem(''), '不是 JSON 数组')
  check('三个元素', problem(JSON.stringify(AGENT_AUTH.slice(0, 3))), '格式不对')
  check('不是 auth', problem(JSON.stringify(['p', ...AGENT_AUTH.slice(1)])), '格式不对')
  check('元素不是字符串', problem(JSON.stringify(['auth', OWNER, 0, AGENT_AUTH[3]])), '格式不对')
  check('owner 大写', problem(JSON.stringify(['auth', OWNER.toUpperCase(), '', AGENT_AUTH[3]])), 'owner 公钥应为 64 位小写 hex')
  check('签名少一位', problem(JSON.stringify(['auth', OWNER, '', AGENT_AUTH[3].slice(1)])), '签名应为 128 位小写 hex')
  check('owner 就是 agent', problem(JSON.stringify(AGENT_AUTH), OWNER), 'owner 和 agent 是同一个公钥')
}

console.log('8. BIP-340 签名')
{
  // BIP-340 test vectors 0-3: secret key, aux_rand, message, signature.
  const VECTORS = [
    [
      '0000000000000000000000000000000000000000000000000000000000000003',
      '0000000000000000000000000000000000000000000000000000000000000000',
      '0000000000000000000000000000000000000000000000000000000000000000',
      'e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0',
    ],
    [
      'b7e151628aed2a6abf7158809cf4f3c762e7160f38b4da56a784d9045190cfef',
      '0000000000000000000000000000000000000000000000000000000000000001',
      '243f6a8885a308d313198a2e03707344a4093822299f31d0082efa98ec4e6c89',
      '6896bd60eeae296db48a229ff71dfe071bde413e6d43f917dc8dcf8c78de33418906d11ac976abccb20b091292bff4ea897efcb639ea871cfa95f6de339e4b0a',
    ],
    [
      'c90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b14e5c9',
      'c87aa53824b4d7ae2eb035a2b5bbbccc080e76cdc6d1692c4b0b62d798e6d906',
      '7e2d58d8b3bcdf1abadec7829054f90dda9805aab56c77333024b9d0a508b75c',
      '5831aaeed7b44bb74e5eab94ba9d4294c49bcf2a60728d8b4c200f50dd313c1bab745879a5ad954a72c45a91c3a51d3c7adea98d82f8481e0e1e03674a6f3fb7',
    ],
    [
      '0b432b2677937381aef05bb02a66ecd012773062cf3fa2549e44f58ed2401710',
      'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
      'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
      '7eb0509757e246f19449885651611cb965ecc1a187dd51b64fda1edc9637d5ec97582b9cb13db3933705b32ba982af5af25fd78881ebb32771fc5922efc66ea3',
    ],
  ]
  VECTORS.forEach(([secret, aux, message, signature], index) =>
    check(`BIP-340 签名向量 #${index}`, signSchnorr(hex(message), secret, hex(aux)), signature),
  )
  const random = signSchnorr(SPEC_MESSAGE, NIP19_NSEC)
  check('nsec 私钥、随机 aux：签出的能验过', verifySchnorr(random, SPEC_MESSAGE, NIP19_PUBKEY), true)
  check('随机 aux 每次不同', signSchnorr(SPEC_MESSAGE, NIP19_NSEC) === random, false)
  const refused = (run) => {
    try {
      run()
      return false
    } catch {
      return true
    }
  }
  check('私钥为 0：拒绝', refused(() => signSchnorr(SPEC_MESSAGE, '0'.repeat(64))), true)
  check('消息不是 32 字节：拒绝', refused(() => signSchnorr(Buffer.alloc(31), NIP19_HEX)), true)
}

console.log('9. 事件 id 与签名')
{
  // Signed by the buzz CLI (Rust, a separate implementation) with a throwaway
  // key, '43' x 32, over content that needs escaping: its id and signature are
  // what ours must reproduce and accept.
  const fromCli = {
    pubkey: pubkeyFromPrivateKey('43'.repeat(32)),
    created_at: 1797222036,
    kind: 9,
    tags: [['h', '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d'], ['ms', '979']],
    content: '第一行\n"引号" \\ 反斜杠\t制表 🙂 </buzz-event>',
    id: '0626ddc71f4593307a613a57a28ebd0bdfb6ecbaabcfdc9cc18d44d3132ec2e9',
    sig: 'b8fb50186aefa6e2f2ce0e289b3eb082dde9a366e2b7b43a112f45501dbb846057f734a6cc46b1c2604f5c770ffcacf043e7968715dda332e5d9f70852e53e25',
  }
  check('buzz CLI 签的事件：pubkey 对得上', fromCli.pubkey, '7f31ebc5462c1fdce1b737ecff52d37d75dea43ce11c74d25aa297165faa2007')
  check('buzz CLI 签的事件：id 按 NIP-01 算出来一致', eventId(fromCli), fromCli.id)
  check('buzz CLI 签的事件：签名能验过', verifySchnorr(fromCli.sig, hex(fromCli.id), fromCli.pubkey), true)
  const event = signEvent({ kind: 27235, created_at: 1700000000, tags: [['u', 'https://example.com/a'], ['method', 'POST']] }, NIP19_HEX)
  check('签出的事件：pubkey 来自私钥', event.pubkey, NIP19_PUBKEY)
  check('签出的事件：id 按 NIP-01 计算', event.id, eventId(event))
  check('签出的事件：签名能验过', verifySchnorr(event.sig, hex(event.id), event.pubkey), true)
}

console.log('10. NIP-44 v2 与 engram d tag（NIP-AE 的向量）')
{
  const ONE = `${'0'.repeat(63)}1`
  const TWO = `${'0'.repeat(63)}2`
  const PUB_A = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
  const PUB_O = 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'
  const key = conversationKey(ONE, PUB_O)
  check('会话密钥（sec1=…01, sec2=…02）', key.toString('hex'), 'c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d')
  check('两边推出来的一样', conversationKey(TWO, PUB_A).equals(key), true)
  check('d("core")', engramDTag(key, 'core'), 'bdc233238ffe52e272b44cc233c8f33a2bc510b08be04495b225964283be4a90')
  check('d("mem/example")', engramDTag(key, 'mem/example'), '72d4f9629106451505d7d341ea85bb3ebad4f654fcfd2aad100d5a35f8a85cba')
  check('d("mem/notes/2026-05-12")', engramDTag(key, 'mem/notes/2026-05-12'), '31651571a312780cfdc1f0b706b682ac9f3f51a053e8dca76fe57710bae5a4d4')
  const BODY_1 = '{"slug":"mem/example","value":"hello, agent memory"}'
  const EVENT_1 =
    'AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABedgcxyfmpph68LBjCWZsTI5lb0Cbg8dIPVYVe/WVj/l4Yd8HGgzC8awyBi9bn9ClRdtd2IPsmont0jN/cajVSQhahTOwuNNwoJtZIg35aSsUzeCq4tQfd8E+fLoKomdPxjs='
  check('加密：nonce …01 的密文逐字节一致', nip44Encrypt(key, BODY_1, hex(ONE)), EVENT_1)
  check('解密回原文', nip44Decrypt(key, EVENT_1), BODY_1)
  const BODY_2 = '{"slug":"mem/notes/2026-05-12","value":"meeting note: [[mem/example]]"}'
  check(
    '加密：nonce …02 的密文逐字节一致',
    nip44Encrypt(key, BODY_2, hex(TWO)),
    'AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACG/JBPvdZxDwAxOG7bY3AW2q1slZqBjQC3NxfPVtfcR+TGjp2GKtjyXyqNwG08GK+00I1u1vUZ4cCjcun9A7ra92rleKKJ5w57pqgFspbv1vClUJY5487A/5phVDHkw6DhRCSMDpEMw5Tapj3Wm1ponAVr5PciPOrTxltEfTVdSKaPA==',
  )
  const random = nip44Encrypt(key, '你好，长一点的中文内容'.repeat(20))
  check('随机 nonce：往返一致', nip44Decrypt(key, random), '你好，长一点的中文内容'.repeat(20))
  const fails = (run) => {
    try {
      run()
      return false
    } catch {
      return true
    }
  }
  const tampered = Buffer.from(EVENT_1, 'base64')
  tampered[40] ^= 1
  check('密文被改：MAC 不对', fails(() => nip44Decrypt(key, tampered.toString('base64'))), true)
  check('别人的会话密钥：解不开', fails(() => nip44Decrypt(conversationKey(TWO, NIP19_PUBKEY), EVENT_1)), true)
  check('不是 v2：拒绝', fails(() => nip44Decrypt(key, `#${EVENT_1.slice(1)}`)), true)
  check('空明文：拒绝', fails(() => nip44Encrypt(key, '')), true)
  check('slug 语法：core、mem/… 合法', `${engramSlugValid('core')},${engramSlugValid('mem/a/b-c_d')}`, 'true,true')
  check('slug 语法：大写、空段、别的前缀不合法', `${engramSlugValid('mem/A')},${engramSlugValid('mem//x')},${engramSlugValid('notes/x')}`, 'false,false,false')
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
