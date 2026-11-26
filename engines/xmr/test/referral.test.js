// XMR referral payouts (owner decision 2026-10-15): a referrer earns 25% of
// the platform fee on every trade a key bound to it signs, and 20% of the
// create fee that key pays to launch, both FROM THE PLATFORM'S CUT. Bindings
// are signed by the referred key, set before its first trade, permanent.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { quoteBuy, quoteSell } from '../server/curve.js'
import { referralShare } from '../server/referral.js'
import { signReceipt, verifyReceipt } from '../server/receipts.js'
import { buildManifest, signManifest, verifyManifest } from '../server/guardians.js'
import { BOOT_CONFIG, classifyChange, ownerTermsMessage, rulesFrom, waiverMessage } from '../server/rules.js'
import { createServer } from '../server/index.js'
import {
  encodeOrderBody,
  encodeReferralBindBody,
  encodeReferralClaimBody,
  hex,
  unhex,
} from '../shared/ops-codec.js'
import { signOp } from '../server/ops.js'
import { checkInvariants, summarize } from '../audit/invariants.mjs'
import { boot, buy, keypair, makeMarket, sell, lpAdd } from './attack/helpers.mjs'
import { DEPOSIT_CONFIRMATIONS, FEES, NETWORK_BYTE, REFERRAL_CREATE_SHARE_BPS, REFERRAL_PLATFORM_SHARE_BPS } from '../server/config.js'
import { NO_PRICE_CAP } from './limits.mjs'

const XMR = 1_000_000_000_000n
const pkOf = (k) => hex(k.pub)

function bindOp(wallet, referred, referrerPk, signer = referred, over = {}) {
  return signOp(
    encodeReferralBindBody({
      referredPk: referred.pub,
      referrerPk: unhex(referrerPk),
      nonce: crypto.randomBytes(32),
      notAfterHeight: BigInt(wallet.blockHeight + 100),
      ...over,
    }),
    signer.priv,
  )
}

const bind = (ctx, referred, referrerPk) => ctx.book.submitReferralBind(bindOp(ctx.wallet, referred, referrerPk))

function claimOp(wallet, referrer, over = {}) {
  return signOp(
    encodeReferralClaimBody({
      ownerPk: referrer.pub,
      nonce: crypto.randomBytes(32),
      minProceeds: 0n,
      notAfterHeight: BigInt(wallet.blockHeight + 100),
      payoutTo: 'SIM-ref-payout',
      ...over,
    }),
    referrer.priv,
  )
}

/** A key bound to `referrerPk`, ready to trade. */
async function referredKey(ctx, referrerPk) {
  const k = keypair()
  await bind(ctx, k, referrerPk)
  return k
}

// ------------------------------------------------------------------ escrow

test('a failed escrow launch voids the referral share: the buyer is refunded and the referrer is owed nothing from it', async () => {
  // A failed escrow returns every buyer what they sent less the network fee,
  // fees included. A referral share credited on those buys would then be paid
  // out of money that was handed back: the book would owe it twice.
  const ctx = boot()
  const referrer = keypair()
  const buyer = await referredKey(ctx, pkOf(referrer))
  const { assetId } = await makeMarket(ctx, { modes: { settlement: 'escrow' }, escrow: { goalUnits: 200_000n, deadlineBlocks: 20 } })

  const paid = 20_000_000_000n
  const fill = await buy({ ...ctx, assetId, atomic: paid, keys: buyer, refundTo: 'SIM-escrow-buyer' })
  assert.equal(ctx.book.orderStatus(fill.orderId).status, 'filled')
  assert.ok(ctx.book.referrals.earnedAtomic(pkOf(referrer)) > 0n, 'the share accrues while the escrow is undecided')

  ctx.wallet.mine(100) // past the deadline
  const [outcome] = await ctx.book.settleEscrow()
  assert.equal(outcome.outcome, 'failed')
  const row = ctx.book.orderStatus(fill.orderId)
  assert.equal(row.status, 'refunded')
  assert.equal(row.refundAtomic, paid - ctx.book.exitFeeQuote().atomic, 'the buyer gets back what they sent, less only the network fee')

  assert.equal(ctx.book.referrals.owedAtomic(pkOf(referrer)), 0n, 'nothing is owed to the referrer from a launch that refunded its buyers')
  assert.equal(ctx.book.referrals.totalOwedAtomic(), 0n)
  const claim = ctx.book.submitReferralClaim(claimOp(ctx.wallet, referrer))
  await assert.rejects(claim, (err) => err.status >= 400, 'and there is nothing to claim')
})

// ------------------------------------------------------------------ binding

test('a binding must be signed by the referred key: a forged one is refused', async () => {
  const ctx = boot()
  const victim = keypair()
  const attacker = keypair()
  // The body names the victim, the signature is the attacker's.
  await assert.rejects(
    ctx.book.submitReferralBind(bindOp(ctx.wallet, victim, pkOf(attacker), attacker)),
    (err) => err.status === 400 && /signature/.test(err.message),
  )
  assert.equal(ctx.book.referrals.referrerOf(pkOf(victim)), null)
})

test('a binding is permanent: rebinding is refused and the table refuses UPDATE and DELETE', async () => {
  const ctx = boot()
  const a = keypair()
  const r1 = keypair()
  const r2 = keypair()
  await bind(ctx, a, pkOf(r1))
  assert.equal(ctx.book.referrals.referrerOf(pkOf(a)), pkOf(r1))
  await assert.rejects(bind(ctx, a, pkOf(r2)), (err) => err.status === 409 && /permanent/.test(err.message))
  await assert.rejects(bind(ctx, a, pkOf(r1)), (err) => err.status === 409)
  assert.throws(() => ctx.db.prepare('UPDATE referral_bindings SET referrer_pk = ?').run(pkOf(r2)), /append-only/)
  assert.throws(() => ctx.db.prepare('DELETE FROM referral_bindings').run(), /append-only/)
  assert.equal(ctx.book.referrals.referrerOf(pkOf(a)), pkOf(r1))
  // In the hash-chained ops log like every other table.
  assert.ok(ctx.db.prepare("SELECT COUNT(*) AS n FROM oplog WHERE tbl = 'referral_bindings'").get().n >= 1)
})

test('a key cannot refer itself', async () => {
  const ctx = boot()
  const a = keypair()
  await assert.rejects(bind(ctx, a, pkOf(a)), (err) => err.status === 400 && /itself/.test(err.message))
})

test('a binding is refused once the key has traded (even an unpaid order), or launched a market', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const referrer = keypair()

  // An order placed and never paid is already a use of the key.
  const k = keypair()
  await ctx.book.submitOrder(
    signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: k.pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo: '' }), k.priv),
  )
  await assert.rejects(bind(ctx, k, pkOf(referrer)), (err) => err.status === 409 && /already traded/.test(err.message))

  // A filled buyer, too.
  const b = await buy({ ...ctx, assetId, atomic: XMR })
  await assert.rejects(bind(ctx, b.keys, pkOf(referrer)), (err) => err.status === 409)

  // A creator key that launched a market.
  const creator = keypair()
  await makeMarket(ctx, { identity: { creator: { pubkey: pkOf(creator) } } })
  await assert.rejects(bind(ctx, creator, pkOf(referrer)), (err) => err.status === 409)
})

test('an expired or far-future binding is refused', async () => {
  const ctx = boot()
  const a = keypair()
  const r = keypair()
  await assert.rejects(
    ctx.book.submitReferralBind(bindOp(ctx.wallet, a, pkOf(r), a, { notAfterHeight: BigInt(ctx.wallet.blockHeight - 1) })),
    (err) => err.status === 409,
  )
  await assert.rejects(
    ctx.book.submitReferralBind(bindOp(ctx.wallet, a, pkOf(r), a, { notAfterHeight: BigInt(ctx.wallet.blockHeight + 100_000) })),
    (err) => err.status === 400,
  )
})

// ------------------------------------------------------------------ money

test('rounding: many trades, each splits its platform fee exactly, the dust stays with the platform', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const referrer = keypair()
  const rpk = pkOf(referrer)
  let dust = 0n
  for (let i = 0; i < 12; i++) {
    const k = await referredKey(ctx, rpk)
    const before = ctx.book.market(assetId)
    const owed0 = ctx.book.referrals.owedAtomic(rpk)
    // Odd sizes so the fee is rarely a multiple of four.
    const atomic = ctx.book.minBuyQuote().atomic + BigInt(i) * 7_777_777_771n + 3n
    const q = quoteBuy(before, atomic)
    const b = await buy({ ...ctx, assetId, atomic, keys: k })
    assert.equal(b.status, 'filled')
    const kept = ctx.book.market(assetId).feesAtomic - before.feesAtomic
    const toReferrer = ctx.book.referrals.owedAtomic(rpk) - owed0
    assert.equal(toReferrer, (q.platformFeeAtomic * REFERRAL_PLATFORM_SHARE_BPS) / 10_000n, 'floor of 25%')
    assert.equal(kept + toReferrer, q.platformFeeAtomic, 'platform kept + referrer = platform fee, exactly')
    dust += (q.platformFeeAtomic * REFERRAL_PLATFORM_SHARE_BPS) % 10_000n
    // And each referred key sells, which pays the referrer too.
    const s0 = ctx.book.market(assetId)
    const o0 = ctx.book.referrals.owedAtomic(rpk)
    const sq = quoteSell(s0, b.units, ctx.book.exitFeeQuote().atomic)
    await sell({ ...ctx, assetId, keys: k, rho: b.rho, units: b.units, value: b.units })
    const sKept = ctx.book.market(assetId).feesAtomic - s0.feesAtomic - sq.exitFeeAtomic
    const sRef = ctx.book.referrals.owedAtomic(rpk) - o0
    assert.equal(sRef, referralShare(sq.platformFeeAtomic, REFERRAL_PLATFORM_SHARE_BPS))
    assert.equal(sKept + sRef, sq.platformFeeAtomic, 'a sell splits exactly too')
  }
  assert.ok(dust > 0n, 'some trades had rounding dust, and it stayed with the platform')
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test("a trader's cost is identical with and without a referrer", async () => {
  const run = async (referred) => {
    const ctx = boot()
    const { assetId } = await makeMarket(ctx)
    const k = referred ? await referredKey(ctx, pkOf(keypair())) : keypair()
    const b = await buy({ ...ctx, assetId, atomic: 3n * XMR + 12_345n, keys: k, refundTo: 'SIM-change' })
    const order = ctx.book.orderStatus(b.orderId)
    const s = await sell({ ...ctx, assetId, keys: k, rho: b.rho, units: b.units, value: b.units })
    return { units: b.units, spent: b.spentAtomic, refund: order.refundAtomic, gross: s.grossAtomic, payout: s.payoutAtomic, ctx, assetId }
  }
  const plain = await run(false)
  const referred = await run(true)
  for (const f of ['units', 'spent', 'refund', 'gross', 'payout']) assert.equal(referred[f], plain[f], f)
  // Only who keeps the platform part differs.
  const ref = referred.ctx.book.referrals.totalOwedAtomic()
  assert.ok(ref > 0n)
  assert.equal(referred.ctx.book.market(referred.assetId).feesAtomic + ref, plain.ctx.book.market(plain.assetId).feesAtomic)
})

test('pool trades pay the referrer too: a pool buy, a pool sell and an LP zap', async () => {
  const ctx = boot({ graduationReserveAtomic: XMR })
  const { assetId } = await makeMarket(ctx)
  while (!ctx.book.market(assetId).graduated) await buy({ ...ctx, assetId, atomic: XMR })
  const rpk = pkOf(keypair())
  const k = await referredKey(ctx, rpk)
  const m0 = ctx.book.market(assetId)
  const q = quoteBuy(m0, XMR)
  assert.equal(q.venue, 'pool')
  const b = await buy({ ...ctx, assetId, atomic: XMR, keys: k })
  assert.equal(ctx.book.referrals.owedAtomic(rpk), referralShare(q.platformFeeAtomic, 2_500n))
  const o1 = ctx.book.referrals.owedAtomic(rpk)
  const sq = quoteSell(ctx.book.market(assetId), b.units, ctx.book.exitFeeQuote().atomic)
  await sell({ ...ctx, assetId, keys: k, rho: b.rho, units: b.units, value: b.units })
  assert.equal(ctx.book.referrals.owedAtomic(rpk) - o1, referralShare(sq.platformFeeAtomic, 2_500n))
  // An XMR-only LP deposit swaps part of itself through the pool.
  const lpKey = await referredKey(ctx, rpk)
  const o2 = ctx.book.referrals.owedAtomic(rpk)
  await lpAdd({ ...ctx, assetId, atomic: XMR, keys: lpKey })
  assert.ok(ctx.book.referrals.owedAtomic(rpk) > o2, 'the zap swap paid the referrer')
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('create fee: 20% of the fee actually paid; a waived launch pays 0, an owner 0% market pays 0 on trades', async () => {
  const owner = keypair()
  const waived = keypair()
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet, null, null, {
    ownerKeys: [pkOf(owner)],
    rulesOptions: { notify: null, config: rulesFrom({ ...BOOT_CONFIG, createFeeWaivers: [pkOf(waived)] }) },
  })
  const ctx = { db, wallet, book }
  const rpk = pkOf(keypair())

  // An ordinary launch by a bound creator key.
  const creator = await referredKey(ctx, rpk)
  const before = book.referrals.owedAtomic(rpk)
  const { assetId } = await makeMarket(ctx, { identity: { creator: { pubkey: pkOf(creator) } } })
  const share = (book.createFeeAtomic * REFERRAL_CREATE_SHARE_BPS) / 10_000n
  assert.equal(book.createFeeAtomic, FEES.createAtomic, 'the create fee is unchanged')
  assert.equal(book.referrals.owedAtomic(rpk) - before, share)
  assert.equal(book.market(assetId).feesAtomic, FEES.createAtomic - share, 'the share came out of the platform cut')

  // A waived launch pays no create fee, so its referrer gets nothing from it
  // (even though makeMarket overpays the address: an overpayment is not a fee).
  await bind(ctx, waived, rpk)
  const w0 = book.referrals.owedAtomic(rpk)
  const sym = `WV${crypto.randomInt(1e5)}`
  const sig = crypto.sign(null, waiverMessage({ networkByte: NETWORK_BYTE, symbol: sym, name: 'Waived' }), waived.priv).toString('hex')
  await makeMarket(ctx, { name: 'Waived', symbol: sym, identity: { creator: { pubkey: pkOf(waived) } }, feeWaiverSig: sig })
  assert.equal(book.referrals.owedAtomic(rpk), w0)

  // An owner launch at 0% platform: trades on it pay the referrer nothing.
  await bind(ctx, owner, rpk)
  const osym = `OW${crypto.randomInt(1e5)}`
  const terms = { platformBps: 0n, totalBuyBps: 100n, splits: { creator: 10_000n } }
  const osig = crypto.sign(null, ownerTermsMessage({ networkByte: NETWORK_BYTE, symbol: osym, name: 'Owner', ...terms }), owner.priv).toString('hex')
  const { assetId: ownerAsset } = await makeMarket(ctx, {
    name: 'Owner',
    symbol: osym,
    identity: { creator: { pubkey: pkOf(owner) } },
    fees: { platformBps: 0, totalBuyBps: 100, splits: { creator: 10_000 } },
    ownerTermsSig: osig,
  })
  const o0 = book.referrals.owedAtomic(rpk)
  const trader = await referredKey(ctx, rpk)
  await buy({ ...ctx, assetId: ownerAsset, atomic: 2n * XMR, keys: trader })
  assert.equal(book.referrals.owedAtomic(rpk), o0, 'a 0% platform fee has no share to give')
})

test('solvency and conservation with many referrers: liabilities, per-market owed, manifest rows', async () => {
  const ctx = boot()
  const a = (await makeMarket(ctx)).assetId
  const b = (await makeMarket(ctx)).assetId
  const referrers = Array.from({ length: 4 }, keypair)
  let charged = 0n
  const liab0 = ctx.book.liabilitiesAtomic()
  for (let i = 0; i < 16; i++) {
    const r = referrers[i % referrers.length]
    const assetId = i % 2 ? a : b
    const k = await referredKey(ctx, pkOf(r))
    const q = quoteBuy(ctx.book.market(assetId), XMR + BigInt(i) * 101n)
    charged += referralShare(q.platformFeeAtomic, 2_500n)
    const f = await buy({ ...ctx, assetId, atomic: XMR + BigInt(i) * 101n, keys: k })
    if (i % 3 === 0) await sell({ ...ctx, assetId, keys: k, rho: f.rho, units: f.units, value: f.units })
  }
  const total = ctx.book.referrals.totalOwedAtomic()
  assert.ok(total >= charged)
  assert.equal(total, referrers.reduce((t, r) => t + ctx.book.referrals.owedAtomic(pkOf(r)), 0n))
  assert.equal(total, ctx.book.referrals.owedForAsset(a) + ctx.book.referrals.owedForAsset(b), 'per-market owed sums to the total')
  assert.equal(ctx.book.solvency(a).referralOwedAtomic, ctx.book.referrals.owedForAsset(a))
  // Counted as a liability: liabilities = everything else + referral owed.
  const parts = ctx.book.liabilitiesAtomic()
  assert.ok(parts > liab0)
  const saved = ctx.book.referrals.totalOwedAtomic
  ctx.book.referrals.totalOwedAtomic = () => 0n
  const without = ctx.book.liabilitiesAtomic()
  ctx.book.referrals.totalOwedAtomic = saved
  assert.equal(parts - without, total)
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))

  // The recovery manifest lists every referrer, signed, and totals them.
  const manifest = signManifest(
    buildManifest({
      network: 'stagenet',
      operatorPk: ctx.book.receipts.operatorPk,
      markets: ctx.book.markets(),
      notes: ctx.book.receipts.outstandingNotes(),
      referrers: ctx.book.referrals.owedRows(),
    }),
    ctx.book.receipts.key,
  )
  assert.equal(manifest.referrers.length, 4)
  assert.equal(manifest.referrers.reduce((t, r) => t + BigInt(r.owedAtomic), 0n), total)
  assert.equal(verifyManifest(manifest).ok, true, verifyManifest(manifest).problems.join('; '))
  const tampered = structuredClone(manifest)
  tampered.referrers[0].owedAtomic = String(BigInt(tampered.referrers[0].owedAtomic) * 2n)
  tampered.totals.owedAtomic = String(BigInt(tampered.totals.owedAtomic) + BigInt(manifest.referrers[0].owedAtomic))
  assert.equal(verifyManifest(tampered).signatureValid, false, 'referrer rows are signed')
})

// ------------------------------------------------------------------ claims

test('a claim below the live exit-fee floor is refused', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const r = keypair()
  // A balance smaller than the network fee to send it.
  ctx.book.referrals.credit({ referrerPk: pkOf(r), referredPk: 'aa'.repeat(32), assetId, height: 0, feeAtomic: 4_000n, shareBps: 2_500n, amountAtomic: 1_000n })
  assert.ok(ctx.book.exitFeeQuote().atomic > 1_000n)
  await assert.rejects(ctx.book.submitReferralClaim(claimOp(ctx.wallet, r)), (err) => err.status === 409 && /floor/.test(err.message))
  assert.equal(ctx.book.referrals.owedAtomic(pkOf(r)), 1_000n, 'a refused claim debits nothing')
})

test('a claim pays on chain through the outbox, and a replay of it is refused', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const r = keypair()
  const rpk = pkOf(r)
  for (let i = 0; i < 3; i++) await buy({ ...ctx, assetId, atomic: 2n * XMR, keys: await referredKey(ctx, rpk) })
  const owed = ctx.book.referrals.owedAtomic(rpk)
  assert.ok(owed > ctx.book.exitFeeQuote().atomic)
  const liab = ctx.book.liabilitiesAtomic()

  const op = claimOp(ctx.wallet, r)
  const paid = await ctx.book.submitReferralClaim(op)
  assert.equal(paid.status, 'paid')
  assert.equal(paid.amountAtomic, owed)
  assert.ok(paid.txid)
  const intent = ctx.db.prepare("SELECT status, amount_atomic, address FROM payout_intents WHERE kind = 'referral'").get()
  assert.equal(intent.status, 'sent')
  assert.equal(BigInt(intent.amount_atomic), owed)
  assert.equal(intent.address, 'SIM-ref-payout')
  assert.equal(ctx.book.referrals.owedAtomic(rpk), 0n)
  assert.equal(ctx.book.referrals.owedForAsset(assetId), 0n, 'the claim drew from the market it was earned in')
  assert.equal(ctx.book.liabilitiesAtomic(), liab - owed)

  await assert.rejects(ctx.book.submitReferralClaim(op), (err) => err.status === 409 && /already been submitted/.test(err.message))
  // A fresh claim with nothing owed is refused too.
  await assert.rejects(ctx.book.submitReferralClaim(claimOp(ctx.wallet, r)), (err) => err.status === 409)
  // Only the referrer can claim its balance: the op names its own signer.
  const d = await ctx.book.referralDashboard(rpk)
  assert.equal(d.claimedAtomic, owed)
  assert.equal(d.referredKeys, 3)
  assert.equal(d.claimableAtomic, 0n)
})

test('money from deposits that are not final yet is held back', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const r = keypair()
  const rpk = pkOf(r)
  const k = await referredKey(ctx, rpk)
  // Fill only: no extra blocks after the deposit confirmations.
  const rho = crypto.randomBytes(32)
  const placed = await ctx.book.submitOrder(
    signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: k.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo: '' }), k.priv),
  )
  ctx.wallet.pay(ctx.book.orderStatus(placed.orderId).addressIndex, 2n * XMR)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.settleOrders()
  const d = await ctx.book.referralDashboard(rpk)
  assert.ok(d.owedAtomic > 0n)
  assert.equal(d.heldBackAtomic, d.owedAtomic)
  await assert.rejects(ctx.book.submitReferralClaim(claimOp(ctx.wallet, r)), (err) => err.status === 409 && /held/.test(err.message))
})

// ------------------------------------------------------------------ receipts, rules

test('receipts carry the referral fields, signed; older receipt versions still verify', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const rpk = pkOf(keypair())
  const k = await referredKey(ctx, rpk)
  const q = quoteBuy(ctx.book.market(assetId), 2n * XMR)
  const b = await buy({ ...ctx, assetId, atomic: 2n * XMR, keys: k })
  const receipt = ctx.book.receipts.forNote(pkOf(k), hex(b.rho))
  assert.equal(receipt.receiptVersion, 6)
  assert.equal(receipt.referrerPk, rpk)
  assert.equal(receipt.referralBps, '2500')
  assert.equal(receipt.referrerAtomic, String(referralShare(q.platformFeeAtomic, 2_500n)))
  assert.equal(receipt.platformFeeAtomic, String(q.platformFeeAtomic), 'the full platform part the buyer paid')
  assert.equal(verifyReceipt(receipt).ok, true)
  for (const field of ['referrerPk', 'referrerAtomic', 'referralBps']) {
    assert.equal(verifyReceipt({ ...receipt, [field]: field === 'referrerPk' ? 'bb'.repeat(32) : '1' }).ok, false, field)
  }

  // Standalone verifier agrees.
  const dir = mkdtempSync(join(tmpdir(), 'xpad-ref-'))
  const file = join(dir, 'r.json')
  writeFileSync(file, JSON.stringify(receipt))
  const out = spawnSync(process.execPath, ['tools/verify-receipt.mjs', file], { encoding: 'utf8' })
  assert.equal(out.status, 0, out.stdout + out.stderr)
  assert.match(out.stdout, /referral/)
  writeFileSync(file, JSON.stringify({ ...receipt, referrerAtomic: '1' }))
  assert.notEqual(spawnSync(process.execPath, ['tools/verify-receipt.mjs', file], { encoding: 'utf8' }).status, 0)

  // A version-4 receipt (no LP fields) still verifies, here and standalone.
  {
    const { lpBps, lpFeeAtomic, signature, operatorPk, ...rest4 } = receipt
    void lpBps, lpFeeAtomic, signature, operatorPk
    const v4 = signReceipt({ ...rest4, receiptVersion: 4 }, ctx.book.receipts.key)
    assert.equal(verifyReceipt(v4).ok, true)
    writeFileSync(file, JSON.stringify(v4))
    assert.equal(spawnSync(process.execPath, ['tools/verify-receipt.mjs', file], { encoding: 'utf8' }).status, 0)
  }
  // A version-3 receipt (no referral fields) still verifies, here and standalone.
  const { referralBps, referrerPk, referrerAtomic, lpBps, lpFeeAtomic, signature, operatorPk, ...rest } = receipt
  void lpBps, lpFeeAtomic
  const v3 = signReceipt({ ...rest, receiptVersion: 3 }, ctx.book.receipts.key)
  assert.equal(verifyReceipt(v3).ok, true)
  writeFileSync(file, JSON.stringify(v3))
  assert.equal(spawnSync(process.execPath, ['tools/verify-receipt.mjs', file], { encoding: 'utf8' }).status, 0)
})

test('the signed rules carry both shares, and any change to them waits out the notice', () => {
  const ctx = boot()
  const fees = ctx.book.rules.active().rules.fees
  assert.equal(fees.referralPlatformShareBps, '2500')
  assert.equal(fees.referralCreateShareBps, '2000')
  for (const field of ['fees.referralPlatformShareBps', 'fees.referralCreateShareBps']) {
    assert.equal(classifyChange(field, '2500', '3000'), 'risk', `${field} up`)
    assert.equal(classifyChange(field, '2500', '1000'), 'risk', `${field} down`)
    assert.equal(classifyChange(field, undefined, '2500'), 'risk', `${field} added`)
  }
})

test('existing markets keep their locked referral share after a rules change; new markets get the new one', async () => {
  const clock = { t: 1_800_000_000_000 }
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const bootAt = (over = null) =>
    new Book(db, wallet, null, null, {
      rulesOptions: { now: () => clock.t, notify: null, ...(over ? { config: rulesFrom({ ...BOOT_CONFIG, ...over }) } : {}) },
    })
  const book = bootAt()
  const ctx = { db, wallet, book }
  const old = (await makeMarket(ctx)).assetId
  assert.equal(book.market(old).referralBps, 2_500n)
  assert.equal(book.market(old).referralCreateBps, 2_000n)

  clock.t += 1000
  const changed = bootAt({ referralPlatformShareBps: 1_000n, referralCreateShareBps: 500n })
  const pending = changed.rules.pending()
  assert.ok(pending, 'the change is queued, not applied')
  assert.ok(pending.effectiveAt - clock.t >= 48 * 3_600_000)
  assert.equal(changed.referralPlatformShareBps, 2_500n, 'old share in force until then')
  clock.t = pending.effectiveAt
  await changed.tick()
  assert.equal(changed.referralPlatformShareBps, 1_000n)

  const ctx2 = { db, wallet, book: changed }
  assert.equal(changed.market(old).referralBps, 2_500n, 'the old market keeps its stored share')
  const fresh = (await makeMarket(ctx2)).assetId
  assert.equal(changed.market(fresh).referralBps, 1_000n)
  assert.equal(changed.market(fresh).referralCreateBps, 500n)

  const rpk = pkOf(keypair())
  const q = quoteBuy(changed.market(old), 2n * XMR)
  await buy({ ...ctx2, assetId: old, atomic: 2n * XMR, keys: await referredKey(ctx2, rpk) })
  assert.equal(changed.referrals.owedAtomic(rpk), referralShare(q.platformFeeAtomic, 2_500n), 'traded at the locked 25%')
})

test('legacy markets with no stored share lock the active share once', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  ctx.db.prepare("UPDATE markets SET referral_bps = '', referral_create_bps = '' WHERE asset_id = ?").run(assetId)
  const again = new Book(ctx.db, ctx.wallet)
  assert.equal(again.market(assetId).referralBps, again.referralPlatformShareBps)
  assert.equal(again.market(assetId).referralCreateBps, again.referralCreateShareBps)
})

test('points referrals read the signed binding; the unsigned route is gone; the dashboard is public', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const r = keypair()
  const k = await referredKey(ctx, pkOf(r))
  await buy({ ...ctx, assetId, atomic: 2n * XMR, keys: k })
  assert.ok(ctx.book.rewards.points(pkOf(r)) > 0n, 'referral points follow the signed binding')
  assert.equal(ctx.book.rewards.profile(pkOf(r)).referredCount, 1)

  const server = createServer({ db: ctx.db, wallet: ctx.wallet, book: ctx.book })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const legacy = await fetch(`${base}/api/rewards/referral`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ owner: 'cc'.repeat(32), code: ctx.book.rewards.codeFor(pkOf(r)) }),
    })
    assert.equal(legacy.status, 410)
    const dash = await (await fetch(`${base}/api/referral/dashboard?referrer=${pkOf(r)}`)).json()
    const d = dash.data ?? dash
    assert.equal(d.referredKeys, 1)
    assert.equal(String(d.code), ctx.book.rewards.codeFor(pkOf(r)))
    assert.ok(BigInt(d.earnedAtomic) > 0n)
    const code = await (await fetch(`${base}/api/referral/code?code=${d.code}`)).json()
    assert.equal((code.data ?? code).referrerPk, pkOf(r))
    // Bind over HTTP, the op as hex like every other op route.
    const fresh = keypair()
    const res = await fetch(`${base}/api/referral/bind`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: hex(bindOp(ctx.wallet, fresh, pkOf(r))),
    })
    assert.equal(res.status, 200, await res.clone().text())
    assert.equal(ctx.book.referrals.referrerOf(pkOf(fresh)), pkOf(r))
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
