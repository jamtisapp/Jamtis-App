// V-CHR10..V-CHR12: backing is locked forever and moves with the character;
// rounding dust is conserved and goes to the platform.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { encodeClaimBody, encodeCreatorClaimBody, encodeExitBody, encodeLpRemoveBody, encodePairLpRemoveBody } from '../../shared/ops-codec.js'
import { spendMarkerFor } from '../../server/ops.js'
import { prng } from './helpers.mjs'
import {
  assertLedger,
  bootChars,
  claim,
  keypair,
  makeCollection,
  mint,
  resell,
  signOp,
  unhex,
} from './characters-helpers.mjs'
import { ANY_FLOOR } from '../limits.mjs'

const pk = (k) => Buffer.from(k.pub).toString('hex')

test('V-CHR10 no op withdraws backing: every money-out op naming a collection or character is refused', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { backingBps: 5000n })
  const h = await mint(ctx, { collectionId: col.collectionId })
  const backing = ctx.book.characters.liabilityParts().backingAtomic
  assert.ok(backing > 0n)
  const nah = BigInt(ctx.wallet.blockHeight + 100)
  const id = unhex(col.collectionId)
  const cid = unhex(h.characterId)
  const attempts = {
    'exit (sell) naming the collection': () =>
      ctx.book.submitExit(signOp(encodeExitBody({ assetId: id, value: backing, ownerPk: h.keys.pub, rho: cid, unitsToSell: backing, minProceeds: ANY_FLOOR, spendMarker: spendMarkerFor(cid, h.keys.pub), notAfterHeight: nah, payoutTo: 'SIM-thief' }), h.keys.priv)),
    'holder-rewards claim naming the collection': () =>
      ctx.book.submitClaim(signOp(encodeClaimBody({ assetId: id, ownerPk: h.keys.pub, nonce: crypto.randomBytes(32), minProceeds: 0n, notAfterHeight: nah, payoutTo: 'SIM-thief' }), h.keys.priv)),
    'market creator claim naming the collection': () =>
      ctx.book.submitCreatorClaim(signOp(encodeCreatorClaimBody({ assetId: id, ownerPk: col.creator.pub, nonce: crypto.randomBytes(32), minProceeds: 0n, notAfterHeight: nah, payoutTo: 'SIM-thief' }), col.creator.priv)),
    'liquidity withdrawal naming the character': () =>
      ctx.book.submitLpRemove(signOp(encodeLpRemoveBody({ minUnits: ANY_FLOOR, minAtomic: ANY_FLOOR, assetId: id, ownerPk: h.keys.pub, lpRho: cid, shares: 1n, newRho: crypto.randomBytes(32), notAfterHeight: nah, payoutTo: 'SIM-thief' }), h.keys.priv)),
    'pair withdrawal naming the character': () =>
      ctx.book.pairs.submitLpRemove(signOp(encodePairLpRemoveBody({ minUnitsB: ANY_FLOOR, minUnitsA: ANY_FLOOR, ownerPk: h.keys.pub, pairId: id, lpRho: cid, shares: 1n, newRhoA: crypto.randomBytes(32), newRhoB: crypto.randomBytes(32), notAfterHeight: nah }), h.keys.priv)),
    'collector rewards claim by the holder (nothing accrued)': () => claim(ctx, { keys: h.keys, collectionId: col.collectionId }),
    'creator claim by the holder': () => claim(ctx, { keys: h.keys, collectionId: col.collectionId, kind: 'creator' }),
  }
  for (const [name, run] of Object.entries(attempts)) {
    await assert.rejects(run(), undefined, name)
    assert.equal(ctx.book.characters.liabilityParts().backingAtomic, backing, `${name}: backing unchanged`)
  }
  // The creator can claim its mint share, never the backing.
  const before = ctx.book.characters.liabilityParts()
  const c = await claim(ctx, { keys: col.creator, collectionId: col.collectionId, kind: 'creator' })
  assert.equal(c.amountAtomic, before.creatorAtomic)
  assert.equal(ctx.book.characters.liabilityParts().backingAtomic, backing)
  await assertLedger(ctx, assert)
})

test('V-CHR10b static: nothing in the server ever lowers or rewrites backing_atomic', () => {
  const dir = new URL('../../server/', import.meta.url)
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const src = readFileSync(new URL(f, dir), 'utf8')
    assert.ok(!/DELETE\s+FROM\s+char_characters/i.test(src), `${f} deletes characters`)
    const writes = src.match(/UPDATE\s+char_characters\s+SET[^;`]*?backing_atomic[^`]*?\)\s*\.run\([^\n]*/gi) ?? []
    if (f === 'autocompound.js') {
      // The one exception (docs/auto-compound.md): the holder's slider adds that
      // character's own non-negative compounded rewards on top, nothing else.
      // The amounts are proven non-negative and exact by V-AC6 and invariants I16/I18.
      assert.equal(writes.length, 1, 'autocompound.js has exactly one backing write')
      assert.match(writes[0], /\.run\(String\(ch\.backingAtomic \+ compounded\),/, 'and it only ever adds to the current backing')
      continue
    }
    assert.ok(!/UPDATE\s+char_characters\s+SET[^;`]*backing_atomic/i.test(src), `${f} updates backing_atomic`)
  }
})

test('V-CHR11 backing moves with the character on every sale, and the new holder holds the liability leaf', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { backingBps: 6000n })
  const a = await mint(ctx, { collectionId: col.collectionId })
  await mint(ctx, { collectionId: col.collectionId })
  const backing = ctx.book.characters.character(a.characterId).backingAtomic
  let holder = a.keys
  for (let i = 0; i < 3; i++) {
    const r = await resell(ctx, { seller: holder, characterId: a.characterId, price: 2_000_000_000n * BigInt(i + 1) })
    holder = r.buyer
    const ch = ctx.book.characters.character(a.characterId)
    assert.equal(ch.ownerPk, pk(holder))
    assert.equal(ch.backingAtomic, backing)
    const leaf = ctx.book.receipts.outstandingNotes().find((n) => n.rho === `char:${a.characterId}`)
    assert.equal(leaf.ownerPk, pk(holder))
    assert.equal(leaf.units, String(backing))
    assert.equal(leaf.assetId, col.collectionId)
  }
  const proof = ctx.book.characters.proof(a.characterId)
  assert.equal(proof.note.ownerPk, pk(holder))
  assert.equal(proof.note.units, String(backing))
  await assertLedger(ctx, assert)
})

test('V-CHR12 property: rounding dust over many random sales is conserved exactly and lands with the platform', async () => {
  const rand = prng(1717)
  const ctx = bootChars()
  // Odd bps and prices so floors bite on every split.
  const col = await makeCollection(ctx, { supply: 9n, royaltyBps: 233n, collectorBps: 167n, backingBps: 3333n, mintPrice: 1_000_000_007n })
  const holders = []
  for (let i = 0; i < 7; i++) holders.push(await mint(ctx, { collectionId: col.collectionId, atomic: 1_000_000_007n }))
  const owner = new Map(holders.map((h) => [h.characterId, h.keys]))
  for (let i = 0; i < 25; i++) {
    const h = holders[Math.floor(rand() * holders.length)]
    const price = 1_000_000_000n + BigInt(Math.floor(rand() * 9_999_999_999))
    const r = await resell(ctx, { seller: owner.get(h.characterId), characterId: h.characterId, price })
    assert.equal(r.order.status, 'filled', r.order.reason)
    owner.set(h.characterId, r.buyer)
    const v = checkInvariants(ctx.db, { book: ctx.book })
    assert.deepEqual(v, [], `after sale ${i}: ${summarize(v)}`)
  }
  const c = ctx.db.prepare('SELECT * FROM char_collections').get()
  const sales = ctx.db.prepare('SELECT * FROM char_sales').all()
  const dust = sales.reduce((t, s) => t + BigInt(s.collector_dust), 0n)
  assert.equal(BigInt(c.dust_atomic), dust, 'all dust recorded')
  assert.ok(dust > 0n, 'dust actually occurred')
  for (const s of sales) assert.ok(BigInt(s.collector_dust) < 6n, 'dust per sale is under the number of eligible characters')
  await assertLedger(ctx, assert)
  void keypair
})
