// One-tap SOL / USDC on-ramp and cash-out off-ramp (docs/onramp.md).
//
//   on-ramp:  user's SOL/USDC --(their wallet signs)--> provider deposit
//             provider --XMR--> an xmrpad subaddress (a fresh one per swap for
//             an in-app balance, or the order's own) --> the existing deposit
//             machinery credits it after the usual confirmations.
//   off-ramp: a signed BALANCE_WITHDRAW or EXIT op pays the provider's per-swap
//             XMR deposit address, through the normal money-out path and every
//             account protection; the provider pays SOL/USDC to the address the
//             user typed; a failed swap refunds XMR to a per-swap xmrpad
//             subaddress that re-credits the user's in-app balance.
//
// Rules this file keeps (V-SWAP* in audit/vectors.md):
//   - The provider's word never credits anything. A swap is `arrived` only
//     when our own wallet shows a transfer on the swap's subaddress inside the
//     quote's amount window, and `credited` only when the book has credited it.
//   - Money moves are never retried here. A quote pays at most one op; a swap
//     that fails stays failed and is shown, never re-sent.
//   - Every provider call is server-side. Public responses carry swapId and
//     the fields of the contract, never provider ids, rate ids or keys.

import crypto from 'node:crypto'
import { DEPOSIT_CONFIRMATIONS, MIN_BUY_ATOMIC, NETWORK, NETWORK_BYTE, ONRAMP, WALLET_MODE } from './config.js'
import { HttpError } from './book.js'
import { now as bookNow, toOrder } from './db.js'
import { transaction } from './outbox.js'
import { withLock } from './mutex.js'
import { MAX_ONRAMP_HOLD_BLOCKS, requiredDeliveryAtomic, DELIVERY_TOLERANCE_BPS } from './onramp.js'
import { OPCODE, decodeOp, hex, unhex } from '../shared/ops-codec.js'
import { SolanaProxy, USDC_MAINNET_MINT, isSolanaAddress } from './solana.js'
import { MockSwapProvider, SWAP_ASSETS, TrocadorProvider, XMR_DECIMALS, baseToDec, decToBase, parseSocks } from './swap-providers.js'

/** Public swap states (the API contract). */
export const SWAP_STATES = Object.freeze(['waiting_payment', 'confirming', 'exchanging', 'sending', 'arrived', 'credited', 'held', 'refunded', 'failed', 'expired'])
const KYC = /^[ABCD]$/
const ID = () => crypto.randomBytes(16).toString('hex')
const ID_RE = /^[0-9a-f]{32}$/
const PK_RE = /^[0-9a-f]{64}$/
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex')
const big = (v) => BigInt(v ?? 0)
const DAY_MS = 24 * 60 * 60 * 1000
/** How long a swap is polled at all. Trocador deletes trade data after 14 days. */
export const WATCH_MS = 14 * DAY_MS
/** A quote the user has not acted on is good for at most this long. */
export const QUOTE_TTL_MS = 10 * 60_000
/** Grace after the provider deposit deadline before a still-unpaid swap reads `expired`. */
export const EXPIRY_GRACE_MS = 60 * 60_000

export function ensureSwapSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ramp_quotes (
      id              TEXT PRIMARY KEY,
      direction       TEXT NOT NULL,
      asset           TEXT NOT NULL,
      amount_from     TEXT NOT NULL,
      target_kind     TEXT NOT NULL DEFAULT '',
      target_ref      TEXT NOT NULL DEFAULT '',
      refund_address  TEXT NOT NULL DEFAULT '',
      refund_index    INTEGER NOT NULL DEFAULT -1,
      dest_address    TEXT NOT NULL DEFAULT '',
      provider        TEXT NOT NULL,
      rate_id         TEXT NOT NULL,
      desk            TEXT NOT NULL,
      fixed           INTEGER NOT NULL DEFAULT 0,
      expected_atomic TEXT NOT NULL,
      min_atomic      TEXT NOT NULL,
      out_amount      TEXT NOT NULL DEFAULT '',
      out_min         TEXT NOT NULL DEFAULT '',
      deposit_address TEXT NOT NULL DEFAULT '',
      provider_ref    TEXT NOT NULL DEFAULT '',
      send_atomic     TEXT NOT NULL DEFAULT '0',
      support_url     TEXT NOT NULL DEFAULT '',
      webhook_hash    TEXT NOT NULL DEFAULT '',
      eta_minutes     INTEGER NOT NULL,
      status          TEXT NOT NULL DEFAULT 'open',
      expires_at      INTEGER NOT NULL,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ramp_quotes_deposit ON ramp_quotes(deposit_address);
    CREATE TABLE IF NOT EXISTS ramp_swaps (
      id                TEXT PRIMARY KEY,
      quote_id          TEXT NOT NULL UNIQUE,
      direction         TEXT NOT NULL,
      asset             TEXT NOT NULL,
      provider          TEXT NOT NULL,
      provider_ref      TEXT NOT NULL,
      desk              TEXT NOT NULL,
      fixed             INTEGER NOT NULL DEFAULT 0,
      target_kind       TEXT NOT NULL DEFAULT '',
      target_ref        TEXT NOT NULL DEFAULT '',
      target_deposit_id TEXT NOT NULL DEFAULT '',
      payout_address    TEXT NOT NULL,
      payout_index      INTEGER NOT NULL DEFAULT -1,
      deposit_address   TEXT NOT NULL,
      deposit_memo      TEXT NOT NULL DEFAULT '',
      deposit_amount    TEXT NOT NULL DEFAULT '',
      deposit_base      TEXT NOT NULL DEFAULT '0',
      refund_address    TEXT NOT NULL DEFAULT '',
      refund_index      INTEGER NOT NULL DEFAULT -1,
      refund_deposit_id TEXT NOT NULL DEFAULT '',
      dest_address      TEXT NOT NULL DEFAULT '',
      balance_pk        TEXT NOT NULL DEFAULT '',
      payout_kind       TEXT NOT NULL DEFAULT '',
      payout_ref        TEXT NOT NULL DEFAULT '',
      expected_atomic   TEXT NOT NULL,
      min_atomic        TEXT NOT NULL,
      xmr_atomic        TEXT NOT NULL DEFAULT '0',
      match_txid        TEXT NOT NULL DEFAULT '',
      state             TEXT NOT NULL,
      provider_state    TEXT NOT NULL DEFAULT '',
      provider_status   TEXT NOT NULL DEFAULT '',
      reason            TEXT NOT NULL DEFAULT '',
      support_url       TEXT NOT NULL DEFAULT '',
      webhook_hash      TEXT NOT NULL DEFAULT '',
      eta_minutes       INTEGER NOT NULL DEFAULT 0,
      created_height    INTEGER NOT NULL DEFAULT 0,
      expires_at        INTEGER NOT NULL DEFAULT 0,
      finished_at       INTEGER NOT NULL DEFAULT 0,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ramp_swaps_txid ON ramp_swaps(match_txid) WHERE match_txid != '';
    CREATE INDEX IF NOT EXISTS ramp_swaps_state ON ramp_swaps(state, created_at);
  `)
}

// ---------------------------------------------------------------- configuration

const atomicOf = (v, fallback) => {
  const s = String(v ?? '').trim()
  if (s === '') return fallback
  if (!/^\d{1,30}$/.test(s)) throw new Error(`${s} is not a whole number of atomic units`)
  return BigInt(s)
}

/** Everything the desk reads from the environment, validated once at boot. */
export function swapConfigFromEnv(env = process.env, { network = NETWORK, mode = ONRAMP.mode } = {}) {
  const kycIn = String(env.XMRPAD_ONRAMP_MIN_KYC || 'B').toUpperCase()
  const kycOut = String(env.XMRPAD_OFFRAMP_MIN_KYC || 'A').toUpperCase()
  if (!KYC.test(kycIn) || !KYC.test(kycOut)) throw new Error('XMRPAD_ONRAMP_MIN_KYC and XMRPAD_OFFRAMP_MIN_KYC take one of A, B, C, D')
  const markup = String(env.XMRPAD_ONRAMP_MARKUP || '0')
  if (!/^(0|1|1\.65|2|3)$/.test(markup)) throw new Error('XMRPAD_ONRAMP_MARKUP must be 0, 1, 1.65, 2 or 3 (percent)')
  const slippageBps = Number(env.XMRPAD_SWAP_SLIPPAGE_BPS || '300')
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 2_000) throw new Error('XMRPAD_SWAP_SLIPPAGE_BPS must be 0..2000')
  const socksRaw = env.XMRPAD_ONRAMP_SOCKS || ''
  const socks = socksRaw ? parseSocks(socksRaw) : null
  if (socksRaw && !socks) throw new Error('XMRPAD_ONRAMP_SOCKS must be host:port')
  const url = env.XMRPAD_ONRAMP_URL || 'https://api.trocador.app/'
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('XMRPAD_ONRAMP_URL is not a URL')
  }
  const onion = parsed.hostname.endsWith('.onion')
  if (onion && !socks) throw new Error('XMRPAD_ONRAMP_URL is an onion address; set XMRPAD_ONRAMP_SOCKS to a Tor SOCKS port')
  if (!onion && parsed.protocol !== 'https:' && network === 'mainnet') throw new Error('XMRPAD_ONRAMP_URL must be https (or an onion address) on mainnet')
  const usdcMint = env.XMRPAD_SOLANA_USDC_MINT || USDC_MAINNET_MINT
  if (!isSolanaAddress(usdcMint)) throw new Error('XMRPAD_SOLANA_USDC_MINT is not a Solana address')
  const origin = String(env.XMRPAD_PUBLIC_ORIGIN || '').replace(/\/+$/, '')
  return {
    mode,
    network,
    apiKey: env.XMRPAD_ONRAMP_API_KEY || '',
    url,
    socks,
    markup,
    minKycIn: kycIn,
    minKycOut: kycOut,
    slippageBps: BigInt(slippageBps),
    maxSwapAtomic: atomicOf(env.XMRPAD_SWAP_MAX_ATOMIC, 5_000_000_000_000n),
    dayAtomic: atomicOf(env.XMRPAD_SWAP_DAY_ATOMIC, 50_000_000_000_000n),
    solanaRpc: env.XMRPAD_SOLANA_RPC || '',
    usdcMint,
    webhookBase: /^https:\/\//.test(origin) ? origin : '',
  }
}

/** The desk for this process, or null when the swap routes are off. */
export function swapDeskFromEnv(book, env = process.env) {
  const mode = ONRAMP.mode
  if (mode !== 'trocador' && mode !== 'exolix' && mode !== 'mock') return null
  const cfg = swapConfigFromEnv(env)
  let provider
  if (mode === 'trocador') provider = new TrocadorProvider({ apiKey: cfg.apiKey, baseUrl: cfg.url, socks: cfg.socks, markup: cfg.markup })
  else if (mode === 'mock') provider = new MockSwapProvider({ auto: true })
  else throw new Error('XMRPAD_ONRAMP=exolix: the Exolix adapter is not built yet (docs/onramp.md); use trocador')
  return new SwapDesk(book, { provider, config: cfg, solana: new SolanaProxy({ url: cfg.solanaRpc }) })
}

// ---------------------------------------------------------------- the desk

export class SwapDesk {
  /**
   * `book`: the Book. `provider`: an adapter (server/swap-providers.js).
   * `solana`: a SolanaProxy. `config`: swapConfigFromEnv's shape; tests pass
   * overrides. `now`: the clock.
   */
  constructor(book, { provider, solana = new SolanaProxy(), config = {}, now = bookNow } = {}) {
    this.book = book
    this.db = book.db
    this.wallet = book.wallet
    this.provider = provider
    this.solana = solana
    this.now = now
    const base = swapConfigFromEnv({}, { network: NETWORK, mode: provider?.id ?? 'mock' })
    this.cfg = { ...base, ...config }
    if (this.cfg.network === 'mainnet' && provider?.simulated) throw new Error('a simulated swap provider is refused on mainnet')
    ensureSwapSchema(this.db)
    // Development: the mock "pays" an on-ramp by paying the simulated wallet.
    if (provider instanceof MockSwapProvider && !provider.deliver && typeof this.wallet.pay === 'function' && WALLET_MODE === 'sim') {
      provider.deliver = (address, atomic) => this.#mockDeliver(address, atomic)
    }
    this.book.protections?.attach({ payoutAlias: (address) => this.payoutAlias(address) })
  }

  #mockDeliver(address, atomic) {
    const row = this.db.prepare("SELECT payout_index FROM ramp_swaps WHERE direction = 'in' AND payout_address = ? ORDER BY created_at DESC LIMIT 1").get(address)
    if (!row || row.payout_index < 0 || atomic <= 0n) return null
    return this.wallet.pay(row.payout_index, atomic)
  }

  /** Off-ramp: an open quote's provider deposit address is allowlist-checked as `sol:<dest>`. */
  payoutAlias(address) {
    if (!address) return null
    const q = this.db.prepare("SELECT dest_address FROM ramp_quotes WHERE direction = 'out' AND deposit_address = ? AND status IN ('open', 'submitting') AND deposit_address != '' LIMIT 1").get(address)
    return q ? `sol:${q.dest_address}` : null
  }

  // ------------------------------------------------------------ helpers

  #asset(v) {
    const a = SWAP_ASSETS[v]
    if (!a) throw new HttpError(400, `${String(v).slice(0, 20)} is not swappable here; use SOL or USDC-SOL`)
    return a
  }

  #provider(fn) {
    return fn().catch((err) => {
      throw new HttpError(502, `the swap provider did not answer: ${String(err?.message ?? err).slice(0, 160)}`)
    })
  }

  #dayUsed(direction) {
    let t = 0n
    for (const r of this.db.prepare("SELECT expected_atomic FROM ramp_swaps WHERE direction = ? AND created_at > ? AND state NOT IN ('failed', 'expired')").all(direction, this.now() - DAY_MS)) t += big(r.expected_atomic)
    return t
  }

  #assertCaps(direction, atomic) {
    if (this.cfg.maxSwapAtomic > 0n && atomic > this.cfg.maxSwapAtomic) {
      throw new HttpError(409, `one swap may move at most ${this.cfg.maxSwapAtomic} atomic XMR; this one is about ${atomic}`)
    }
    if (this.cfg.dayAtomic > 0n) {
      const used = this.#dayUsed(direction)
      if (used + atomic > this.cfg.dayAtomic) {
        throw new HttpError(409, `swaps are capped at ${this.cfg.dayAtomic} atomic XMR per 24 h ${direction === 'in' ? 'in' : 'out'}; ${this.cfg.dayAtomic > used ? this.cfg.dayAtomic - used : 0n} is left`)
      }
    }
  }

  /** The upper end of the amount window a delivery may land in. */
  #hi(expected) {
    return (expected * (10_000n + DELIVERY_TOLERANCE_BPS)) / 10_000n
  }

  #lo(min) {
    return (min * (10_000n - DELIVERY_TOLERANCE_BPS)) / 10_000n
  }

  /** The refund address the balance's own deposits named, else its default payout address, else ''. */
  #refundToFor(pk) {
    const r = this.db.prepare("SELECT refund_to FROM bal_deposits WHERE balance_pk = ? AND refund_to != '' ORDER BY created_at DESC LIMIT 1").get(pk)
    return r?.refund_to || this.book.protections?.defaultPayoutAddress(pk) || ''
  }

  /**
   * How much new provider-delivered XMR the book is willing to quote before
   * its operational liability ceiling, including swaps already in flight.
   * Direct transfers already received at an account address still credit in
   * full. null = no operational ceiling.
   */
  #balanceRoom() {
    const s = this.book.safety
    const rooms = []
    const live = this.db.prepare("SELECT expected_atomic, target_ref FROM ramp_swaps WHERE direction = 'in' AND target_kind = 'balance' AND state IN ('waiting_payment', 'confirming', 'exchanging', 'sending', 'held')").all()
    let all = 0n
    for (const r of live) {
      const hi = this.#hi(big(r.expected_atomic))
      all += hi
    }
    const sub = (cap, used) => (cap > used ? cap - used : 0n)
    if ((s.maxLiabilitiesAtomic ?? 0n) > 0n) rooms.push(sub(s.maxLiabilitiesAtomic, this.book.liabilitiesAtomic() + all))
    return rooms.length ? rooms.reduce((a, c) => (c < a ? c : a)) : null
  }

  #order(id) {
    return toOrder(this.db.prepare('SELECT * FROM orders WHERE id = ?').get(id))
  }

  /** Validate an on-ramp target and the caps its delivery must fit. */
  #checkTarget(target, expected) {
    const kind = target?.kind
    if (kind === 'balance') {
      if (!this.book.balances) throw new HttpError(409, 'in-app balances are off on this book; pay an order instead')
      const pk = String(target.balancePk ?? '').toLowerCase()
      if (!PK_RE.test(pk)) throw new HttpError(400, 'target.balancePk must be 64 hex characters')
      const room = this.#balanceRoom()
      if (room !== null && this.#hi(expected) > room) {
        throw new HttpError(409, `this balance can take about ${room} atomic XMR more from deposits right now; this swap could deliver up to ${this.#hi(expected)}. Send less.`)
      }
      return { kind, ref: pk }
    }
    if (kind === 'order') {
      const id = String(target.orderId ?? '')
      const order = id ? this.#order(id) : null
      if (!order) throw new HttpError(404, 'no such order')
      if (order.status !== 'awaiting_payment') throw new HttpError(409, `that order is ${String(order.status).replace('_', ' ')}, so it is not waiting for a payment any more`)
      const cap = this.book.safety.maxOrderAtomic ?? 0n
      if (cap > 0n && this.#hi(expected) > cap) throw new HttpError(409, `one order may take at most ${cap} atomic XMR; this swap could deliver up to ${this.#hi(expected)}. Send less.`)
      return { kind, ref: order.id, order }
    }
    throw new HttpError(400, "target.kind must be 'balance' or 'order'")
  }

  /** Keep an order open while its swap is alive, never past the on-ramp ceiling. */
  async #armExpiry(order) {
    const height = Number(await this.wallet.height())
    const ceiling = Number(order.createdHeight ?? height) + MAX_ONRAMP_HOLD_BLOCKS()
    const target = Math.min(height + ONRAMP.extraTtlBlocks, ceiling)
    if (order.expiresHeight >= target) return order.expiresHeight
    this.db.prepare('UPDATE orders SET expires_height = ?, reason = ? WHERE id = ?').run(target, 'held open for a cross-chain swap, which can take much longer than a direct Monero payment', order.id)
    return target
  }

  #eta(providerEta, direction) {
    const leg = Number.isFinite(providerEta) && providerEta > 0 ? providerEta : direction === 'in' ? 20 : 30
    return direction === 'in' ? leg + DEPOSIT_CONFIRMATIONS * 2 : leg
  }

  // ------------------------------------------------------------ on-ramp

  /** POST /api/swap/quote */
  async quote(body = {}) {
    const from = String(body.from ?? '')
    const asset = this.#asset(from)
    let base
    try {
      base = decToBase(body.amount, asset.decimals)
    } catch {
      throw new HttpError(400, `amount must be a decimal string with at most ${asset.decimals} decimal places`)
    }
    if (base <= 0n) throw new HttpError(400, 'the amount must be greater than zero')
    const refundAddress = String(body.refundAddress ?? '').trim()
    if (!isSolanaAddress(refundAddress)) throw new HttpError(400, 'refundAddress must be your Solana address (where the provider returns your coin if the swap fails)')
    this.book.safety.assertMoneyIn({ liabilitiesAtomic: this.book.liabilitiesAtomic() })
    const amountIn = baseToDec(base, asset.decimals)
    const q = await this.#provider(() => this.provider.quote({ direction: 'in', asset: from, amountFrom: amountIn, minKyc: this.cfg.minKycIn }))
    const expected = decToBase(q.amountTo, XMR_DECIMALS, { round: 'trunc' })
    const min = q.fixed ? expected : (expected * (10_000n - this.cfg.slippageBps)) / 10_000n
    const required = requiredDeliveryAtomic()
    if (min < required) {
      throw new HttpError(409, `${amountIn} ${from} is estimated to deliver at least ${min} atomic XMR; the floor is ${required} (the minimum buy of ${MIN_BUY_ATOMIC} plus a margin for the rate moving). Send more.`)
    }
    if (expected > ONRAMP.maxDeliveredAtomic) throw new HttpError(409, 'this swap is larger than the on-ramp routes')
    this.#assertCaps('in', expected)
    const target = this.#checkTarget(body.target, expected)
    const id = ID()
    const at = this.now()
    const expiresAt = Math.min(at + QUOTE_TTL_MS, Number.isFinite(q.expiresAt) && q.expiresAt ? q.expiresAt : Infinity)
    const eta = this.#eta(q.etaMinutes, 'in')
    this.db
      .prepare(
        `INSERT INTO ramp_quotes (id, direction, asset, amount_from, target_kind, target_ref, refund_address, provider, rate_id, desk, fixed, expected_atomic, min_atomic, eta_minutes, status, expires_at, created_at)
         VALUES (?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(id, from, amountIn, target.kind, target.ref, refundAddress, this.provider.id, String(q.rateId), String(q.desk), q.fixed ? 1 : 0, String(expected), String(min), eta, expiresAt, at)
    return { quoteId: id, from, amountIn, expectedXmrAtomic: String(expected), minXmrAtomic: String(min), etaMinutes: eta, expiresAt, provider: this.provider.id }
  }

  /** POST /api/swap/create */
  async create(body = {}) {
    const quoteId = String(body.quoteId ?? '')
    if (!ID_RE.test(quoteId)) throw new HttpError(400, 'quoteId is required')
    return withLock(`ramp-quote:${quoteId}`, async () => {
      const q = this.db.prepare("SELECT * FROM ramp_quotes WHERE id = ? AND direction = 'in'").get(quoteId)
      if (!q) throw new HttpError(404, 'no such quote')
      if (q.status !== 'open') throw new HttpError(409, 'this quote was already used; get a new one')
      if (this.now() > q.expires_at) throw new HttpError(409, 'this quote expired; get a new one')
      const asset = this.#asset(q.asset)
      const expected = big(q.expected_atomic)
      const min = big(q.min_atomic)
      this.book.safety.assertMoneyIn({ liabilitiesAtomic: this.book.liabilitiesAtomic() })
      this.#assertCaps('in', expected)
      const target = this.#checkTarget(q.target_kind === 'balance' ? { kind: 'balance', balancePk: q.target_ref } : { kind: 'order', orderId: q.target_ref }, expected)
      // Where the XMR lands. A balance gets a fresh subaddress per swap, so
      // the swap's money is the only money there and the provider never
      // learns the balance's other deposit addresses.
      let payout
      let targetDepositId = ''
      if (target.kind === 'balance') {
        const sub = await this.wallet.createSubaddress('swap')
        targetDepositId = ID()
        this.db
          .prepare('INSERT INTO bal_deposits (id, balance_pk, account_index, address_index, subaddress, refund_to, op_hex, created_height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(targetDepositId, target.ref, sub.accountIndex, sub.addressIndex, sub.address, this.#refundToFor(target.ref), '', Number(await this.wallet.height()), this.now())
        payout = { address: sub.address, index: sub.addressIndex }
      } else {
        payout = { address: target.order.subaddress, index: target.order.addressIndex }
      }
      const swapId = ID()
      const webhookKey = crypto.randomBytes(24).toString('hex')
      const webhookUrl = this.cfg.webhookBase ? `${this.cfg.webhookBase}/api/swap/webhook/${swapId}` : ''
      // Claim the quote before the provider call: a second create on the same
      // quote is refused, and a provider failure hands it back.
      this.db.prepare("UPDATE ramp_quotes SET status = 'submitting' WHERE id = ?").run(quoteId)
      let t
      try {
        t = await this.#provider(() =>
          this.provider.create({ direction: 'in', asset: q.asset, rateId: q.rate_id, desk: q.desk, fixed: q.fixed === 1, amountFrom: q.amount_from, payoutAddress: payout.address, refundAddress: q.refund_address, webhookUrl, webhookKey, minKyc: this.cfg.minKycIn }),
        )
      } catch (err) {
        this.db.prepare("UPDATE ramp_quotes SET status = 'open' WHERE id = ?").run(quoteId)
        throw err
      }
      const fail = (why) => {
        this.db.prepare("UPDATE ramp_quotes SET status = 'used' WHERE id = ?").run(quoteId)
        throw new HttpError(502, `the swap provider's trade was refused: ${why}. Nothing was sent; get a new quote.`)
      }
      if (!isSolanaAddress(t.depositAddress)) fail('its deposit address is not a Solana address')
      let depositBase
      try {
        depositBase = decToBase(t.amountFrom, asset.decimals, { round: 'up' })
      } catch {
        fail('its deposit amount is not a number')
      }
      if (depositBase !== decToBase(q.amount_from, asset.decimals)) fail(`it asked for ${t.amountFrom} ${q.asset}, not the quoted ${q.amount_from}`)
      let tradeExpected = expected
      if (t.amountTo !== undefined && t.amountTo !== null && t.amountTo !== '') {
        tradeExpected = decToBase(t.amountTo, XMR_DECIMALS, { round: 'trunc' })
        if (tradeExpected < min) fail(`it now quotes ${tradeExpected} atomic XMR, under the ${min} floor of this quote`)
      }
      const at = this.now()
      const expiresAt = Number.isFinite(t.expiresAt) && t.expiresAt ? t.expiresAt : at + 30 * 60_000
      const height = Number(await this.wallet.height())
      transaction(this.db, () => {
        this.db.prepare("UPDATE ramp_quotes SET status = 'used' WHERE id = ?").run(quoteId)
        this.db
          .prepare(
            `INSERT INTO ramp_swaps (id, quote_id, direction, asset, provider, provider_ref, desk, fixed, target_kind, target_ref, target_deposit_id, payout_address, payout_index,
               deposit_address, deposit_memo, deposit_amount, deposit_base, refund_address, balance_pk, expected_atomic, min_atomic, state, provider_state, support_url, webhook_hash,
               eta_minutes, created_height, expires_at, created_at, updated_at)
             VALUES (?, ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting_payment', 'waiting', ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(swapId, quoteId, q.asset, this.provider.id, String(t.ref), q.desk, t.fixed ? 1 : 0, target.kind, target.ref, targetDepositId, payout.address, payout.index,
            t.depositAddress, t.depositMemo ?? '', baseToDec(depositBase, asset.decimals), String(depositBase), q.refund_address, target.kind === 'balance' ? target.ref : '',
            String(tradeExpected), String(min), t.supportUrl ?? '', webhookUrl ? sha(webhookKey) : '', q.eta_minutes, height, expiresAt, at, at)
      })
      if (target.kind === 'order') await this.#armExpiry(target.order)
      return {
        swapId,
        depositAddress: t.depositAddress,
        depositAmount: baseToDec(depositBase, asset.decimals),
        depositAmountBase: String(depositBase),
        mint: asset.mint ? this.cfg.usdcMint : null,
        memo: t.depositMemo ? String(t.depositMemo) : null,
        expiresAt,
      }
    })
  }

  // ------------------------------------------------------------ off-ramp

  /** POST /api/swap/withdraw-quote */
  async withdrawQuote(body = {}) {
    const to = String(body.to ?? '')
    const asset = this.#asset(to)
    const xmrRaw = String(body.xmrAtomic ?? '')
    if (!/^[1-9]\d{0,24}$/.test(xmrRaw)) throw new HttpError(400, 'xmrAtomic must be a positive whole number of atomic units')
    const xmrAtomic = BigInt(xmrRaw)
    const dest = String(body.destAddress ?? '').trim()
    if (!isSolanaAddress(dest)) throw new HttpError(400, 'destAddress must be a Solana address')
    this.book.safety.assertMoneyOut()
    const fee = big(this.book.exitFeeQuote().atomic)
    const send = xmrAtomic - fee
    if (send <= 0n) throw new HttpError(409, `the cash-out does not cover the network fee of ${fee} atomic`)
    this.#assertCaps('out', xmrAtomic)
    const q = await this.#provider(() => this.provider.quote({ direction: 'out', asset: to, amountFrom: baseToDec(send, XMR_DECIMALS), minKyc: this.cfg.minKycOut }))
    const outExpected = decToBase(q.amountTo, asset.decimals, { round: 'trunc' })
    const outMin = q.fixed ? outExpected : (outExpected * (10_000n - this.cfg.slippageBps)) / 10_000n
    if (outMin <= 0n) throw new HttpError(409, 'this amount is too small for the provider to pay out')
    // The provider refunds a failed swap to a subaddress of ours, which
    // re-credits the balance that paid (POST /api/swap/withdraw records it).
    const refund = await this.wallet.createSubaddress('swap-refund')
    const quoteId = ID()
    const webhookKey = crypto.randomBytes(24).toString('hex')
    const t = await this.#provider(() =>
      this.provider.create({ direction: 'out', asset: to, rateId: q.rateId, desk: q.desk, fixed: q.fixed, amountFrom: baseToDec(send, XMR_DECIMALS), payoutAddress: dest, refundAddress: refund.address, webhookUrl: this.cfg.webhookBase ? `${this.cfg.webhookBase}/api/swap/webhook/q${quoteId}` : '', webhookKey, minKyc: this.cfg.minKycOut }),
    )
    const vetted = await this.wallet.validateAddress(t.depositAddress)
    if (!vetted?.ok) throw new HttpError(502, `the swap provider's deposit address was refused: ${vetted?.reason ?? 'not a Monero address'}. Nothing was sent.`)
    if (vetted.kind === 'integrated') throw new HttpError(502, 'the swap provider asked for an integrated address; refused. Nothing was sent.')
    let sendBase
    try {
      sendBase = decToBase(t.amountFrom, XMR_DECIMALS, { round: 'up' })
    } catch {
      throw new HttpError(502, 'the swap provider returned no deposit amount; nothing was sent')
    }
    if (sendBase !== send) throw new HttpError(502, `the swap provider asked for ${t.amountFrom} XMR, not ${baseToDec(send, XMR_DECIMALS)}; nothing was sent`)
    const at = this.now()
    const expiresAt = Math.min(at + QUOTE_TTL_MS, Number.isFinite(t.expiresAt) && t.expiresAt ? t.expiresAt : Infinity)
    const eta = this.#eta(q.etaMinutes, 'out')
    this.db
      .prepare(
        `INSERT INTO ramp_quotes (id, direction, asset, amount_from, refund_address, refund_index, dest_address, provider, rate_id, desk, fixed, expected_atomic, min_atomic, out_amount, out_min,
           deposit_address, provider_ref, send_atomic, support_url, webhook_hash, eta_minutes, status, expires_at, created_at)
         VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '0', ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(quoteId, to, baseToDec(send, XMR_DECIMALS), refund.address, refund.addressIndex, dest, this.provider.id, String(q.rateId), String(q.desk), t.fixed ? 1 : 0, String(xmrAtomic), String(outExpected), String(outMin),
        t.depositAddress, String(t.ref), String(send), t.supportUrl ?? '', this.cfg.webhookBase ? sha(webhookKey) : '', eta, expiresAt, at)
    return {
      quoteId,
      to,
      xmrAtomic: String(xmrAtomic),
      exitFeeAtomic: String(fee),
      sendAtomic: String(send),
      expectedOut: baseToDec(outExpected, asset.decimals),
      expectedOutBase: String(outExpected),
      minOut: baseToDec(outMin, asset.decimals),
      minOutBase: String(outMin),
      depositAddress: t.depositAddress,
      allowlistEntry: `sol:${dest}`,
      etaMinutes: eta,
      expiresAt,
      provider: this.provider.id,
    }
  }

  /** The balance a refund of this op re-credits: the withdrawing balance, or an exit's note key. */
  #refundBalanceOf(parsed) {
    if (parsed.opcode === OPCODE.BALANCE_WITHDRAW) return hex(parsed.fields.balancePk)
    return hex(parsed.fields.ownerPk)
  }

  /** POST /api/swap/withdraw */
  async withdraw(body = {}, auth = {}) {
    const quoteId = String(body.quoteId ?? '')
    if (!ID_RE.test(quoteId)) throw new HttpError(400, 'quoteId is required')
    let opBytes
    try {
      opBytes = unhex(String(body.op ?? '').trim())
    } catch {
      throw new HttpError(400, 'op must be the signed op as a hex string')
    }
    let parsed
    try {
      parsed = decodeOp(opBytes, NETWORK_BYTE)
    } catch (err) {
      throw new HttpError(400, `op rejected: ${String(err?.message ?? err).slice(0, 120)}`)
    }
    if (parsed.opcode !== OPCODE.BALANCE_WITHDRAW && parsed.opcode !== OPCODE.EXIT) throw new HttpError(400, 'a cash-out pays with a BALANCE_WITHDRAW or EXIT op')
    if (!this.book.balances) throw new HttpError(409, 'cash-outs need in-app balances on (a failed swap is refunded to one)')
    return withLock(`ramp-quote:${quoteId}`, async () => {
      const q = this.db.prepare("SELECT * FROM ramp_quotes WHERE id = ? AND direction = 'out'").get(quoteId)
      if (!q) throw new HttpError(404, 'no such quote')
      if (q.status !== 'open') throw new HttpError(409, 'this quote was already used; a quote pays exactly one op. Get a new one.')
      if (this.now() > q.expires_at) throw new HttpError(409, 'this quote expired; get a new one')
      if (parsed.fields.payoutTo !== q.deposit_address) throw new HttpError(400, "the op must pay this quote's depositAddress")
      if (parsed.opcode === OPCODE.BALANCE_WITHDRAW && parsed.fields.amountAtomic !== big(q.expected_atomic)) {
        throw new HttpError(400, `the op must withdraw exactly the quoted ${q.expected_atomic} atomic`)
      }
      const pk = this.#refundBalanceOf(parsed)
      const refundTo = this.#refundToFor(pk)
      // The refund subaddress becomes a deposit address of the paying
      // balance before any money moves, so a refund is credited by the
      // ordinary deposit path even if this process stops right after paying.
      let refundDepositId = this.db.prepare('SELECT id FROM bal_deposits WHERE address_index = ?').get(q.refund_index)?.id ?? ''
      if (!refundDepositId) {
        refundDepositId = ID()
        this.db
          .prepare('INSERT INTO bal_deposits (id, balance_pk, account_index, address_index, subaddress, refund_to, op_hex, created_height, created_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)')
          .run(refundDepositId, pk, q.refund_index, q.refund_address, refundTo, '', Number(await this.wallet.height()), this.now())
      }
      this.db.prepare("UPDATE ramp_quotes SET status = 'submitting' WHERE id = ?").run(quoteId)
      let r
      try {
        r = parsed.opcode === OPCODE.BALANCE_WITHDRAW ? await this.book.balances.submitWithdraw(opBytes, auth) : await this.book.submitExit(opBytes, auth)
      } catch (err) {
        // Nothing was committed (a refusal throws before the payout is
        // recorded): the quote can take a corrected op.
        if (!this.#payoutRowFor(q.deposit_address)) this.db.prepare("UPDATE ramp_quotes SET status = 'open' WHERE id = ?").run(quoteId)
        throw err
      }
      const kind = parsed.opcode === OPCODE.BALANCE_WITHDRAW ? 'balance' : 'exit'
      const ref = kind === 'balance' ? r.withdrawalId : r.exitId
      const swapId = this.#recordOut(q, { kind, ref, pk, refundDepositId, sent: big(r.payoutAtomic) })
      return { swapId, state: this.status(swapId).state, xmrAtomic: String(r.payoutAtomic), payoutStatus: r.status, expiresAt: q.expires_at }
    })
  }

  #payoutRowFor(address) {
    const w = this.db.prepare('SELECT id, balance_pk, payout_atomic FROM bal_withdrawals WHERE payout_to = ? ORDER BY created_at LIMIT 1').get(address)
    if (w) return { kind: 'balance', ref: w.id, pk: w.balance_pk, sent: big(w.payout_atomic) }
    const e = this.db.prepare("SELECT id, payout_atomic FROM exits WHERE payout_to = ? ORDER BY rowid LIMIT 1").get(address)
    if (e) return { kind: 'exit', ref: e.id, pk: '', sent: big(e.payout_atomic) }
    return null
  }

  #recordOut(q, { kind, ref, pk, refundDepositId, sent }) {
    const swapId = ID()
    const at = this.now()
    transaction(this.db, () => {
      this.db.prepare("UPDATE ramp_quotes SET status = 'used' WHERE id = ?").run(q.id)
      this.db
        .prepare(
          `INSERT INTO ramp_swaps (id, quote_id, direction, asset, provider, provider_ref, desk, fixed, payout_address, deposit_address, deposit_amount, deposit_base, refund_address, refund_index,
             refund_deposit_id, dest_address, balance_pk, payout_kind, payout_ref, expected_atomic, min_atomic, xmr_atomic, state, provider_state, support_url, webhook_hash, eta_minutes, expires_at, created_at, updated_at)
           VALUES (?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '0', ?, 'waiting_payment', 'waiting', ?, ?, ?, ?, ?, ?)`,
        )
        .run(swapId, q.id, q.asset, q.provider, q.provider_ref, q.desk, q.fixed, q.deposit_address, q.deposit_address, baseToDec(sent, XMR_DECIMALS), String(sent), q.refund_address, q.refund_index,
          refundDepositId, q.dest_address, pk, kind, ref, q.expected_atomic, String(sent), q.support_url, q.webhook_hash, q.eta_minutes, q.expires_at, at, at)
    })
    return swapId
  }

  // ------------------------------------------------------------ status

  #row(id) {
    return this.db.prepare('SELECT * FROM ramp_swaps WHERE id = ?').get(id)
  }

  /** GET /api/swap/:swapId (the contract; nothing else leaves). */
  status(swapId) {
    const s = ID_RE.test(String(swapId)) ? this.#row(swapId) : null
    if (!s) throw new HttpError(404, 'no such swap')
    const terminal = ['credited', 'refunded', 'failed', 'expired'].includes(s.state) || (s.direction === 'out' && s.state === 'arrived')
    const elapsed = Math.floor((this.now() - s.created_at) / 60_000)
    const out = {
      swapId: s.id,
      state: s.state,
      etaMinutes: terminal ? 0 : Math.max(1, s.eta_minutes - elapsed),
      providerStatus: s.provider_status || s.provider_state,
    }
    if (big(s.xmr_atomic) > 0n) out.xmrAtomic = s.xmr_atomic
    if ((s.state === 'held' || s.state === 'failed') && s.support_url) out.supportUrl = s.support_url
    if (s.reason) out.note = s.reason
    return out
  }

  // ------------------------------------------------------------ reconciliation

  /** Every swap, every tick: provider status, then our own chain evidence. Never moves money. */
  async tick() {
    await this.#adoptOrphans()
    const rows = this.db
      .prepare("SELECT * FROM ramp_swaps WHERE state NOT IN ('credited', 'refunded') AND NOT (direction = 'out' AND state = 'arrived') AND created_at > ?")
      .all(this.now() - WATCH_MS)
    const out = []
    for (const s of rows) {
      try {
        const r = await withLock(`ramp-swap:${s.id}`, () => this.#reconcile(this.#row(s.id)))
        if (r) out.push(r)
      } catch (err) {
        this.#set(s.id, { reason: `reconcile failed this tick: ${String(err?.message ?? err).slice(0, 160)}` })
      }
    }
    return out
  }

  /** A provider deposit paid outside POST /api/swap/withdraw (the balance route, or a crash): tracked anyway. */
  async #adoptOrphans() {
    const open = this.db.prepare("SELECT * FROM ramp_quotes WHERE direction = 'out' AND status IN ('open', 'submitting', 'expired') AND deposit_address != '' AND created_at > ?").all(this.now() - DAY_MS)
    for (const q of open) {
      const row = this.#payoutRowFor(q.deposit_address)
      if (!row || this.db.prepare('SELECT 1 FROM ramp_swaps WHERE quote_id = ?').get(q.id)) continue
      const pk = row.pk || ''
      let refundDepositId = this.db.prepare('SELECT id FROM bal_deposits WHERE address_index = ?').get(q.refund_index)?.id ?? ''
      if (!refundDepositId && pk && this.book.balances) {
        refundDepositId = ID()
        this.db
          .prepare('INSERT INTO bal_deposits (id, balance_pk, account_index, address_index, subaddress, refund_to, op_hex, created_height, created_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)')
          .run(refundDepositId, pk, q.refund_index, q.refund_address, this.#refundToFor(pk), '', Number(await this.wallet.height()), this.now())
      }
      this.#recordOut(q, { ...row, refundDepositId })
    }
    this.db.prepare("UPDATE ramp_quotes SET status = 'expired' WHERE status = 'open' AND expires_at < ?").run(this.now() - EXPIRY_GRACE_MS)
  }

  #set(id, fields) {
    const cols = { state: 'state', providerState: 'provider_state', providerStatus: 'provider_status', reason: 'reason', xmrAtomic: 'xmr_atomic', matchTxid: 'match_txid', supportUrl: 'support_url', finishedAt: 'finished_at' }
    const sets = []
    const vals = []
    for (const [k, c] of Object.entries(cols)) {
      if (fields[k] === undefined) continue
      sets.push(`${c} = ?`)
      vals.push(typeof fields[k] === 'bigint' ? String(fields[k]) : fields[k])
    }
    if (!sets.length) return
    sets.push('updated_at = ?')
    vals.push(this.now(), id)
    this.db.prepare(`UPDATE ramp_swaps SET ${sets.join(', ')} WHERE id = ?`).run(...vals)
  }

  async #pollProvider(s) {
    try {
      const ps = await this.provider.status(s.provider_ref)
      return { ok: true, state: ps.status, raw: String(ps.raw ?? ps.status ?? '').slice(0, 40), supportUrl: ps.supportUrl, payoutTxid: String(ps.payoutTxid ?? '') }
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err).slice(0, 160) }
    }
  }

  async #reconcile(s) {
    if (!s) return null
    const ps = await this.#pollProvider(s)
    const before = s.state
    const next = s.direction === 'in' ? await this.#reconcileIn(s, ps) : await this.#reconcileOut(s, ps)
    const fields = { ...next }
    if (ps.ok) {
      if (ps.state) fields.providerState = ps.state
      fields.providerStatus = ps.raw
      if (ps.supportUrl && /^https:\/\//.test(ps.supportUrl)) fields.supportUrl = ps.supportUrl
      if (ps.state === 'finished' && !s.finished_at) fields.finishedAt = this.now()
    } else if (!fields.reason) fields.reason = `the provider could not be reached: ${ps.error}`
    this.#set(s.id, fields)
    return fields.state && fields.state !== before ? { swapId: s.id, state: fields.state, from: before } : null
  }

  /** On-ramp: the target subaddress decides arrival; the book decides crediting. */
  async #reconcileIn(s, ps) {
    const transfers = await this.wallet.incomingFor(s.payout_index)
    const expected = big(s.expected_atomic)
    const lo = this.#lo(big(s.min_atomic))
    const hi = this.#hi(expected)
    let match = s.match_txid ? transfers.find((t) => t.txid === s.match_txid) : null
    if (!match && s.match_txid) {
      // The matched transfer is gone from the wallet (reorg, dropped from the pool).
      this.db.prepare("UPDATE ramp_swaps SET match_txid = '', xmr_atomic = '0' WHERE id = ?").run(s.id)
    }
    if (!match) {
      const claimed = new Set(this.db.prepare("SELECT match_txid FROM ramp_swaps WHERE match_txid != '' AND payout_index = ? AND id != ?").all(s.payout_index, s.id).map((r) => r.match_txid))
      const fresh = transfers.filter((t) => !claimed.has(t.txid) && (t.pending || Number(t.height) >= Number(s.created_height)))
      const inWindow = fresh.filter((t) => big(t.amount) >= lo && big(t.amount) <= hi)
      match = (ps.payoutTxid && inWindow.find((t) => t.txid === ps.payoutTxid)) || inWindow[0] || null
      if (match) {
        try {
          this.db.prepare('UPDATE ramp_swaps SET match_txid = ?, xmr_atomic = ? WHERE id = ?').run(match.txid, String(big(match.amount)), s.id)
        } catch {
          match = null // another swap claimed this transfer first
        }
      }
    }
    if (s.target_kind === 'order') {
      const order = this.#order(s.target_ref)
      if (order && order.status === 'awaiting_payment' && !match && ps.ok && ['waiting', 'confirming', 'exchanging', 'sending', 'finished', 'held'].includes(ps.state)) await this.#armExpiry(order)
      if (match && order) this.#mirrorOrderDelivery(s, order, match)
    }
    if (match) {
      const confs = match.pending ? 0 : Number(match.confirmations)
      let credited = false
      if (confs >= this.book.depositConfirmations) {
        if (s.target_kind === 'balance') credited = !!this.db.prepare('SELECT 1 FROM bal_credits WHERE deposit_id = ? AND txid = ?').get(s.target_deposit_id, match.txid)
        else {
          const order = this.#order(s.target_ref)
          credited = !!order && order.status !== 'awaiting_payment' && order.status !== 'expired'
        }
      }
      return { state: credited ? 'credited' : 'arrived', reason: credited ? '' : `arrived on chain, ${confs} of ${this.book.depositConfirmations} confirmations`, xmrAtomic: big(match.amount) }
    }
    // An amount outside the window on a balance's own swap address is still
    // the user's money; the deposit path credits it. Said, not hidden.
    const stray = s.target_kind === 'balance' ? transfers.find((t) => !(big(t.amount) >= lo && big(t.amount) <= hi)) : null
    const strayNote = stray ? `an amount outside this swap's window arrived (${stray.amount} atomic); it is credited to the balance as an ordinary deposit` : ''
    if (!ps.ok) return { state: s.state, reason: strayNote || undefined }
    const map = { waiting: 'waiting_payment', confirming: 'confirming', exchanging: 'exchanging', sending: 'sending', finished: 'sending', held: 'held', refunded: 'refunded', failed: 'failed', expired: 'expired' }
    let state = map[ps.state] ?? s.state
    let reason = strayNote
    if (ps.state === 'finished') reason = 'the provider says it sent the XMR; it counts once our wallet sees it arrive'
    if (ps.state === 'held') reason = 'the provider is holding this swap for checks; contact its support with the link'
    if (ps.state === 'refunded') reason = 'the provider says it refunded your coin to your Solana address'
    if (state === 'waiting_payment' && this.now() > s.expires_at + EXPIRY_GRACE_MS) {
      state = 'expired'
      reason = 'no payment reached the provider before the deadline; nothing was sent, so nothing is owed'
    }
    return { state, reason }
  }

  /**
   * The book reopens an expired order whose on-ramp swap delivered
   * (book.settleOrders reads onramp_swaps). A matched transfer on an order
   * target is mirrored there as delivered so a late swap still fills.
   */
  #mirrorOrderDelivery(s, order, match) {
    if (this.db.prepare('SELECT 1 FROM onramp_swaps WHERE id = ?').get(s.id)) return
    const at = this.now()
    this.db
      .prepare(
        `INSERT INTO onramp_swaps (id, order_id, asset_id, provider, provider_ref, from_asset, from_amount, from_scaled, deposit_address, payout_address, quoted_xmr_atomic, delivered_xmr_atomic, payout_txid, status, reason, expires_at, created_at, updated_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '0', ?, ?, ?, ?, ?, 'delivered', 'one-tap swap (server/swap.js); matched on chain', ?, ?, ?, ?)`,
      )
      .run(s.id, order.id, order.assetId, s.provider, 'ramp', s.asset, s.deposit_amount, s.deposit_address, s.payout_address, s.expected_atomic, String(big(match.amount)), match.txid, s.expires_at, at, at, at)
  }

  /** Off-ramp: our payout row, then the provider, then the refund address. */
  async #reconcileOut(s, ps) {
    const payout = s.payout_kind === 'balance'
      ? this.db.prepare('SELECT status, reason FROM bal_withdrawals WHERE id = ?').get(s.payout_ref)
      : this.db.prepare('SELECT status, reason FROM exits WHERE id = ?').get(s.payout_ref)
    const paid = payout?.status === 'paid'
    // The refund: a transfer on our refund subaddress, credited by the deposit path.
    const refunds = s.refund_index >= 0 ? await this.wallet.incomingFor(s.refund_index) : []
    if (refunds.length) {
      const credited = s.refund_deposit_id ? this.db.prepare('SELECT credited_atomic FROM bal_credits WHERE deposit_id = ?').all(s.refund_deposit_id) : []
      const total = refunds.reduce((a, t) => a + big(t.amount), 0n)
      if (credited.length) return { state: 'refunded', reason: `the provider refunded ${total} atomic XMR; it is back in your balance`, xmrAtomic: total }
      return { state: 'held', reason: `the provider refunded ${total} atomic XMR; it is back in your balance once it has the deposit confirmations` }
    }
    if (!paid) {
      if (payout?.status === 'payout_uncertain') return { state: 'held', reason: 'our payment to the provider has an unknown outcome and is being reviewed; it is never re-sent automatically' }
      if (this.now() > s.expires_at + EXPIRY_GRACE_MS && payout?.status !== 'pending' && payout?.status !== 'payout_failed') return { state: 'expired', reason: 'nothing was sent' }
      return { state: 'waiting_payment', reason: payout?.reason ? String(payout.reason).slice(0, 160) : 'sending your XMR to the provider' }
    }
    if (!ps.ok) return { state: s.state === 'waiting_payment' ? 'confirming' : s.state }
    const map = { waiting: 'confirming', confirming: 'confirming', exchanging: 'exchanging', sending: 'sending', finished: 'arrived', held: 'held', failed: 'failed' }
    if (ps.state === 'refunded') return { state: 'held', reason: 'the provider says it refunded the XMR; it counts once our wallet sees it arrive' }
    if (ps.state === 'expired') return { state: 'held', reason: 'the provider marked the swap expired after we paid; it should refund the XMR to your balance. Contact its support if it does not.' }
    const state = map[ps.state] ?? s.state
    const reason = state === 'arrived' ? `the provider reports the ${s.asset} sent to your address (its word; check your wallet)` : state === 'held' ? 'the provider is holding this swap for checks; contact its support with the link' : ''
    return { state, reason }
  }

  // ------------------------------------------------------------ webhook

  /** POST /api/swap/webhook/:id with the Webhook-Key header. Triggers a poll; trusts nothing in the body. */
  async webhook(id, key) {
    const given = sha(String(key ?? ''))
    let row = null
    if (/^q[0-9a-f]{32}$/.test(id)) {
      const q = this.db.prepare('SELECT id, webhook_hash FROM ramp_quotes WHERE id = ?').get(id.slice(1))
      if (q && q.webhook_hash && safeEq(q.webhook_hash, given)) row = this.db.prepare('SELECT * FROM ramp_swaps WHERE quote_id = ?').get(q.id) ?? { pending: true }
    } else if (ID_RE.test(id)) {
      const s = this.#row(id)
      if (s && s.webhook_hash && safeEq(s.webhook_hash, given)) row = s
    }
    if (!row) throw new HttpError(401, 'webhook key rejected')
    if (row.pending) return { ok: true }
    await withLock(`ramp-swap:${row.id}`, () => this.#reconcile(this.#row(row.id)))
    return { ok: true }
  }

  // ------------------------------------------------------------ operator / views

  /** Owed by xmrpad because of swaps: nothing beyond what the balances already count. */
  operatorView() {
    const live = this.db.prepare("SELECT * FROM ramp_swaps WHERE state NOT IN ('credited', 'refunded', 'expired') ORDER BY created_at DESC LIMIT 500").all()
    let inFlightOutAtomic = 0n
    for (const s of live) if (s.direction === 'out' && s.state !== 'arrived' && s.state !== 'waiting_payment') inFlightOutAtomic += big(s.deposit_base)
    return {
      provider: this.provider.id,
      inFlightOutAtomic: String(inFlightOutAtomic),
      note: 'Off-ramp XMR already paid to a provider is in flight, not a liability: it left the book. A refund lands on a per-swap subaddress that is one of the paying balance\'s deposit addresses, so it is a liability again only once credited.',
      swaps: live.map((s) => ({
        swapId: s.id,
        direction: s.direction,
        asset: s.asset,
        state: s.state,
        providerState: s.provider_state,
        providerStatus: s.provider_status,
        providerRef: s.provider_ref,
        desk: s.desk,
        targetKind: s.target_kind,
        expectedAtomic: s.expected_atomic,
        xmrAtomic: s.xmr_atomic,
        depositBase: s.deposit_base,
        payoutKind: s.payout_kind,
        payoutRef: s.payout_ref,
        reason: s.reason,
        createdAt: s.created_at,
      })),
    }
  }

  policy() {
    return {
      enabled: true,
      provider: this.provider.id,
      simulated: this.provider.simulated === true,
      assets: Object.entries(SWAP_ASSETS).map(([id, a]) => ({ id, label: a.label, decimals: a.decimals, mint: a.mint ? this.cfg.usdcMint : null })),
      minKycRating: { onramp: this.cfg.minKycIn, offramp: this.cfg.minKycOut },
      maxSwapAtomic: String(this.cfg.maxSwapAtomic),
      dayCapAtomic: String(this.cfg.dayAtomic),
      floorXmrAtomic: String(requiredDeliveryAtomic()),
      allowlistEntryFormat: 'sol:<solana address>',
      notes: [
        'The swap provider holds your coin while the swap runs, not jamtis.',
        'jamtis calls the provider from its server: the provider does not see your IP and gets no email.',
        'XMR counts only once our wallet sees it arrive; a provider saying "sent" is not enough.',
      ],
    }
  }

  // ------------------------------------------------------------ HTTP

  matches(p) {
    return p === '/api/swap' || p.startsWith('/api/swap/') || p.startsWith('/api/solana/')
  }

  /**
   * The routes. `io`: { req, readJson, opAuth, isOperator, requireOperator, limiter }.
   * Provider-calling routes take an extra token from the 'expensive' bucket.
   */
  async route(p, method, url, io) {
    const costly = () => {
      const v = io.limiter?.take?.(io.req, 'expensive')
      if (v && !v.ok) throw new HttpError(429, `rate limited; retry in ${v.retryAfterSec}s`)
    }
    if (p === '/api/solana/blockhash' && method === 'GET') {
      costly()
      return this.#solana(() => this.solana.blockhash())
    }
    if (p === '/api/solana/token-account' && method === 'GET') {
      const owner = url.searchParams.get('owner') ?? ''
      const mint = url.searchParams.get('mint') ?? ''
      if (!isSolanaAddress(owner) || !isSolanaAddress(mint)) throw new HttpError(400, 'owner and mint must be Solana addresses')
      costly()
      return this.#solana(async () => ({ exists: (await this.solana.tokenAccount(owner, mint)).exists }))
    }
    if (p === '/api/swap/policy' && method === 'GET') return this.policy()
    if (p === '/api/swap/quote' && method === 'POST') {
      costly()
      return this.quote(await io.readJson())
    }
    if (p === '/api/swap/create' && method === 'POST') {
      costly()
      return this.create(await io.readJson())
    }
    if (p === '/api/swap/withdraw-quote' && method === 'POST') {
      costly()
      return this.withdrawQuote(await io.readJson())
    }
    if (p === '/api/swap/withdraw' && method === 'POST') {
      costly()
      return this.withdraw(await io.readJson(), io.opAuth())
    }
    if (p === '/api/swap/operator' && method === 'GET') {
      io.requireOperator()
      return this.operatorView()
    }
    if (p === '/api/swap/mock/advance' && method === 'POST' && this.provider instanceof MockSwapProvider) {
      io.requireOperator()
      const body = await io.readJson()
      const s = this.#row(String(body.swapId ?? ''))
      if (!s) throw new HttpError(404, 'no such swap')
      if (body.state) this.provider.set(s.provider_ref, String(body.state))
      else for (let i = 0; i < Math.min(10, Number(body.steps ?? 1)); i += 1) this.provider.advance(s.provider_ref)
      await this.tick()
      return this.status(s.id)
    }
    const hook = /^\/api\/swap\/webhook\/(q?[0-9a-f]{32})$/.exec(p)
    if (hook && method === 'POST') {
      await io.readJson().catch(() => ({}))
      return this.webhook(hook[1], io.req.headers['webhook-key'])
    }
    const one = /^\/api\/swap\/([0-9a-f]{32})$/.exec(p)
    if (one && method === 'GET') return this.status(one[1])
    throw new HttpError(404, `no route for ${method} ${p}`)
  }

  async #solana(fn) {
    try {
      return await fn()
    } catch (err) {
      throw new HttpError(err?.status ?? 502, String(err?.message ?? err))
    }
  }
}

function safeEq(a, b) {
  const x = Buffer.from(String(a))
  const y = Buffer.from(String(b))
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}
