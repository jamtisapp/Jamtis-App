// V-CHR13..V-CHR16: collector-reward and creator claims. Double claims,
// claims under the exit-fee floor, claims for a character already sold, and
// a claim racing a sale.

import test from 'node:test'
import assert from 'node:assert/strict'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import {
  XMR,
  assertLedger,
  bootChars,
  buyOp,
  claim,
  claimOp,
  keypair,
  list,
  makeCollection,
  mint,
  resell,
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
} from './characters-helpers.mjs'

const pk = (k) => Buffer.from(k.pub).toString('hex')
// Big enough prices that a collector share clears the 0.0005 XMR exit-fee floor.
const BIG = XMR / 2n

async function busy(ctx) {
  const col = await makeCollection(ctx, { supply: 5n, royaltyBps: 100n, collectorBps: 300n, backingBps: 5000n })
  const a = await mint(ctx, { collectionId: col.collectionId })
  const b = await mint(ctx, { collectionId: col.collectionId })
  const c = await mint(ctx, { collectionId: col.collectionId })
  // a sells at 0.5 XMR: 2% collector = 0.02 XMR over b and c, 0.01 each.
  const sale = await resell(ctx, { seller: a.keys, characterId: a.characterId, price: BIG })
  return { col, a, b, c, sale, per: (BIG * 300n) / 10_000n / 2n }
}

test('V-CHR13 a replayed claim pays nothing; a second fresh claim finds nothing left', async () => {
  const ctx = bootChars()
  const { col, b, per } = await busy(ctx)
  const op = claimOp(ctx, { keys: b.keys, collectionId: col.collectionId })
  const first = await ctx.book.characters.submitRewardClaim(op)
  assert.equal(first.amountAtomic, per)
  assert.equal(first.status, 'paid')
  await assert.rejects(ctx.book.characters.submitRewardClaim(op), /already used/)
  await assert.rejects(claim(ctx, { keys: b.keys, collectionId: col.collectionId }), /no collector rewards/)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM payout_intents WHERE ref LIKE 'claim:%'").get().n, 1)
  await assertLedger(ctx, assert)
})

test('V-CHR14 a claim under the live exit-fee floor is refused and burns nothing; minProceeds can only raise the floor', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { supply: 5n, collectorBps: 100n })
  const a = await mint(ctx, { collectionId: col.collectionId })
  const b = await mint(ctx, { collectionId: col.collectionId })
  await resell(ctx, { seller: a.keys, characterId: a.characterId, price: 2_000_000_000n })
  const owed = ctx.book.characters.claimable(pk(b.keys), col.collectionId)
  assert.ok(owed > 0n && owed < ctx.book.exitFeeQuote().atomic)
  const op = claimOp(ctx, { keys: b.keys, collectionId: col.collectionId, minProceeds: 1n })
  await assert.rejects(ctx.book.characters.submitRewardClaim(op), /below the .* floor/)
  assert.equal(ctx.book.characters.claimable(pk(b.keys), col.collectionId), owed, 'nothing was debited')
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM char_nonces WHERE opcode = 22').get().n, 0, 'the nonce was not burned')
  await assertLedger(ctx, assert)
})

test('V-CHR15 rewards for a character stay with the key that held it: the seller keeps pre-sale accrual, the buyer gets only post-sale', async () => {
  const ctx = bootChars()
  const { col, b, c, per } = await busy(ctx)
  // b sells its character: it keeps the 0.01 accrued while holding it.
  const r = await resell(ctx, { seller: b.keys, characterId: b.characterId, price: BIG })
  assert.equal(ctx.book.characters.claimable(pk(b.keys), col.collectionId), per, 'seller keeps what it accrued, and nothing from its own sale')
  assert.equal(ctx.book.characters.claimable(pk(r.buyer), col.collectionId), 0n, 'the buyer gets nothing from before or from its own purchase')
  // c held through both sales: one share from each (3 characters, 2 eligible).
  assert.equal(ctx.book.characters.claimable(pk(c.keys), col.collectionId), 2n * per)
  const cb = await claim(ctx, { keys: b.keys, collectionId: col.collectionId })
  assert.equal(cb.amountAtomic, per, 'a key that no longer holds the character claims its settled balance')
  // A third sale credits the new holder of b's old character.
  const c2 = await resell(ctx, { seller: c.keys, characterId: c.characterId, price: BIG })
  assert.equal(ctx.book.characters.claimable(pk(r.buyer), col.collectionId), per)
  void c2
  const v = checkInvariants(ctx.db, { book: ctx.book })
  assert.deepEqual(v, [], summarize(v))
  await assertLedger(ctx, assert)
})

test('V-CHR16 a claim racing a sale of the same holder: both settle once, nothing is paid twice or lost', async () => {
  const ctx = bootChars()
  const { col, b, c, per } = await busy(ctx)
  // b lists; a buyer pays; b's claim and the sale's settlement run at once.
  const listed = await list(ctx, { keys: b.keys, characterId: b.characterId, price: BIG })
  const buyer = keypair()
  const placed = await ctx.book.characters.submitBuy(buyOp(ctx, { keys: buyer, listingId: listed.listingId, maxPrice: BIG }))
  ctx.wallet.pay(ctx.book.characters.orderStatus(placed.orderId).addressIndex, BIG)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [claimed, ticked] = await Promise.allSettled([claim(ctx, { keys: b.keys, collectionId: col.collectionId }), ctx.book.tick()])
  assert.equal(ticked.status, 'fulfilled')
  assert.equal(ctx.book.characters.orderStatus(placed.orderId).status, 'filled')
  const paidToB = ctx.db.prepare("SELECT amount FROM char_claims WHERE owner_pk = ?").all(pk(b.keys)).reduce((t, r) => t + BigInt(r.amount), 0n)
  const left = ctx.book.characters.claimable(pk(b.keys), col.collectionId)
  assert.equal(paidToB + left, per, 'b is owed exactly its one share, paid or not')
  if (claimed.status === 'rejected') assert.match(String(claimed.reason.message), /not yet final|no collector|floor/)
  ctx.wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  await ctx.book.tick()
  // c is owed two shares (two sales it did not take part in).
  assert.equal(ctx.book.characters.claimable(pk(c.keys), col.collectionId), 2n * per)
  const v = checkInvariants(ctx.db, { book: ctx.book })
  assert.deepEqual(v, [], summarize(v))
  await assertLedger(ctx, assert)
})

test('V-CHR16b claims wait until the latest fill in the collection is past reorg finality', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { supply: 5n, royaltyBps: 100n, collectorBps: 300n })
  const a = await mint(ctx, { collectionId: col.collectionId })
  await mint(ctx, { collectionId: col.collectionId })
  await mint(ctx, { collectionId: col.collectionId })
  const listed = await list(ctx, { keys: a.keys, characterId: a.characterId, price: BIG })
  const placed = await ctx.book.characters.submitBuy(buyOp(ctx, { keys: keypair(), listingId: listed.listingId, maxPrice: BIG }))
  ctx.wallet.pay(ctx.book.characters.orderStatus(placed.orderId).addressIndex, BIG)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  await assert.rejects(claim(ctx, { keys: col.creator, collectionId: col.collectionId, kind: 'creator' }), /not yet final/)
  // The seller's proceeds are held too, until the buyer's deposit is final.
  assert.equal(ctx.db.prepare('SELECT payout_status FROM char_sales').get().payout_status, 'held')
  ctx.wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  await ctx.book.tick()
  assert.equal(ctx.db.prepare('SELECT payout_status FROM char_sales').get().payout_status, 'paid')
  const cc = await claim(ctx, { keys: col.creator, collectionId: col.collectionId, kind: 'creator' })
  assert.equal(cc.status, 'paid')
  await assertLedger(ctx, assert)
})
