// Full Monero address decoding: Monero's block base58, the network prefix and
// the Keccak-256 checksum. server/wallet.js's looksLikeMoneroAddress checks
// shape only (first character, length, alphabet) because the wallet is the
// final authority there. Offline tools have no wallet to ask, so they need the
// checksum: a typo in a vault address that passes a shape check sends the
// reserve nowhere.
//
// Keccak-256 here is the original Keccak (padding 0x01), which is what Monero
// uses. It is NOT SHA3-256 (padding 0x06), so node:crypto's sha3-256 gives a
// different digest and cannot be used.

const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
]
// ROT[x][y]
const ROT = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
]
const MASK = (1n << 64n) - 1n
const rotl = (v, n) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK)

function keccakF(A) {
  for (let round = 0; round < 24; round++) {
    const C = new Array(5)
    for (let x = 0; x < 5; x++) C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20]
    for (let x = 0; x < 5; x++) {
      const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1)
      for (let y = 0; y < 5; y++) A[x + 5 * y] ^= D
    }
    const B = new Array(25)
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], ROT[x][y])
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        A[x + 5 * y] = B[x + 5 * y] ^ (~B[((x + 1) % 5) + 5 * y] & MASK & B[((x + 2) % 5) + 5 * y])
      }
    }
    A[0] ^= RC[round]
  }
}

/** Keccak-256 (Monero's cn_fast_hash) of a byte array. Returns a Uint8Array(32). */
export function keccak256(input) {
  const msg = Uint8Array.from(input)
  const rate = 136
  const padLen = rate - (msg.length % rate)
  const padded = new Uint8Array(msg.length + padLen)
  padded.set(msg)
  padded[msg.length] ^= 0x01
  padded[padded.length - 1] ^= 0x80
  const A = new Array(25).fill(0n)
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n
      for (let b = 7; b >= 0; b--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + b])
      A[i] ^= lane
    }
    keccakF(A)
  }
  const out = new Uint8Array(32)
  for (let i = 0; i < 4; i++) {
    let lane = A[i]
    for (let b = 0; b < 8; b++) {
      out[i * 8 + b] = Number(lane & 0xffn)
      lane >>= 8n
    }
  }
  return out
}

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
/** Characters needed to encode 0..8 bytes in Monero's block base58. */
const ENCODED_BLOCK_SIZES = [0, 2, 3, 5, 6, 7, 9, 10, 11]

function decodeBlock(chunk, size) {
  let num = 0n
  for (const ch of chunk) {
    const d = ALPHABET.indexOf(ch)
    if (d < 0) throw new Error('not base58')
    num = num * 58n + BigInt(d)
  }
  if (num >= 1n << BigInt(8 * size)) throw new Error('base58 block overflows')
  const out = new Uint8Array(size)
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(num & 0xffn)
    num >>= 8n
  }
  return out
}

function encodeBlock(bytes) {
  let num = 0n
  for (const b of bytes) num = (num << 8n) | BigInt(b)
  const size = ENCODED_BLOCK_SIZES[bytes.length]
  let s = ''
  for (let i = 0; i < size; i++) {
    s = ALPHABET[Number(num % 58n)] + s
    num /= 58n
  }
  return s
}

/** Monero block base58 to bytes. Throws on anything malformed. */
export function base58Decode(str) {
  const s = String(str)
  const full = Math.floor(s.length / 11)
  const rest = s.length % 11
  const lastSize = ENCODED_BLOCK_SIZES.indexOf(rest)
  if (rest > 0 && lastSize <= 0) throw new Error('base58 length is impossible')
  const parts = []
  for (let i = 0; i < full; i++) parts.push(decodeBlock(s.slice(i * 11, i * 11 + 11), 8))
  if (rest > 0) parts.push(decodeBlock(s.slice(full * 11), lastSize))
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

export function base58Encode(bytes) {
  const b = Uint8Array.from(bytes)
  let s = ''
  for (let i = 0; i < b.length; i += 8) s += encodeBlock(b.subarray(i, Math.min(i + 8, b.length)))
  return s
}

/** Address prefixes (the first varint), per network and kind. All fit in one byte. */
export const ADDRESS_PREFIXES = {
  mainnet: { standard: 18, integrated: 19, subaddress: 42 },
  stagenet: { standard: 24, integrated: 25, subaddress: 36 },
  testnet: { standard: 53, integrated: 54, subaddress: 63 },
}

const BY_PREFIX = new Map()
for (const [network, kinds] of Object.entries(ADDRESS_PREFIXES)) {
  for (const [kind, prefix] of Object.entries(kinds)) BY_PREFIX.set(prefix, { network, kind })
}

/**
 * Decode and verify a Monero address. Returns
 * `{ ok: true, network, kind, prefix, spendPublicKey, viewPublicKey }` (keys as hex)
 * or `{ ok: false, reason }`. A regtest chain formats addresses as mainnet.
 */
export function decodeAddress(address) {
  const a = String(address ?? '').trim()
  if (a.length !== 95 && a.length !== 106) {
    return { ok: false, reason: `a Monero address is 95 characters (106 integrated); this is ${a.length}` }
  }
  let bytes
  try {
    bytes = base58Decode(a)
  } catch (err) {
    return { ok: false, reason: `not Monero base58 (${err.message})` }
  }
  const prefix = bytes[0]
  const meta = BY_PREFIX.get(prefix)
  if (!meta) return { ok: false, reason: `unknown address prefix ${prefix}` }
  const bodyLen = meta.kind === 'integrated' ? 72 : 64
  if (bytes.length !== 1 + bodyLen + 4) return { ok: false, reason: 'wrong decoded length for this address kind' }
  const payload = bytes.subarray(0, 1 + bodyLen)
  const want = keccak256(payload).subarray(0, 4)
  const got = bytes.subarray(1 + bodyLen)
  for (let i = 0; i < 4; i++) {
    if (want[i] !== got[i]) return { ok: false, reason: 'checksum does not match: a character is wrong' }
  }
  const hex = (u) => Buffer.from(u).toString('hex')
  return {
    ok: true,
    network: meta.network,
    kind: meta.kind,
    prefix,
    spendPublicKey: hex(bytes.subarray(1, 33)),
    viewPublicKey: hex(bytes.subarray(33, 65)),
  }
}

/** Build a standard or sub address from two 32-byte public keys (tests and fixtures). */
export function encodeAddress({ network, kind = 'standard', spendPublicKey, viewPublicKey }) {
  const prefix = ADDRESS_PREFIXES[network]?.[kind]
  if (prefix === undefined || kind === 'integrated') throw new Error('unsupported network or kind')
  const body = new Uint8Array(65)
  body[0] = prefix
  body.set(Buffer.from(spendPublicKey, 'hex'), 1)
  body.set(Buffer.from(viewPublicKey, 'hex'), 33)
  const check = keccak256(body).subarray(0, 4)
  const all = new Uint8Array(69)
  all.set(body)
  all.set(check, 65)
  return base58Encode(all)
}
