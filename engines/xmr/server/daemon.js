/**
 * A very small monerod client, existing for one reason: to ask the network what
 * a transaction currently costs before we have paid for any.
 *
 * The fee meter learns the true cost of a payout by watching real payouts, which
 * is the right way to price an exit. But it cannot watch a payout that has not
 * happened yet, so a brand new book has no data and falls back to a constant.
 * That constant was measured at 0.0005 XMR against a real payout cost of
 * 0.00261 XMR on the private chain: every early exit lost money, 0.179 XMR
 * across 97 of them in one drill.
 *
 * The obvious patch would be to raise the constant to the measured figure. That
 * would be wrong. Those numbers come from a regtest chain, and Monero's fee is
 * dynamic: a typical mainnet transfer at normal priority costs a fraction of
 * what the private chain quoted. Hardcoding a regtest measurement would
 * overcharge every real user, which is a worse failure than the one it fixes,
 * because it is silent and permanent rather than loud and temporary.
 *
 * So instead of guessing, ask. monerod publishes `get_fee_estimate`, which is
 * the same number the wallet uses when it builds a transaction. Multiply it by
 * the size of a payout we have actually measured and the cold start is priced
 * from the live network on whatever chain we are pointed at.
 *
 * monero-wallet-rpc does not expose a fee estimate, which is why this talks to
 * the daemon directly rather than reusing the wallet client.
 */

import { DAEMON_RPC, PAYOUT_TX_BYTES } from './config.js'
import { parseJsonBig } from './jsonbig.js'

/**
 * What monerod's get_info reports for each configured network. `--regtest`
 * runs as FAKECHAIN, which get_info names "fakechain" with all three booleans
 * false; a regtest book must see exactly that, never "mainnet".
 */
export const DAEMON_NETTYPE = {
  mainnet: 'mainnet',
  stagenet: 'stagenet',
  testnet: 'testnet',
  regtest: 'fakechain',
}

/** How long a fee estimate is treated as current. The daemon's own estimate
 *  moves with block weight, not with each request, so polling it per exit
 *  would add latency and load for no extra accuracy. */
const CACHE_MS = 60_000

/**
 * Which fee tier corresponds to how the book actually sends payouts.
 *
 * `get_fee_estimate` returns a `fee` field plus a `fees` array of four tiers.
 * The book sends at the wallet's default priority, and the daemon's `fee` field
 * is that same default, equal to `fees[0]`.
 *
 * This was checked against reality rather than assumed, because the first
 * version of this file assumed tier 1 and was wrong by 3.5x in the direction
 * that overcharges users. Measured on the private chain against 97 real
 * payouts costing 1,333,504 atomic per byte:
 *
 *   tier 0    1,200,000    0.90x   <- the default, and what payouts really use
 *   tier 1    4,700,000    3.52x
 *   tier 2   19,000,000   14.25x
 *   tier 3  240,000,000  179.98x
 *
 * Tier 0 sits slightly under the true cost, because the real fee is computed on
 * transaction weight with a quantisation mask applied, not on raw byte count.
 * The fee meter's margin covers that gap: 1,200,000 with a 20% margin gives
 * 1,440,000, comfortably above the 1,333,504 observed.
 */
const DEFAULT_TIER = 0

/**
 * The band a fee per byte must fall in before it is allowed to price anything.
 *
 * The daemon is reached over unauthenticated plaintext HTTP, so whatever it
 * says sets the minimum buy and every seller's exit fee (red team H3a/H3b). A
 * fake daemon answering `{ "fee": 1e30 }` produced a minimum buy of 42 billion
 * XMR; one answering `{ "fee": 1 }` priced exits at 2400 atomic. Neither is a
 * number any real Monero chain has ever charged.
 *
 * The ceiling: 10,000,000 atomic per byte is about 8x the default tier on the
 * private regtest chain (1,200,000), and at the default PAYOUT_TX_BYTES of
 * 2000 it is 0.02 XMR per payout, which is already the fee meter's own ceiling.
 * A higher figure cannot change what an exit is charged; it can only inflate
 * the minimum buy, which is the H3b freeze.
 *
 * The floor is deliberately loose. The real low-side protection lives in the
 * fee meter (which never charges less than its floor) and the static minimum
 * buy floor; this bound only refuses figures that are not fees at all. Both
 * bounds are reasoned, not measured on mainnet.
 */
export const FEE_PER_BYTE_MIN = 10n
export const FEE_PER_BYTE_MAX = 10_000_000n

/** A Monero block hash is 32 bytes, published as 64 hex characters. Anything
 *  else is not a block hash, and accepting any non-empty string let a fake
 *  daemon fabricate a reorg with a constant like "x" (red team H3d). */
const BLOCK_HASH = /^[0-9a-fA-F]{64}$/

/**
 * Highest tip height accepted from the daemon at all. Mainnet is in the low
 * millions; at one block per two minutes this ceiling is roughly 190 years
 * away. Anything above it is a lie or a bug, and a count of 1e15 accepted once
 * let a single response prune the whole reorg trail (red team H3c). The finer
 * band, relative to what the book last saw, lives in reorg.js.
 */
export const MAX_PLAUSIBLE_HEIGHT = 50_000_000

/** Transport errors that mean the socket died before an answer: safe to retry a read once. */
const STALE_SOCKET_CODES = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE', 'UND_ERR_CLOSED'])

export class DaemonClient {
  /**
   * @param url        monerod JSON-RPC endpoint
   * @param timeoutMs  give up quickly: a slow daemon must not stall an exit,
   *                   because the caller has a working fallback
   * @param minFeePerByte / maxFeePerByte  the plausible band, see above
   */
  constructor({
    url = DAEMON_RPC,
    timeoutMs = 3_000,
    minFeePerByte = FEE_PER_BYTE_MIN,
    maxFeePerByte = FEE_PER_BYTE_MAX,
  } = {}) {
    this.url = url
    this.timeoutMs = timeoutMs
    this.minFeePerByte = BigInt(minFeePerByte)
    this.maxFeePerByte = BigInt(maxFeePerByte)
    this.cached = null
    this.cachedAt = 0
    this.lastError = null
    /** Why the last fee estimate fetch failed; null once one succeeds. */
    this.feeError = null
    this.lastFeeAttemptAt = 0
    /** The last raw figure that fell outside the band, for health. */
    this.lastClamp = null
  }

  /**
   * Every call here is a read, so a request whose socket was reset before any
   * answer arrived is retried once on a fresh socket. monerod closes kept-alive
   * sockets that undici then reuses; without the retry, a healthy local daemon
   * read as down on every second call and the two-daemon check paused money.
   */
  async #call(method, params = {}) {
    try {
      return await this.#callOnce(method, params)
    } catch (err) {
      if (!err?.staleSocket) throw err
      return await this.#callOnce(method, params)
    }
  }

  async #callOnce(method, params) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
        signal: controller.signal,
      })
      if (!res.ok) throw new Error(`monerod ${method} -> HTTP ${res.status}`)
      // Exact integers above 2^53 (see server/jsonbig.js); BigInt() of the
      // result then means what it says.
      const body = parseJsonBig(await res.text())
      if (body.error) throw new Error(`monerod ${method} -> ${body.error.message}`)
      return body.result
    } catch (err) {
      // Undici reports every transport failure as a bare "fetch failed";
      // the cause is what an operator needs to see in health.
      if (controller.signal.aborted) throw new Error(`monerod ${method} timed out after ${this.timeoutMs} ms`)
      const cause = err?.cause ? ` (${[err.cause.code, err.cause.message].filter(Boolean).join(': ')})` : ''
      const wrapped = new Error(`${err?.message ?? err}${cause}`)
      wrapped.staleSocket = STALE_SOCKET_CODES.has(err?.cause?.code)
      throw wrapped
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Fee per byte, in atomic units, as the network currently charges.
   * Returns null rather than throwing, because every caller has a fallback and
   * an unreachable daemon is not a reason to refuse an exit.
   */
  async feePerByteAtomic() {
    const fresh = this.cached !== null && Date.now() - this.cachedAt < CACHE_MS
    if (fresh) return this.cached

    this.lastFeeAttemptAt = Date.now()
    try {
      const r = await this.#call('get_fee_estimate')
      // Prefer the daemon's own default, which is the priority the book sends
      // at. Fall back to the tier table for daemons that omit the plain field.
      const tiers = Array.isArray(r?.fees) ? r.fees : null
      const raw =
        r?.fee ?? (tiers ? tiers[Math.min(DEFAULT_TIER, tiers.length - 1)] : undefined)
      if (raw === undefined || raw === null) throw new Error('no fee in response')

      const reported = BigInt(raw)
      if (reported <= 0n) throw new Error(`implausible fee per byte: ${reported}`)

      // Clamp rather than refuse: an out-of-band figure still says which way
      // the network is leaning, and the clamp is recorded so an operator sees
      // the daemon misbehaving instead of a quietly odd price.
      let perByte = reported
      if (reported < this.minFeePerByte) perByte = this.minFeePerByte
      else if (reported > this.maxFeePerByte) perByte = this.maxFeePerByte
      this.lastClamp =
        perByte === reported
          ? null
          : { reported: String(reported), used: String(perByte), at: Date.now() }

      this.cached = perByte
      this.cachedAt = Date.now()
      this.lastError = null
      this.feeError = null
      return perByte
    } catch (err) {
      // Keep serving a stale estimate if we ever had one: yesterday's live
      // number beats a constant measured on a different chain.
      this.lastError = String(err.message ?? err)
      // Kept apart from lastError, which tip and block-hash reads also write:
      // health must say why the FEE is missing, not why the last call failed.
      this.feeError = this.lastError
      return this.cached
    }
  }

  /**
   * What the network would charge to send one payout right now.
   *
   * `PAYOUT_TX_BYTES` is not a guess: it is the average size of the book's own
   * payout transactions as measured on chain during the hostile drill. Payout
   * shape is stable because every payout is the same kind of transaction, one
   * destination out of the book's wallet.
   */
  async payoutFeeEstimateAtomic() {
    const perByte = await this.feePerByteAtomic()
    if (perByte === null) return null
    // this.payoutTxBytes is set from the active signed rules (server/rules.js).
    return perByte * BigInt(this.payoutTxBytes ?? PAYOUT_TX_BYTES)
  }

  /**
   * The block hash at a height, from the daemon's current view of the chain.
   * This is the primitive reorg detection is built on: a hash that CHANGES for
   * a height we already recorded means the chain we acted on is gone.
   * Returns null when the daemon is unreachable, same contract as the fee
   * estimate: the caller decides what a blind spot means, not the transport.
   */
  async blockHashAt(height) {
    try {
      const r = await this.#call('get_block_header_by_height', { height })
      const hash = r?.block_header?.hash
      if (typeof hash !== 'string' || !BLOCK_HASH.test(hash)) {
        throw new Error(`implausible block hash at ${height}: ${String(hash).slice(0, 80)}`)
      }
      return hash.toLowerCase()
    } catch (err) {
      this.lastError = String(err.message ?? err)
      return null
    }
  }

  /** The daemon's current tip height, or null when unreachable. */
  async tipHeight() {
    try {
      const r = await this.#call('get_block_count')
      const count = Number(r?.count)
      if (!Number.isSafeInteger(count) || count <= 0) return null
      if (count - 1 > MAX_PLAUSIBLE_HEIGHT) {
        throw new Error(`implausible block count: ${String(r?.count).slice(0, 40)}`)
      }
      return count - 1
    } catch (err) {
      this.lastError = String(err.message ?? err)
      return null
    }
  }

  /**
   * The daemon half of the startup nettype gate. get_info's `nettype` string
   * and its mainnet/stagenet/testnet booleans must both say `network`. Throws
   * on mismatch or when the daemon cannot be read: refusing to start is the
   * only safe answer to "which chain is this?" being unknown.
   */
  async assertNetwork(network) {
    let info
    try {
      info = await this.#call('get_info')
    } catch (err) {
      throw new Error(`nettype gate: monerod at ${this.url} could not be read (${err.message}); refusing to start`)
    }
    const want = DAEMON_NETTYPE[network]
    const flags = { mainnet: info?.mainnet === true, stagenet: info?.stagenet === true, testnet: info?.testnet === true }
    const flagged = Object.keys(flags).filter((k) => flags[k])
    const flagsAgree =
      want === 'fakechain' ? flagged.length === 0 : flagged.length === 1 && flagged[0] === want
    if (info?.nettype !== want || !flagsAgree) {
      throw new Error(
        `nettype gate: monerod at ${this.url} reports nettype=${info?.nettype ?? 'none'} ` +
          `(${flagged.join(',') || 'no network flag'}), configured network is ${network}; refusing to start`,
      )
    }
    return { ok: true, url: this.url, nettype: info.nettype }
  }

  /** For /api/health, so an unreachable daemon is visible rather than silent. */
  status() {
    return {
      url: this.url,
      feePerByteAtomic: this.cached === null ? null : String(this.cached),
      ageMs: this.cached === null ? null : Date.now() - this.cachedAt,
      feeBand: { min: String(this.minFeePerByte), max: String(this.maxFeePerByte) },
      lastClamp: this.lastClamp,
      lastError: this.lastError,
      feeError: this.feeError,
      lastFeeAttemptAt: this.lastFeeAttemptAt || null,
    }
  }
}
