// The Solana side of the one-tap on-ramp (docs/onramp.md), kept to what the
// server must do itself: check that a string is a Solana address, find the
// associated token account a USDC transfer lands in, and proxy the two RPC
// reads the browser needs so it never talks to an RPC node directly.
//
// No Solana library: an address is 32 bytes in base58, an associated token
// account is a program-derived address (sha256 plus an "off the ed25519
// curve" test), and the RPC is JSON over HTTP. Each is a few lines, and none
// of it signs or holds anything: the user's wallet builds and signs the
// transfer, the server only answers questions about public state.

import crypto from 'node:crypto'

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const INDEX = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]))

/** Bitcoin-alphabet base58 (Solana's), not Monero's block base58. */
export function base58Decode(s) {
  const str = String(s ?? '')
  if (!str || str.length > 64) return null
  let n = 0n
  for (const c of str) {
    const v = INDEX.get(c)
    if (v === undefined) return null
    n = n * 58n + v
  }
  const bytes = []
  while (n > 0n) {
    bytes.push(Number(n & 0xffn))
    n >>= 8n
  }
  for (const c of str) {
    if (c !== '1') break
    bytes.push(0)
  }
  return Buffer.from(bytes.reverse())
}

export function base58Encode(buf) {
  const b = Buffer.from(buf)
  let n = BigInt(`0x${b.toString('hex') || '0'}`)
  let out = ''
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out
    n /= 58n
  }
  for (const byte of b) {
    if (byte !== 0) break
    out = `1${out}`
  }
  return out
}

/** A Solana account address: base58 of exactly 32 bytes, in canonical form. */
export function isSolanaAddress(s) {
  const b = base58Decode(s)
  return b !== null && b.length === 32 && base58Encode(b) === s
}

// ---------- ed25519 "is this on the curve", for program-derived addresses ----------

const P = 2n ** 255n - 19n
const mod = (a) => ((a % P) + P) % P
function pow(b, e) {
  let r = 1n
  b = mod(b)
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P
    b = (b * b) % P
    e >>= 1n
  }
  return r
}
const D = mod(-121665n * pow(121666n, P - 2n))

/**
 * Whether 32 bytes decompress to an ed25519 point, the same test as
 * curve25519-dalek's decompress (which Solana's create_program_address uses):
 * y from the low 255 bits, then x^2 = (y^2 - 1) / (d y^2 + 1) must have a root.
 */
export function isOnCurve(bytes) {
  const b = Buffer.from(bytes)
  if (b.length !== 32) return false
  const le = Buffer.from(b)
  le[31] &= 0x7f
  const y = mod(BigInt(`0x${Buffer.from(le).reverse().toString('hex')}`))
  const yy = (y * y) % P
  const u = mod(yy - 1n)
  const v = mod(D * yy + 1n)
  const v3 = (((v * v) % P) * v) % P
  const v7 = (((v3 * v3) % P) * v) % P
  const x = (((u * v3) % P) * pow((u * v7) % P, (P - 5n) / 8n)) % P
  const vxx = (v * ((x * x) % P)) % P
  // A root exists when v x^2 = u, or = -u (then x * sqrt(-1) is the root).
  return vxx === u || vxx === mod(-u)
}

export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const ASSOCIATED_TOKEN_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
/** USDC on Solana mainnet (Circle). Overridable for a devnet test (docs/deploy.md). */
export const USDC_MAINNET_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

/** Solana's find_program_address: the highest bump whose hash is off the curve. */
export function findProgramAddress(seeds, programId) {
  const program = base58Decode(programId)
  for (let bump = 255; bump >= 0; bump -= 1) {
    const h = crypto.createHash('sha256')
    for (const s of seeds) h.update(s)
    h.update(Buffer.from([bump]))
    h.update(program)
    h.update(Buffer.from('ProgramDerivedAddress', 'utf8'))
    const out = h.digest()
    if (!isOnCurve(out)) return { address: base58Encode(out), bump }
  }
  throw new Error('no program address found')
}

/** The associated token account of `owner` for `mint` (classic token program). */
export function associatedTokenAddress(owner, mint) {
  return findProgramAddress([base58Decode(owner), base58Decode(TOKEN_PROGRAM_ID), base58Decode(mint)], ASSOCIATED_TOKEN_PROGRAM_ID).address
}

// ---------- the RPC proxy ----------

/**
 * The two reads the browser needs, through the server: a recent blockhash
 * (cached, so a burst of users costs one upstream call per window) and
 * whether an account exists. `rpc` is (method, params) => result; the default
 * posts JSON-RPC to `url`. A global budget on upstream calls keeps one busy
 * page from spending the RPC provider's quota.
 */
export class SolanaProxy {
  constructor({ url = '', rpc = null, now = Date.now, blockhashTtlMs = 10_000, accountTtlMs = 30_000, upstreamPerMinute = 120 } = {}) {
    this.url = url
    this.rpc = rpc ?? (url ? (method, params) => jsonRpc(url, method, params) : null)
    this.now = now
    this.blockhashTtlMs = blockhashTtlMs
    this.accountTtlMs = accountTtlMs
    this.upstreamPerMinute = upstreamPerMinute
    this.cache = new Map()
    this.calls = []
  }

  get configured() {
    return typeof this.rpc === 'function'
  }

  async #call(method, params) {
    if (!this.configured) throw Object.assign(new Error('no Solana RPC is configured on this server'), { status: 503 })
    const t = this.now()
    this.calls = this.calls.filter((c) => c > t - 60_000)
    if (this.calls.length >= this.upstreamPerMinute) throw Object.assign(new Error('the Solana RPC proxy is busy; retry in a minute'), { status: 503 })
    this.calls.push(t)
    try {
      return await this.rpc(method, params)
    } catch (err) {
      throw Object.assign(new Error(`the Solana RPC did not answer: ${String(err?.message ?? err).slice(0, 120)}`), { status: 502 })
    }
  }

  async #cached(key, ttl, fn) {
    const hit = this.cache.get(key)
    if (hit && hit.at > this.now() - ttl) return hit.value
    const value = await fn()
    if (this.cache.size > 5_000) this.cache.clear()
    this.cache.set(key, { at: this.now(), value })
    return value
  }

  async blockhash() {
    return this.#cached('blockhash', this.blockhashTtlMs, async () => {
      const r = await this.#call('getLatestBlockhash', [{ commitment: 'confirmed' }])
      const v = r?.value ?? {}
      if (typeof v.blockhash !== 'string' || !isSolanaAddress(v.blockhash) || !Number.isSafeInteger(Number(v.lastValidBlockHeight))) {
        throw Object.assign(new Error('the Solana RPC returned a malformed blockhash'), { status: 502 })
      }
      return { blockhash: v.blockhash, lastValidBlockHeight: Number(v.lastValidBlockHeight) }
    })
  }

  /** Whether `owner`'s associated token account for `mint` exists. */
  async tokenAccount(owner, mint) {
    const ata = associatedTokenAddress(owner, mint)
    return this.#cached(`ata:${ata}`, this.accountTtlMs, async () => {
      const r = await this.#call('getAccountInfo', [ata, { encoding: 'base64', commitment: 'confirmed' }])
      return { exists: Boolean(r && r.value), ata }
    })
  }
}

async function jsonRpc(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = await res.json()
  if (body.error) throw new Error(String(body.error.message ?? 'rpc error'))
  return body.result
}
