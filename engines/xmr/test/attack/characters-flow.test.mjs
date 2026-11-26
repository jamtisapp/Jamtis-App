// Backed characters: the core flow end to end on the simulated wallet.
// Create a collection, mint, list, resell, claim royalties and collector
// rewards, and check every atomic unit against the wallet.

import test from 'node:test'
import assert from 'node:assert/strict'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { verifyCharacterReceipt } from '../../server/receipts.js'
import { mintSplit, saleSplit } from '../../server/characters.js'
import {
  PRICE,
  XMR,
  assertLedger,
  bootChars,
  buy,
  claim,
  keypair,
  list,
  makeCollection,
  mint,
  platformKept,
  resell,
  walletBalance,
} from './characters-helpers.mjs'

test('flag off: no character tables, no rules section, every character route refuses', async () => {
  const { boot } = await import('./helpers.mjs')
  const ctx = boot()
  assert.equal(ctx.book.backedCharacters, false)
  assert.equal(ctx.book.characters.schema, false)
  assert.equal(ctx.book.activeRules.characters, undefined, 'the signed rules carry no characters section')
  assert.throws(() => ctx.book.characters.list(), /not enabled/)
  await assert.rejects(ctx.book.characters.createCollection({ op: '00', art: {} }), /not enabled/)
  assert.equal(ctx.book.characters.liabilitiesAtomic(), 0n)
  const tick = await ctx.book.tick()
  assert.equal(tick.characters, undefined)
})

test('mint, resell, claim: every split exact, wallet = liabilities + platform money, receipts verify', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { supply: 10n, royaltyBps: 250n, collectorBps: 150n, backingBps: 5000n })
  assert.equal(ctx.book.characters.collection(col.collectionId).status, 'active')
  const id = col.collectionId

  const holders = []
  for (let i = 0; i < 4; i++) holders.push(await mint(ctx, { collectionId: id }))
  for (const h of holders) assert.equal(h.order.status, 'filled', h.order.reason)
  const split = mintSplit(PRICE, { platformBps: 100n, backingBps: 5000n })
  assert.equal(split.platformAtomic + split.backingAtomic + split.creatorAtomic, PRICE)
  for (const h of holders) assert.equal(ctx.book.characters.character(h.characterId).backingAtomic, split.backingAtomic)

  // Holder 0 resells to a fresh key at 0.003 XMR.
  const price = 3_000_000_000n
  const sale = await resell(ctx, { seller: holders[0].keys, characterId: holders[0].characterId, price })
  assert.equal(sale.order.status, 'filled', sale.order.reason)
  const ch = ctx.book.characters.character(holders[0].characterId)
  assert.equal(ch.ownerPk, Buffer.from(sale.buyer.pub).toString('hex'), 'the buyer holds the character')
  assert.equal(ch.backingAtomic, split.backingAtomic, 'the backing moved with it, unchanged')

  const s = saleSplit(price, { platformBps: 100n, royaltyBps: 250n, collectorBps: 150n })
  assert.equal(s.platformAtomic + s.royaltyAtomic + s.collectorAtomic + s.sellerAtomic, price)
  // Collector share over the 3 OTHER characters.
  const per = s.collectorAtomic / 3n
  for (const h of holders.slice(1)) {
    assert.equal(ctx.book.characters.claimable(Buffer.from(h.keys.pub).toString('hex'), id), per)
  }
  assert.equal(ctx.book.characters.claimable(Buffer.from(sale.buyer.pub).toString('hex'), id), 0n, 'the buyer earns nothing from its own purchase')
  assert.equal(ctx.book.characters.claimable(Buffer.from(holders[0].keys.pub).toString('hex'), id), 0n, 'the seller earns nothing from its own sale')

  // Seller proceeds were held until the buyer's deposit was final, then queued.
  const saleRow = ctx.db.prepare('SELECT * FROM char_sales').get()
  assert.equal(saleRow.payout_status, 'paid')

  // Creator claims royalties + mint shares.
  const creatorOwed = 4n * split.creatorAtomic + s.royaltyAtomic
  const cc = await claim(ctx, { keys: col.creator, collectionId: id, kind: 'creator' })
  assert.equal(cc.amountAtomic, creatorOwed)
  assert.equal(cc.status, 'paid')

  // Collector claims need at least the live exit fee.
  const exitFee = ctx.book.exitFeeQuote().atomic
  if (per >= exitFee) {
    const c1 = await claim(ctx, { keys: holders[1].keys, collectionId: id })
    assert.equal(c1.amountAtomic, per)
  } else {
    await assert.rejects(claim(ctx, { keys: holders[1].keys, collectionId: id }), /floor/)
  }

  // Every receipt verifies.
  for (const pk of [holders[0].keys.pub, sale.buyer.pub, col.creator.pub]) {
    for (const r of ctx.book.characters.receiptsOf(Buffer.from(pk).toString('hex'))) {
      assert.equal(verifyCharacterReceipt(r).ok, true, r.kind)
    }
  }

  // Wallet = what the book owes + what the platform kept.
  await assertLedger(ctx, assert, 'after the flow')
  const kept = platformKept(ctx.db)
  assert.equal(kept.parts, 4n * split.platformAtomic + s.platformAtomic + (s.collectorAtomic - per * 3n), 'platform parts incl. collector rounding')
  assert.equal(await walletBalance(ctx) - ctx.book.liabilitiesAtomic(), kept.total)
  assert.ok(ctx.book.characters.liabilityParts().backingAtomic === 4n * split.backingAtomic)
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
  void XMR
  void buy
  void list
  void keypair
})
