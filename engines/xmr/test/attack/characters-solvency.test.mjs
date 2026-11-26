// V-CHR23..V-CHR25: mint oversupply races, refund correctness, and a seeded
// random walk over many collections with the invariants and the exact ledger
// identity checked after every step.

import test from 'node:test'
import assert from 'node:assert/strict'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { prng } from './helpers.mjs'
import {
  XMR,
  assertLedger,
  bootChars,
  buyOp,
  claim,
  keypair,
  list,
  makeCollection,
  mint,
  mintOp,
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
} from './characters-helpers.mjs'

const pk = (k) => Buffer.from(k.pub).toString('hex')

test('V-CHR23 oversupply race: more paid mints than supply in one block; exactly supply fill, the rest are refunded in full', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { supply: 3n })
  const placed = []
  for (let i = 0; i < 7; i++) placed.push(await ctx.book.characters.submitMint(mintOp(ctx, { collectionId: col.collectionId, keys: keypair() })))
  for (const p of placed) ctx.wallet.pay(ctx.book.characters.orderStatus(p.orderId).addressIndex, col.mintPriceAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  // Two settle passes at once, as two workers would.
  await Promise.all([ctx.book.characters.settleOrders(), ctx.book.characters.settleOrders()])
  const statuses = placed.map((p) => ctx.book.characters.orderStatus(p.orderId).status)
  assert.equal(statuses.filter((s) => s === 'filled').length, 3)
  assert.equal(statuses.filter((s) => s === 'refunded').length, 4)
  assert.equal(ctx.book.characters.collection(col.collectionId).minted, 3)
  const fee = ctx.book.exitFeeQuote().atomic
  for (const p of placed) {
    const o = ctx.book.characters.orderStatus(p.orderId)
    if (o.status === 'refunded') {
      assert.match(o.reason, /sold out/)
      assert.equal(ctx.book.outbox.intent('character', `refund:${p.orderId}`).amountAtomic, col.mintPriceAtomic - fee)
    }
  }
  // Sold out is refused at submission from now on.
  await assert.rejects(ctx.book.characters.submitMint(mintOp(ctx, { collectionId: col.collectionId, keys: keypair() })), /sold out/)
  const v = checkInvariants(ctx.db, { book: ctx.book })
  assert.deepEqual(v, [], summarize(v))
  await assertLedger(ctx, assert)
})

test('V-CHR24 refunds: underpay, overpay change, dust too small to return, late money after a fill, money to an expired order', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { supply: 10n })
  const price = col.mintPriceAtomic
  const fee = ctx.book.exitFeeQuote().atomic
  // Underpay: refunded in full less the network fee.
  const under = await mint(ctx, { collectionId: col.collectionId, atomic: price - 1n, maxPrice: price })
  assert.equal(under.order.status, 'refunded')
  assert.match(under.order.reason, /below the mint price/)
  // Overpay: fills, the excess comes back as change, in full.
  const over = await mint(ctx, { collectionId: col.collectionId, atomic: price + 700_000_000n, maxPrice: price })
  assert.equal(over.order.status, 'filled')
  assert.equal(over.order.changeAtomic, 700_000_000n)
  assert.equal(ctx.book.outbox.intent('character', `change:${over.placed.orderId}`).amountAtomic, 700_000_000n)
  // Overpay by less than the network fee: listed as owed, never kept.
  const tiny = await mint(ctx, { collectionId: col.collectionId, atomic: price + 5n, maxPrice: price })
  assert.equal(tiny.order.residueAtomic, 5n)
  assert.ok(ctx.book.characters.liabilityParts().residueAtomic >= 5n)
  // A payment too small to return at all.
  const dust = await mint(ctx, { collectionId: col.collectionId, atomic: fee, maxPrice: price })
  assert.equal(dust.order.status, 'refund_blocked')
  assert.equal(dust.order.residueAtomic, fee)
  // Late money on a filled order: refunded, never fills a second character.
  ctx.wallet.pay(over.order.addressIndex, price)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  const again = ctx.book.characters.orderStatus(over.placed.orderId)
  assert.equal(again.receivedAtomic, 2n * price + 700_000_000n)
  assert.equal(ctx.book.characters.collection(col.collectionId).minted, 2, 'still two characters')
  // Money to an expired order: refunded.
  const exp = await ctx.book.characters.submitMint(mintOp(ctx, { collectionId: col.collectionId, keys: keypair() }))
  ctx.wallet.mine(800)
  await ctx.book.tick()
  assert.equal(ctx.book.characters.orderStatus(exp.orderId).status, 'expired')
  ctx.wallet.pay(ctx.book.characters.orderStatus(exp.orderId).addressIndex, price)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  const e = ctx.book.characters.orderStatus(exp.orderId)
  assert.equal(e.refundAtomic, price)
  assert.equal(ctx.book.characters.collection(col.collectionId).minted, 2)
  const v = checkInvariants(ctx.db, { book: ctx.book })
  assert.deepEqual(v, [], summarize(v))
  await assertLedger(ctx, assert)
})

test('V-CHR25 property: random walk over many collections keeps every invariant and the exact ledger identity', async () => {
  const rand = prng(20261017)
  const pick = (a) => a[Math.floor(rand() * a.length)]
  const ctx = bootChars()
  const cols = []
  for (let i = 0; i < 4; i++) {
    const royalty = BigInt(Math.floor(rand() * 300))
    const collector = BigInt(Math.floor(rand() * (400 - Number(royalty))))
    cols.push(
      await makeCollection(ctx, {
        supply: BigInt(3 + Math.floor(rand() * 5)),
        royaltyBps: royalty,
        collectorBps: collector,
        backingBps: BigInt(Math.floor(rand() * 9000)),
        mintPrice: 1_000_000_000n + BigInt(Math.floor(rand() * 2_000_000_000)),
      }),
    )
  }
  const keys = Array.from({ length: 6 }, () => keypair())
  const byPk = new Map(keys.map((k) => [pk(k), k]))
  for (let step = 0; step < 60; step++) {
    const c = pick(cols)
    const live = ctx.book.characters.collection(c.collectionId)
    const roll = rand()
    try {
      if (roll < 0.35) {
        await mint(ctx, { collectionId: c.collectionId, keys: pick(keys), atomic: live.mintPrice + BigInt(Math.floor(rand() * 3)) * 100_000_000n, maxPrice: live.mintPrice })
      } else if (roll < 0.75) {
        const chars = ctx.db.prepare('SELECT * FROM char_characters WHERE collection_id = ?').all(c.collectionId)
        if (chars.length === 0) continue
        const ch = pick(chars)
        const seller = byPk.get(ch.owner_pk)
        const buyer = pick(keys.filter((k) => pk(k) !== ch.owner_pk))
        const price = 1_000_000_000n + BigInt(Math.floor(rand() * 5)) * XMR / 10n
        const listed = await list(ctx, { keys: seller, characterId: ch.character_id, price })
        const p = await ctx.book.characters.submitBuy(buyOp(ctx, { keys: buyer, listingId: listed.listingId, maxPrice: price }))
        // Sometimes underpay (refund), sometimes overpay (change).
        const pay = rand() < 0.2 ? price - 1n : price + BigInt(Math.floor(rand() * 2)) * 600_000_000n
        ctx.wallet.pay(ctx.book.characters.orderStatus(p.orderId).addressIndex, pay)
        ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
        await ctx.book.tick()
        if (ctx.book.characters.listing(listed.listingId).status === 'active') {
          await ctx.book.characters.submitDelist((await import('./characters-helpers.mjs')).delistOp(ctx, { keys: seller, listingId: listed.listingId }))
        }
        ctx.wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
        await ctx.book.tick()
      } else if (roll < 0.9) {
        await claim(ctx, { keys: pick(keys), collectionId: c.collectionId }).catch(() => {})
      } else {
        await claim(ctx, { keys: c.creator, collectionId: c.collectionId, kind: 'creator' }).catch(() => {})
      }
    } catch (err) {
      // Refusals (sold out, frozen...) are fine; money bugs are caught below.
      if (!/sold out|no active listing|already/.test(String(err.message))) throw err
    }
    const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
    assert.deepEqual(v, [], `step ${step}: ${summarize(v)}`)
    await assertLedger(ctx, assert, `step ${step}`)
  }
  assert.ok(ctx.db.prepare('SELECT COUNT(*) AS n FROM char_sales').get().n > 5, 'the walk actually traded')
})
