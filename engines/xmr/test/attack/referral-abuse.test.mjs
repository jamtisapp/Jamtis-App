// V-RF — XMR referral payouts under attack (server/referral.js).
//
//   V-RF1  settle storm: one referred fill credited more than once
//   V-RF2  a refunded (never filled) order still earns its referrer a share
//   V-RF3  bind racing the key's first order: a binding chosen after the fact
//   V-RF4  claim whose payout response is lost: claim again before it resolves
//   V-RF5  claim whose payout is refused: restored balance paid twice
//   V-RF6  cross-market claim while one market is an undecided escrow; the
//          escrow then fails: nothing paid from refunded money
//   V-RF7  the create-fee share of a launch whose escrow later FAILS: the
//          create fee is not refunded, so the share is real money, and it
//          must be claimable rather than held as a liability for ever

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { encodeOrderBody, encodeReferralBindBody, encodeReferralClaimBody } from '../../shared/ops-codec.js'
import { referralShare } from '../../server/referral.js'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES, boot, buy, hex, keypair, makeMarket, signOp, unhex } from './helpers.mjs'
import { NO_PRICE_CAP } from '../limits.mjs'

const XMR = 1_000_000_000_000n
const pkOf = (k) => hex(k.pub)

const bindOp = (wallet, referred, referrerPk) =>
  signOp(
    encodeReferralBindBody({ referredPk: referred.pub, referrerPk: unhex(referrerPk), nonce: crypto.randomBytes(32), notAfterHeight: BigInt(wallet.blockHeight + 100) }),
    referred.priv,
  )

const claimOp = (wallet, referrer, payoutTo = 'SIM-ref-claim') =>
  signOp(
    encodeReferralClaimBody({ ownerPk: referrer.pub, nonce: crypto.randomBytes(32), minProceeds: 1n, notAfterHeight: BigInt(wallet.blockHeight + 100), payoutTo }),
    referrer.priv,
  )

async function referred(ctx, referrerPk) {
  const k = keypair()
  await ctx.book.submitReferralBind(bindOp(ctx.wallet, k, referrerPk))
  return k
}

const inflows = (ctx, referrerPk) => ctx.db.prepare('SELECT * FROM referral_inflows WHERE referrer_pk = ?').all(referrerPk)
const sends = (ctx, address) => ctx.wallet.sent.filter((s) => s.address === address)
const clean = (ctx) => {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
}

test('V-RF1 a settle storm over one referred fill credits the referrer exactly once', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const r = keypair()
  const k = await referred(ctx, pkOf(r))
  const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: k.pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-rf1' }), k.priv)
  const placed = await ctx.book.submitOrder(op)
  ctx.wallet.pay(ctx.book.orderStatus(placed.orderId).addressIndex, 2n * XMR)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await Promise.all([ctx.book.settleOrders(), ctx.book.settleOrders(), ctx.book.tick(), ctx.book.settleOrders()])
  await ctx.book.tick()
  assert.equal(ctx.book.orderStatus(placed.orderId).status, 'filled')
  const rows = inflows(ctx, pkOf(r))
  assert.equal(rows.length, 1, 'one fill, one credit')
  const fill = ctx.db.prepare("SELECT * FROM fills WHERE asset_id = ? AND kind = 'buy'").all(assetId)
  assert.equal(fill.length, 1)
  assert.equal(BigInt(rows[0].amount_atomic), referralShare(BigInt(rows[0].fee_atomic), BigInt(rows[0].share_bps)))
  clean(ctx)
})

test('V-RF2 an order that is refunded instead of filled earns its referrer nothing', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const r = keypair()
  const k = await referred(ctx, pkOf(r))
  // Below the minimum buy: refunded, never filled.
  const res = await buy({ ...ctx, assetId, atomic: 1000n, keys: k, refundTo: 'SIM-rf2' })
  assert.notEqual(ctx.book.orderStatus(res.orderId).status, 'filled')
  // Over the per-order cap: the fill is capped, change returned; the share is
  // on the fee actually charged, never on the money sent back.
  const big = await buy({ ...ctx, assetId, atomic: ctx.book.safety.maxOrderAtomic > 0n ? ctx.book.safety.maxOrderAtomic * 3n : 50n * XMR, keys: await referred(ctx, pkOf(r)), refundTo: 'SIM-rf2b' })
  const rows = inflows(ctx, pkOf(r))
  const order = ctx.book.orderStatus(big.orderId)
  if (order.status === 'filled') {
    assert.equal(rows.length, 1)
    assert.ok(BigInt(rows[0].volume_atomic) <= BigInt(order.spentAtomic ?? order.spent_atomic ?? rows[0].volume_atomic))
    assert.ok(BigInt(rows[0].amount_atomic) <= BigInt(rows[0].fee_atomic))
  } else {
    assert.equal(rows.length, 0)
  }
  clean(ctx)
})

test('V-RF3 a binding racing the key\'s first order is either refused or attributes from the start, never after the fact', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const r = keypair()
  let bound = 0
  let refused = 0
  for (let i = 0; i < 12; i++) {
    const k = keypair()
    const order = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: k.pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-rf3' }), k.priv)
    // Alternate which one is sent first.
    const tasks = i % 2 ? [ctx.book.submitOrder(order), ctx.book.submitReferralBind(bindOp(ctx.wallet, k, pkOf(r)))] : [ctx.book.submitReferralBind(bindOp(ctx.wallet, k, pkOf(r))), ctx.book.submitOrder(order)]
    const [a, b] = await Promise.allSettled(tasks)
    const bindRes = i % 2 ? b : a
    const orderRes = i % 2 ? a : b
    assert.equal(orderRes.status, 'fulfilled')
    if (bindRes.status === 'fulfilled') bound++
    else {
      assert.equal(bindRes.reason.status, 409, String(bindRes.reason.message))
      refused++
    }
    const placed = orderRes.value
    ctx.wallet.pay(ctx.book.orderStatus(placed.orderId).addressIndex, 2n * XMR)
    ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
    await ctx.book.settleOrders()
    const credited = ctx.db.prepare('SELECT COUNT(*) AS n FROM referral_inflows WHERE referred_pk = ?').get(hex(k.pub)).n
    assert.equal(credited, bindRes.status === 'fulfilled' ? 1 : 0, 'a share exists exactly when the binding was accepted')
    // A binding that lost the race can never be added later.
    await assert.rejects(ctx.book.submitReferralBind(bindOp(ctx.wallet, k, pkOf(keypair()))), (e) => e.status === 409)
  }
  assert.equal(bound + refused, 12)
  clean(ctx)
})

test('V-RF4 a referral claim whose payout outcome is unknown cannot be claimed again, and resolves to one payment', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const r = keypair()
  for (let i = 0; i < 2; i++) await buy({ ...ctx, assetId, atomic: 2n * XMR, keys: await referred(ctx, pkOf(r)) })
  const owed = ctx.book.referrals.owedAtomic(pkOf(r))
  assert.ok(owed > 0n)
  const real = ctx.wallet.transfer.bind(ctx.wallet)
  ctx.wallet.transfer = async (args) => {
    await real(args)
    throw new Error('socket hang up') // sent, response lost
  }
  await assert.rejects(ctx.book.submitReferralClaim(claimOp(ctx.wallet, r, 'SIM-rf4')), (e) => e.status === 502)
  ctx.wallet.transfer = real
  await assert.rejects(ctx.book.submitReferralClaim(claimOp(ctx.wallet, r, 'SIM-rf4')), (e) => e.status === 409)
  await ctx.book.tick()
  await ctx.book.tick()
  assert.equal(sends(ctx, 'SIM-rf4').length, 1)
  assert.equal(sends(ctx, 'SIM-rf4')[0].amount, owed)
  assert.equal(ctx.db.prepare("SELECT status FROM referral_payouts").get().status, 'paid')
  await assert.rejects(ctx.book.submitReferralClaim(claimOp(ctx.wallet, r, 'SIM-rf4')), (e) => e.status === 409)
  clean(ctx)
})

test('V-RF5 a refused referral payout restores the balance once and is paid once', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const r = keypair()
  await buy({ ...ctx, assetId, atomic: 3n * XMR, keys: await referred(ctx, pkOf(r)) })
  const owed = ctx.book.referrals.owedAtomic(pkOf(r))
  const real = ctx.wallet.transfer.bind(ctx.wallet)
  ctx.wallet.transfer = async () => {
    throw new Error('monero-wallet-rpc transfer -> not enough unlocked money (-37)')
  }
  await assert.rejects(ctx.book.submitReferralClaim(claimOp(ctx.wallet, r, 'SIM-rf5')), (e) => e.status === 503)
  // The tick does not keep a reversed claim's intent alive.
  await ctx.book.tick()
  ctx.wallet.transfer = real
  await ctx.book.tick()
  assert.equal(ctx.book.referrals.owedAtomic(pkOf(r)), owed, 'refused: the balance is back')
  assert.equal(sends(ctx, 'SIM-rf5').length, 0, 'and nothing went out for the refused claim')
  const paid = await ctx.book.submitReferralClaim(claimOp(ctx.wallet, r, 'SIM-rf5'))
  assert.equal(paid.status, 'paid')
  await ctx.book.tick()
  assert.equal(sends(ctx, 'SIM-rf5').length, 1)
  assert.equal(ctx.book.referrals.owedAtomic(pkOf(r)), 0n)
  clean(ctx)
})

test('V-RF6 a claim across markets skips an undecided escrow, and its failure leaves nothing paid from refunded fees', async () => {
  const ctx = boot()
  const r = keypair()
  const { assetId: open } = await makeMarket(ctx)
  const { assetId: esc } = await makeMarket(ctx, { modes: { settlement: 'escrow' }, escrow: { goalUnits: 200_000n, deadlineBlocks: 30 } })
  await buy({ ...ctx, assetId: open, atomic: 2n * XMR, keys: await referred(ctx, pkOf(r)) })
  await buy({ ...ctx, assetId: esc, atomic: 20_000_000_000n, keys: await referred(ctx, pkOf(r)), refundTo: 'SIM-rf6-buyer' })
  const fromOpen = ctx.book.referrals.owedForAsset(open)
  const fromEsc = ctx.book.referrals.owedForAsset(esc)
  assert.ok(fromOpen > 0n && fromEsc > 0n)
  const paid = await ctx.book.submitReferralClaim(claimOp(ctx.wallet, r, 'SIM-rf6'))
  assert.equal(paid.amountAtomic, fromOpen, 'only the decided market is paid')
  ctx.wallet.mine(100)
  const [outcome] = await ctx.book.settleEscrow()
  assert.equal(outcome.outcome, 'failed')
  assert.equal(ctx.book.referrals.owedAtomic(pkOf(r)), 0n)
  assert.equal(ctx.book.referrals.totalOwedAtomic(), 0n)
  await assert.rejects(ctx.book.submitReferralClaim(claimOp(ctx.wallet, r, 'SIM-rf6')), (e) => e.status === 409)
  assert.equal(sends(ctx, 'SIM-rf6').reduce((s, x) => s + x.amount, 0n), fromOpen)
  clean(ctx)
})

test('V-RF7 the create-fee share of a launch whose escrow failed is still claimable, not a liability for ever', async () => {
  const ctx = boot()
  const r = keypair()
  const creator = await referred(ctx, pkOf(r))
  const { assetId } = await makeMarket(ctx, {
    modes: { settlement: 'escrow' },
    escrow: { goalUnits: 200_000n, deadlineBlocks: 30 },
    identity: { creator: { pubkey: pkOf(creator) } },
  })
  const createShare = ctx.db.prepare("SELECT amount_atomic FROM referral_inflows WHERE asset_id = ? AND kind = 'create'").get(assetId)
  assert.ok(createShare, 'a referred launch credits a create share')
  assert.equal(BigInt(createShare.amount_atomic), referralShare(FEES.createAtomic, ctx.book.referralCreateShareBps))
  ctx.wallet.mine(100)
  const [outcome] = await ctx.book.settleEscrow()
  assert.equal(outcome.outcome, 'failed')
  // The create fee is never refunded, so the referrer's part of it is owed...
  const owed = ctx.book.referrals.owedAtomic(pkOf(r))
  assert.equal(owed, BigInt(createShare.amount_atomic))
  ctx.wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  // ...and must be payable, or it sits in liabilities for ever.
  const paid = await ctx.book.submitReferralClaim(claimOp(ctx.wallet, r, 'SIM-rf7')).catch((e) => e)
  assert.equal(paid.status, 'paid', `claim refused: ${paid.message}`)
  assert.equal(paid.amountAtomic, owed)
  assert.equal(ctx.book.referrals.totalOwedAtomic(), 0n)
  clean(ctx)
})
