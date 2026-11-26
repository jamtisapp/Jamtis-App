// V-CHR1..V-CHR4: royalty bypass attempts. The only way a character changes
// hands is a sale through the book, and every sale pays the locked royalty and
// collector rewards on the listed price.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { OPCODE, HEADER_LEN, decodeOp } from '../../shared/ops-codec.js'
import { NETWORK_BYTE } from '../../server/config.js'
import { saleSplit } from '../../server/characters.js'
import { opDigest } from '../../server/ops.js'
import {
  PRICE,
  assertLedger,
  bootChars,
  buy,
  buyOp,
  delistOp,
  hex,
  keypair,
  list,
  listOp,
  makeCollection,
  mint,
  signOp,
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
} from './characters-helpers.mjs'

const pk = (k) => Buffer.from(k.pub).toString('hex')

test('V-CHR1 only a sale or a royalty-charging wallet transfer moves an owner', () => {
  const names = Object.keys(OPCODE).filter((k) => k.startsWith('CHAR_'))
  assert.deepEqual(names.sort(), ['CHAR_BUY', 'CHAR_COLLECTION', 'CHAR_CREATOR_CLAIM', 'CHAR_DELIST', 'CHAR_LIST', 'CHAR_MINT', 'CHAR_REWARD_CLAIM'])
  assert.ok(!names.some((n) => /TRANSFER|GIFT|SEND/.test(n)), 'no character-specific transfer, gift or send op exists')
  // The one generic transfer (TRANSFER, docs/balances.md section 5) is
  // behind XMRPAD_BALANCES and charges the royalty on the last sale price
  // unless both keys are under one protected account (V-BAL9).
  // Static: exactly two statements change a character's owner: the sale
  // path, which always charges the locked fees, and transferBetweenKeys,
  // which takes the royalty its caller computed.
  const src = readFileSync(new URL('../../server/characters.js', import.meta.url), 'utf8')
  const writes = [...src.matchAll(/UPDATE char_characters SET owner_pk/g)].map((m) => m.index)
  assert.equal(writes.length, 2, 'exactly two owner-changing statements')
  const start = src.indexOf('  #applySale(c, l, ch, order, received, txid, height) {')
  const end = src.indexOf('\n  async #depositFinal(', start)
  assert.ok(start > 0 && writes[0] > start && writes[0] < end, 'one sits in #applySale')
  assert.ok(src.slice(start, writes[0]).includes('saleSplit('), 'and the locked fee split is computed before it')
  const tStart = src.indexOf('  transferBetweenKeys({ characterId, fromPk, toPk, royaltyAtomic }) {')
  const tEnd = src.indexOf('\n  /** Payout address', tStart)
  assert.ok(tStart > 0 && writes[1] > tStart && writes[1] < tEnd, 'the other sits in transferBetweenKeys')
  assert.ok(src.slice(tStart, writes[1]).includes('creator_earned'), 'and the royalty is credited before it')
  const bal = readFileSync(new URL('../../server/balances.js', import.meta.url), 'utf8')
  assert.ok(bal.includes('nftTransferQuote(characterId)') && bal.includes('transferBetweenKeys({'), 'the transfer computes the royalty quote and calls the one owner-changing method')
  assert.ok(!/char_characters[^;]*SET\s+owner_pk/i.test(bal), 'balances.js never changes a character owner itself')
  // Nothing else in the server writes char_characters.owner_pk.
  for (const f of ['book.js', 'index.js', 'pairs.js', 'receipts.js', 'guardians.js', 'balances.js']) {
    const s = readFileSync(new URL(`../../server/${f}`, import.meta.url), 'utf8')
    assert.ok(!/char_characters[^;]*SET\s+owner_pk/i.test(s), `${f} never changes a character owner`)
  }
})

test('V-CHR2 a zero or sub-floor price cannot be listed, so no sale dodges the royalty', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { royaltyBps: 300n, collectorBps: 100n })
  const h = await mint(ctx, { collectionId: col.collectionId })
  // The encoder refuses 0; a hand-built op with price 0 is refused by decode.
  assert.throws(() => listOp(ctx, { keys: h.keys, characterId: h.characterId, price: 0n }), /price/)
  const op = listOp(ctx, { keys: h.keys, characterId: h.characterId, price: 5n })
  op.set(new Uint8Array(8), HEADER_LEN + 96)
  assert.throws(() => decodeOp(op, NETWORK_BYTE), /must carry a price/)
  // A price below the floor is refused, signed or not.
  await assert.rejects(list(ctx, { keys: h.keys, characterId: h.characterId, price: 1n }), /at least/)
  await assert.rejects(list(ctx, { keys: h.keys, characterId: h.characterId, price: ctx.book.characters.limits().minPriceAtomic - 1n }), /at least/)
  // At the floor itself every nonzero part is paid.
  const floor = ctx.book.characters.limits().minPriceAtomic
  const s = saleSplit(floor, { platformBps: 100n, royaltyBps: 1n, collectorBps: 1n })
  assert.ok(s.royaltyAtomic > 0n && s.collectorAtomic > 0n && s.platformAtomic > 0n, 'the floor pays even a 1 bps royalty')
})

test('V-CHR3 list, delist, side deal: a payment for the old listing is refunded in full and nothing moves', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx)
  const seller = await mint(ctx, { collectionId: col.collectionId })
  const friend = keypair()
  const listed = await list(ctx, { keys: seller.keys, characterId: seller.characterId, price: 2_000_000_000n })
  const placed = await ctx.book.characters.submitBuy(buyOp(ctx, { keys: friend, listingId: listed.listingId, maxPrice: 2_000_000_000n }))
  // Delist before the friend's payment confirms; the side deal happens off-book.
  await ctx.book.characters.submitDelist(delistOp(ctx, { keys: seller.keys, listingId: listed.listingId }))
  ctx.wallet.pay(ctx.book.characters.orderStatus(placed.orderId).addressIndex, 2_000_000_000n)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  const o = ctx.book.characters.orderStatus(placed.orderId)
  assert.equal(o.status, 'refunded', o.reason)
  assert.match(o.reason, /delisted, sold or lapsed/)
  const fee = ctx.book.exitFeeQuote().atomic
  const intent = ctx.book.outbox.intent('character', `refund:${placed.orderId}`)
  assert.equal(intent.amountAtomic, 2_000_000_000n - fee, 'refunded in full less only the network fee')
  assert.equal(ctx.book.characters.character(seller.characterId).ownerPk, pk(seller.keys), 'the character never left the seller')
  // And there is no op the seller could use to hand it over for the side payment.
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM char_sales').get().n, 0)
  await assertLedger(ctx, assert)
})

test('V-CHR4 a below-market listing for a friend is public: whoever pays first buys it, and the royalty is paid either way', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { royaltyBps: 400n, collectorBps: 0n })
  const seller = await mint(ctx, { collectionId: col.collectionId })
  await mint(ctx, { collectionId: col.collectionId })
  const floor = ctx.book.characters.limits().minPriceAtomic
  const listed = await list(ctx, { keys: seller.keys, characterId: seller.characterId, price: floor })
  const friend = keypair()
  const sniper = keypair()
  const pf = await ctx.book.characters.submitBuy(buyOp(ctx, { keys: friend, listingId: listed.listingId, maxPrice: floor }))
  const ps = await ctx.book.characters.submitBuy(buyOp(ctx, { keys: sniper, listingId: listed.listingId, maxPrice: floor }))
  // The sniper's payment lands a block earlier.
  ctx.wallet.pay(ctx.book.characters.orderStatus(ps.orderId).addressIndex, floor)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  ctx.wallet.pay(ctx.book.characters.orderStatus(pf.orderId).addressIndex, floor)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  assert.equal(ctx.book.characters.orderStatus(ps.orderId).status, 'filled')
  assert.equal(ctx.book.characters.orderStatus(pf.orderId).status, 'refunded')
  assert.equal(ctx.book.characters.character(seller.characterId).ownerPk, pk(sniper))
  const sale = ctx.db.prepare('SELECT * FROM char_sales').get()
  assert.equal(BigInt(sale.royalty_atomic), (floor * 400n) / 10_000n, 'the royalty was paid on the listed price')
  ctx.wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  await ctx.book.tick()
  await assertLedger(ctx, assert)
})

test('V-CHR4b a listing whose price changed (delist + relist) refunds a deposit for the old one', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx)
  const seller = await mint(ctx, { collectionId: col.collectionId })
  const old = await list(ctx, { keys: seller.keys, characterId: seller.characterId, price: 2_000_000_000n })
  const buyer = keypair()
  const placed = await ctx.book.characters.submitBuy(buyOp(ctx, { keys: buyer, listingId: old.listingId, maxPrice: 2_000_000_000n }))
  await ctx.book.characters.submitDelist(delistOp(ctx, { keys: seller.keys, listingId: old.listingId }))
  const relisted = await list(ctx, { keys: seller.keys, characterId: seller.characterId, price: 2_500_000_000n })
  assert.notEqual(relisted.listingId, old.listingId, 'a new price is a new listing')
  // Overpaying the old listing still does not buy the new one.
  ctx.wallet.pay(ctx.book.characters.orderStatus(placed.orderId).addressIndex, 2_500_000_000n)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  assert.equal(ctx.book.characters.orderStatus(placed.orderId).status, 'refunded')
  assert.equal(ctx.book.characters.listing(relisted.listingId).status, 'active')
  // A buy whose limit is under the price is refused before money moves.
  await assert.rejects(ctx.book.characters.submitBuy(buyOp(ctx, { keys: buyer, listingId: relisted.listingId, maxPrice: 2_000_000_000n })), /limit/)
  // The listing id is the signed digest: a replay of the list op is refused.
  const op = listOp(ctx, { keys: seller.keys, characterId: seller.characterId, price: 3_000_000_000n })
  await ctx.book.characters.submitDelist(delistOp(ctx, { keys: seller.keys, listingId: relisted.listingId }))
  const first = await ctx.book.characters.submitList(op)
  assert.equal(first.listingId, hex(opDigest(op, op.length - HEADER_LEN - 64)))
  await ctx.book.characters.submitDelist(delistOp(ctx, { keys: seller.keys, listingId: first.listingId }))
  await assert.rejects(ctx.book.characters.submitList(op), /already used|already listed/)
  void signOp
  void buy
  void PRICE
})
