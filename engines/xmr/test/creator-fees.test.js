// Creator fees up to 5% in all (1% + 4% creator; 6% from 2026-10-14 until
// the owner cut it on 2026-10-29), charged on every trade, paid to the creator.
//
// Owner decision 2026-10-14 (tasks/fees-6pct.md). Before this, a creator's
// declared fee was never charged (every buy paid the flat 1%), the creator's
// share was carved out of the platform's 1% and, except for 'rewards', never
// paid to anyone, and the creator fee stopped at graduation. These tests pin
// the behaviour that replaced it, end to end through the book.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { clearingFees, curveCost, curveReserveAt, quoteBuy } from '../server/curve.js'
import { buildManifest, signManifest, verifyManifest } from '../server/guardians.js'
import {
  encodeClaimBody,
  encodeCreatorClaimBody,
  encodeExitBody,
  encodeOrderBody,
  hex,
  setNetworkByte,
  unhex,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import {
  BPS,
  CURVE_DEFAULTS,
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
  FEES,
  NETWORK_BYTE,
} from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const XMR = 1_000_000_000_000n
const FINAL_GAP = EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS
const GENEROUS_LIMIT = 10n ** 15n

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

/** A launched market whose creator key is `creator` (a fresh one by default). */
async function launch({ fees = { totalBuyBps: 500, splits: { creator: 10_000 } }, creator = keypair(), bookOptions = {}, ...rest } = {}) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet, null, null, bookOptions)
  const created = await book.createMarket({
    name: 'Creator Coin',
    symbol: `CC${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    fees,
    identity: { creator: { label: 'maker', pubkey: hex(creator.pub) } },
    ...rest,
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  assert.equal(book.market(created.assetId).status, 'active')
  return { db, wallet, book, created, creator, assetId: created.assetId }
}

async function placeOrder({ book, wallet, assetId, atomic, keys = keypair(), maxPricePerUnit = NO_PRICE_CAP }) {
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo: 'SIM-buyer-refund' }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  return { keys, rho, orderId: placed.orderId }
}

async function buy(args) {
  const o = await placeOrder(args)
  await args.book.settleOrders()
  const order = args.book.orderStatus(o.orderId)
  assert.equal(order.status, 'filled', `buy did not fill: ${order.reason}`)
  return { ...o, order }
}

async function sell({ book, wallet, assetId, keys, rho, units }) {
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  return book.submitExit(
    signOp(
      encodeExitBody({
        assetId: unhex(assetId),
        value: units,
        ownerPk: keys.pub,
        rho,
        unitsToSell: units,
        minProceeds: ANY_FLOOR,
        spendMarker: spendMarkerFor(rho, keys.pub),
        notAfterHeight: 0n,
        payoutTo: 'SIM-seller-payout',
      }),
      keys.priv,
    ),
  )
}

async function creatorClaim({ book, wallet, assetId, keys, payoutTo = 'SIM-creator-payout', notAfterHeight, nonce = crypto.randomBytes(32), encode = encodeCreatorClaimBody }) {
  const height = await wallet.height()
  const op = signOp(
    encode({
      assetId: unhex(assetId),
      ownerPk: keys.pub,
      nonce,
      minProceeds: 0n,
      notAfterHeight: notAfterHeight ?? BigInt(height + 50),
      payoutTo,
    }),
    keys.priv,
  )
  return { op, nonce }
}

/** Every atomic unit the wallet holds is a reserve, operator revenue, or owed to someone. */
async function assertConserved(book, wallet, label) {
  const info = await wallet.info()
  let held = 0n
  for (const m of book.db.prepare('SELECT asset_id FROM markets').all()) {
    const market = book.market(m.asset_id)
    held += market.feesAtomic + market.residueAtomic + market.escrowAtomic
  }
  assert.equal(info.balanceAtomic, held + book.liabilitiesAtomic(), `${label}: wallet vs ledger`)
}

// ---------------------------------------------------------------- the ceiling

test('5% is accepted and 5.01% is refused', async () => {
  const { created } = await launch({ fees: { totalBuyBps: 500, splits: { creator: 10_000 } } })
  assert.equal(created.feeSchedule.totalBuyBps, 500n)
  assert.equal(created.feeSchedule.creatorBps, 400n)
  assert.equal(created.fees.curve.buyBps, 500n, 'a curve buy pays the full 5%')
  // 2026-10-16: no LP cut, so a pool trade pays 1% platform + the full
  // creator part, exactly like the curve (the 2026-10-15 4.75% clamp is gone).
  assert.equal(created.fees.curve.sellBps, 500n, 'a curve sell pays the same 5%')
  assert.equal(created.fees.curve.lpBps, 0n, 'no LP cut on the curve')
  assert.equal(created.fees.pool.buyBps, 500n, 'a pool trade pays 1% + 4%')
  assert.equal(created.fees.pool.sellBps, 500n)
  assert.equal(created.fees.pool.lpBps, 0n, 'no LP cut in the pool')
  assert.equal(created.fees.pool.creatorBps, 400n, 'the 4% creator part is not clamped')
  assert.equal(created.fees.pool.creatorClampedFromBps, undefined)
  assert.equal(created.fees.maxTotalBps, 500n)
  assert.match(created.feeSentence, /^You pay 5% on every buy and every sell\./)
  assert.doesNotMatch(created.feeSentence, /stays in the pool|rather than/)

  const book = new Book(openDb(':memory:'), new SimWallet())
  await assert.rejects(
    () =>
      book.createMarket({
        name: 'Over',
        symbol: 'OVER',
        fees: { totalBuyBps: 501, splits: { creator: 10_000 } },
        identity: { creator: { pubkey: hex(keypair().pub) } },
      }),
    /cannot exceed 5%/,
  )
  assert.equal(book.markets().length, 0)
})

test('a creator fee with no creator key to pay it to is refused at creation', async () => {
  const book = new Book(openDb(':memory:'), new SimWallet())
  await assert.rejects(
    () => book.createMarket({ name: 'Keyless', symbol: 'KEYLS', fees: { totalBuyBps: 300, splits: { creator: 10_000 } } }),
    (err) => err.status === 400 && /identity\.creator\.pubkey/.test(err.message),
  )
  // The platform fee alone needs no key.
  const ok = await book.createMarket({ name: 'Plain', symbol: 'PLAIN' })
  assert.equal(ok.fees.creatorBps, 0n)
  assert.equal(ok.fees.curve.buyBps, FEES.buyBps)
})

// ---------------------------------------------------------------- charged on every venue

test('a curve buy is charged the declared fee, and the creator balance accrues', async () => {
  const f = await launch({ fees: { totalBuyBps: 500, splits: { creator: 7_000, rewards: 3_000 } } })
  const before = f.book.market(f.assetId)
  const { order } = await buy({ ...f, atomic: 20_000_000_000n })

  const cost = curveCost({ basePrice: before.basePrice, slope: before.slope, sold: 0n, units: order.unitsFilled })
  const platform = (cost * FEES.buyBps) / BPS
  const creatorFee = (cost * 400n) / BPS
  assert.equal(order.spentAtomic, cost + platform + creatorFee, 'buyer pays cost + 1% + 4%')

  const after = f.book.market(f.assetId)
  assert.equal(after.reserveAtomic, cost, 'only the cost backs the token')
  assert.equal(after.feesAtomic - before.feesAtomic, platform, 'the platform keeps exactly its 1%')
  const toRewards = (creatorFee * 3_000n) / 10_000n
  assert.equal(f.book.dividends.totalOwed(f.assetId), toRewards, "the 'rewards' split goes to holders")
  assert.equal(f.book.creatorFees.owedAtomic(f.assetId), creatorFee - toRewards, 'every other split goes to the creator')
  await assertConserved(f.book, f.wallet, 'after a curve buy')

  // The same budget buys fewer units than in a platform-only market.
  const plain = await launch({ fees: { totalBuyBps: Number(FEES.buyBps), splits: {} } })
  const p = await buy({ ...plain, atomic: 20_000_000_000n })
  assert.ok(p.order.unitsFilled > order.unitsFilled, 'a 5% buy must get fewer units than a 1% buy')
})

test('a sealed clearing charges the same fee as a curve buy', async () => {
  const f = await launch({ modes: { fill: 'sealed' }, sealed: { windowBlocks: 10 } })
  const a = await placeOrder({ ...f, atomic: 10_000_000_000n, maxPricePerUnit: GENEROUS_LIMIT })
  const b = await placeOrder({ ...f, atomic: 15_000_000_000n, maxPricePerUnit: GENEROUS_LIMIT })
  await f.book.settleOrders()
  f.wallet.mine(20)
  const market = f.book.market(f.assetId)
  const [cleared] = await f.book.settleWindows()
  assert.equal(cleared.filled, 2)

  let expectedCreator = 0n
  let intoReserve = 0n
  for (const o of [a, b]) {
    const order = f.book.orderStatus(o.orderId)
    assert.equal(order.status, 'filled')
    const fees = clearingFees(market, order.spentAtomic)
    expectedCreator += fees.creatorFeeAtomic
    intoReserve += fees.intoReserveAtomic
  }
  const owed = f.book.creatorFees.owedAtomic(f.assetId)
  assert.ok(owed > 0n, 'a sealed fill must pay the creator')
  assert.equal(owed, expectedCreator)
  // 4% of what backs the units, within integer rounding.
  const rate = (owed * BPS) / intoReserve
  assert.ok(rate >= 399n && rate <= 400n, `creator rate on a sealed fill was ${rate} bps`)
  assert.equal(f.book.market(f.assetId).reserveAtomic, intoReserve)
  await assertConserved(f.book, f.wallet, 'after a sealed clearing')
})

test('a pool buy and a pool sell are both charged the creator fee', async () => {
  const f = await launch({ modes: { venue: 'pool' }, seedAtomic: 2n * XMR })
  const m0 = f.book.market(f.assetId)
  assert.equal(m0.graduated, true)

  const paid = 20_000_000_000n
  const bought = await buy({ ...f, atomic: paid })
  const spent = bought.order.spentAtomic
  // The pool platform cut is the same 1% as everywhere (0.30% before 2026-10-14).
  // No LP cut (2026-10-16): the creator gets the full 4% in the pool.
  const platform = (spent * FEES.buyBps) / BPS
  const outside = (spent * (FEES.buyBps + 400n)) / BPS
  const m1 = f.book.market(f.assetId)
  assert.equal(m1.feesAtomic - m0.feesAtomic, platform, 'the platform keeps 1%')
  assert.equal(f.book.creatorFees.owedAtomic(f.assetId), outside - platform, 'the creator gets 4% of a pool buy')
  assert.equal(m1.reserveAtomic - m0.reserveAtomic, spent - outside, 'only the swap input stays in the pool')
  assert.ok(outside * BPS <= spent * 500n, 'never above 5%')
  await assertConserved(f.book, f.wallet, 'after a pool buy')

  const owedBeforeSell = f.book.creatorFees.owedAtomic(f.assetId)
  const exit = await sell({ ...f, keys: bought.keys, rho: bought.rho, units: bought.order.unitsFilled })
  assert.equal(exit.status, 'paid')
  const sellCreator = (exit.grossAtomic * 400n) / BPS
  const sellPlatform = (exit.grossAtomic * FEES.buyBps) / BPS
  assert.equal(f.book.creatorFees.owedAtomic(f.assetId) - owedBeforeSell, sellCreator, 'the creator gets 4% of a pool sell')
  assert.equal(exit.payoutAtomic, exit.grossAtomic - sellPlatform - sellCreator - exit.exitFeeAtomic)
  assert.ok(exit.payoutAtomic < paid, 'a pool round trip must not come out ahead')
  await assertConserved(f.book, f.wallet, 'after a pool sell')
})

test('a curve market keeps charging the creator fee after it graduates', async () => {
  // A small curve that graduates on the first large buy: its graduation
  // reserve is lowered (a test-only Book option) to the reserve at unit 2,000.
  const small = { basePrice: 1_000_000n, slope: 49_500n }
  const f = await launch({ curve: small, bookOptions: { graduationReserveAtomic: curveReserveAt({ ...small, sold: 2_000n }) } })
  const crossing = await buy({ ...f, atomic: 200_000_000_000n })
  assert.equal(f.book.market(f.assetId).graduated, true, 'the curve must have graduated')
  const owedAfterCurve = f.book.creatorFees.owedAtomic(f.assetId)
  assert.ok(owedAfterCurve > 0n)

  const poolBuy = await buy({ ...f, atomic: 20_000_000_000n })
  const s = poolBuy.order.spentAtomic
  // The creator's full 4% in the pool too (no LP cut, 2026-10-16).
  const expected = (s * (FEES.buyBps + 400n)) / BPS - (s * FEES.buyBps) / BPS
  assert.equal(f.book.creatorFees.owedAtomic(f.assetId) - owedAfterCurve, expected)
  void crossing
})

// ---------------------------------------------------------------- the creator's claim

test('the creator claims once; a wrong key, a replay and an expired claim are refused', async () => {
  const f = await launch()
  await buy({ ...f, atomic: 100_000_000_000n })
  f.wallet.mine(FINAL_GAP)
  const owed = f.book.creatorFees.owedAtomic(f.assetId)
  assert.ok(owed > FEES.exitAtomic)

  // Somebody else's valid signature is not the creator's.
  const stranger = keypair()
  const wrong = await creatorClaim({ ...f, keys: stranger })
  await assert.rejects(() => f.book.submitCreatorClaim(wrong.op), (err) => err.status === 403)

  // A holder's dividend claim op cannot be passed off as a creator claim.
  const dividendShaped = await creatorClaim({ ...f, keys: f.creator, encode: encodeClaimBody })
  await assert.rejects(() => f.book.submitCreatorClaim(dividendShaped.op), /not a creator claim op/)

  // Expired.
  const height = await f.wallet.height()
  const stale = await creatorClaim({ ...f, keys: f.creator, notAfterHeight: BigInt(height - 1) })
  await assert.rejects(() => f.book.submitCreatorClaim(stale.op), /expired/)
  // Expiring too far ahead is a standing authorisation, refused too.
  const forever = await creatorClaim({ ...f, keys: f.creator, notAfterHeight: BigInt(height + 100_000) })
  await assert.rejects(() => f.book.submitCreatorClaim(forever.op), /at most/)

  const liabilitiesBefore = f.book.liabilitiesAtomic()
  const good = await creatorClaim({ ...f, keys: f.creator })
  const paid = await f.book.submitCreatorClaim(good.op)
  assert.equal(paid.status, 'paid')
  assert.equal(paid.amountAtomic, owed)
  const sent = f.wallet.sent.filter((s) => s.address === 'SIM-creator-payout')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].amount, owed)
  assert.equal(f.book.creatorFees.owedAtomic(f.assetId), 0n)
  assert.equal(f.book.liabilitiesAtomic(), liabilitiesBefore - owed, 'a paid claim leaves the liabilities')

  // The same signed op again: refused, and nothing more is sent.
  await assert.rejects(() => f.book.submitCreatorClaim(good.op), /already been submitted/)
  // A fresh op with nothing left: refused.
  const empty = await creatorClaim({ ...f, keys: f.creator })
  await assert.rejects(() => f.book.submitCreatorClaim(empty.op), /no creator earnings/)
  assert.equal(f.wallet.sent.filter((s) => s.address === 'SIM-creator-payout').length, 1)
  await assertConserved(f.book, f.wallet, 'after the claim')
})

test('creator money from deposits that are not yet final is held back', async () => {
  const f = await launch()
  await buy({ ...f, atomic: 100_000_000_000n })
  const owed = f.book.creatorFees.owedAtomic(f.assetId)

  const early = await f.book.creatorEarnings(f.assetId)
  assert.equal(early.heldBackAtomic, owed)
  assert.equal(early.claimableNowAtomic, 0n)
  const tooSoon = await creatorClaim({ ...f, keys: f.creator })
  await assert.rejects(() => f.book.submitCreatorClaim(tooSoon.op), (err) => err.status === 409 && /final/.test(err.message))
  assert.equal(f.book.creatorFees.owedAtomic(f.assetId), owed, 'a refused claim debits nothing')

  // A refused claim did not burn its nonce: the same op works once final.
  f.wallet.mine(FINAL_GAP)
  const paid = await f.book.submitCreatorClaim(tooSoon.op)
  assert.equal(paid.amountAtomic, owed)

  // A later buy's fee is held while the earlier, final part is released.
  await buy({ ...f, atomic: 100_000_000_000n })
  const mixed = await f.book.creatorEarnings(f.assetId)
  assert.equal(mixed.heldBackAtomic, mixed.owedAtomic)
})

test('an escrow launch holds the creator balance, and a failed one voids it', async () => {
  const f = await launch({
    modes: { settlement: 'escrow' },
    escrow: { goalUnits: CURVE_DEFAULTS.graduateAt, deadlineBlocks: 30 },
  })
  await buy({ ...f, atomic: 100_000_000_000n })
  f.wallet.mine(FINAL_GAP)
  const owed = f.book.creatorFees.owedAtomic(f.assetId)
  assert.ok(owed > 0n)
  const held = await f.book.creatorEarnings(f.assetId)
  assert.equal(held.claimableNowAtomic, 0n, 'nothing is claimable while the launch may still be refunded')

  f.wallet.mine(40)
  const [decided] = await f.book.settleEscrow()
  assert.equal(decided.outcome, 'failed')
  assert.equal(f.book.creatorFees.owedAtomic(f.assetId), 0n, 'buyers got the fee back, so the creator is owed nothing')
  assert.equal(f.book.solvency(f.assetId).creatorOwedAtomic, 0n)
})

// ---------------------------------------------------------------- liabilities

test('the creator balance is a liability: book-wide, per market, and in the recovery manifest', async () => {
  const f = await launch()
  await buy({ ...f, atomic: 50_000_000_000n })
  const market = f.book.market(f.assetId)
  const owed = f.book.creatorFees.owedAtomic(f.assetId)
  assert.ok(owed > 0n)

  assert.equal(f.book.liabilitiesAtomic(), market.reserveAtomic + owed)
  const s = f.book.solvency(f.assetId)
  assert.equal(s.creatorOwedAtomic, owed)
  assert.ok(s.walletShouldHoldAtLeastAtomic >= market.reserveAtomic + market.feesAtomic + owed)

  const creators = new Map([[f.assetId, { ownerPk: hex(f.creator.pub), owedAtomic: owed, payoutAddress: '' }]])
  const manifest = signManifest(
    buildManifest({
      network: 'stagenet',
      operatorPk: f.book.receipts.operatorPk,
      markets: f.book.markets(),
      notes: f.book.receipts.outstandingNotes(),
      creators,
    }),
    f.book.receipts.key,
  )
  const asset = manifest.assets.find((a) => a.assetId === f.assetId)
  assert.deepEqual(asset.creator, { ownerPk: hex(f.creator.pub), owedAtomic: String(owed), payoutAddress: '' })
  const check = verifyManifest(manifest)
  assert.equal(check.ok, true, check.problems.join('; '))
  assert.equal(BigInt(manifest.totals.owedAtomic), BigInt(asset.distributedAtomic) + owed)

  // The creator row is signed: changing what it owes breaks the signature.
  const tampered = structuredClone(manifest)
  tampered.assets.find((a) => a.assetId === f.assetId).creator.owedAtomic = String(owed * 2n)
  tampered.totals.owedAtomic = String(BigInt(tampered.totals.owedAtomic) + owed)
  assert.equal(verifyManifest(tampered).signatureValid, false)
})

// ---------------------------------------------------------------- no round trip profits

test('a buy then a sell never returns more than was paid, on the curve or the pool', async () => {
  for (const options of [{}, { modes: { venue: 'pool' }, seedAtomic: 2n * XMR }]) {
    const f = await launch(options)
    for (const atomic of [5_000_000_000n, 40_000_000_000n, 120_000_000_000n]) {
      const b = await buy({ ...f, atomic })
      const exit = await sell({ ...f, keys: b.keys, rho: b.rho, units: b.order.unitsFilled })
      assert.ok(
        exit.payoutAtomic + exit.exitFeeAtomic <= b.order.spentAtomic,
        `${options.modes?.venue ?? 'curve'}: sold for ${exit.payoutAtomic + exit.exitFeeAtomic} after paying ${b.order.spentAtomic}`,
      )
    }
    // Even with the creator buying and selling into their own market, the
    // creator fee they collect is less than the fees the round trip cost.
    const owedBeforeBuy = f.book.creatorFees.owedAtomic(f.assetId)
    const c = await buy({ ...f, atomic: 40_000_000_000n, keys: f.creator })
    const exit = await sell({ ...f, keys: f.creator, rho: c.rho, units: c.order.unitsFilled })
    const earned = f.book.creatorFees.owedAtomic(f.assetId) - owedBeforeBuy
    assert.ok(earned > 0n)
    assert.ok(exit.payoutAtomic + earned < c.order.spentAtomic, 'self-dealing must not pay')
    await assertConserved(f.book, f.wallet, 'after round trips')
  }
})

// ---------------------------------------------------------------- old markets and discounts

test('an old market keeps working: no creator key means no creator fee, and an old 8% schedule is capped', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: 'Legacy', symbol: 'LEGACY' })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  // A schedule stored under the old 10% ceiling, with no creator key.
  db.prepare('UPDATE markets SET fee_schedule_json = ? WHERE asset_id = ?').run(
    JSON.stringify({ totalBuyBps: '800', platformBps: '100', creatorBps: '700', splits: { creator: '10000' } }),
    created.assetId,
  )
  const f = { book, wallet, assetId: created.assetId }
  const m = book.market(created.assetId)
  assert.equal(book.decorate(m).fees.creatorBps, 0n)
  assert.match(book.decorate(m).feeSentence, /not charged/)
  const first = await buy({ ...f, atomic: 20_000_000_000n })
  const cost1 = curveCost({ basePrice: m.basePrice, slope: m.slope, sold: 0n, units: first.order.unitsFilled })
  assert.equal(first.order.spentAtomic, cost1 + (cost1 * FEES.buyBps) / BPS, 'platform fee only')
  assert.equal(book.creatorFees.owedAtomic(created.assetId), 0n)

  // Once a key exists the old 7% creator portion is charged at the 5% cap,
  // the most any market was ever created with (config.js LOCKED_MAX_CREATOR_BPS).
  const identity = { ...m.identity, creator: { label: '', pubkey: 'c1'.repeat(32) } }
  db.prepare('UPDATE markets SET identity_json = ? WHERE asset_id = ?').run(JSON.stringify(identity), created.assetId)
  const m2 = book.market(created.assetId)
  assert.equal(book.decorate(m2).fees.curve.buyBps, 600n)
  const second = await buy({ ...f, atomic: 20_000_000_000n })
  const cost2 = curveCost({ basePrice: m2.basePrice, slope: m2.slope, sold: m2.sold, units: second.order.unitsFilled })
  assert.equal(second.order.spentAtomic, cost2 + (cost2 * FEES.buyBps) / BPS + (cost2 * 500n) / BPS)
})

test('a rewards discount lowers the platform part only; the creator fee is charged in full', () => {
  const market = {
    graduated: false,
    basePrice: 1_000_000n,
    slope: 495n,
    sold: 0n,
    graduateAt: 200_000n,
    reserveAtomic: 0n,
    feeSchedule: { totalBuyBps: '600', platformBps: '100', splits: { creator: '10000' } },
    identity: { creator: { pubkey: 'c1'.repeat(32) } },
  }
  const full = quoteBuy(market, 10_000_000_000n)
  const half = quoteBuy(market, 10_000_000_000n, { platformDiscountPct: 50n })
  const cost = (q) => q.nextReserveAtomic
  assert.equal(full.platformFeeAtomic, (cost(full) * 100n) / BPS)
  assert.equal(half.platformFeeAtomic, (cost(half) * 50n) / BPS, 'half the platform fee')
  assert.equal(half.creatorFeeAtomic, (cost(half) * 500n) / BPS, 'the whole creator fee')
})

test('a market launched under the old 6% ceiling keeps its 5% creator part after the cut to 5%', async () => {
  // Launch at today's ceiling, then store the schedule a 2026-10-14..29 launch
  // locked: 1% platform + 5% creator. Lowering the ceiling bounds new markets
  // only; this one keeps charging exactly what it locked, on every venue.
  const f = await launch()
  f.db.prepare('UPDATE markets SET fee_schedule_json = ? WHERE asset_id = ?').run(
    JSON.stringify({ totalBuyBps: '600', platformBps: '100', creatorBps: '500', splits: { creator: '10000' } }),
    f.assetId,
  )
  // Its LP terms, if it locked any, carry the old ceiling too.
  const lp = f.db.prepare('SELECT lp_fee_json FROM markets WHERE asset_id = ?').get(f.assetId)?.lp_fee_json
  if (lp) {
    const t = JSON.parse(lp)
    const legacy = { ...t, capBps: '600', poolCreatorBps: String(600n - 100n - BigInt(t.baseFeeBps)), creatorDeclaredBps: '500' }
    f.db.prepare('UPDATE markets SET lp_fee_json = ? WHERE asset_id = ?').run(JSON.stringify(legacy), f.assetId)
  }
  const m = f.book.market(f.assetId)
  const fees = f.book.decorate(m).fees
  assert.equal(fees.creatorBps, 500n, 'not clamped to the new 4%')
  assert.equal(fees.curve.buyBps, 600n)
  assert.equal(fees.curve.sellBps, 600n)
  assert.equal(fees.maxTotalBps, 600n, 'disclosed against the ceiling it was created under')
  const before = f.book.market(f.assetId)
  const { order } = await buy({ ...f, atomic: 20_000_000_000n })
  const cost = curveCost({ basePrice: before.basePrice, slope: before.slope, sold: before.sold, units: order.unitsFilled })
  assert.equal(order.spentAtomic, cost + (cost * FEES.buyBps) / BPS + (cost * 500n) / BPS, 'buyer pays cost + 1% + the locked 5%')
  assert.equal(f.book.creatorFees.owedAtomic(f.assetId), (cost * 500n) / BPS, 'the creator still gets 5%')
  await assertConserved(f.book, f.wallet, 'after a legacy 6% curve buy')
})

// ---------------------------------------------------------------- over HTTP

test('the HTTP surface: create with a creator fee, disclose it, read and claim the balance', async () => {
  const { createServer } = await import('../server/index.js')
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const server = createServer({ db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const get = async (p) => (await (await fetch(base + p)).json()).data
  try {
    const health = await get('/api/health')
    assert.equal(BigInt(health.maxTotalBuyBps), 500n)
    assert.equal(BigInt(health.maxCreatorBps), 400n)

    const creator = keypair()
    const res = await fetch(`${base}/api/market`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Http Coin',
        symbol: 'HTTPC',
        fees: { totalBuyBps: 400, splits: { creator: 7500, rewards: 2500 } },
        identity: { creator: { pubkey: hex(creator.pub) } },
      }),
    })
    const created = (await res.json()).data
    assert.equal(BigInt(created.fees.curve.buyBps), 400n, 'the fee schedule reaches createMarket over HTTP')
    wallet.pay(created.feeAddrIndex, BigInt(created.dueAtomic))
    wallet.mine(DEPOSIT_CONFIRMATIONS)
    await book.tick()

    const token = await get(`/api/token?asset=${created.assetId}`)
    assert.equal(BigInt(token.fees.curve.buyBps), 400n)
    // 1% + 3% on the pool too: no LP cut (owner decision 2026-10-16).
    assert.equal(BigInt(token.fees.pool.buyBps), 400n)
    assert.equal(BigInt(token.fees.pool.lpBps), 0n)
    assert.equal(BigInt(health.poolLpBps), 0n)
    assert.equal(BigInt(health.maxPoolCreatorBps), 400n)
    assert.match(token.feeSentence, /^You pay 4% on every buy and every sell\./)
    assert.match(token.fees.lpNote, /liquidity providers earn no fee share; pools are seeded by the team/)

    await buy({ book, wallet, assetId: created.assetId, atomic: 100_000_000_000n })
    wallet.mine(FINAL_GAP)
    const earnings = await get(`/api/creator?asset=${created.assetId}`)
    assert.ok(BigInt(earnings.claimableNowAtomic) > 0n)
    assert.equal(earnings.creatorPk, hex(creator.pub))

    const { op } = await creatorClaim({ book, wallet, assetId: created.assetId, keys: creator })
    const claimed = await (
      await fetch(`${base}/api/creator/claim`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) })
    ).json()
    assert.equal(claimed.success, true, claimed.error)
    assert.equal(BigInt(claimed.data.amountAtomic), BigInt(earnings.claimableNowAtomic))

    const page = await (await fetch(`${base}/token.html`)).text()
    assert.match(page, /id="creatorearn"/)
    const first = await fetch(`${base}/js/creator.js`)
    assert.equal(first.status, 200)
    // pages revalidate: an unchanged file answers 304 with no body
    const etag = first.headers.get('etag')
    assert.match(etag, /^"[\w-]{27}"$/)
    assert.equal(first.headers.get('cache-control'), 'no-cache')
    const again = await fetch(`${base}/js/creator.js`, { headers: { 'if-none-match': etag } })
    assert.equal(again.status, 304)
    assert.equal((await fetch(`${base}/js/creator.js`, { headers: { 'if-none-match': '"stale"' } })).status, 200)
  } finally {
    server.close()
  }
})
