// V-MP — money seen in the mempool (0 confirmations, server/deposit-progress.js)
// is shown to the payer and must count for nothing else: not solvency, not
// liabilities, not a market's cap headroom, not an escrow's goal, not any fee
// or referral or creator balance. A payment that is then dropped (double
// spend, eviction) must leave no trace in the books.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { encodeOrderBody } from '../../shared/ops-codec.js'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { DEPOSIT_CONFIRMATIONS, boot, buy, hex, keypair, makeMarket, signOp, unhex } from './helpers.mjs'
import { NO_PRICE_CAP } from '../limits.mjs'

const XMR = 1_000_000_000_000n

async function place(ctx, assetId, refundTo = 'SIM-mp') {
  const k = keypair()
  const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: k.pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo }), k.priv)
  const placed = await ctx.book.submitOrder(op)
  return { ...placed, index: ctx.book.orderStatus(placed.orderId).addressIndex }
}

const ledger = (ctx, ids) => ({
  liabilities: ctx.book.liabilitiesAtomic(),
  markets: ids.map((id) => {
    const m = ctx.book.market(id)
    return [m.sold, m.reserveAtomic, m.escrowAtomic, m.feesAtomic].map(String).join('/')
  }),
  creator: ctx.book.creatorFees.totalOwedAtomic(),
  referral: ctx.book.referrals.totalOwedAtomic(),
  notes: ctx.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n,
  receipts: ctx.db.prepare('SELECT COUNT(*) AS n FROM receipts').get().n,
  intents: ctx.db.prepare('SELECT COUNT(*) AS n FROM payout_intents').get().n,
})

test('V-MP1 a mempool flood moves no ledger figure, no cap, no escrow goal, and a drop leaves no trace', async () => {
  const ctx = boot()
  const creator = keypair()
  const { assetId: curve } = await makeMarket(ctx, { fees: { totalBuyBps: 300, splits: { creator: 5_000, rewards: 5_000 } }, identity: { creator: { pubkey: hex(creator.pub) } } })
  const { assetId: esc } = await makeMarket(ctx, { modes: { settlement: 'escrow' }, escrow: { goalUnits: 200_000n, deadlineBlocks: 50 } })
  await buy({ ...ctx, assetId: curve, atomic: 2n * XMR })
  const ids = [curve, esc]
  const before = ledger(ctx, ids)
  const walletBefore = (await ctx.wallet.info()).balanceAtomic
  // A cap the flood would blow straight through, were it counted.
  ctx.book.safety.maxMarketAtomic = ctx.book.liabilitiesAtomic() + 5n * XMR
  const headroom = ctx.book.safety.marketHeadroom(ctx.book.market(curve))
  const escrowBefore = ctx.book.market(esc).escrowAtomic

  const seen = []
  for (let i = 0; i < 6; i++) {
    const o = await place(ctx, i % 2 ? esc : curve)
    seen.push({ o, txid: ctx.wallet.pay(o.index, 40n * XMR, { mine: false }) })
  }
  for (let i = 0; i < 3; i++) {
    await ctx.book.settleOrders()
    await ctx.book.tick()
  }
  assert.deepEqual(ledger(ctx, ids), before, 'nothing moved on 0-conf money')
  assert.equal((await ctx.wallet.info()).balanceAtomic, walletBefore, 'the balance the solvency check reads excludes the mempool')
  for (const { o } of seen) assert.notEqual(ctx.book.orderStatus(o.orderId).status, 'filled')

  assert.equal(ctx.book.safety.marketHeadroom(ctx.book.market(curve)), headroom, 'cap headroom ignores 0-conf money')
  assert.equal(ctx.book.market(esc).escrowAtomic, escrowBefore, 'the escrow goal ignores 0-conf money')

  // Every flood payment is double-spent away (SimWallet.mine would confirm
  // them, so they are dropped before any block is mined).
  for (const { txid } of seen) assert.equal(ctx.wallet.dropMempool(txid), true)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  for (let i = 0; i < 3; i++) await ctx.book.tick()
  assert.deepEqual(ledger(ctx, ids), before, 'a dropped payment leaves no trace')
  for (const { o } of seen) assert.notEqual(ctx.book.orderStatus(o.orderId).status, 'filled')

  // And the headroom it never took is still there for real money.
  const real = await buy({ ...ctx, assetId: curve, atomic: 2n * XMR })
  assert.equal(ctx.book.orderStatus(real.orderId).status, 'filled', ctx.book.orderStatus(real.orderId).reason)
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
