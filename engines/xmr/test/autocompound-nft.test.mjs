// Auto-compound on Liquid NFTs (server/autocompound.js, docs/auto-compound.md):
// X% of each NFT's newly accrued collector rewards is added to its backing
// (locked for ever, moves with the NFT), the rest stays claimable.

import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyCharacterReceipt } from '../server/receipts.js'
import { AC_DEFAULT_PCT, nftCycleMaths } from '../server/autocompound.js'
import { mintSplit } from '../server/characters.js'
import { PRICE, claim } from './attack/characters-helpers.mjs'
import { XMR, charRow, clean, cycle, hex, keypair, nftWorld, saleOf, setAc } from './autocompound-helpers.mjs'

const live = (w, id) => {
  const c = w.ctx.book.characters.collection(w.col.collectionId)
  return c.accAtomic - BigInt(charRow(w.ctx, id).reward_debt)
}

test('default 0%: an NFT nobody set behaves exactly as before (all rewards claimable, backing as minted)', async () => {
  const w = await nftWorld()
  assert.equal(AC_DEFAULT_PCT.nft, 0)
  const before = charRow(w.ctx, w.mine.characterId)
  await saleOf(w, 1)
  await cycle(w.ctx)
  const after = charRow(w.ctx, w.mine.characterId)
  assert.equal(after.backing_atomic, before.backing_atomic, 'backing untouched')
  assert.equal(after.reward_debt, before.reward_debt, 'the accrual is still live, nothing settled')
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM ac_events').get().n, 0)
  assert.ok(w.ctx.book.characters.claimable(hex(w.holder.pub), w.col.collectionId) > 0n)
  assert.equal(w.ctx.book.autocompound.viewNft(w.mine.characterId, hex(w.holder.pub)).pct, 0)
  clean(w.ctx)
})

test('50%: half of each new accrual goes to backing, the rest is claimable; liabilities unchanged; receipt signed', async () => {
  const w = await nftWorld()
  const pk = hex(w.holder.pub)
  const set = await setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 50 })
  assert.equal(set.pct, 50)
  assert.equal(set.previousPct, 0)
  assert.equal(verifyCharacterReceipt(set.receipt).ok, true)
  assert.match(set.note, /locked forever/)
  const minted = mintSplit(PRICE, { platformBps: 100n, backingBps: 5000n }).backingAtomic
  assert.equal(BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic), minted)
  // A sale of another NFT: the holder's accrues. The sale's own tick runs
  // the cycle, but only once the sale is final.
  const owedBefore = w.ctx.book.characters.liabilityParts().totalAtomic
  await saleOf(w, 1)
  const ev = w.ctx.db.prepare("SELECT * FROM ac_events WHERE target = ? AND kind = 'nft-compound'").all(w.mine.characterId)
  assert.equal(ev.length, 1, 'compounded once the sale was final')
  const e = ev[0]
  const want = nftCycleMaths(BigInt(e.accrued_a), 50)
  assert.equal(BigInt(e.compounded), want.compounded)
  assert.equal(BigInt(e.claimable_a), want.claimable)
  assert.equal(BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic), minted + want.compounded)
  assert.equal(live(w, w.mine.characterId), 0n)
  assert.equal(w.ctx.book.characters.claimable(pk, w.col.collectionId), want.claimable)
  // Total owed by the venue: the sale added collector + royalty + held seller part; the compound moved nothing out of it.
  const parts = w.ctx.book.characters.liabilityParts()
  assert.ok(parts.totalAtomic > owedBefore)
  const r = JSON.parse(e.receipt)
  assert.equal(verifyCharacterReceipt(r).ok, true)
  assert.equal(r.kind, 'character-autocompound')
  assert.equal(r.backingAfterAtomic, String(minted + want.compounded))
  assert.ok(w.ctx.book.characters.receiptsOf(pk).some((x) => x.kind === 'character-autocompound'), 'in the holder\'s receipts')
  assert.equal(w.ctx.book.autocompound.viewNft(w.mine.characterId, pk).compoundedAtomic, want.compounded)
  // The claimable part claims as ever.
  const paid = await claim(w.ctx, { keys: w.holder, collectionId: w.col.collectionId })
  assert.equal(paid.amountAtomic, want.claimable)
  clean(w.ctx)
})

test('the compound itself moves nothing out of what the venue owes, exactly', async () => {
  const w = await nftWorld({ options: { autocompound: { minNftAtomic: 1n } } })
  await setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 100 })
  // Freeze the cycle out while the sale settles, then run it alone.
  w.ctx.book.autocompound.lastCycleHeight = Number.MAX_SAFE_INTEGER
  await saleOf(w, 1)
  w.ctx.book.autocompound.lastCycleHeight = -1
  const before = w.ctx.book.characters.liabilityParts()
  const d = live(w, w.mine.characterId)
  assert.ok(d > 0n)
  const out = await cycle(w.ctx)
  assert.equal(out.events.length, 1)
  const after = w.ctx.book.characters.liabilityParts()
  assert.equal(after.totalAtomic, before.totalAtomic, 'total owed unchanged')
  assert.equal(after.backingAtomic, before.backingAtomic + d, 'all of it is backing now')
  assert.equal(after.collectorAtomic, before.collectorAtomic - d)
  clean(w.ctx)
})

test('turning the slider off never unlocks what was compounded; turning it on never locks rewards accrued before', async () => {
  const w = await nftWorld()
  await setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 100 })
  await saleOf(w, 1)
  const locked = BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic)
  await setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 0 })
  await saleOf(w, 2)
  for (let i = 0; i < 3; i++) await cycle(w.ctx)
  assert.equal(BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic), locked, 'still locked, never lowered')
  assert.ok(live(w, w.mine.characterId) > 0n, 'new rewards stay claimable at 0%')
  // Accrued at 0%, then switched to 100%: the change settles that accrual claimable first.
  const pending = live(w, w.mine.characterId)
  const res = await setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 100 })
  assert.equal(res.settledUnderPrevious.kind, 'nft-claimable')
  assert.equal(res.settledUnderPrevious.claimable, pending)
  for (let i = 0; i < 3; i++) await cycle(w.ctx)
  assert.equal(BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic), locked, 'nothing accrued under 0% was locked')
  clean(w.ctx)
})

test('sold mid-cycle: compounded backing moves with the NFT, its unsettled rewards stay with the seller, and the buyer starts at 0%', async () => {
  const w = await nftWorld({ options: { autocompound: { minNftAtomic: 1n } } })
  const seller = w.holder
  await setAc(w.ctx, { keys: seller, kind: 'nft', target: w.mine.characterId, pct: 100 })
  await saleOf(w, 1)
  const backing = BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic)
  // Rewards accrue to the holder's NFT, and the NFT itself sells before they are final.
  w.ctx.book.autocompound.lastCycleHeight = Number.MAX_SAFE_INTEGER
  await saleOf(w, 2)
  const pending = live(w, w.mine.characterId)
  assert.ok(pending > 0n)
  const sellerBefore = w.ctx.book.characters.claimable(hex(seller.pub), w.col.collectionId)
  const sold = await saleOf(w, 0)
  w.ctx.book.autocompound.lastCycleHeight = -1
  const buyerPk = hex(sold.buyer.pub)
  const row = charRow(w.ctx, w.mine.characterId)
  assert.equal(row.owner_pk, buyerPk)
  assert.equal(BigInt(row.backing_atomic), backing, 'compounded backing moved with the NFT')
  // claimable() already counted the live accrual; the sale settled it to the seller's balance, none of it locked.
  assert.equal(w.ctx.book.characters.claimable(hex(seller.pub), w.col.collectionId), sellerBefore, 'the seller keeps what accrued while they held it')
  const bal = w.ctx.db.prepare('SELECT earned_atomic, claimed_atomic FROM char_reward_balances WHERE owner_pk = ? AND collection_id = ?').get(hex(seller.pub), w.col.collectionId)
  assert.ok(BigInt(bal.earned_atomic) - BigInt(bal.claimed_atomic) >= pending)
  assert.equal(w.ctx.book.autocompound.pctFor('nft', w.mine.characterId, buyerPk).pct, 0, 'the seller\'s 100% does not bind the buyer')
  await saleOf(w, 1)
  for (let i = 0; i < 3; i++) await cycle(w.ctx)
  assert.equal(BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic), backing, 'nothing of the buyer\'s was locked')
  // Even if it comes back to the first holder, their old setting is void.
  assert.equal(w.ctx.book.autocompound.pctFor('nft', w.mine.characterId, hex(seller.pub)).pct, 0)
  clean(w.ctx)
})

test('frozen collection: nothing is compounded, the accrual is made claimable instead', async () => {
  const w = await nftWorld()
  await setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 100 })
  const backing = BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic)
  w.ctx.book.autocompound.lastCycleHeight = Number.MAX_SAFE_INTEGER
  await saleOf(w, 1)
  w.ctx.book.autocompound.lastCycleHeight = -1
  w.ctx.book.characters.applyOpsAction({ action: 'freeze', assetId: w.col.collectionId, reason: 'test' })
  const out = await cycle(w.ctx)
  assert.equal(out.events.length, 1)
  assert.equal(out.events[0].kind, 'nft-claimable')
  assert.equal(BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic), backing)
  assert.ok(w.ctx.book.characters.claimable(hex(w.holder.pub), w.col.collectionId) > 0n)
  clean(w.ctx)
})

test('the owner only: another key cannot set the slider of an NFT it does not hold', async () => {
  const w = await nftWorld()
  await assert.rejects(setAc(w.ctx, { keys: keypair(), kind: 'nft', target: w.mine.characterId, pct: 100 }), (e) => e.status === 403)
  await assert.rejects(setAc(w.ctx, { keys: w.holder, kind: 'nft', target: '00'.repeat(32), pct: 100 }), (e) => e.status === 404)
  void XMR
})
