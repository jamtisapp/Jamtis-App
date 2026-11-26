// The on-ramp: how a buyer who holds no Monero ends up holding a position.
//
// Monero is delisted from Coinbase, Binance's main markets, Kraken's US book and
// most other places a newcomer already has an account. So the realistic funnel
// is not "buyer has XMR", it is "buyer has BTC, ETH or a stablecoin and has no
// idea how to get XMR". Every step we make them take there is a step most of
// them will not take.
//
// The trick this file rests on is that the buy flow already has exactly the
// primitive a swap needs. An order owns a fresh Monero subaddress, and that
// subaddress *is* the order: whatever confirms on it fills the order, and
// nothing else identifies it. A swap provider will pay out to any address you
// give it. So we give it the order's subaddress, and the buyer never touches
// XMR, never holds XMR and never needs a Monero wallet to buy.
//
//   buyer's BTC -> provider -> XMR -> order subaddress -> curve fill -> note
//                  ^^^^^^^^
//                  never us
//
// What that costs, stated plainly because the rest of this project is built on
// not hiding this kind of thing:
//
//   1. The buyer's other coin goes to a third party we do not control. If that
//      provider steals it, our book never sees the money and can do nothing
//      about it. We are not the custodian on that leg; we are not even a party
//      to it. That is a real risk being moved, not removed.
//   2. The provider learns a link: funding address -> an xmrpad order
//      subaddress. Monero hides what happens after, but the swap itself is a
//      visible edge. A buyer who cares should swap into their own wallet first
//      and pay us from there, and the UI says so.
//   3. Swap rates float and the leg takes time. We do not bind a price. The XMR
//      that arrives fills at the curve price when it arrives, exactly like any
//      other payment. The quote is an estimate and is labelled as one.
//
// We take no cut of the swap. Our fee is the same buy fee as any other order.

import crypto from 'node:crypto'
import { MIN_BUY_ATOMIC, ONRAMP } from './config.js'
import { now, toOrder, toSwap } from './db.js'
import { HttpError } from './book.js'
import { publicKeyFromRaw } from './ops.js'

/**
 * How far a provider's reported payout may exceed the XMR quoted when the swap
 * was created before it is refused. Red team M10: `expectedXmrAtomic` was
 * stored and never compared, so the simulated provider — on by default, with an
 * unauthenticated deposit control — would mint whatever a caller claimed to
 * have deposited.
 */
export const DELIVERY_TOLERANCE_BPS = 1_000n // 10%

/**
 * The longest an on-ramp may hold an order open, counted from the order's own
 * creation height. #armExpiry re-arms on every poll, and with no ceiling a swap
 * someone else attached could hold a victim's order open for ever (red team
 * M10). Three re-arm periods is longer than any provider keeps a swap alive.
 */
export const MAX_ONRAMP_HOLD_BLOCKS = () => ONRAMP.extraTtlBlocks * 3

/**
 * The bytes an order's buyer key signs to attach a swap to that order: proof
 * the caller owns the order, not just its id. Length-prefixed like every other
 * signed payload in this repo, under its own domain.
 */
export function swapAuthBytes({ orderId, fromAsset, fromAmount, refundAddress = '' }) {
  const parts = []
  for (const f of ['xmrpad-onramp-swap-v1', orderId, fromAsset, fromAmount, refundAddress]) {
    const b = Buffer.from(String(f ?? ''), 'utf8')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    parts.push(len, b)
  }
  return Buffer.concat(parts)
}

/** From-amounts are integers scaled by 1e8, which is enough for every asset
 *  below (BTC's satoshi is the finest unit any of them has). */
export const FROM_SCALE = 100_000_000n

/**
 * Assets the on-ramp accepts, with a rate expressed as atomic XMR per one whole
 * unit of the asset.
 *
 * These rates are FIXED AND FAKE. They exist so the simulated provider is
 * deterministic and so tests assert on arithmetic rather than on a market. A
 * real provider quotes live and its quote replaces all of this; nothing here is
 * a price feed and nothing here should ever be shown without the simulated
 * label the UI already carries.
 *
 * The address patterns catch typos. They are not validation: only the receiving
 * chain can say whether an address exists, so a pattern match here means "this
 * could be one of those", never "this is yours".
 */
export const ASSETS = {
  BTC: {
    name: 'Bitcoin',
    chain: 'Bitcoin',
    rate: 600_000_000_000_000n,
    addr: /^(bc1[a-z0-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,39})$/,
    slow: 'Bitcoin confirmations are slow. Expect tens of minutes before the swap even starts.',
  },
  ETH: {
    name: 'Ether',
    chain: 'Ethereum',
    rate: 20_000_000_000_000n,
    addr: /^0x[0-9a-fA-F]{40}$/,
    slow: '',
  },
  USDT: {
    name: 'Tether (TRC20)',
    chain: 'Tron',
    rate: 6_000_000_000n,
    addr: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
    slow: '',
  },
  LTC: {
    name: 'Litecoin',
    chain: 'Litecoin',
    rate: 600_000_000_000n,
    addr: /^(ltc1[a-z0-9]{25,62}|[LM3][a-km-zA-HJ-NP-Z1-9]{25,39})$/,
    slow: '',
  },
  BCH: {
    name: 'Bitcoin Cash',
    chain: 'Bitcoin Cash',
    rate: 3_000_000_000_000n,
    addr: /^((bitcoincash:)?[qp][a-z0-9]{41}|[13][a-km-zA-HJ-NP-Z1-9]{25,39})$/,
    slow: '',
  },
  SOL: {
    name: 'Solana',
    chain: 'Solana',
    rate: 1_200_000_000_000n,
    addr: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
    slow: '',
  },
  DOGE: {
    name: 'Dogecoin',
    chain: 'Dogecoin',
    rate: 1_500_000_000n,
    addr: /^[DA9][a-km-zA-HJ-NP-Z1-9]{25,39}$/,
    slow: '',
  },
}

/** What a swap desk keeps for itself, and what the Monero payout costs it. */
export const SIM_SPREAD_BPS = 50n // 0.5%
export const SIM_NETWORK_FEE_ATOMIC = 200_000_000n // 0.0002 XMR

/** States a swap can be in. The first three are live; the rest are terminal. */
export const SWAP_LIVE = ['awaiting_deposit', 'confirming', 'exchanging']
export const SWAP_TERMINAL = ['delivered', 'failed', 'refunded', 'expired']

const ID = () => crypto.randomBytes(16).toString('hex')

// ---------- amount parsing ----------

/** Parse a decimal string into 1e8-scaled integer units. No floats anywhere. */
export function parseFromAmount(input, asset = 'that asset') {
  const raw = String(input ?? '').trim()
  if (!raw) throw new HttpError(400, `how much ${asset} are you sending?`)
  const m = /^(\d*)(?:\.(\d{0,8}))?$/.exec(raw)
  if (!m || (m[1] === '' && !m[2])) {
    throw new HttpError(400, `${raw} is not an amount; use digits with up to 8 decimal places`)
  }
  const whole = BigInt(m[1] === '' ? '0' : m[1])
  const frac = BigInt((m[2] ?? '').padEnd(8, '0'))
  const scaled = whole * FROM_SCALE + frac
  if (scaled <= 0n) throw new HttpError(400, 'the amount must be greater than zero')
  return scaled
}

export function formatFromAmount(scaled) {
  const v = BigInt(scaled ?? 0)
  const whole = v / FROM_SCALE
  const frac = (v % FROM_SCALE).toString().padStart(8, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : String(whole)
}

const ceilDiv = (a, b) => (a + b - 1n) / b

// ---------- the pure rate maths, shared by the provider and the quote route ----------

/**
 * What a swap of `fromScaled` units of `fromAsset` is expected to deliver.
 *
 * The three deductions are named separately on purpose. A buyer comparing our
 * estimate against a spot price will find a gap, and the gap should be itemised
 * rather than left to look like a hidden fee of ours. Ours is zero here.
 */
export function quoteSwapMath(fromAsset, fromScaled) {
  const asset = ASSETS[fromAsset]
  if (!asset) throw new HttpError(400, `${fromAsset} is not an asset this on-ramp accepts`)
  const grossAtomic = (BigInt(fromScaled) * asset.rate) / FROM_SCALE
  const spreadAtomic = (grossAtomic * SIM_SPREAD_BPS) / 10_000n
  const afterSpread = grossAtomic - spreadAtomic
  const networkFeeAtomic = afterSpread > SIM_NETWORK_FEE_ATOMIC ? SIM_NETWORK_FEE_ATOMIC : afterSpread
  return {
    rateAtomicPerUnit: asset.rate,
    grossAtomic,
    spreadAtomic,
    networkFeeAtomic,
    xmrAtomic: afterSpread - networkFeeAtomic,
    xmrpadCutAtomic: 0n,
  }
}

/**
 * The smallest amount of an asset worth swapping: enough that the delivered XMR
 * clears the minimum buy with the configured margin left over.
 *
 * Inverting the quote rather than guessing a number is what makes this honest.
 * A swap that arrives under the minimum buy cannot fill, and an on-ramped buyer
 * usually has no Monero address for us to refund to, so it would land as a
 * recorded debt. Refusing the order up front is strictly kinder.
 */
export function minimumFromScaled(fromAsset) {
  const asset = ASSETS[fromAsset]
  if (!asset) throw new HttpError(400, `${fromAsset} is not an asset this on-ramp accepts`)
  const need = requiredDeliveryAtomic()
  const afterSpread = need + SIM_NETWORK_FEE_ATOMIC
  const gross = ceilDiv(afterSpread * 10_000n, 10_000n - SIM_SPREAD_BPS)
  return ceilDiv(gross * FROM_SCALE, asset.rate)
}

export function maximumFromScaled(fromAsset) {
  const asset = ASSETS[fromAsset]
  return (ONRAMP.maxDeliveredAtomic * FROM_SCALE) / asset.rate
}

/** Minimum buy plus the margin that covers a rate moving against the buyer. */
export const requiredDeliveryAtomic = () =>
  MIN_BUY_ATOMIC + (MIN_BUY_ATOMIC * ONRAMP.minimumMarginBps) / 10_000n

// ---------- the provider interface ----------

/**
 * A swap provider is five methods and a disclosure. Nothing about our ledger
 * appears in it, which is the point: any swap desk implements the same five
 * and drops in unchanged.
 *
 *   assets()  -> [{ asset, name, chain, minFromScaled, maxFromScaled }]
 *   quote({ fromAsset, fromScaled })
 *       -> { xmrAtomic, rateAtomicPerUnit, grossAtomic, spreadAtomic,
 *            networkFeeAtomic, xmrpadCutAtomic }
 *   create({ fromAsset, fromScaled, payoutAddress, refundAddress })
 *       -> { ref, depositAddress, depositMemo, depositScaled, expectedXmrAtomic,
 *            expiresAt, trackUrl }
 *   status(ref)
 *       -> { state, receivedFromScaled, payoutXmrAtomic, payoutTxid, reason }
 *
 * and, as fields: `id`, `name`, `simulated`, `kyc`, `custody`.
 *
 * Real providers (Trocador) use the newer adapter interface in
 * server/swap-providers.js and the /api/swap/* routes in server/swap.js.
 *
 * `state` must be one of SWAP_LIVE or SWAP_TERMINAL. A provider that cannot
 * distinguish confirming from exchanging should report `confirming`; inventing
 * progress a buyer cannot verify is worse than reporting less of it.
 */
export class SimSwapProvider {
  constructor() {
    this.id = 'sim'
    this.name = 'Simulated swap desk'
    this.simulated = true
    this.kyc = 'none'
    this.custody =
      'Simulated. No coin of any kind moves, and the rates are fixed constants, not a market.'
    this.swaps = new Map()
    this.nextIndex = 1
  }

  assets() {
    return Object.entries(ASSETS).map(([asset, a]) => ({
      asset,
      name: a.name,
      chain: a.chain,
      note: a.slow,
      minFromScaled: minimumFromScaled(asset),
      maxFromScaled: maximumFromScaled(asset),
    }))
  }

  quote({ fromAsset, fromScaled }) {
    return quoteSwapMath(fromAsset, fromScaled)
  }

  async create({ fromAsset, fromScaled, payoutAddress, refundAddress = '' }) {
    const ref = `sim-${this.nextIndex++}`
    const expected = quoteSwapMath(fromAsset, fromScaled).xmrAtomic
    this.swaps.set(ref, {
      ref,
      fromAsset,
      fromScaled: BigInt(fromScaled),
      receivedFromScaled: 0n,
      payoutAddress,
      refundAddress,
      state: 'awaiting_deposit',
      reason: '',
      payoutTxid: '',
      steps: 0,
    })
    return {
      ref,
      depositAddress: `SIM-${fromAsset}-deposit-${ref}`,
      depositMemo: '',
      depositScaled: BigInt(fromScaled),
      expectedXmrAtomic: expected,
      // Real desks hold a quote for a few minutes and then re-float it. Ten
      // minutes here so the expiry path is exercised rather than theoretical.
      expiresAt: now() + 10 * 60 * 1000,
      trackUrl: '',
    }
  }

  async status(ref) {
    const s = this.#get(ref)
    // A float: the payout follows what actually arrived, not what was promised.
    // That is how real desks behave, and it is why this book never binds a fill
    // price to a swap quote.
    const payout =
      s.state === 'delivered' ? quoteSwapMath(s.fromAsset, s.receivedFromScaled).xmrAtomic : 0n
    return {
      state: s.state,
      receivedFromScaled: s.receivedFromScaled,
      payoutXmrAtomic: payout,
      payoutTxid: s.payoutTxid,
      reason: s.reason,
    }
  }

  #get(ref) {
    const s = this.swaps.get(ref)
    if (!s) throw new HttpError(404, `the provider has no swap ${ref}`)
    return s
  }

  // --- simulation controls, used by tests and the dev UI only ---

  /** The buyer sent their coin. Defaults to exactly what was asked for. */
  deposit(ref, scaled = null) {
    const s = this.#get(ref)
    if (s.state !== 'awaiting_deposit') throw new HttpError(409, `swap ${ref} is ${s.state}`)
    s.receivedFromScaled = scaled === null ? s.fromScaled : BigInt(scaled)
    s.state = 'confirming'
    return s
  }

  /** Push a deposited swap along: confirming -> exchanging -> delivered. */
  advance(ref, steps = 1) {
    const s = this.#get(ref)
    for (let i = 0; i < steps; i += 1) {
      if (s.state === 'confirming') s.state = 'exchanging'
      else if (s.state === 'exchanging') {
        s.state = 'delivered'
        s.payoutTxid = crypto.randomBytes(32).toString('hex')
      }
    }
    return s
  }

  fail(ref, reason = 'the provider could not complete the exchange') {
    const s = this.#get(ref)
    s.state = 'failed'
    s.reason = reason
    return s
  }

  refund(ref, reason = 'the provider sent the deposit back') {
    const s = this.#get(ref)
    s.state = 'refunded'
    s.reason = reason
    return s
  }
}

export function makeSwapProvider() {
  // Only the legacy simulated provider lives here; the real providers and
  // their mock run the /api/swap/* routes (server/swap.js).
  if (ONRAMP.mode !== 'sim') return null
  return new SimSwapProvider()
}

// ---------- the on-ramp itself ----------

export class OnRamp {
  /**
   * @param requireOwnerSig  refuse a swap unless `ownerSig` is the order buyer
   *   key's signature over swapAuthBytes. Off by default ONLY because the HTTP
   *   route in index.js does not pass `ownerSig` through yet; turning it on
   *   before that would refuse every swap. See red team M10.
   */
  constructor(book, provider = null, { requireOwnerSig = false } = {}) {
    this.book = book
    this.db = book.db
    this.wallet = book.wallet
    this.provider = provider ?? new SimSwapProvider()
    this.requireOwnerSig = requireOwnerSig
  }

  /** Is `ownerSig` the order's buyer key signing this exact swap request? */
  #ownsOrder(order, { fromAsset, fromAmount, refundAddress, ownerSig }) {
    const sig = Buffer.from(String(ownerSig ?? ''), 'hex')
    if (sig.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(String(order.buyerPk ?? ''))) return false
    try {
      return crypto.verify(
        null,
        swapAuthBytes({ orderId: order.id, fromAsset, fromAmount, refundAddress }),
        publicKeyFromRaw(Buffer.from(order.buyerPk, 'hex')),
        sig,
      )
    } catch {
      return false
    }
  }

  /**
   * Everything a buyer needs to decide whether to use this at all, in the words
   * we would want read out to us before handing a stranger a Bitcoin.
   */
  disclosure() {
    return {
      provider: this.provider.id,
      providerName: this.provider.name,
      simulated: this.provider.simulated === true,
      kyc: this.provider.kyc,
      custodyNote: this.provider.custody,
      xmrpadCut: 'none. The on-ramp adds no fee of ours; the normal buy fee is unchanged.',
      risks: [
        'Your coin goes to the swap provider, not to us. If it takes your money, our book never sees it and we cannot make you whole.',
        'The provider learns that your funding address paid a jamtis order address. Monero hides what happens after that, but the swap itself is a visible link.',
        'Nothing binds the price. The XMR the swap delivers fills at the curve price when it arrives, so the estimate below is an estimate.',
        'If less arrives than the minimum buy, the order cannot fill. With no Monero refund address on the order it becomes a recorded debt instead of a refund, which is why small swaps are refused up front.',
      ],
      privateAlternative:
        'For the best privacy, swap into a Monero wallet you control and pay the order from there. The on-ramp trades that link away for convenience.',
    }
  }

  assets() {
    return this.provider.assets().map((a) => ({
      ...a,
      minFromAmount: formatFromAmount(a.minFromScaled),
      maxFromAmount: formatFromAmount(a.maxFromScaled),
    }))
  }

  /** A preview. Takes no order, creates nothing, commits to nothing. */
  quote({ fromAsset, fromAmount }) {
    const asset = ASSETS[fromAsset]
    if (!asset) {
      throw new HttpError(
        400,
        `${fromAsset} is not an asset this on-ramp accepts; the options are ${Object.keys(ASSETS).join(', ')}`,
      )
    }
    const fromScaled = parseFromAmount(fromAmount, fromAsset)
    const math = this.provider.quote({ fromAsset, fromScaled })
    const required = requiredDeliveryAtomic()
    const minScaled = minimumFromScaled(fromAsset)
    const maxScaled = maximumFromScaled(fromAsset)

    let refusal = ''
    if (math.xmrAtomic < required) {
      refusal =
        `${fromAmount} ${fromAsset} is estimated to deliver too little XMR to buy safely. ` +
        `The minimum buy is ${MIN_BUY_ATOMIC} atomic and rates move while the swap runs, so this ` +
        `on-ramp needs an estimate of at least ${required} atomic. Send at least ` +
        `${formatFromAmount(minScaled)} ${fromAsset}.`
    } else if (fromScaled > maxScaled) {
      refusal = `this is v0 and will not route more than ${formatFromAmount(maxScaled)} ${fromAsset} in one swap.`
    }

    return {
      fromAsset,
      fromAmount: formatFromAmount(fromScaled),
      fromScaled,
      ...math,
      minBuyAtomic: MIN_BUY_ATOMIC,
      requiredAtomic: required,
      minFromAmount: formatFromAmount(minScaled),
      maxFromAmount: formatFromAmount(maxScaled),
      acceptable: refusal === '',
      refusal,
      estimateOnly:
        'An estimate. The swap rate floats and the fill happens at the curve price when the XMR lands.',
      assetNote: asset.slow,
    }
  }

  /**
   * Attach a swap to an existing order. The order is untouched apart from its
   * expiry: it keeps the same signed intent, the same note identifier and the
   * same subaddress. All we do is tell a third party to pay that subaddress.
   */
  async create({ orderId, fromAsset, fromAmount, refundAddress = '', ownerSig = '' }) {
    const order = toOrder(this.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId))
    if (!order) throw new HttpError(404, 'no such order')
    // Ownership before anything that changes state. Without it anyone holding
    // an order id could attach a swap to it, take its single live-swap slot,
    // and keep re-arming its expiry (red team M10).
    if (
      this.requireOwnerSig &&
      !this.#ownsOrder(order, {
        fromAsset,
        fromAmount: String(fromAmount ?? '').trim(),
        refundAddress: String(refundAddress ?? '').trim(),
        ownerSig,
      })
    ) {
      throw new HttpError(
        403,
        "attaching a swap to an order needs the order key's signature over the request; only the buyer who placed the order can do this",
      )
    }
    if (order.status !== 'awaiting_payment') {
      throw new HttpError(
        409,
        `that order is ${order.status.replace('_', ' ')}, so it is not waiting for a payment any more`,
      )
    }

    const existing = this.forOrder(orderId).find((s) => SWAP_LIVE.includes(s.status))
    if (existing) {
      throw new HttpError(
        409,
        'that order already has a swap running; finish or abandon it before starting another, because two swaps paying one order would fill at two different prices',
      )
    }

    const quote = this.quote({ fromAsset, fromAmount })
    if (!quote.acceptable) throw new HttpError(400, quote.refusal)

    const clean = String(refundAddress ?? '').trim()
    if (clean && !ASSETS[fromAsset].addr.test(clean)) {
      throw new HttpError(
        400,
        `that does not look like a ${fromAsset} address. It is where the provider sends your coin back if the swap fails, so a wrong one loses it.`,
      )
    }

    const created = await this.provider.create({
      fromAsset,
      fromScaled: quote.fromScaled,
      // The whole mechanism, in one argument: the swap pays the order.
      payoutAddress: order.subaddress,
      refundAddress: clean,
    })

    const swapId = ID()
    const stamp = now()
    this.db
      .prepare(
        `INSERT INTO onramp_swaps (id, order_id, asset_id, provider, provider_ref, from_asset,
           from_amount, from_scaled, deposit_address, deposit_memo, refund_address, payout_address,
           quoted_xmr_atomic, track_url, status, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_deposit', ?, ?, ?)`,
      )
      .run(
        swapId,
        order.id,
        order.assetId,
        this.provider.id,
        created.ref,
        fromAsset,
        quote.fromAmount,
        String(quote.fromScaled),
        created.depositAddress,
        created.depositMemo ?? '',
        clean,
        order.subaddress,
        String(created.expectedXmrAtomic ?? quote.xmrAtomic),
        created.trackUrl ?? '',
        Number(created.expiresAt ?? 0),
        stamp,
        stamp,
      )

    const expiry = await this.#armExpiry(order)

    return {
      swap: this.swap(swapId),
      order: { id: order.id, assetId: order.assetId, payTo: order.subaddress, ...expiry },
      quote,
      disclosure: this.disclosure(),
      note:
        `Send ${quote.fromAmount} ${fromAsset} to the deposit address. The provider converts it and pays ` +
        `the XMR to your order's own subaddress, so the fill happens exactly as if you had paid in XMR yourself. ` +
        `You never hold XMR at any point.`,
    }
  }

  swap(id) {
    const row = this.db.prepare('SELECT * FROM onramp_swaps WHERE id = ?').get(id)
    if (!row) throw new HttpError(404, 'no such swap')
    return this.#decorate(toSwap(row))
  }

  forOrder(orderId) {
    return this.db
      .prepare('SELECT * FROM onramp_swaps WHERE order_id = ? ORDER BY created_at DESC')
      .all(orderId)
      .map(toSwap)
      .map((s) => this.#decorate(s))
  }

  /** The swap and the order it feeds, read as one thing, because a buyer is
   *  waiting on one outcome and does not care which of the two legs it is in. */
  #decorate(swap) {
    const order = toOrder(this.db.prepare('SELECT * FROM orders WHERE id = ?').get(swap.orderId))
    return {
      ...swap,
      fromAmountDisplay: formatFromAmount(swap.fromScaled),
      receivedFromDisplay: formatFromAmount(swap.receivedFromScaled),
      live: SWAP_LIVE.includes(swap.status),
      stage: STAGES[swap.status] ?? swap.status,
      order: order
        ? {
            id: order.id,
            status: order.status,
            reason: order.reason,
            receivedAtomic: order.receivedAtomic,
            unitsFilled: order.unitsFilled,
            spentAtomic: order.spentAtomic,
            expiresHeight: order.expiresHeight,
          }
        : null,
    }
  }

  /**
   * Keep an on-ramped order open while its swap is alive.
   *
   * Without this the feature has a hole big enough to lose money in: the default
   * order TTL is about four hours, a Bitcoin leg can eat an hour before the
   * provider starts, and an order that expires stops being watched. The XMR
   * would then land on a subaddress belonging to a closed order. So the expiry
   * is pushed out on creation and re-armed on every poll, and `settleOrders`
   * separately reopens an expired order whose swap did deliver.
   */
  async #armExpiry(order) {
    const height = await this.wallet.height()
    // Never past a fixed ceiling from the order's own creation: re-arming on
    // every poll must not hold an order open indefinitely (red team M10).
    const ceiling = Number(order.createdHeight ?? height) + MAX_ONRAMP_HOLD_BLOCKS()
    const target = Math.min(height + ONRAMP.extraTtlBlocks, ceiling)
    if (order.expiresHeight >= target) {
      return { expiresHeight: order.expiresHeight, currentHeight: height }
    }
    this.db
      .prepare('UPDATE orders SET expires_height = ?, reason = ? WHERE id = ?')
      .run(
        target,
        'held open for a cross-chain swap, which can take much longer than a direct Monero payment',
        order.id,
      )
    return { expiresHeight: target, currentHeight: height }
  }

  /**
   * Poll every live swap. Called from the watcher next to the order settler, so
   * a swap delivering and the order filling happen in the same sweep.
   */
  async tick() {
    const live = this.db
      .prepare(
        `SELECT * FROM onramp_swaps WHERE status IN (${SWAP_LIVE.map(() => '?').join(',')})`,
      )
      .all(...SWAP_LIVE)
      .map(toSwap)
    if (live.length === 0) return []

    const out = []
    for (const swap of live) {
      try {
        out.push(await this.#pollOne(swap))
      } catch (err) {
        this.db
          .prepare('UPDATE onramp_swaps SET reason = ?, updated_at = ? WHERE id = ?')
          .run(`the provider could not be reached: ${err.message ?? err}`, now(), swap.id)
        out.push({ swapId: swap.id, status: swap.status, reason: String(err.message ?? err) })
      }
    }
    return out.filter(Boolean)
  }

  async #pollOne(swap) {
    const state = await this.provider.status(swap.providerRef)

    // A quote that was never funded eventually goes stale. Saying so beats
    // leaving a dead panel claiming it is still waiting.
    if (
      state.state === 'awaiting_deposit' &&
      swap.expiresAt > 0 &&
      now() > swap.expiresAt &&
      swap.receivedFromScaled === 0n
    ) {
      this.#update(swap.id, {
        status: 'expired',
        reason: 'the provider quote expired before any deposit arrived. Nothing was sent, so nothing is owed.',
      })
      return { swapId: swap.id, status: 'expired' }
    }

    if (state.state === 'delivered' && !swap.deliveredAt) {
      return await this.#deliver(swap, state)
    }

    if (state.state === swap.status && state.receivedFromScaled === swap.receivedFromScaled) {
      return null
    }

    this.#update(swap.id, {
      status: state.state,
      reason: state.reason ?? '',
      receivedFromScaled: state.receivedFromScaled,
    })

    // Every sign of life buys the order more room.
    if (SWAP_LIVE.includes(state.state)) {
      const order = toOrder(this.db.prepare('SELECT * FROM orders WHERE id = ?').get(swap.orderId))
      if (order && order.status === 'awaiting_payment') await this.#armExpiry(order)
    }

    return { swapId: swap.id, status: state.state, receivedFromScaled: state.receivedFromScaled }
  }

  /**
   * The provider says it paid. For a real provider that means XMR is already on
   * its way to the order's subaddress and the ordinary watcher will see it, so
   * there is nothing to do but record it. Only the simulated provider needs a
   * hand, because no chain exists to carry its payment.
   */
  async #deliver(swap, state) {
    const payout = BigInt(state.payoutXmrAtomic ?? 0n)

    // Hold the provider to its own quote. A real provider's XMR arrives on
    // chain whatever it claims, so a mismatch there is recorded, not acted on.
    // The simulated provider's "delivery" is the book minting into the order,
    // so an over-claim there is refused outright: without this, an
    // unauthenticated /api/onramp/sim/deposit of any size minted that much.
    const quoted = swap.quotedXmrAtomic ?? 0n
    const cap = (quoted * (10_000n + DELIVERY_TOLERANCE_BPS)) / 10_000n
    let mismatch = ''
    if (quoted > 0n && payout > cap) {
      const why =
        `the provider reported delivering ${payout} atomic XMR, more than the ${quoted} quoted ` +
        `plus ${DELIVERY_TOLERANCE_BPS / 100n}% tolerance`
      if (this.provider.simulated) {
        this.#update(swap.id, {
          status: 'failed',
          reason: `${why}; refused, nothing was paid into the order`,
          receivedFromScaled: state.receivedFromScaled,
        })
        return { swapId: swap.id, status: 'failed', reason: why }
      }
      mismatch = `${why}; the order fills on what actually confirms on chain`
    }

    if (this.provider.simulated) {
      const order = toOrder(this.db.prepare('SELECT * FROM orders WHERE id = ?').get(swap.orderId))
      if (order && payout > 0n) this.wallet.pay(order.addressIndex, payout)
    }
    this.#update(swap.id, {
      status: 'delivered',
      reason: mismatch,
      receivedFromScaled: state.receivedFromScaled,
      deliveredXmrAtomic: payout,
      payoutTxid: state.payoutTxid ?? '',
      deliveredAt: now(),
    })
    return {
      swapId: swap.id,
      status: 'delivered',
      deliveredXmrAtomic: payout,
      // Deliberately not called "filled". The order fills when the payment
      // confirms on the Monero side, which is a separate fact from the swap
      // claiming to have sent it.
      note: 'the XMR is on its way to the order subaddress; the order fills when it confirms',
    }
  }

  #update(id, fields) {
    const map = {
      status: 'status',
      reason: 'reason',
      receivedFromScaled: 'received_from_scaled',
      deliveredXmrAtomic: 'delivered_xmr_atomic',
      payoutTxid: 'payout_txid',
      deliveredAt: 'delivered_at',
    }
    const sets = []
    const values = []
    for (const [key, column] of Object.entries(map)) {
      if (fields[key] === undefined) continue
      sets.push(`${column} = ?`)
      values.push(typeof fields[key] === 'bigint' ? String(fields[key]) : fields[key])
    }
    sets.push('updated_at = ?')
    values.push(now(), id)
    this.db.prepare(`UPDATE onramp_swaps SET ${sets.join(', ')} WHERE id = ?`).run(...values)
  }
}

/** Plain-language stage names. The buyer is not tracking a state machine. */
export const STAGES = {
  awaiting_deposit: 'waiting for your coin to reach the swap provider',
  confirming: 'your coin is confirming on its own chain',
  exchanging: 'the provider is exchanging it for Monero',
  delivered: 'the provider has sent the Monero to your order address',
  failed: 'the swap failed; the provider holds your coin, not us',
  refunded: 'the provider sent your coin back',
  expired: 'the quote expired before any coin arrived',
}
