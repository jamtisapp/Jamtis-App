// V-CHR17..V-CHR19: freezes (operator and reorg) and the recovery manifest
// with characters and backing.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { actionBytes } from '../../server/opsactions.js'
import { buildManifest, guardianPayouts, matchesPublic, publicManifest, signManifest, verifyManifest } from '../../server/guardians.js'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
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
  resell,
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
} from './characters-helpers.mjs'

const pk = (k) => Buffer.from(k.pub).toString('hex')

function opsAction(book, action, assetId, reason) {
  const expiresMs = Date.now() + 60_000
  const signatureHex = crypto.sign(null, actionBytes({ action, assetId, reason, expiresMs }), book.receipts.key.privateKey).toString('hex')
  return book.applyOpsAction(book.opsActions.consume({ action, assetId, reason, expiresMs, signatureHex }))
}

test('V-CHR17 operator freeze: mint, list and buy refuse, a waiting deposit is refunded, claims and delists still work, backing stays', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { supply: 6n, royaltyBps: 100n, collectorBps: 300n })
  const a = await mint(ctx, { collectionId: col.collectionId })
  const b = await mint(ctx, { collectionId: col.collectionId })
  await mint(ctx, { collectionId: col.collectionId })
  await resell(ctx, { seller: a.keys, characterId: a.characterId, price: XMR / 2n })
  const listed = await list(ctx, { keys: b.keys, characterId: b.characterId, price: XMR / 2n })
  const pendingMint = await ctx.book.characters.submitMint(mintOp(ctx, { collectionId: col.collectionId, keys: keypair() }))
  const backing = ctx.book.characters.liabilityParts().backingAtomic

  const r = opsAction(ctx.book, 'freeze', col.collectionId, 'pausing this collection for review')
  assert.equal(r.frozen, true)
  await assert.rejects(ctx.book.characters.submitMint(mintOp(ctx, { collectionId: col.collectionId, keys: keypair() })), /frozen/)
  await assert.rejects(list(ctx, { keys: a.keys, characterId: a.characterId, price: XMR }), /./)
  await assert.rejects(ctx.book.characters.submitBuy(buyOp(ctx, { keys: keypair(), listingId: listed.listingId, maxPrice: XMR / 2n })), /frozen/)
  // A deposit placed before the freeze is refunded in full (less the network fee).
  ctx.wallet.pay(ctx.book.characters.orderStatus(pendingMint.orderId).addressIndex, col.mintPriceAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  const o = ctx.book.characters.orderStatus(pendingMint.orderId)
  assert.equal(o.status, 'refunded')
  assert.match(o.reason, /frozen/)
  // Claims and delists still work.
  const cb = await claim(ctx, { keys: b.keys, collectionId: col.collectionId })
  assert.equal(cb.status, 'paid')
  const d = await ctx.book.characters.submitDelist((await import('./characters-helpers.mjs')).delistOp(ctx, { keys: b.keys, listingId: listed.listingId }))
  assert.equal(d.status, 'delisted')
  assert.equal(ctx.book.characters.liabilityParts().backingAtomic, backing, 'backing stays locked through the freeze')
  const u = opsAction(ctx.book, 'unfreeze', col.collectionId, 'review done, reopening')
  assert.equal(u.frozen, false)
  await mint(ctx, { collectionId: col.collectionId })
  await assertLedger(ctx, assert)
})

test('V-CHR18 reorg freeze: a deposit waits (never refunded on a doubted chain), claims wait, a voided deposit keeps it frozen', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { supply: 6n })
  await mint(ctx, { collectionId: col.collectionId })
  // A mint whose deposit the "reorg" will remove.
  const victim = await mint(ctx, { collectionId: col.collectionId, finalise: false })
  assert.equal(victim.order.status, 'filled')
  const waiting = await ctx.book.characters.submitMint(mintOp(ctx, { collectionId: col.collectionId, keys: keypair() }))
  // Simulate the chain losing the victim's deposit.
  ctx.wallet.incoming.set(victim.order.addressIndex, [])
  const frozen = await ctx.book.characters.onReorg({ since: victim.order.fillHeight - 1, depth: 3, walletCurrent: true })
  assert.deepEqual(frozen.map((f) => f.voided), [1])
  const c = ctx.book.characters.collection(col.collectionId)
  assert.equal(c.frozen, true)
  assert.match(c.frozenReason, /^a chain reorganisation/)
  ctx.wallet.pay(ctx.book.characters.orderStatus(waiting.orderId).addressIndex, col.mintPriceAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  assert.equal(ctx.book.characters.orderStatus(waiting.orderId).status, 'awaiting_payment', 'the deposit waits for a human')
  await assert.rejects(claim(ctx, { keys: col.creator, collectionId: col.collectionId, kind: 'creator' }), /reorganisation/)
  // The victim's character cannot be listed either (collection frozen).
  await assert.rejects(list(ctx, { keys: victim.keys, characterId: victim.characterId, price: XMR }), /frozen/)
})

test('V-CHR18b a reorg that removed nothing thaws the collection again', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx)
  const m = await mint(ctx, { collectionId: col.collectionId })
  const frozen = await ctx.book.characters.onReorg({ since: m.order.fillHeight - 1, depth: 2, walletCurrent: true })
  assert.deepEqual(frozen, [])
  assert.equal(ctx.book.characters.collection(col.collectionId).frozen, false)
})

test('V-CHR19 recovery manifest: every holder is paid its character\'s backing, balances on top, signed, public copy matches', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { supply: 6n, royaltyBps: 100n, collectorBps: 300n, backingBps: 7000n })
  const col2 = await makeCollection(ctx, { supply: 3n, backingBps: 1000n, mintPrice: 2_000_000_000n })
  const hs = []
  for (let i = 0; i < 4; i++) hs.push(await mint(ctx, { collectionId: col.collectionId }))
  hs.push(await mint(ctx, { collectionId: col2.collectionId, atomic: 2_000_000_000n }))
  const sold = await resell(ctx, { seller: hs[0].keys, characterId: hs[0].characterId, price: XMR })
  // A held sale: seller proceeds not yet released.
  const listed = await list(ctx, { keys: hs[1].keys, characterId: hs[1].characterId, price: XMR })
  const placed = await ctx.book.characters.submitBuy(buyOp(ctx, { keys: keypair(), listingId: listed.listingId, maxPrice: XMR, refundTo: 'SIM-held-buyer' }))
  ctx.wallet.pay(ctx.book.characters.orderStatus(placed.orderId).addressIndex, XMR)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM char_sales WHERE payout_status = 'held'").get().n, 1)

  const notes = ctx.book.receipts.outstandingNotes()
  const addresses = new Map()
  for (const n of notes) if (n.rho.startsWith('char:')) addresses.set(`${n.ownerPk}:${n.rho}`, ctx.book.characters.addressFor(n.rho.slice(5)))
  const balances = ctx.book.characters.manifestBalances()
  const built = buildManifest({ network: 'stagenet', operatorPk: ctx.book.receipts.operatorPk, markets: [], notes, addresses, characterBalances: balances, height: 7 })
  const signed = signManifest(built, ctx.book.receipts.key)
  const check = verifyManifest(signed)
  assert.deepEqual(check.problems, [])
  assert.equal(check.ok, true)
  // Every character is a holder row paid exactly its backing, to its holder now.
  const rows = built.characters.collections.flatMap((c) => c.holders)
  assert.equal(rows.length, 5)
  for (const r of rows) {
    const ch = ctx.book.characters.character(r.rho.slice(5))
    assert.equal(r.ownerPk, ch.ownerPk)
    assert.equal(BigInt(r.shareAtomic), ch.backingAtomic)
    assert.ok(r.payoutAddress, 'every holder has an address')
  }
  assert.equal(rows.find((r) => r.rho === `char:${hs[0].characterId}`).ownerPk, pk(sold.buyer), 'the sold character pays its new holder')
  // Owed in the manifest = everything the character venue owes (+ queued payouts, none here).
  const parts = ctx.book.characters.liabilityParts()
  assert.equal(BigInt(built.totals.owedAtomic), parts.totalAtomic)
  assert.ok(balances.some((b) => b.kind === 'seller'), 'held sale proceeds have a row')
  assert.ok(balances.some((b) => b.kind === 'creator'))
  assert.ok(balances.some((b) => b.kind === 'collector'))
  // The guardians' payout list covers it all.
  const pays = guardianPayouts(signed)
  assert.equal(pays.reduce((t, p) => t + BigInt(p.atomic), 0n), parts.totalAtomic)
  // Public copy hashes addresses and still matches.
  const pub = signManifest(publicManifest(built), ctx.book.receipts.key)
  assert.equal(verifyManifest(pub).ok, true)
  assert.equal(matchesPublic(signed, pub), true)
  // Tampering: pay a holder more than its backing, or move a row's address.
  const t1 = structuredClone(signed)
  t1.characters.collections[0].holders[0].shareAtomic = String(BigInt(t1.characters.collections[0].holders[0].shareAtomic) + 1n)
  assert.equal(verifyManifest(t1).ok, false)
  const t2 = structuredClone(signed)
  t2.characters.collections[0].holders[0].payoutAddress = 'SIM-thief'
  assert.equal(verifyManifest(t2).ok, false)
  const t3 = structuredClone(signed)
  delete t3.characters
  assert.equal(verifyManifest(t3).ok, false, 'dropping the character section breaks the signature and the totals')
  const v = checkInvariants(ctx.db, { book: ctx.book })
  assert.deepEqual(v, [], summarize(v))
  ctx.wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  await ctx.book.tick()
  await assertLedger(ctx, assert)
})
