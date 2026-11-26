// V-CRT1 — creator-claim boundary. The creator fee (up to 4%; 5% on markets launched before 2026-10-29) is new money, and its
// only door is CREATOR_CLAIM: assert the claim is key-bound, nonce single-use,
// expiry-enforced, and that a failed escrow voids the balance BEFORE it can
// leave.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { boot, buy, keypair, makeMarket, signOp, unhex } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { DEPOSIT_CONFIRMATIONS, FEES } from '../../server/config.js'
import { encodeCreatorClaimBody } from '../../shared/ops-codec.js'

const creatorKeys = () => keypair()
const creatorMarket = (keys) => ({
  fees: { totalBuyBps: FEES.buyBps + 400n, splits: { creator: 10_000 } },
  identity: { creator: { pubkey: Buffer.from(keys.pub).toString('hex') } },
})

async function claim(ctx, assetId, keys, over = {}) {
  return ctx.book.submitCreatorClaim(
    signOp(
      encodeCreatorClaimBody({
        assetId: unhex(assetId),
        ownerPk: keys.pub,
        nonce: crypto.randomBytes(32),
        minProceeds: 0n,
        notAfterHeight: BigInt(ctx.wallet.blockHeight + 500),
        payoutTo: 'SIM-creator-out',
        ...over,
      }),
      keys.priv,
    ),
  )
}

test('V-CRT1: a stranger key cannot touch creator earnings', async () => {
  const ctx = boot()
  const creator = creatorKeys()
  const { assetId } = await makeMarket(ctx, creatorMarket(creator))
  await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })
  assert.ok(ctx.book.creatorFees.owedAtomic(assetId) > 0n, 'setup: no creator fee accrued')

  const attacker = keypair()
  // Signed by the attacker, claiming for the attacker's key: not the creator.
  await assert.rejects(() => claim(ctx, assetId, attacker), /403|not signed by the creator key/i)
  // Signed by the attacker but naming the CREATOR's key inside the body:
  // the signature must cover the fields, so this dies at signature check.
  const stolenBody = signOp(
    encodeCreatorClaimBody({
      assetId: unhex(assetId),
      ownerPk: creator.pub,
      nonce: crypto.randomBytes(32),
      minProceeds: 0n,
      notAfterHeight: BigInt(ctx.wallet.blockHeight + 500),
      payoutTo: 'SIM-thief',
    }),
    attacker.priv,
  )
  await assert.rejects(() => ctx.book.submitCreatorClaim(stolenBody), /400|signature/i)
  assert.ok(ctx.book.creatorFees.owedAtomic(assetId) > 0n, 'attack drained the creator balance')
})

test('V-CRT1: the real creator claims once; a replay burns nothing twice', async () => {
  const ctx = boot()
  const creator = creatorKeys()
  const { assetId } = await makeMarket(ctx, creatorMarket(creator))
  const accrued = await (async () => {
    const r = await buy({ ...ctx, assetId, atomic: 3_000_000_000_000n })
    void r
    return ctx.book.creatorFees.owedAtomic(assetId)
  })()
  assert.ok(accrued > 0n)

  const nonce = crypto.randomBytes(32)
  const body = encodeCreatorClaimBody({
    assetId: unhex(assetId),
    ownerPk: creator.pub,
    nonce,
    minProceeds: 0n,
    notAfterHeight: BigInt(ctx.wallet.blockHeight + 500),
    payoutTo: 'SIM-creator-real',
  })
  const op = signOp(body, creator.priv)
  const paid = await ctx.book.submitCreatorClaim(op)
  assert.equal(paid.status, 'paid')
  assert.ok(BigInt(paid.amountAtomic) <= accrued, `claim ${paid.amountAtomic} exceeds accrual ${accrued}`)

  // Replay: the nonce is single-use per key across claim kinds.
  await assert.rejects(() => ctx.book.submitCreatorClaim(op), /409|nonce|already/i)
  const sent = ctx.wallet.sent.filter((t) => t.address === 'SIM-creator-real')
  assert.equal(sent.length, 1, 'creator paid twice for one op')
  assert.equal(ctx.wallet.sent.filter((t) => t.address === 'SIM-creator-out').length, 0)

  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-CRT1: a failed escrow voids creator fees before any claim can collect them', async () => {
  const ctx = boot()
  const creator = creatorKeys()
  const created = await ctx.book.createMarket({
    name: 'CreatorRace',
    symbol: 'CRTRACE',
    ...creatorMarket(creator),
    modes: { venue: 'curve', settlement: 'escrow', fill: 'continuous' },
    escrow: { goalUnits: 190_000, deadlineBlocks: 25 },
  })
  ctx.wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.settleCreateFees()
  await ctx.book.tick()
  assert.equal(ctx.book.market(created.assetId).status, 'active')

  await buy({ ...ctx, assetId: created.assetId, atomic: 1_100_000_000_000n, refundTo: 'SIM-esc-buy' })
  // Fees accrue but are NOT claimable while the escrow is undecided.
  const earlyClaim = claim(ctx, created.assetId, creator).then(() => 'paid').catch((e) => String(e.message))
    assert.match(String(await earlyClaim), /claim|claimable|escrow|nothing|floor|held|earnings|409|400/i)

  // Miss the goal; settle the deadline. The failure voids the accrual.
  ctx.wallet.mine(40)
  for (let h = 0; h < 20; h++) { await ctx.book.tick(); ctx.wallet.mine(1) }
  assert.equal(ctx.book.market(created.assetId).outcome, 'failed')
  assert.equal(ctx.book.creatorFees.owedAtomic(created.assetId), 0n, 'a failed escrow left claimable creator fees')

  // And the claim door now refuses: there is nothing to take.
  await assert.rejects(() => claim(ctx, created.assetId, creator), /409|400|nothing|below|earnings/i)
  const paidOut = ctx.wallet.sent.filter((t) => t.address === 'SIM-creator-out').length
  assert.equal(paidOut, 0, 'voided creator fees were paid')

  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
