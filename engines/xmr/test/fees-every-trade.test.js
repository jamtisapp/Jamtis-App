// One platform fee on every trade, a creator part split at launch.
//
// Owner decision 2026-10-14:
//   - the platform fee is a flat 1% on EVERY trade: curve buys and sells, pool
//     buys and sells. Before it, a curve sell paid no platform fee at all (only
//     the network exit fee) and a pool trade paid 0.30% platform plus a fixed
//     0.25% liquidity cut. Both are gone.
//   - the creator part (0-4%; 0-5% under the 6% ceiling until 2026-10-29) is
//     charged on every trade too, never above 5% in total, and splits at launch, fixed for ever, between creator and rewards
//     (holder rewards). 'pool' and 'buyback' are refused: no fee stays in the
//     pool, and liquidity is added by users after graduation.
//   - the standard launch is 2%: 1% platform + 1% creator, all to the creator.
//   - holder rewards from a trade go to the holders as they stood before it.
//   - every receipt signs the fees its trade paid, part by part.
//
// There is no LP cut on any market created now (owner decision 2026-10-16
// removed the 0.25% cut of 2026-10-15). The pure-pricing tests below use
// market objects without lpBps, which read 0 exactly like a market created
// now; test/no-lp-cut.test.js covers new terms and the legacy 25 bps markets.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  clearingFees,
  curveCost,
  curveReserveAt,
  marketFees,
  poolBuyFill,
  poolSellFill,
  quoteBuy,
  quoteSell,
  splitCreatorFee,
} from '../server/curve.js'
import { addZap } from '../server/amm.js'
import { verifyReceipt, leafHash } from '../server/receipts.js'
import { BPS, DEPOSIT_CONFIRMATIONS, FEES, MAX_TOTAL_BUY_BPS } from '../server/config.js'
import { boot, buy, hex, keypair, lpAdd, sell } from './attack/helpers.mjs'

const XMR = 1_000_000_000_000n
const SPLIT = { creator: 6_000, rewards: 4_000 }

/** Create a market, paying its create fee and any seed. */
async function launch(ctx, over = {}) {
  const creator = over.creator ?? keypair()
  const created = await ctx.book.createMarket({
    name: `Fee ${crypto.randomInt(1e6)}`,
    symbol: `FEE${crypto.randomInt(1e5)}`,
    identity: { creator: { pubkey: hex(creator.pub) } },
    ...over,
  })
  ctx.wallet.pay(created.feeAddrIndex, created.dueAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  assert.equal(ctx.book.market(created.assetId).status, 'active')
  return { assetId: created.assetId, created, creator }
}

/** wallet = reserves + fees + residue + escrow + liabilities, to the atomic unit. */
async function assertConserved({ book, wallet }, label) {
  const info = await wallet.info()
  let held = 0n
  for (const m of book.db.prepare('SELECT asset_id FROM markets').all()) {
    const market = book.market(m.asset_id)
    held += market.feesAtomic + market.residueAtomic + market.escrowAtomic
  }
  assert.equal(info.balanceAtomic, held + book.liabilitiesAtomic(), `${label}: wallet vs ledger`)
}

const marketWith = (creatorTotalBps, splits, extra = {}) => ({
  graduated: false,
  basePrice: 1_000_000n,
  slope: 495n,
  sold: 10_000n,
  graduateAt: 200_000n,
  reserveAtomic: curveReserveAt({ basePrice: 1_000_000n, slope: 495n, sold: 10_000n }),
  poolUnits: 0n,
  feeSchedule: { totalBuyBps: String(100 + creatorTotalBps), platformBps: '100', splits },
  identity: { creator: { pubkey: 'c1'.repeat(32) } },
  ...extra,
})

// ---------------------------------------------------------------- pure pricing

test('every venue charges exactly 1% platform + the creator part, never above 5%', () => {
  const rand = (n) => BigInt(crypto.randomInt(Number(n)))
  for (let i = 0; i < 300; i++) {
    const creatorBps = rand(MAX_TOTAL_BUY_BPS - FEES.buyBps + 1n)
    const splits = creatorBps > 0n ? SPLIT : {}
    const curve = marketWith(Number(creatorBps), splits)
    const pool = {
      ...curve,
      graduated: true,
      reserveAtomic: 50n * XMR + rand(10n * XMR),
      poolUnits: 50_000n + rand(50_000n),
    }
    const atomic = 1_000_000_000n + rand(20n * XMR)

    // Curve buy: fee on the cost, each part floored.
    const cb = quoteBuy(curve, atomic)
    const cost = cb.spentAtomic - cb.platformFeeAtomic - cb.creatorFeeAtomic
    assert.equal(cb.platformFeeAtomic, (cost * FEES.buyBps) / BPS)
    assert.equal(cb.creatorFeeAtomic, (cost * creatorBps) / BPS)
    assert.ok((cb.platformFeeAtomic + cb.creatorFeeAtomic) * BPS <= cost * MAX_TOTAL_BUY_BPS)

    // Curve sell: 1% + creator on the gross (it paid 0% before 2026-10-14).
    const units = 1n + rand(9_999n)
    const cs = quoteSell(curve, units, 0n)
    assert.equal(cs.platformFeeAtomic, (cs.grossAtomic * FEES.buyBps) / BPS)
    assert.equal(cs.creatorFeeAtomic, (cs.grossAtomic * creatorBps) / BPS)
    assert.equal(cs.netAtomic, cs.grossAtomic - cs.platformFeeAtomic - cs.creatorFeeAtomic)

    // Pool buy: the fee comes off the top of what was spent.
    const pb = quoteBuy(pool, atomic)
    assert.equal(pb.platformFeeAtomic, (pb.spentAtomic * FEES.buyBps) / BPS)
    const total = pb.platformFeeAtomic + pb.creatorFeeAtomic
    assert.equal(total, (pb.spentAtomic * (FEES.buyBps + creatorBps)) / BPS)
    assert.ok(total * BPS <= pb.spentAtomic * MAX_TOTAL_BUY_BPS)

    // Pool sell: no fixed liquidity cut on the units any more.
    const ps = quoteSell(pool, units, 0n)
    assert.equal(ps.grossAtomic, (pool.reserveAtomic * units) / (pool.poolUnits + units))
    assert.equal(ps.platformFeeAtomic, (ps.grossAtomic * FEES.buyBps) / BPS)
    assert.equal(ps.creatorFeeAtomic, (ps.grossAtomic * creatorBps) / BPS)

    // Every creator fee splits into parts that add up exactly.
    for (const q of [cb, cs, pb, ps]) {
      const p = q.creatorPartsAtomic
      assert.equal(p.creator + p.rewards, q.creatorFeeAtomic)
      assert.equal(p.pool, undefined)
    }

    // Sealed clearings charge the same rates.
    for (const m of [curve, pool]) {
      const c = clearingFees(m, atomic)
      assert.ok((c.platformFeeAtomic + c.creatorFeeAtomic) * BPS <= atomic * MAX_TOTAL_BUY_BPS)
      assert.equal(c.creatorPartsAtomic.creator + c.creatorPartsAtomic.rewards, c.creatorFeeAtomic)
    }
  }
})

test('the per-venue disclosure is one rate everywhere, and the old pool cuts are gone', () => {
  assert.equal(FEES.poolPlatformBps, undefined, 'the 0.30% pool platform cut is gone')
  assert.equal(FEES.poolLiquidityBps, undefined, 'the 0.25% pool liquidity cut is gone')
  const f = marketFees(marketWith(100, { creator: 5_000, rewards: 5_000 }))
  for (const v of [f.curve.buyBps, f.curve.sellBps, f.pool.buyBps, f.pool.sellBps]) assert.equal(v, 200n)
  assert.equal(f.pool.liquidityBps, undefined, 'no fee stays in the pool')
  assert.equal(f.toHolderRewardsBps, 50n)
  assert.equal(f.toCreatorBps, 50n)
  assert.equal(f.splitsFixed, true)
  const max = marketFees(marketWith(400, { creator: 10_000 }))
  assert.equal(max.pool.buyBps, MAX_TOTAL_BUY_BPS)
})

test('the creator part splits exactly; the remainder goes to the first declared of creator, rewards', () => {
  assert.deepEqual(splitCreatorFee(1_001n, { creator: 3_333, rewards: 6_667 }), {
    creator: 334n, // floor(333.6) + the remainder of 1
    rewards: 667n,
  })
  assert.deepEqual(splitCreatorFee(7n, { rewards: 10_000 }), { creator: 0n, rewards: 7n })
  assert.deepEqual(splitCreatorFee(0n, SPLIT), { creator: 0n, rewards: 0n })
})

test('no fee stays in the pool: a pool trade leaves the reserve with exactly what the swap needs', () => {
  const x = 100n * XMR
  const y = 100_000n
  const b = poolBuyFill({ reserveAtomic: x, reserveUnits: y, atomicIn: XMR, creatorBps: 400n, splits: { rewards: 10_000 } })
  assert.equal(b.nextReserveAtomic - x, b.spentAtomic - b.platformFeeAtomic - b.creatorFeeAtomic)
  const sold = poolSellFill({ reserveAtomic: x, reserveUnits: y, units: 1_000n, creatorBps: 400n, splits: { rewards: 10_000 } })
  assert.equal(sold.nextReserveAtomic, x - sold.grossAtomic)
  // A zap pays the same swap fees and keeps none of them in the pool.
  const z = addZap({ reserveAtomic: x, poolUnits: y, totalShares: 1_000_000n, atomicIn: XMR, creatorBps: 400n, splits: { creator: 10_000 } })
  assert.deepEqual(Object.keys(z.creatorPartsAtomic).sort(), ['creator', 'rewards'])
})

// ---------------------------------------------------------------- launch defaults and refusals

test('the standard launch is 2%: 1% platform + 1% creator, all to the creator', async () => {
  const ctx = boot()
  const keyed = await ctx.book.createMarket({ name: 'Std', symbol: 'STDA', identity: { creator: { pubkey: 'c1'.repeat(32) } } })
  assert.equal(keyed.feeSchedule.totalBuyBps, 200n)
  assert.equal(keyed.feeSchedule.creatorBps, 100n)
  assert.deepEqual(keyed.feeSchedule.splits, { creator: 10_000n })
  assert.equal(keyed.fees.curve.sellBps, 200n)

  // No creator key: nobody could claim a creator part, so it is 0.
  const keyless = await ctx.book.createMarket({ name: 'Std', symbol: 'STDB' })
  assert.equal(keyless.feeSchedule.totalBuyBps, FEES.buyBps)
  assert.equal(keyless.fees.creatorBps, 0n)

  // A creator may choose 0%.
  const zero = await ctx.book.createMarket({
    name: 'Std',
    symbol: 'STDC',
    identity: { creator: { pubkey: 'c1'.repeat(32) } },
    fees: { totalBuyBps: 100, splits: {} },
  })
  assert.equal(zero.fees.creatorBps, 0n)
  // The same in the pool: no LP cut (owner decision 2026-10-16).
  assert.match(zero.feeSentence, /^You pay 1% on every buy and every sell\. All of it goes to the platform\./)
  assert.match(zero.feeSentence, /The same applies on the curve and, after graduation \(or from the start on a pool launch\), in the pool\./)
})

test('a buyback split is refused before any money is taken, as are unknown split names', async () => {
  const ctx = boot()
  const identity = { creator: { pubkey: 'c1'.repeat(32) } }
  await assert.rejects(
    () => ctx.book.createMarket({ name: 'BB', symbol: 'BBACK', identity, fees: { totalBuyBps: 300, splits: { buyback: 10_000 } } }),
    (err) => err.status === 400 && /buyback split is not supported/.test(err.message),
  )
  await assert.rejects(
    () => ctx.book.createMarket({ name: 'BB', symbol: 'BBACK', identity, fees: { totalBuyBps: 300, splits: { dev: 10_000 } } }),
    (err) => err.status === 400 && /not a split this book can pay/.test(err.message),
  )
  assert.equal(ctx.book.markets().length, 0)
})

// ---------------------------------------------------------------- settlement

test('a curve buy settles exactly what was quoted, and the signed receipt carries every part', async () => {
  const ctx = boot()
  const { assetId } = await launch(ctx, { fees: { totalBuyBps: 500, splits: SPLIT } })
  // A first holder, so the measured buy's holder-rewards part has someone to go to.
  await buy({ ...ctx, assetId, atomic: 20_000_000_000n })
  const before = ctx.book.market(assetId)
  const owedRewards0 = ctx.book.dividends.totalOwed(assetId)
  const owedCreator0 = ctx.book.creatorFees.owedAtomic(assetId)

  const atomic = 30_000_000_000n
  const quoted = quoteBuy(before, atomic)
  const b = await buy({ ...ctx, assetId, atomic })
  assert.equal(b.unitsOut, quoted.unitsOut)
  const after = ctx.book.market(assetId)

  assert.equal(after.feesAtomic - before.feesAtomic, quoted.platformFeeAtomic, 'platform part as quoted')
  assert.equal(ctx.book.creatorFees.owedAtomic(assetId) - owedCreator0, quoted.creatorPartsAtomic.creator)
  assert.equal(ctx.book.dividends.totalOwed(assetId) - owedRewards0, quoted.creatorPartsAtomic.rewards)
  const cost = curveCost({ basePrice: before.basePrice, slope: before.slope, sold: before.sold, units: quoted.unitsOut })
  assert.equal(after.reserveAtomic - before.reserveAtomic, cost, 'no fee is parked in the reserve')

  const receipt = ctx.book.receipts.forNote(hex(b.keys.pub), hex(b.rho))
  assert.equal(verifyReceipt(receipt).ok, true)
  // Version 4 (referral payouts) is version 3 plus the referral fields;
  // version 5 (the LP cut) adds lpBps and lpFeeAtomic, 0 on a curve buy;
  // version 6 (the terminal fee) adds the venue and the terminal fee, 0 on the pad.
  assert.equal(receipt.receiptVersion, 6)
  assert.equal(receipt.orderVenue, 'pad')
  assert.equal(receipt.terminalFeeAtomic, '0')
  assert.equal(receipt.referrerPk, '', 'an unreferred buyer: no referrer')
  assert.equal(receipt.referrerAtomic, '0')
  assert.equal(receipt.lpBps, '0', 'a curve buy pays no LP cut')
  assert.equal(receipt.lpFeeAtomic, '0')
  assert.equal(receipt.platformBps, '100')
  assert.equal(receipt.creatorBps, '400')
  assert.deepEqual(receipt.splits, { creator: '6000', rewards: '4000' })
  assert.equal(receipt.platformFeeAtomic, String(quoted.platformFeeAtomic))
  assert.equal(receipt.creatorFeeAtomic, String(quoted.creatorFeeAtomic))
  assert.equal(receipt.creatorShareAtomic, String(quoted.creatorPartsAtomic.creator))
  assert.equal(receipt.holderRewardsAtomic, String(quoted.creatorPartsAtomic.rewards))
  assert.equal(receipt.poolShareAtomic, undefined, 'version 3 has no pool share')
  assert.ok(!/dividend/i.test(JSON.stringify(receipt)), 'a receipt says holder rewards, never dividends')

  // Every fee field is signed: changing any one breaks the signature.
  for (const field of ['platformBps', 'creatorBps', 'platformFeeAtomic', 'creatorShareAtomic', 'holderRewardsAtomic', 'lpBps', 'lpFeeAtomic']) {
    assert.equal(verifyReceipt({ ...receipt, [field]: '1' }).ok, false, field)
  }
  assert.equal(verifyReceipt({ ...receipt, splits: { creator: '10000' } }).ok, false, 'splits')
  // Stripping the version to pass it off as an old receipt fails too.
  const { receiptVersion, ...downgraded } = receipt
  void receiptVersion
  assert.equal(verifyReceipt(downgraded).ok, false)

  // The liability tree commits to notes, not fees: the proof still matches.
  const proof = ctx.book.receipts.proofFor(hex(b.keys.pub), hex(b.rho))
  assert.equal(proof.leaf, hex(leafHash({ assetId, ownerPk: receipt.ownerPk, rho: receipt.rho, units: receipt.units })))

  // And the standalone verifier, which imports nothing from the book, agrees.
  const dir = join(tmpdir(), `xmrpad-receipt-${crypto.randomBytes(4).toString('hex')}`)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'receipt.json')
  writeFileSync(file, JSON.stringify(receipt))
  const run = spawnSync(process.execPath, ['tools/verify-receipt.mjs', file], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.match(run.stdout, /SIGNATURE {2}: VALID/)
  assert.match(run.stdout, /holder rewards/)
  writeFileSync(file, JSON.stringify({ ...receipt, holderRewardsAtomic: String(BigInt(receipt.holderRewardsAtomic) + 1n) }))
  assert.equal(spawnSync(process.execPath, ['tools/verify-receipt.mjs', file], { encoding: 'utf8' }).status, 1)

  await assertConserved(ctx, 'after curve buys')
})

test('a receipt issued before fee fields existed still verifies', async () => {
  const ctx = boot()
  const market = { assetId: 'aa'.repeat(32), symbol: 'OLD', graduated: false, settlementMode: 'instant' }
  const old = ctx.book.receipts.issue({
    market,
    order: { buyerPk: 'bb'.repeat(32), rho: 'cc'.repeat(32), txid: 'dd'.repeat(32) },
    units: 10n,
    pricePerUnitAtomic: 5n,
    paidAtomic: 50n,
    height: 1,
  })
  assert.equal(old.receiptVersion, undefined)
  assert.equal(verifyReceipt(old).ok, true)
})

test('a curve sell pays 1% platform + the creator part (it paid neither before)', async () => {
  const ctx = boot()
  const { assetId } = await launch(ctx, { fees: { totalBuyBps: 300, splits: { creator: 10_000 } } })
  const b = await buy({ ...ctx, assetId, atomic: 40_000_000_000n })
  const m = ctx.book.market(assetId)
  const fees0 = m.feesAtomic
  const owed0 = ctx.book.creatorFees.owedAtomic(assetId)
  const exit = await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.units, value: b.units })
  assert.equal(exit.status, 'paid')
  const platform = (exit.grossAtomic * 100n) / BPS
  const creator = (exit.grossAtomic * 200n) / BPS
  assert.equal(exit.payoutAtomic, exit.grossAtomic - platform - creator - exit.exitFeeAtomic)
  const m1 = ctx.book.market(assetId)
  assert.equal(m1.feesAtomic - fees0, platform + exit.exitFeeAtomic)
  assert.equal(ctx.book.creatorFees.owedAtomic(assetId) - owed0, creator)
  await assertConserved(ctx, 'after a curve sell')
})

test('before graduation no fee is parked: a full sell-off empties the reserve, and graduation opens the pool with the curve reserve only', async () => {
  // A small curve: graduation at the reserve of unit 2,000, supply derived.
  const small = { basePrice: 1_000_000n, slope: 49_500n }
  const ctx = boot({ graduationReserveAtomic: curveReserveAt({ ...small, sold: 2_000n }) })
  const { assetId } = await launch(ctx, {
    fees: { totalBuyBps: 500, splits: { creator: 5_000, rewards: 5_000 } },
    curve: small,
  })
  const a = await buy({ ...ctx, assetId, atomic: 20_000_000_000n })
  let m = ctx.book.market(assetId)
  assert.equal(m.reserveAtomic, curveReserveAt(m), 'reserve = exactly what the curve owes')

  await sell({ ...ctx, assetId, keys: a.keys, rho: a.rho, units: a.units, value: a.units })
  m = ctx.book.market(assetId)
  assert.equal(m.sold, 0n)
  assert.equal(m.reserveAtomic, 0n, 'nobody holds anything and nothing was parked')
  assert.equal(ctx.book.solvency(assetId).solvent, true)
  await assertConserved(ctx, 'after a full sell-off')

  await buy({ ...ctx, assetId, atomic: 200_000_000_000n })
  m = ctx.book.market(assetId)
  assert.equal(m.graduated, true)
  assert.equal(m.reserveAtomic, curveReserveAt({ ...m, sold: m.sold }))
  assert.equal(m.poolUnits, m.supply - m.graduateAt)
  assert.ok(m.reserveAtomic / m.poolUnits <= m.basePrice + m.slope * (m.graduateAt - 1n), 'the pool opens at or below the last curve price')
  await assertConserved(ctx, 'after graduation')
})

test('after graduation LP shares are unchanged by trading and no fee is added to the pool', async () => {
  const ctx = boot()
  const { assetId } = await launch(ctx, {
    fees: { totalBuyBps: 500, splits: { creator: 10_000 } },
    modes: { venue: 'pool' },
    seedAtomic: 2n * XMR,
  })
  const lp = await lpAdd({ ...ctx, assetId, atomic: XMR })
  const start = ctx.book.lpPositionsOf(hex(lp.keys.pub))[0]
  assert.ok(start.shares > 0n)
  const m0 = ctx.book.market(assetId)
  const q = quoteBuy(m0, 50_000_000_000n)
  const b = await buy({ ...ctx, assetId, atomic: 50_000_000_000n })
  const m1 = ctx.book.market(assetId)
  assert.equal(m1.reserveAtomic - m0.reserveAtomic, q.spentAtomic - q.platformFeeAtomic - q.creatorFeeAtomic)
  await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.units, value: b.units })
  const m2 = ctx.book.market(assetId)
  assert.equal(m2.lpShares, m0.lpShares, 'trading mints no shares')
  assert.equal(ctx.book.lpPositionsOf(hex(lp.keys.pub))[0].shares, start.shares)
  await assertConserved(ctx, 'after pool trades')
})

test('a pool buyer gets no share of the holder rewards its own buy pays', async () => {
  const ctx = boot()
  const { assetId } = await launch(ctx, {
    fees: { totalBuyBps: 500, splits: { rewards: 10_000 } },
    modes: { venue: 'pool' },
    seedAtomic: 2n * XMR,
  })
  const first = await buy({ ...ctx, assetId, atomic: 30_000_000_000n })
  const owed0 = ctx.book.dividends.totalOwed(assetId)
  const second = await buy({ ...ctx, assetId, atomic: 30_000_000_000n })
  assert.ok(ctx.book.dividends.totalOwed(assetId) > owed0)
  assert.equal(ctx.book.dividends.claimable(assetId, hex(second.keys.pub)), 0n)
  assert.ok(ctx.book.dividends.claimable(assetId, hex(first.keys.pub)) > 0n)
  await assertConserved(ctx, 'after pool buys with holder rewards')
})

test('holder rewards are reachable at /api/rewards/holder-* and the old /api/dividends routes still work', async () => {
  const { createServer } = await import('../server/index.js')
  const ctx = boot()
  const { assetId } = await launch(ctx, { fees: { totalBuyBps: 300, splits: { rewards: 10_000 } } })
  const a = await buy({ ...ctx, assetId, atomic: 20_000_000_000n })
  await buy({ ...ctx, assetId, atomic: 20_000_000_000n })
  const server = createServer({ db: ctx.db, wallet: ctx.wallet, book: ctx.book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const get = async (p) => (await (await fetch(base + p)).json()).data
  try {
    const oldSummary = await get(`/api/dividends?asset=${assetId}`)
    const newSummary = await get(`/api/rewards/holder-summary?asset=${assetId}`)
    assert.equal(newSummary.owedAtomic, oldSummary.owedAtomic)
    assert.ok(!/dividend/i.test(newSummary.note))
    const pos = await get(`/api/rewards/holder-position?asset=${assetId}&owner=${hex(a.keys.pub)}`)
    assert.ok(BigInt(pos.claimableAtomic) > 0n)
    const token = await get(`/api/token?asset=${assetId}`)
    assert.match(token.feeSentence, /holder rewards/)
    assert.ok(!/dividend/i.test(token.feeSentence))
  } finally {
    server.close()
  }
})
