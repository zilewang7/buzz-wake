import { HEX64 } from './constants.js'

// Public keys as people paste them: npub1… (NIP-19 bech32) or 64 hex.
// Just enough BIP-173, as in buzz-wake's lib/nostr-key.mjs.

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]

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

// Regroups `from`-bit values into `to`-bit ones; null when padding is left over.
const regroup = (values, from, to, pad) => {
  const out = []
  let buffer = 0
  let bits = 0
  for (const value of values) {
    buffer = ((buffer << from) | value) & 0xffff
    bits += from
    while (bits >= to) {
      bits -= to
      out.push((buffer >> bits) & ((1 << to) - 1))
    }
  }
  if (pad && bits > 0) out.push((buffer << (to - bits)) & ((1 << to) - 1))
  else if (!pad && (bits >= from || ((buffer << (to - bits)) & ((1 << to) - 1)) !== 0)) return null
  return out
}

// The 64-hex public key in what someone pasted, or null.
export const pubkeyFrom = (text) => {
  const value = String(text || '').trim().toLowerCase().replace(/^nostr:/, '')
  if (HEX64.test(value)) return value
  if (!value.startsWith('npub1')) return null
  const words = [...value.slice('npub1'.length)].map((char) => CHARSET.indexOf(char))
  if (words.length < 6 || words.includes(-1) || polymod([...hrpExpand('npub'), ...words]) !== 1) return null
  const bytes = regroup(words.slice(0, -6), 5, 8, false)
  return bytes?.length === 32 ? bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('') : null
}

export const npubOf = (hex) => {
  const bytes = hex.match(/../g).map((pair) => parseInt(pair, 16))
  const words = regroup(bytes, 8, 5, true)
  const checksum = polymod([...hrpExpand('npub'), ...words, 0, 0, 0, 0, 0, 0]) ^ 1
  const check = [0, 1, 2, 3, 4, 5].map((index) => (checksum >> (5 * (5 - index))) & 31)
  return `npub1${[...words, ...check].map((word) => CHARSET[word]).join('')}`
}

// "npub1abcd…wxyz", for someone without a name.
export const shortNpub = (hex) => {
  const npub = npubOf(hex)
  return `${npub.slice(0, 9)}…${npub.slice(-4)}`
}
