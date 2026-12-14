import { createCipheriv, createECDH, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

// Just enough BIP-173 bech32 to read an nsec1… key, the one form a Buzz private
// key comes in besides 64 hex, and to write an npub1… the way buzz-acp does.
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
const HEX64 = /^[0-9a-f]{64}$/

const polymod = (values) => {
  let checksum = 1
  for (const value of values) {
    const top = checksum >>> 25
    checksum = ((checksum & 0x1ffffff) << 5) ^ value
    for (let bit = 0; bit < 5; bit += 1) if ((top >>> bit) & 1) checksum ^= GENERATOR[bit]
  }
  return checksum
}

const hrpExpand = (hrp) => {
  const codes = [...hrp].map((char) => char.charCodeAt(0))
  return [...codes.map((code) => code >> 5), 0, ...codes.map((code) => code & 31)]
}

const decodeNsec = (text) => {
  const lower = text.toLowerCase()
  if (!lower.startsWith('nsec1')) return null
  const words = [...lower.slice('nsec1'.length)].map((char) => CHARSET.indexOf(char))
  if (words.length < 6 || words.includes(-1)) return null
  if (polymod([...hrpExpand('nsec'), ...words]) !== 1) return null
  // Regroup the 5-bit words, checksum dropped, into bytes.
  const bytes = []
  let buffer = 0
  let bits = 0
  for (const word of words.slice(0, -6)) {
    buffer = ((buffer << 5) | word) & 0xfff
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((buffer >> bits) & 0xff)
    }
  }
  return bytes.length === 32 ? Buffer.from(bytes) : null
}

// buzz-acp names every author by npub in the event block it hands the spool
// (queue.rs format_event_block), so a block written here has to as well.
export const npubFromHex = (hex) => {
  const text = String(hex || '').toLowerCase()
  if (!HEX64.test(text)) return null
  // Regroup the bytes into 5-bit words, the last one zero-padded.
  const words = []
  let buffer = 0
  let bits = 0
  for (const byte of Buffer.from(text, 'hex')) {
    buffer = ((buffer << 8) | byte) & 0xfff
    bits += 8
    while (bits >= 5) {
      bits -= 5
      words.push((buffer >> bits) & 31)
    }
  }
  if (bits > 0) words.push((buffer << (5 - bits)) & 31)
  const checksum = polymod([...hrpExpand('npub'), ...words, 0, 0, 0, 0, 0, 0]) ^ 1
  const check = [0, 1, 2, 3, 4, 5].map((index) => (checksum >> (5 * (5 - index))) & 31)
  return `npub1${[...words, ...check].map((word) => CHARSET[word]).join('')}`
}

// The Nostr pubkey (BIP-340 x-only) of a hex or nsec private key; null for
// anything else. Worked out locally, so it needs no relay, and it always belongs
// to the key in the env file — not to whichever key was there at the last install.
// The 32 secret bytes of a hex or nsec private key, or null.
const secretOf = (privateKey) => {
  const text = String(privateKey || '').trim()
  return /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : decodeNsec(text)
}

export const pubkeyFromPrivateKey = (privateKey) => {
  const secret = secretOf(privateKey)
  if (!secret) return null
  try {
    const ecdh = createECDH('secp256k1')
    ecdh.setPrivateKey(secret)
    return ecdh.getPublicKey('hex', 'compressed').slice(2)
  } catch {
    // zero, or not below the curve order
    return null
  }
}

// A new agent's key, as 64 hex. Retries the ~2^-128 draw that is not a valid key.
export const generatePrivateKey = () => {
  for (;;) {
    const hex = randomBytes(32).toString('hex')
    if (pubkeyFromPrivateKey(hex)) return hex
  }
}

// BIP-340 over secp256k1, the one signature Nostr uses. Plain BigInt arithmetic
// in Jacobian coordinates, a few milliseconds a signature or a verification:
// the subscription verifies every event it hears.
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
}

const mod = (value, modulus = P) => ((value % modulus) + modulus) % modulus

const power = (base, exponent) => {
  let result = 1n
  let square = mod(base)
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if (rest & 1n) result = (result * square) % P
    square = (square * square) % P
  }
  return result
}

// Points are affine { x, y } outside and Jacobian [X, Y, Z] (x = X/Z², y = Y/Z³)
// inside, so a multiplication pays one modular inversion instead of one per
// addition. null is the point at infinity.
const J_INFINITY = [0n, 1n, 0n]
const toJacobian = (point) => (point ? [point.x, point.y, 1n] : J_INFINITY)
const toAffine = ([x, y, z]) => {
  if (z === 0n) return null
  const inverse = power(z, P - 2n)
  const inverseSquared = mod(inverse * inverse)
  return { x: mod(x * inverseSquared), y: mod(y * inverseSquared * inverse) }
}

const jDouble = ([x, y, z]) => {
  if (z === 0n || y === 0n) return J_INFINITY
  const ySquared = mod(y * y)
  const s = mod(4n * x * ySquared)
  const m = mod(3n * x * x)
  const x3 = mod(m * m - 2n * s)
  return [x3, mod(m * (s - x3) - 8n * ySquared * ySquared), mod(2n * y * z)]
}

const jAdd = (first, second) => {
  if (first[2] === 0n) return second
  if (second[2] === 0n) return first
  const [x1, y1, z1] = first
  const [x2, y2, z2] = second
  const z1Squared = mod(z1 * z1)
  const z2Squared = mod(z2 * z2)
  const u1 = mod(x1 * z2Squared)
  const u2 = mod(x2 * z1Squared)
  const s1 = mod(y1 * z2Squared * z2)
  const s2 = mod(y2 * z1Squared * z1)
  if (u1 === u2) return s1 === s2 ? jDouble(first) : J_INFINITY
  const h = mod(u2 - u1)
  const r = mod(s2 - s1)
  const hSquared = mod(h * h)
  const hCubed = mod(hSquared * h)
  const x3 = mod(r * r - hCubed - 2n * u1 * hSquared)
  return [x3, mod(r * (u1 * hSquared - x3) - s1 * hCubed), mod(h * z1 * z2)]
}

const add = (a, b) => toAffine(jAdd(toJacobian(a), toJacobian(b)))

const multiply = (point, scalar) => {
  const base = toJacobian(point)
  let result = J_INFINITY
  for (let bit = BigInt(scalar.toString(2).length - 1); bit >= 0n; bit -= 1n) {
    result = jDouble(result)
    if ((scalar >> bit) & 1n) result = jAdd(result, base)
  }
  return toAffine(result)
}

// The point with this x and an even y, or null when x is not on the curve.
const liftX = (x) => {
  if (x >= P) return null
  const c = mod(x * x * x + 7n)
  const y = power(c, (P + 1n) / 4n)
  if ((y * y) % P !== c) return null
  return { x, y: y % 2n === 0n ? y : P - y }
}

const sha256 = (...chunks) => {
  const hash = createHash('sha256')
  for (const chunk of chunks) hash.update(chunk)
  return hash.digest()
}
const CHALLENGE_TAG = sha256('BIP0340/challenge')

// Whether `hex` is a public key as nostr's PublicKey::from_hex takes one:
// canonical lowercase and an x on the curve.
export const pubkeyValid = (hex) => typeof hex === 'string' && HEX64.test(hex) && liftX(BigInt(`0x${hex}`)) !== null

// Whether `signature` (128 hex) is `pubkey`'s (64 hex) over the 32-byte `message`.
export const verifySchnorr = (signature, message, pubkey) => {
  if (!/^[0-9a-f]{128}$/.test(signature) || !HEX64.test(pubkey) || message.length !== 32) return false
  const point = liftX(BigInt(`0x${pubkey}`))
  const r = BigInt(`0x${signature.slice(0, 64)}`)
  const s = BigInt(`0x${signature.slice(64)}`)
  if (!point || r >= P || s >= N) return false
  const digest = sha256(CHALLENGE_TAG, CHALLENGE_TAG, Buffer.from(signature.slice(0, 64), 'hex'), Buffer.from(pubkey, 'hex'), message)
  const e = mod(BigInt(`0x${digest.toString('hex')}`), N)
  const R = add(multiply(G, s), multiply(point, N - e))
  return Boolean(R) && R.y % 2n === 0n && R.x === r
}

// NIP-OA conditions as buzz_sdk::nip_oa validates them: empty, or clauses
// joined by & with canonical decimals in range.
const CLAUSE = /^(kind=|created_at[<>])(0|[1-9][0-9]*)$/
const conditionsValid = (conditions) =>
  conditions === '' ||
  conditions.split('&').every((clause) => {
    const match = CLAUSE.exec(clause)
    return Boolean(match) && Number(match[2]) <= (match[1] === 'kind=' ? 65535 : 4294967295)
  })

// The owner attestation (NIP-OA) in BUZZ_AUTH_TAG, checked the way the buzz CLI
// does before it ever connects: strict JSON ["auth", owner, conditions, sig], the
// owner's signature over sha256("nostr:agent-auth:<agent>:<conditions>").
// { owner, conditions, json } when it holds for `agent`, else { problem }.
export const checkAuthTag = (text, agent) => {
  let tag
  try {
    tag = JSON.parse(String(text || '').trim())
  } catch {
    return { problem: '不是 JSON 数组：要原样粘贴 Copy ownership proof 复制的内容' }
  }
  if (!Array.isArray(tag) || tag.length !== 4 || tag.some((field) => typeof field !== 'string') || tag[0] !== 'auth')
    return { problem: '格式不对：应为 ["auth", owner 公钥, 条件, 签名]' }
  const [, owner, conditions, signature] = tag
  if (!HEX64.test(owner)) return { problem: 'owner 公钥应为 64 位小写 hex' }
  if (!/^[0-9a-f]{128}$/.test(signature)) return { problem: '签名应为 128 位小写 hex' }
  if (!conditionsValid(conditions)) return { problem: `条件 ${JSON.stringify(conditions)} 不合 NIP-OA 的写法` }
  if (owner === agent) return { problem: 'owner 和 agent 是同一个公钥' }
  const message = sha256(`nostr:agent-auth:${agent}:${conditions}`)
  if (!verifySchnorr(signature, message, owner))
    return { problem: `签名对不上：这份授权不是给 ${agent} 签的（在 Desktop 里粘贴的是别的公钥？）` }
  return { owner, conditions, json: JSON.stringify(tag) }
}

const taggedHash = (tag, ...chunks) => sha256(tag, tag, ...chunks)
const AUX_TAG = sha256('BIP0340/aux')
const NONCE_TAG = sha256('BIP0340/nonce')
const bytes32 = (value) => Buffer.from(value.toString(16).padStart(64, '0'), 'hex')
const numberOf = (bytes) => BigInt(`0x${bytes.toString('hex')}`)

// BIP-340 signature (128 hex) of the 32-byte `message` by a hex or nsec private
// key. `aux` is the fresh randomness the nonce mixes in; tests pass fixed bytes.
export const signSchnorr = (message, privateKey, aux = randomBytes(32)) => {
  const secret = secretOf(privateKey)
  const scalar = secret ? numberOf(secret) : 0n
  if (scalar <= 0n || scalar >= N) throw new Error('私钥无效')
  if (message.length !== 32 || aux.length !== 32) throw new Error('消息和 aux 都必须是 32 字节')
  const point = multiply(G, scalar)
  const d = point.y % 2n === 0n ? scalar : N - scalar
  const pubkey = bytes32(point.x)
  const mask = taggedHash(AUX_TAG, aux)
  const masked = Buffer.from(bytes32(d).map((byte, index) => byte ^ mask[index]))
  const nonce = mod(numberOf(taggedHash(NONCE_TAG, masked, pubkey, message)), N)
  if (nonce === 0n) throw new Error('nonce 为 0')
  const R = multiply(G, nonce)
  const k = R.y % 2n === 0n ? nonce : N - nonce
  const e = mod(numberOf(taggedHash(CHALLENGE_TAG, bytes32(R.x), pubkey, message)), N)
  return Buffer.concat([bytes32(R.x), bytes32(mod(k + e * d, N))]).toString('hex')
}

// NIP-01: the id is sha256 of [0, pubkey, created_at, kind, tags, content].
export const eventId = ({ pubkey, created_at, kind, tags, content }) =>
  sha256(JSON.stringify([0, pubkey, created_at, kind, tags, content])).toString('hex')

// A signed event by `privateKey`, which also gives its pubkey.
export const signEvent = ({ kind, content = '', tags = [], created_at = Math.floor(Date.now() / 1000) }, privateKey, aux) => {
  const pubkey = pubkeyFromPrivateKey(privateKey)
  if (!pubkey) throw new Error('私钥无效')
  const event = { pubkey, created_at, kind, tags, content }
  const id = eventId(event)
  return { id, ...event, sig: signSchnorr(Buffer.from(id, 'hex'), privateKey, aux) }
}

// NIP-44 v2, for the provider's nip44_encrypt/decrypt and NIP-AE engram d tags
// (block/buzz docs/local-credential-provider.md). Node's crypto has every
// primitive: ECDH on secp256k1, HMAC, ChaCha20.

// HKDF-extract(salt "nip44-v2", shared x); symmetric between the two keys.
export const conversationKey = (privateKey, peer) => {
  const secret = secretOf(privateKey)
  if (!secret || !HEX64.test(String(peer))) throw new Error('私钥或对方公钥无效')
  const ecdh = createECDH('secp256k1')
  ecdh.setPrivateKey(secret)
  // computeSecret gives the shared point's x, whichever y the peer key lifts to.
  const shared = ecdh.computeSecret(Buffer.from(`02${peer}`, 'hex'))
  return createHmac('sha256', 'nip44-v2').update(shared).digest()
}

// HKDF-expand(conversation key, nonce, 76): ChaCha20 key and nonce, HMAC key.
const messageKeys = (key, nonce) => {
  let block = Buffer.alloc(0)
  const out = []
  for (let counter = 1; counter <= 3; counter += 1) {
    block = createHmac('sha256', key).update(Buffer.concat([block, nonce, Buffer.from([counter])])).digest()
    out.push(block)
  }
  const keys = Buffer.concat(out)
  return { chachaKey: keys.subarray(0, 32), chachaNonce: keys.subarray(32, 44), hmacKey: keys.subarray(44, 76) }
}

const paddedLength = (length) => {
  if (length <= 32) return 32
  const next = 2 ** (Math.floor(Math.log2(length - 1)) + 1)
  const chunk = next <= 256 ? 32 : next / 8
  return chunk * (Math.floor((length - 1) / chunk) + 1)
}

const chacha = (key, nonce, data) => {
  // OpenSSL's chacha20 IV: a 32-bit little-endian block counter, then the nonce.
  const cipher = createCipheriv('chacha20', key, Buffer.concat([Buffer.alloc(4), nonce]))
  return Buffer.concat([cipher.update(data), cipher.final()])
}

export const nip44Encrypt = (key, plaintext, nonce = randomBytes(32)) => {
  const text = Buffer.from(String(plaintext), 'utf8')
  if (text.length < 1 || text.length > 65535) throw new Error('明文长度要在 1 到 65535 字节之间')
  const padded = Buffer.alloc(2 + paddedLength(text.length))
  padded.writeUInt16BE(text.length, 0)
  text.copy(padded, 2)
  const { chachaKey, chachaNonce, hmacKey } = messageKeys(key, nonce)
  const ciphertext = chacha(chachaKey, chachaNonce, padded)
  const mac = createHmac('sha256', hmacKey).update(Buffer.concat([nonce, ciphertext])).digest()
  return Buffer.concat([Buffer.from([2]), nonce, ciphertext, mac]).toString('base64')
}

export const nip44Decrypt = (key, payload) => {
  const text = String(payload)
  if (text.length < 132 || text.length > 87472 || text.startsWith('#')) throw new Error('不是 NIP-44 v2 密文')
  const data = Buffer.from(text, 'base64')
  if (data.length < 99 || data.length > 65603 || data[0] !== 2) throw new Error('不是 NIP-44 v2 密文')
  const nonce = data.subarray(1, 33)
  const ciphertext = data.subarray(33, data.length - 32)
  const { chachaKey, chachaNonce, hmacKey } = messageKeys(key, nonce)
  const mac = createHmac('sha256', hmacKey).update(Buffer.concat([nonce, ciphertext])).digest()
  if (!timingSafeEqual(mac, data.subarray(data.length - 32))) throw new Error('MAC 不对')
  const padded = chacha(chachaKey, chachaNonce, ciphertext)
  const length = padded.readUInt16BE(0)
  if (length < 1 || padded.length !== 2 + paddedLength(length)) throw new Error('填充不对')
  return padded.subarray(2, 2 + length).toString('utf8')
}

// NIP-AE: an engram's d tag, HMAC-SHA256(K_c, "agent-memory/v1/d-tag" || 0x00 ||
// slug), for a slug of the NIP-AE grammar only (buzz-core engram.rs).
const SLUG = /^mem\/[a-z0-9][a-z0-9_-]{0,63}(\/[a-z0-9][a-z0-9_-]{0,63})*$/
export const engramSlugValid = (slug) => slug === 'core' || (typeof slug === 'string' && slug.length <= 255 && SLUG.test(slug))
export const engramDTag = (key, slug) =>
  createHmac('sha256', key).update(Buffer.concat([Buffer.from('agent-memory/v1/d-tag'), Buffer.from([0]), Buffer.from(slug)])).digest('hex')
