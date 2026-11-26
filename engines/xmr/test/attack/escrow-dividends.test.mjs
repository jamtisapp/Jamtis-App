// V-DIVESC1 — holder rewards on a launch that fails. A creator fee split to
// 'rewards' is distributed to holders the instant a fill lands. If the escrow
// then fails, every buyer is refunded what they SENT, fee included, so the
// rewards share of that fee is money the book no longer has. The defence under
// test: no holder can collect those rewards, before or after the failure, and
// no buyer gets back more than they paid in.

import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, buy, claimDividends, keypair } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { DEPOSIT_CONFIRMATIONS, FEES } from '../../server/config.js'

async function escrowRewardMarket(ctx, symbol) {
  const created = await ctx.book.createMarket({
    name: `EscRewards ${symbol}`,
    symbol,
    fees: { totalBuyBps: FEES.buyBps + 400n, splits: { rewards: 10_000 } },
    identity: { creator: { pubkey: Buffer.from(keypair().pub).toString('hex') } },
    modes: { venue: 'curve', settlement: 'escrow', fill: 'continuous' },
    escrow: { goalUnits: 190_000, deadlineBlocks: 25 },
  })
  ctx.wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.settleCreateFees()
  await ctx.book.tick()
  assert.equal(ctx.book.market(created.assetId).status, 'active')
  return created.assetId
}

async function failEscrow(ctx, assetId) {
  ctx.wallet.mine(40)
  for (let h = 0; h < 20; h++) { await ctx.book.tick(); ctx.wallet.mine(1) }
  assert.equal(ctx.book.market(assetId).outcome, 'failed')
}

const paidTo = (ctx, address) =>
  ctx.wallet.sent.filter((t) => t.address === address).reduce((s, t) => s + BigInt(t.amount ?? t.amountAtomic ?? 0), 0n)

test('V-DIVESC1: rewards on an undecided escrow cannot be claimed', async () => {
  const ctx = boot()
  const assetId = await escrowRewardMarket(ctx, 'DIVESCA')
  const b = await buy({ ...ctx, assetId, atomic: 1_100_000_000_000n, refundTo: 'SIM-divesc-refund-a' })
  assert.ok(b.units > 0n, 'setup: the buy did not fill')

  const early = await claimDividends({ ...ctx, assetId, keys: b.keys, payoutTo: 'SIM-divesc-claim-a' })
    .then(() => 'paid')
    .catch((e) => String(e.message))
  assert.notEqual(early, 'paid', 'holder rewards paid out while the escrow was undecided')
  assert.equal(paidTo(ctx, 'SIM-divesc-claim-a'), 0n)
})

test('V-DIVESC1: a failed escrow leaves no rewards to claim on top of the refund', async () => {
  const ctx = boot()
  const assetId = await escrowRewardMarket(ctx, 'DIVESCB')
  const sentIn = 1_100_000_000_000n
  const b = await buy({ ...ctx, assetId, atomic: sentIn, refundTo: 'SIM-divesc-refund-b' })
  assert.ok(b.units > 0n, 'setup: the buy did not fill')
  const holderHex = Buffer.from(b.keys.pub).toString('hex')
  // Holder rewards from a buy go to the holders before it, so a second buyer
  // is what pays b any rewards at all.
  await buy({ ...ctx, assetId, atomic: 100_000_000_000n, refundTo: 'SIM-divesc-refund-b2' })
  assert.ok(ctx.book.dividends.claimable(assetId, holderHex) > 0n, 'setup: no rewards were distributed')

  await failEscrow(ctx, assetId)

  assert.equal(ctx.book.dividends.claimable(assetId, holderHex), 0n, 'rewards still claimable after a failed launch')
  await claimDividends({ ...ctx, assetId, keys: b.keys, payoutTo: 'SIM-divesc-claim-b' }).catch(() => {})
  for (let h = 0; h < 5; h++) { await ctx.book.tick(); ctx.wallet.mine(1) }

  const back = paidTo(ctx, 'SIM-divesc-refund-b') + paidTo(ctx, 'SIM-divesc-claim-b')
  assert.ok(back <= sentIn, `buyer sent ${sentIn} and got back ${back}`)
  assert.equal(paidTo(ctx, 'SIM-divesc-claim-b'), 0n, 'rewards were paid on a failed launch')

  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
