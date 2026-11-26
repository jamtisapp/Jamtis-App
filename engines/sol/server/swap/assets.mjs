// The eight assets the swap card offers, and a strict address check per chain.
// A payout or refund address that fails here never reaches a provider: a typo
// caught here is a swap that cannot be sent to nowhere.
//
// Checks are format + checksum, never network lookups:
//   XMR  mainnet standard address or subaddress (prefix 18 / 42), Keccak checksum
//   BTC  base58check P2PKH/P2SH, or bech32 / bech32m segwit (bc1)
//   LTC  base58check L / M / 3, or bech32 / bech32m segwit (ltc1)
//   ZEC  transparent t1 / t3 (base58check); sapling zs1 (bech32); unified u1 (bech32m)
//   ETH  0x + 40 hex; mixed case must pass EIP-55
//   SOL, USDC (SPL on Solana)  base58 of exactly 32 bytes
//   NEAR named account (2-64 chars) or a 64-hex implicit account

import crypto from 'node:crypto'
import bs58 from 'bs58'

export const ASSETS = Object.freeze({
  BTC: { ticker: 'BTC', name: 'Bitcoin', chain: 'btc', network: 'Bitcoin', decimals: 8 },
  SOL: { ticker: 'SOL', name: 'Solana', chain: 'sol', network: 'Solana', decimals: 9 },
  USDC: { ticker: 'USDC', name: 'USD Coin', chain: 'sol', network: 'Solana (SPL)', decimals: 6 },
  ZEC: { ticker: 'ZEC', name: 'Zcash', chain: 'zec', network: 'Zcash', decimals: 8 },
  NEAR: { ticker: 'NEAR', name: 'NEAR', chain: 'near', network: 'NEAR', decimals: 24 },
  XMR: { ticker: 'XMR', name: 'Monero', chain: 'xmr', network: 'Monero', decimals: 12 },
  ETH: { ticker: 'ETH', name: 'Ether', chain: 'eth', network: 'Ethereum', decimals: 18 },
  LTC: { ticker: 'LTC', name: 'Litecoin', chain: 'ltc', network: 'Litecoin', decimals: 8 },
})
export const ASSET_IDS = Object.freeze(Object.keys(ASSETS))

// ---------- hashes ----------

const sha256 = (b) => crypto.createHash('sha256').update(b).digest()
const sha256d = (b) => sha256(sha256(b))

const MASK = (1n << 64n) - 1n
const RC = [0x1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n, 0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n]
const ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]]
const rotl = (v, n) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK)

/** Keccak-256 (the pre-NIST padding Ethereum and Monero use). Small inputs only; BigInt lanes. */
export function keccak256(input) {
  const msg = Buffer.from(input)
  const rate = 136
  const padded = Buffer.alloc(Math.ceil((msg.length + 1) / rate) * rate)
  msg.copy(padded)
  padded[msg.length] ^= 0x01
  padded[padded.length - 1] ^= 0x80
  const A = new Array(25).fill(0n)
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i += 1) A[i] ^= padded.readBigUInt64LE(off + i * 8)
    for (let round = 0; round < 24; round += 1) {
      const C = [0, 1, 2, 3, 4].map((x) => A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20])
      for (let x = 0; x < 5; x += 1) {
        const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1)
        for (let y = 0; y < 5; y += 1) A[x + 5 * y] ^= D
      }
      const B = new Array(25)
      for (let x = 0; x < 5; x += 1) for (let y = 0; y < 5; y += 1) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], ROT[x][y])
      for (let x = 0; x < 5; x += 1) for (let y = 0; y < 5; y += 1) A[x + 5 * y] = B[x + 5 * y] ^ (~B[((x + 1) % 5) + 5 * y] & MASK & B[((x + 2) % 5) + 5 * y])
      A[0] ^= RC[round]
    }
  }
  const out = Buffer.alloc(32)
  for (let i = 0; i < 4; i += 1) out.writeBigUInt64LE(A[i], i * 8)
  return out
}

// ---------- encodings ----------

function base58check(s) {
  let raw
  try {
    raw = Buffer.from(bs58.decode(s))
  } catch {
    return null
  }
  if (raw.length < 5) return null
  const body = raw.subarray(0, -4)
  return sha256d(body).subarray(0, 4).equals(raw.subarray(-4)) ? body : null
}

const B32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
  let chk = 1
  for (const v of values) {
    const top = chk >>> 25
    chk = ((chk & 0x1ffffff) << 5) ^ v
    for (let i = 0; i < 5; i += 1) if ((top >>> i) & 1) chk ^= G[i]
  }
  return chk >>> 0
}
/** { hrp, data (5-bit words without checksum), variant } or null. `maxLen` 0 = no limit (Zcash unified addresses are long). */
export function bech32Decode(s, maxLen = 90) {
  if (typeof s !== 'string' || (maxLen && s.length > maxLen)) return null
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return null
  const str = s.toLowerCase()
  const pos = str.lastIndexOf('1')
  if (pos < 1 || pos + 7 > str.length) return null
  const hrp = str.slice(0, pos)
  const data = []
  for (const ch of str.slice(pos + 1)) {
    const v = B32.indexOf(ch)
    if (v < 0) return null
    data.push(v)
  }
  const expanded = [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31), ...data]
  const pm = polymod(expanded)
  const variant = pm === 1 ? 'bech32' : pm === 0x2bc830a3 ? 'bech32m' : null
  if (!variant) return null
  return { hrp, data: data.slice(0, -6), variant }
}
function convertBits(data, from, to) {
  let acc = 0
  let bits = 0
  const out = []
  for (const v of data) {
    acc = (acc << from) | v
    bits += from
    while (bits >= to) {
      bits -= to
      out.push((acc >> bits) & ((1 << to) - 1))
    }
  }
  if (bits >= from || ((acc << (to - bits)) & ((1 << to) - 1))) return null
  return out
}
function segwit(s, hrp) {
  const d = bech32Decode(s)
  if (!d || d.hrp !== hrp || d.data.length < 1) return false
  const version = d.data[0]
  const prog = convertBits(d.data.slice(1), 5, 8)
  if (!prog || version > 16 || prog.length < 2 || prog.length > 40) return false
  if (version === 0) return d.variant === 'bech32' && (prog.length === 20 || prog.length === 32)
  return d.variant === 'bech32m'
}

// ---------- Monero (mirrors engines/xmr/web/js/changenow-widget.js isMainnetAddress, plus the checksum) ----------

const XMR_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const XMR_MAINNET_PREFIXES = new Set([18, 42])
/** True only for a mainnet standard address or subaddress with a valid Keccak checksum. Integrated addresses (106 chars) are refused. */
export function isMainnetXmrAddress(address) {
  const a = String(address ?? '')
  if (a.length !== 95) return false
  const bytes = []
  for (let i = 0; i < 95; i += 11) {
    const chunk = a.slice(i, i + 11)
    const size = chunk.length === 11 ? 8 : chunk.length === 7 ? 5 : -1
    if (size < 0) return false
    let num = 0n
    for (const ch of chunk) {
      const v = XMR_ALPHABET.indexOf(ch)
      if (v < 0) return false
      num = num * 58n + BigInt(v)
    }
    if (num >= 1n << BigInt(8 * size)) return false
    for (let k = size - 1; k >= 0; k -= 1) bytes.push(Number((num >> BigInt(8 * k)) & 0xffn))
  }
  const buf = Buffer.from(bytes)
  if (!XMR_MAINNET_PREFIXES.has(buf[0])) return false
  return keccak256(buf.subarray(0, 65)).subarray(0, 4).equals(buf.subarray(65, 69))
}

// ---------- per chain ----------

function isEthAddress(a) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return false
  const hex = a.slice(2)
  if (hex === hex.toLowerCase() || hex === hex.toUpperCase()) return true
  const h = keccak256(Buffer.from(hex.toLowerCase(), 'ascii')).toString('hex')
  for (let i = 0; i < 40; i += 1) {
    const c = hex[i]
    if (/[a-f]/.test(c) && parseInt(h[i], 16) >= 8) return false
    if (/[A-F]/.test(c) && parseInt(h[i], 16) < 8) return false
  }
  return true
}
function isSolanaAddress(a) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) return false
  try {
    return bs58.decode(a).length === 32
  } catch {
    return false
  }
}
const isNearAccount = (a) => /^[0-9a-f]{64}$/.test(a) || (a.length >= 2 && a.length <= 64 && /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(a))

const CHECKS = {
  xmr: isMainnetXmrAddress,
  btc: (a) => (/^(bc1|BC1)/.test(a) ? segwit(a, 'bc') : ((b) => !!b && b.length === 21 && (b[0] === 0x00 || b[0] === 0x05))(base58check(a))),
  ltc: (a) => (/^(ltc1|LTC1)/.test(a) ? segwit(a, 'ltc') : ((b) => !!b && b.length === 21 && [0x30, 0x32, 0x05].includes(b[0]))(base58check(a))),
  zec: (a) => {
    if (/^t[13]/.test(a)) {
      const b = base58check(a)
      return !!b && b.length === 22 && b[0] === 0x1c && (b[1] === 0xb8 || b[1] === 0xbd)
    }
    if (a.startsWith('zs1')) {
      const d = bech32Decode(a, 0)
      return !!d && d.hrp === 'zs' && d.variant === 'bech32' && a.length === 78
    }
    if (a.startsWith('u1')) {
      const d = bech32Decode(a, 0)
      return !!d && d.hrp === 'u' && d.variant === 'bech32m' && a.length >= 100 && a.length <= 1000
    }
    return false
  },
  eth: isEthAddress,
  sol: isSolanaAddress,
  near: isNearAccount,
}

/** True when `address` is a well-formed mainnet address for `asset`'s chain. */
export function isValidAddress(asset, address) {
  const a = ASSETS[asset]
  if (!a || typeof address !== 'string') return false
  const s = address.trim()
  if (s !== address || s.length < 2 || s.length > 1000) return false
  return CHECKS[a.chain](s)
}

/** Throws a user-facing error unless `address` is valid for `asset`. `role` is 'destination' or 'refund'. */
export function assertAddress(asset, address, role) {
  if (!isValidAddress(asset, address)) {
    const net = ASSETS[asset]?.network ?? asset
    const extra = asset === 'XMR' ? ' (a mainnet address starting with 4 or 8; integrated addresses are not accepted)' : ''
    throw Object.assign(new Error(`The ${role} address is not a valid ${net} address${extra}.`), { status: 400, code: `bad_${role}` })
  }
}

// Placeholder payout / refund addresses for price-only quotes, so the user's
// own addresses are sent to a provider only when they create a swap. Each is
// a well-formed address nobody holds a key for (all-zero hashes), and a
// price-only (dry) quote never opens a deposit address anyway.
function b58check(version) {
  const body = Buffer.concat([Buffer.from(version), Buffer.alloc(20)])
  return bs58.encode(Buffer.concat([body, sha256d(body).subarray(0, 4)]))
}
export const PLACEHOLDER = Object.freeze({
  BTC: b58check([0x00]),
  LTC: b58check([0x30]),
  ZEC: b58check([0x1c, 0xb8]),
  SOL: '1nc1nerator11111111111111111111111111111111',
  USDC: '1nc1nerator11111111111111111111111111111111',
  ETH: '0x1111111111111111111111111111111111111111',
  NEAR: '0000000000000000000000000000000000000000000000000000000000000000',
  XMR: null,
})
