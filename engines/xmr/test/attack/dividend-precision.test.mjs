// V-DIV1 — dividend anti-double-dip, funded the real way: a market whose
// creator fee splits 100% to holder rewards, so fills distribute to the
// dividend module with the pot backed by the reserve. A wallet that buys in
// AFTER a distribution must not be able to dip into it; every holder claims
// only their own epochs, once.

import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, buy, claimDividends, keypair, makeMarket } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { FEES } from '../../server/config.js'

// totalBuyBps 1% platform + 4% creator, all of it split to holder rewards.
// A creator fee needs a published creator key to accrue to at all.
const rewardMarket = () => ({
  fees: { totalBuyBps: FEES.buyBps + 400n, splits: { rewards: 10_000 } },
  identity: { creator: { pubkey: Buffer.from(keypair().pub).toString('hex') } },
})

test('V-DIV1: a buyer who joins after a distribution can never dip into it', async () => {
  const ctx = boot()
  const { book } = ctx
  const { assetId } = await makeMarket(ctx, rewardMarket())

  const early = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })
  const earlyHex = Buffer.from(early.keys.pub).toString('hex')
  // Holder rewards from a trade go to the holders as they stood before it, so
  // the early buyer's own fill pays it nothing (it is parked while nobody
  // holds). A second buy is epoch 1: it pays the early holder, parked
  // rewards included.
  await buy({ ...ctx, assetId, atomic: 500_000_000_000n })
  const afterEpoch1 = book.dividends.claimable(assetId, earlyHex)
  assert.ok(afterEpoch1 > 0n, 'no distribution happened on the reward-scheduled market')
  // The per-unit accumulator as it stands BEFORE the late buyer exists.
  const perUnitSince = book.dividends.pot(assetId).magnifiedPerUnit

  // Late buyer joins. Their own fill is itself a distribution, but to the
  // holders before them, so their claimable is 0 — and in any case never any
  // money owed to epochs before they held units.
  const late = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })
  const lateHex = Buffer.from(late.keys.pub).toString('hex')
  const lateClaimable = book.dividends.claimable(assetId, lateHex)
  // accrualBound is the (rounded-up) maximum their units can have accrued
  // since perUnitSince. A single atomic unit above it = dipping into epoch 1.
  const bound = book.dividends.accrualBound({ assetId, perUnitSince, units: late.units })
  assert.ok(
    lateClaimable <= bound,
    `late buyer claimable ${lateClaimable} exceeds their maximum post-join accrual ${bound}`,
  )

  // Whatever the late buyer claims cannot exceed that same bound.
  if (lateClaimable >= book.exitFeeQuote().atomic) {
    const sentBefore = ctx.wallet.sent.length
    await claimDividends({ book, wallet: ctx.wallet, assetId, keys: late.keys, payoutTo: 'SIM-div-late1' })
    const paid = ctx.wallet.sent.slice(sentBefore).filter((t) => t.address === 'SIM-div-late1')
    assert.ok(paid.length <= 1, 'late buyer paid twice for one claim')
    if (paid.length === 1) {
      assert.ok(BigInt(paid[0].amount) <= bound, `claimed ${paid[0].amount} over the post-join bound ${bound}`)
    }
  }

  // Early still owns epoch 1 plus their epoch-2 share.
  assert.ok(book.dividends.claimable(assetId, earlyHex) > afterEpoch1, 'early holder did not earn from epoch 2')
  const v = checkInvariants(ctx.db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-DIV1: an owner claims their full share exactly once', async () => {
  const ctx = boot()
  const { book, wallet } = ctx
  const { assetId } = await makeMarket(ctx, rewardMarket())
  const holder = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })
  const holderHex = Buffer.from(holder.keys.pub).toString('hex')
  // A buyer earns nothing from its own buy; a later buy pays the holder.
  await buy({ ...ctx, assetId, atomic: 500_000_000_000n })
  const claimable = book.dividends.claimable(assetId, holderHex)
  assert.ok(claimable > 0n)

  const sentBefore = wallet.sent.length
  const r = await claimDividends({ book, wallet, assetId, keys: holder.keys, payoutTo: 'SIM-div-once' })
  assert.equal(book.dividends.claimable(assetId, holderHex), 0n, 'claim left residue for the same key')
  const paid = wallet.sent.slice(sentBefore).filter((t) => t.address === 'SIM-div-once')
  assert.ok(paid.length <= 1, `paid ${paid.length} times for one claim`)
  if (paid.length === 1) {
    assert.ok(BigInt(paid[0].amount) <= claimable, `paid ${paid[0].amount} over entitlement ${claimable}`)
  }
  void r

  // Claiming again with nothing claimable is refused, never a second payment.
  await assert.rejects(() => claimDividends({ ...ctx, assetId, keys: holder.keys, payoutTo: 'SIM-div-once' }), /no dividends|nothing|409/i)
  const v = checkInvariants(ctx.db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
