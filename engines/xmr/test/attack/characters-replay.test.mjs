// V-CHR20..V-CHR22: replay and forgery of signed character ops and receipts.

import test from 'node:test'
import assert from 'node:assert/strict'
import { HEADER_LEN, OPCODE, hex, setNetworkByte } from '../../shared/ops-codec.js'
import { NETWORK_BYTE } from '../../server/config.js'
import { verifyCharacterReceipt, verifyReceipt } from '../../server/receipts.js'
import {
  bootChars,
  buyOp,
  claimOp,
  collectionOp,
  delistOp,
  keypair,
  listOp,
  makeCollection,
  mint,
  mintOp,
  resell,
  testArt,
  PNG_B64,
} from './characters-helpers.mjs'

test('V-CHR20 every character op is single-use: create, mint, list, delist, buy and claims replay to a refusal', async () => {
  const ctx = bootChars()
  const creator = keypair()
  const op = collectionOp(ctx, { creator })
  const art = testArt()
  const col = await ctx.book.characters.createCollection({ op: hex(op), art, imageBase64: PNG_B64 })
  ctx.book.characters.applyOpsAction({ action: 'char-art-approve', assetId: col.collectionId, reason: 'test art' })
  ctx.wallet.pay(col.feeAddrIndex, col.feeAtomic)
  ctx.wallet.mine(10)
  await ctx.book.tick()
  await assert.rejects(ctx.book.characters.createCollection({ op: hex(op), art, imageBase64: PNG_B64 }), /already used/)

  const buyer = keypair()
  const m = mintOp(ctx, { collectionId: col.collectionId, keys: buyer })
  await ctx.book.characters.submitMint(m)
  await assert.rejects(ctx.book.characters.submitMint(m), /already exists for that nonce/)

  const h = await mint(ctx, { collectionId: col.collectionId })
  const l = listOp(ctx, { keys: h.keys, characterId: h.characterId, price: 2_000_000_000n })
  const listed = await ctx.book.characters.submitList(l)
  await assert.rejects(ctx.book.characters.submitList(l), /already/)
  const d = delistOp(ctx, { keys: h.keys, listingId: listed.listingId })
  await ctx.book.characters.submitDelist(d)
  await assert.rejects(ctx.book.characters.submitDelist(d), /already delisted/)
  // Relist and a replayed delist cannot take the new listing down.
  const relisted = await ctx.book.characters.submitList(listOp(ctx, { keys: h.keys, characterId: h.characterId, price: 2_000_000_000n }))
  await assert.rejects(ctx.book.characters.submitDelist(d), /already delisted/)
  assert.equal(ctx.book.characters.listing(relisted.listingId).status, 'active')

  const b = buyOp(ctx, { keys: keypair(), listingId: relisted.listingId, maxPrice: 2_000_000_000n })
  await ctx.book.characters.submitBuy(b)
  await assert.rejects(ctx.book.characters.submitBuy(b), /already exists for that nonce/)
})

test('V-CHR21 forged, cross-network, expired and confused ops are refused', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx)
  const h = await mint(ctx, { collectionId: col.collectionId })
  // Flip a body byte: the signature no longer matches.
  const l = listOp(ctx, { keys: h.keys, characterId: h.characterId, price: 2_000_000_000n })
  l[HEADER_LEN + 100] ^= 1
  await assert.rejects(ctx.book.characters.submitList(l), /signature/)
  // Someone else's key signing a listing of h's character.
  const thief = keypair()
  await assert.rejects(ctx.book.characters.submitList(listOp(ctx, { keys: thief, characterId: h.characterId, price: 2_000_000_000n })), /only the key that holds/)
  // A creator claim by a key that is not the creator.
  await assert.rejects(ctx.book.characters.submitCreatorClaim(claimOp(ctx, { keys: thief, collectionId: col.collectionId, kind: 'creator' })), /creator key/)
  // Opcode confusion: a collector claim sent to the creator route and back.
  await assert.rejects(ctx.book.characters.submitCreatorClaim(claimOp(ctx, { keys: col.creator, collectionId: col.collectionId })), /not a creator claim/)
  await assert.rejects(ctx.book.characters.submitRewardClaim(claimOp(ctx, { keys: col.creator, collectionId: col.collectionId, kind: 'creator' })), /not a collector rewards claim/)
  // Re-labelling the opcode byte breaks the signature.
  const c = claimOp(ctx, { keys: col.creator, collectionId: col.collectionId, kind: 'creator' })
  c[6] = OPCODE.CHAR_REWARD_CLAIM
  await assert.rejects(ctx.book.characters.submitRewardClaim(c), /signature/)
  // Expired, and too far in the future.
  await assert.rejects(ctx.book.characters.submitList(listOp(ctx, { keys: h.keys, characterId: h.characterId, price: 2_000_000_000n, expiry: BigInt(ctx.wallet.blockHeight - 1) })), /expired/)
  await assert.rejects(ctx.book.characters.submitList(listOp(ctx, { keys: h.keys, characterId: h.characterId, price: 2_000_000_000n, expiry: BigInt(ctx.wallet.blockHeight + 10_000) })), /at most/)
  // Another network's op.
  setNetworkByte(NETWORK_BYTE === 1 ? 2 : 1)
  let foreign
  try {
    foreign = listOp(ctx, { keys: h.keys, characterId: h.characterId, price: 2_000_000_000n })
  } finally {
    setNetworkByte(NETWORK_BYTE)
  }
  await assert.rejects(ctx.book.characters.submitList(foreign), /network/)
  // The art a creator signed cannot be swapped for other art.
  const creator = keypair()
  const op = collectionOp(ctx, { creator })
  const { pngWithMetadata } = await import('../media-fixtures.mjs')
  const otherImage = pngWithMetadata().toString('base64') // a valid image other than the one signed
  assert.notEqual(otherImage, PNG_B64)
  await assert.rejects(ctx.book.characters.createCollection({ op: hex(op), art: testArt(), imageBase64: otherImage }), /does not match the artHash/)
})

test('codec: every character op decodes to exactly the fields it was encoded with, and truncation is refused', async () => {
  const { decodeOp } = await import('../../shared/ops-codec.js')
  const ctx = bootChars()
  const k = keypair()
  const id = 'ab'.repeat(32)
  const cases = [
    [collectionOp(ctx, { creator: k, name: 'Röd set', royaltyBps: 123n, collectorBps: 45n, backingBps: 6789n, supply: 77n }), (f) => f.name === 'Röd set' && f.royaltyBps === 123n && f.collectorBps === 45n && f.backingBps === 6789n && f.supply === 77n && f.refundTo === 'SIM-col-refund'],
    [mintOp(ctx, { collectionId: id, keys: k, maxPrice: 42n }), (f) => hex(f.collectionId) === id && f.maxPrice === 42n],
    [buyOp(ctx, { listingId: id, keys: k, maxPrice: 43n }), (f) => hex(f.listingId) === id && f.maxPrice === 43n],
    [listOp(ctx, { keys: k, characterId: id, price: 44n, expiresHeight: 9n }), (f) => hex(f.characterId) === id && f.price === 44n && f.expiresHeight === 9n],
    [delistOp(ctx, { keys: k, listingId: id }), (f) => hex(f.listingId) === id],
    [claimOp(ctx, { keys: k, collectionId: id }), (f) => hex(f.collectionId) === id],
    [claimOp(ctx, { keys: k, collectionId: id, kind: 'creator' }), (f) => hex(f.collectionId) === id],
  ]
  for (const [op, ok] of cases) {
    const d = decodeOp(op, NETWORK_BYTE)
    assert.ok(ok(d.fields), `opcode ${d.opcode}`)
    assert.equal(hex(d.signerPk), hex(k.pub))
    for (const cut of [1, 9, 40]) {
      const short = new Uint8Array([...op.subarray(0, op.length - 64 - cut), ...op.subarray(op.length - 64)])
      assert.throws(() => decodeOp(short, NETWORK_BYTE), undefined, `opcode ${d.opcode} cut ${cut}`)
    }
  }
})

test('V-CHR22 receipts: a changed, stripped or added field fails; a character receipt is never a token receipt', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { supply: 5n })
  const a = await mint(ctx, { collectionId: col.collectionId })
  await mint(ctx, { collectionId: col.collectionId })
  await resell(ctx, { seller: a.keys, characterId: a.characterId, price: 3_000_000_000n })
  const receipts = ctx.book.characters.receiptsOf(Buffer.from(a.keys.pub).toString('hex'))
  const kinds = receipts.map((r) => r.kind).sort()
  assert.deepEqual(kinds, ['character-list', 'character-mint', 'character-sale'])
  for (const r of receipts) {
    assert.equal(verifyCharacterReceipt(r).ok, true)
    const changed = { ...r, priceAtomic: '1' }
    assert.equal(verifyCharacterReceipt(changed).ok, false, `${r.kind}: changed price`)
    const { termsHash, ...stripped } = r
    if (termsHash !== undefined) assert.equal(verifyCharacterReceipt(stripped).ok, false, `${r.kind}: stripped terms`)
    assert.equal(verifyCharacterReceipt({ ...r, backingAtomic: '999999' }).ok, false, `${r.kind}: added or changed backing`)
    assert.equal(verifyCharacterReceipt({ ...r, signature: '00'.repeat(64) }).ok, false)
    assert.equal(verifyReceipt(r).ok, false, 'not a token receipt')
  }
  const sale = receipts.find((r) => r.kind === 'character-sale')
  assert.equal(BigInt(sale.platformAtomic) + BigInt(sale.royaltyAtomic) + BigInt(sale.collectorAtomic) - BigInt(sale.collectorDustAtomic) + BigInt(sale.sellerAtomic), BigInt(sale.priceAtomic), 'the receipt states the whole split')
})
