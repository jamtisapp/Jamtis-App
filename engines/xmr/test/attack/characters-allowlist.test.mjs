// V-CHR28: the team-only allowlist holds the same line on character ops as on
// markets and orders: creating a collection, minting, buying, listing and
// claiming need a listed key and a listed refund or payout address.
// Delisting moves no money and is never refused.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Allowlist } from '../../server/allowlist.js'
import {
  bootChars,
  buyOp,
  claimOp,
  collectionOp,
  delistOp,
  hex,
  keypair,
  list,
  listOp,
  makeCollection,
  mint,
  mintOp,
  testArt,
  PNG_B64,
} from './characters-helpers.mjs'

test('V-CHR28 unlisted keys or addresses cannot create, mint, buy, list or claim; delist always works', async () => {
  const ctx = bootChars()
  const team = keypair()
  const outsider = keypair()
  const col = await makeCollection(ctx, { creator: team })
  const held = await mint(ctx, { collectionId: col.collectionId, keys: team })
  const listed = await list(ctx, { keys: team, characterId: held.characterId, price: 2_000_000_000n })
  ctx.book.safety.allowlist = Allowlist.pinned({ keys: [hex(team.pub)], addresses: ['SIM-team'] })
  const is403 = (e) => e.status === 403
  const art = testArt()
  await assert.rejects(ctx.book.characters.createCollection({ op: hex(collectionOp(ctx, { creator: outsider, refundTo: 'SIM-team' })), art, imageBase64: PNG_B64 }), is403, 'unlisted creator')
  await assert.rejects(ctx.book.characters.createCollection({ op: hex(collectionOp(ctx, { creator: team, refundTo: 'SIM-x' })), art, imageBase64: PNG_B64 }), is403, 'unlisted refund address')
  await assert.rejects(ctx.book.characters.submitMint(mintOp(ctx, { collectionId: col.collectionId, keys: outsider, refundTo: 'SIM-team' })), is403)
  await assert.rejects(ctx.book.characters.submitMint(mintOp(ctx, { collectionId: col.collectionId, keys: team, refundTo: 'SIM-x' })), is403)
  await assert.rejects(ctx.book.characters.submitBuy(buyOp(ctx, { keys: outsider, listingId: listed.listingId, maxPrice: 2_000_000_000n, refundTo: 'SIM-team' })), is403)
  await assert.rejects(ctx.book.characters.submitList(listOp(ctx, { keys: team, characterId: held.characterId, price: 2_000_000_000n, payoutTo: 'SIM-x' })), is403)
  await assert.rejects(ctx.book.characters.submitRewardClaim(claimOp(ctx, { keys: outsider, collectionId: col.collectionId, payoutTo: 'SIM-team' })), is403)
  await assert.rejects(ctx.book.characters.submitCreatorClaim(claimOp(ctx, { keys: team, collectionId: col.collectionId, kind: 'creator', payoutTo: 'SIM-x' })), is403)
  const d = await ctx.book.characters.submitDelist(delistOp(ctx, { keys: team, listingId: listed.listingId }))
  assert.equal(d.status, 'delisted')
})
