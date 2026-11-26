// V-CT — creator role handover (server/creator-transfer.js) under attack.
// The unit suite (test/creator-transfer.test.js) pins the single-step rules;
// these are the combinations.
//
//   V-CT1  A -> B -> A round trip: each key claims only what its own epochs
//          earned, the incoming key never reaches back across a handover,
//          and the claims sum to exactly what was earned
//   V-CT2  accept and cancel raced on the same offer, many times: the role
//          moves only when no cancel landed
//   V-CT3  a handover on one market leaves the same creator's other market
//          untouched (offer scope)
//   V-CT4  a handover pending over an undecided escrow that then fails:
//          neither key can collect money that was refunded

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { OPCODE, encodeCreatorClaimBody, encodeCreatorTransferBody } from '../../shared/ops-codec.js'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { boot, buy, hex, keypair, makeMarket, signOp, unhex } from './helpers.mjs'

const XMR = 1_000_000_000_000n
const HOUR = 3_600_000
const CODES = { offer: OPCODE.CREATOR_TRANSFER_OFFER, accept: OPCODE.CREATOR_TRANSFER_ACCEPT, cancel: OPCODE.CREATOR_TRANSFER_CANCEL }

async function setup(over = {}) {
  const ctx = boot()
  const clock = { t: Date.now() }
  ctx.book.creatorFees.now = () => clock.t
  const a = keypair()
  const { assetId } = await makeMarket(ctx, {
    fees: { totalBuyBps: 500, splits: { creator: 10_000 } },
    identity: { creator: { pubkey: hex(a.pub) } },
    ...over,
  })
  return { ...ctx, clock, a, assetId }
}

const transfer = (ctx, kind, keys, subject, assetId = ctx.assetId) =>
  ctx.book.submitCreatorTransfer(
    signOp(
      encodeCreatorTransferBody(CODES[kind], {
        assetId: unhex(assetId),
        ownerPk: keys.pub,
        subject: typeof subject === 'string' ? unhex(subject) : subject,
        nonce: crypto.randomBytes(32),
        notAfterHeight: BigInt(ctx.wallet.blockHeight + 50),
      }),
      keys.priv,
    ),
  )

const claim = (ctx, keys, assetId = ctx.assetId) =>
  ctx.book.submitCreatorClaim(
    signOp(
      encodeCreatorClaimBody({
        assetId: unhex(assetId),
        ownerPk: keys.pub,
        nonce: crypto.randomBytes(32),
        minProceeds: 1n,
        notAfterHeight: BigInt(ctx.wallet.blockHeight + 50),
        payoutTo: `SIM-ct-${hex(keys.pub).slice(0, 8)}`,
      }),
      keys.priv,
    ),
  )

/** Hand the role from `from` to `to` and wait the delay out. */
async function handOver(ctx, from, to) {
  const o = await transfer(ctx, 'offer', from, to.pub)
  await transfer(ctx, 'accept', to, o.offerId)
  ctx.clock.t += ctx.book.creatorTransfers.delayMs + 1
  return o.offerId
}

const paidTo = (ctx, keys) => ctx.wallet.sent.filter((s) => s.address === `SIM-ct-${hex(keys.pub).slice(0, 8)}`).reduce((t, s) => t + s.amount, 0n)
const owedFor = (ctx, keys) => ctx.book.creatorEntitlements(ctx.book.market(ctx.assetId), ctx.wallet.blockHeight).find((e) => e.pk === hex(keys.pub))?.owedAtomic ?? 0n

async function earn(ctx) {
  const before = ctx.book.creatorFees.earnedAtomic(ctx.assetId)
  await buy({ ...ctx, atomic: 2n * XMR })
  ctx.clock.t += HOUR
  return ctx.book.creatorFees.earnedAtomic(ctx.assetId) - before
}

const clean = (ctx) => {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
}

test('V-CT1 A -> B -> A: every key is paid exactly its own epochs, and nothing twice', async () => {
  const ctx = await setup()
  const b = keypair()
  const e1 = await earn(ctx) // A's first epoch
  await handOver(ctx, ctx.a, b)
  const e2 = await earn(ctx) // B's epoch
  // B tries to reach back first; then A, now former, claims its epoch.
  const bFirst = await claim(ctx, b)
  assert.equal(bFirst.amountAtomic, e2, 'the incoming key collects only what was earned after the handover')
  await handOver(ctx, b, ctx.a)
  const e3 = await earn(ctx) // A again
  const aClaim = await claim(ctx, ctx.a)
  assert.equal(aClaim.amountAtomic, e1 + e3, 'A collects both of its epochs, never B\'s')
  await assert.rejects(claim(ctx, b), (e) => e.status === 409, 'B has nothing left')
  await assert.rejects(claim(ctx, ctx.a), (e) => e.status === 409, 'and neither has A')
  // A stranger, or the pending key of a new offer, collects nothing.
  const c = keypair()
  const o = await transfer(ctx, 'offer', ctx.a, c.pub)
  await transfer(ctx, 'accept', c, o.offerId)
  await earn(ctx)
  await assert.rejects(claim(ctx, c), (e) => e.status === 403, 'a pending key is not yet a creator')
  assert.equal(paidTo(ctx, ctx.a) + paidTo(ctx, b), e1 + e2 + e3)
  const total = ctx.book.creatorEntitlements(ctx.book.market(ctx.assetId), ctx.wallet.blockHeight).reduce((t, e) => t + e.owedAtomic, 0n)
  assert.equal(total, ctx.book.creatorFees.owedAtomic(ctx.assetId), 'entitlements sum to the market\'s creator liability')
  clean(ctx)
})

test('V-CT2 accept and cancel raced on one offer: the role moves only when no cancel landed', async () => {
  const ctx = await setup()
  for (let i = 0; i < 10; i++) {
    const b = keypair()
    const o = await transfer(ctx, 'offer', ctx.a, b.pub)
    const pair = i % 2 ? [transfer(ctx, 'accept', b, o.offerId), transfer(ctx, 'cancel', ctx.a, o.offerId)] : [transfer(ctx, 'cancel', ctx.a, o.offerId), transfer(ctx, 'accept', b, o.offerId)]
    await Promise.allSettled(pair)
    const events = ctx.db.prepare('SELECT kind FROM creator_transfer_events WHERE offer_id = ?').all(o.offerId).map((r) => r.kind)
    ctx.clock.t += ctx.book.creatorTransfers.delayMs + 1
    const active = ctx.book.activeCreatorPk(ctx.book.market(ctx.assetId))
    if (events.includes('cancel')) assert.equal(active, hex(ctx.a.pub), `cancelled offer took effect: ${events}`)
    else assert.equal(active, hex(b.pub))
    // Restore A as the creator for the next round if the role moved.
    if (active !== hex(ctx.a.pub)) await handOver(ctx, b, ctx.a)
  }
  clean(ctx)
})

test('V-CT3 a handover on one market does not move the same creator\'s role on another', async () => {
  const ctx = await setup()
  const other = await makeMarket(ctx, { fees: { totalBuyBps: 500, splits: { creator: 10_000 } }, identity: { creator: { pubkey: hex(ctx.a.pub) } } })
  const b = keypair()
  await buy({ ...ctx, assetId: other.assetId, atomic: 2n * XMR })
  const o = await transfer(ctx, 'offer', ctx.a, b.pub)
  // The acceptance named for the other market finds no such offer there.
  await assert.rejects(transfer(ctx, 'accept', b, o.offerId, other.assetId), (e) => e.status === 404)
  await transfer(ctx, 'accept', b, o.offerId)
  ctx.clock.t += ctx.book.creatorTransfers.delayMs + 1
  assert.equal(ctx.book.activeCreatorPk(ctx.book.market(other.assetId)), hex(ctx.a.pub))
  await assert.rejects(claim(ctx, b, other.assetId), (e) => e.status === 403)
  const paid = await claim(ctx, ctx.a, other.assetId)
  assert.ok(paid.amountAtomic > 0n)
  clean(ctx)
})

test('V-CT4 a handover over an undecided escrow that fails leaves nothing for either key', async () => {
  const ctx = await setup({ modes: { settlement: 'escrow' }, escrow: { goalUnits: 200_000n, deadlineBlocks: 30 } })
  const b = keypair()
  await buy({ ...ctx, atomic: 20_000_000_000n, refundTo: 'SIM-ct4-buyer' })
  ctx.clock.t += HOUR
  await handOver(ctx, ctx.a, b)
  await buy({ ...ctx, atomic: 20_000_000_000n, refundTo: 'SIM-ct4-buyer2' })
  await assert.rejects(claim(ctx, ctx.a), (e) => e.status === 409, 'held while undecided')
  await assert.rejects(claim(ctx, b), (e) => e.status === 409, 'held while undecided')
  ctx.wallet.mine(100)
  const [outcome] = await ctx.book.settleEscrow()
  assert.equal(outcome.outcome, 'failed')
  assert.equal(owedFor(ctx, ctx.a), 0n)
  assert.equal(owedFor(ctx, b), 0n)
  await assert.rejects(claim(ctx, ctx.a), (e) => e.status === 409)
  await assert.rejects(claim(ctx, b), (e) => e.status === 409)
  assert.equal(paidTo(ctx, ctx.a) + paidTo(ctx, b), 0n)
  clean(ctx)
})
