// V-AC: abuse-case tests of the auto-compound slider (server/autocompound.js,
// docs/auto-compound.md). Each test attempts the abuse against an in-memory
// book on the simulated wallet and asserts the defence holds.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { AUTOCOMPOUND_TARGET, OPCODE, decodeOp, encodeAutocompoundSetBody } from '../../shared/ops-codec.js'
import { AC_MIN_NFT_ATOMIC, nftCycleMaths, pairCycleMaths } from '../../server/autocompound.js'
import { buildManifest, proRataShares, signManifest, verifyManifest } from '../../server/guardians.js'
import { NETWORK_BYTE, signOp, keypair as kp } from './helpers.mjs'
import { bootChars } from './characters-helpers.mjs'
import { protBoot, enable2fa, opProof, sec } from '../protections-helpers.mjs'
import { XMR, charRow, clean, cycle, hex, keypair, nftWorld, pairWorld, positionRow, saleOf, setAc, setOp, unhex } from '../autocompound-helpers.mjs'

/** Seeded PRNG (mulberry32), so a failure replays exactly. */
function prng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('V-AC1 replay: the same signed setting, the same nonce, an expired or over-long op, a wrong kind or share are all refused', async () => {
  const w = await nftWorld()
  const op = setOp(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 40 })
  await w.ctx.book.autocompound.submitSet(op)
  await assert.rejects(w.ctx.book.autocompound.submitSet(op), (e) => e.status === 409 && /already used/.test(e.message))
  const nonce = crypto.randomBytes(32)
  await setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 10, nonce })
  await assert.rejects(setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 90, nonce }), (e) => e.status === 409)
  assert.equal(w.ctx.book.autocompound.pctFor('nft', w.mine.characterId, hex(w.holder.pub)).pct, 10, 'the replay changed nothing')
  await assert.rejects(setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 90, expiry: BigInt(w.ctx.wallet.blockHeight - 1) }), (e) => e.status === 409 && /expired/.test(e.message))
  await assert.rejects(setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 90, expiry: BigInt(w.ctx.wallet.blockHeight + 10_000) }), (e) => e.status === 400)
  // The codec refuses what the slider cannot mean.
  assert.throws(() => encodeAutocompoundSetBody({ ownerPk: w.holder.pub, targetKind: AUTOCOMPOUND_TARGET.NFT, target: unhex(w.mine.characterId), pct: 101, nonce, notAfterHeight: 5n }))
  // Kind 3 is a launchpad pool position since 2026-10-20; 4 names nothing.
  assert.throws(() => encodeAutocompoundSetBody({ ownerPk: w.holder.pub, targetKind: 4, target: unhex(w.mine.characterId), pct: 1, nonce, notAfterHeight: 5n }))
  const good = setOp(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 1 })
  const bad = Uint8Array.from(good)
  bad[7 + 65] = 101
  assert.throws(() => decodeOp(bad, NETWORK_BYTE), /at most 100/)
  bad[7 + 65] = 1
  bad[7 + 32] = 4
  assert.throws(() => decodeOp(bad, NETWORK_BYTE), /target kind/)
  assert.throws(() => decodeOp(good.subarray(0, good.length - 1), NETWORK_BYTE))
  // A tampered byte breaks the signature.
  const flipped = Uint8Array.from(good)
  flipped[7 + 65] = 2
  await assert.rejects(w.ctx.book.autocompound.submitSet(flipped), (e) => e.status === 400)
  assert.equal(decodeOp(good, NETWORK_BYTE).opcode, OPCODE.AUTOCOMPOUND_SET)
})

test('V-AC2 double compound: one cycle per block, and an accrual replayed against an old mark is refused (NFT and pair)', async () => {
  const w = await nftWorld({ options: { autocompound: { minNftAtomic: 1n } } })
  await setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 100 })
  w.ctx.book.autocompound.lastCycleHeight = Number.MAX_SAFE_INTEGER
  await saleOf(w, 1)
  w.ctx.book.autocompound.lastCycleHeight = -1
  const debt = charRow(w.ctx, w.mine.characterId).reward_debt
  const first = await cycle(w.ctx)
  assert.equal(first.events.length, 1)
  assert.equal(await w.ctx.book.autocompound.runCycle(w.ctx.wallet.blockHeight), null, 'the same block never runs twice')
  const backing = charRow(w.ctx, w.mine.characterId).backing_atomic
  // A crash-and-replay (or a bug) that winds the debt back to the old mark.
  w.ctx.db.prepare('UPDATE char_characters SET reward_debt = ? WHERE character_id = ?').run(debt, w.mine.characterId)
  const again = await cycle(w.ctx)
  assert.equal(again.events.length, 0)
  assert.equal(again.skipped[0].error, true)
  assert.equal(charRow(w.ctx, w.mine.characterId).backing_atomic, backing, 'the accrual is compounded at most once')
  w.ctx.db.prepare('UPDATE char_characters SET reward_debt = (SELECT acc_atomic FROM char_collections WHERE collection_id = ?) WHERE character_id = ?').run(w.col.collectionId, w.mine.characterId)
  clean(w.ctx)

  const p = await pairWorld({ options: { autocompound: { minPairUnits: 1n } } })
  const pk = hex(p.lpk.pub)
  await setAc(p.ctx, { keys: p.lpk, kind: 'pair', target: p.lpRho, pct: 0 })
  const mark = p.ctx.db.prepare('SELECT * FROM ac_pair_marks').get()
  p.ctx.book.autocompound.lastCycleHeight = Number.MAX_SAFE_INTEGER
  await p.swap(p.A, XMR)
  p.ctx.book.autocompound.lastCycleHeight = -1
  assert.equal((await cycle(p.ctx)).events.length, 1)
  const notes = p.ctx.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE owner_pk = ?').get(pk).n
  const shares = positionRow(p.ctx, pk, p.lpRho).shares
  p.ctx.db.prepare('UPDATE ac_pair_marks SET growth_a = ?, growth_b = ?').run(mark.growth_a, mark.growth_b)
  const r = await cycle(p.ctx)
  assert.equal(r.events.length, 0)
  assert.equal(p.ctx.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE owner_pk = ?').get(pk).n, notes)
  assert.equal(positionRow(p.ctx, pk, p.lpRho).shares, shares)
})

test('V-AC3 reorg window: rewards from a sale that is not final yet are never locked into backing', async () => {
  const w = await nftWorld({ options: { autocompound: { minNftAtomic: 1n } } })
  await setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 100 })
  const backing = BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic)
  // Sell another NFT and stop right after the fill, before finality.
  const { list, buyOp } = await import('./characters-helpers.mjs')
  const listed = await list(w.ctx, { keys: w.nfts[1].keys, characterId: w.nfts[1].characterId, price: XMR / 2n })
  const placed = await w.ctx.book.characters.submitBuy(buyOp(w.ctx, { keys: kp(), listingId: listed.listingId, maxPrice: XMR / 2n }))
  w.ctx.wallet.pay(w.ctx.book.characters.orderStatus(placed.orderId).addressIndex, XMR / 2n)
  w.ctx.wallet.mine(10)
  await w.ctx.book.tick()
  assert.equal(w.ctx.book.characters.orderStatus(placed.orderId).status, 'filled')
  const r = await cycle(w.ctx)
  assert.equal(r.events.length, 0)
  assert.match(r.skipped[0].reason, /not final/)
  assert.equal(BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic), backing)
  // A slider change in that window settles it claimable, never locked.
  const ch = await setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 100 })
  assert.equal(ch.settledUnderPrevious.kind, 'nft-claimable')
  assert.equal(BigInt(charRow(w.ctx, w.mine.characterId).backing_atomic), backing)
  clean(w.ctx)
})

test('V-AC4 someone else\'s position: a key cannot set the slider of a pair position or NFT it does not hold', async () => {
  const p = await pairWorld()
  const thief = keypair()
  await assert.rejects(setAc(p.ctx, { keys: thief, kind: 'pair', target: p.lpRho, pct: 0 }), (e) => e.status === 404)
  // Nor the pair's locked minimum-liquidity row.
  await assert.rejects(setAc(p.ctx, { keys: thief, kind: 'pair', target: p.pairId, pct: 0 }), (e) => e.status === 404)
  assert.equal(p.ctx.db.prepare('SELECT COUNT(*) AS n FROM ac_settings').get().n, 0)
  const w = await nftWorld()
  await assert.rejects(setAc(w.ctx, { keys: thief, kind: 'nft', target: w.mine.characterId, pct: 100 }), (e) => e.status === 403)
})

test('V-AC5 account protections: the slider is a spend (second factor when on, refused when frozen)', async () => {
  const env = protBoot({ book: { backedCharacters: true } })
  const w = await nftWorld({ ctx: env })
  await enable2fa(env.book, w.holder)
  const op = setOp(env, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 100 })
  await assert.rejects(env.book.autocompound.submitSet(op), (e) => e.status === 403 && /second factor/.test(e.message))
  const other = setOp(env, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 100 })
  await assert.rejects(env.book.autocompound.submitSet(op, { secondFactor: opProof(other) }), (e) => e.status === 403)
  const ok = await env.book.autocompound.submitSet(op, { secondFactor: opProof(op) })
  assert.equal(ok.pct, 100)
  await sec(env.book, w.holder, 'freeze', {}, { proof: null })
  const later = setOp(env, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 0 })
  await assert.rejects(env.book.autocompound.submitSet(later, { secondFactor: opProof(later) }), (e) => e.status === 403 && /frozen/.test(e.message))
})

test('V-AC6 rounding: compounded + claimable is the accrual exactly, never more locked than the share; a pair claim never takes more than it earned', () => {
  const r = prng(11)
  for (let i = 0; i < 5000; i++) {
    const d = BigInt(Math.floor(r() * 2 ** 50)) * BigInt(1 + Math.floor(r() * 1000))
    const pct = Math.floor(r() * 101)
    const m = nftCycleMaths(d, pct)
    assert.equal(m.compounded + m.claimable, d)
    assert.ok(m.compounded * 100n <= d * BigInt(pct))
    assert.ok(m.compounded >= 0n && m.claimable >= 0n)
  }
  for (let i = 0; i < 5000; i++) {
    const RA = 1n + BigInt(Math.floor(r() * 1e9))
    const RB = 1n + BigInt(Math.floor(r() * 1e9))
    const S = 1000n + BigInt(Math.floor(r() * 1e9))
    const shares = BigInt(Math.floor(r() * Number(S)))
    const FP = 10n ** 18n
    const gA = BigInt(Math.floor(r() * 1e6)) * FP / 1000n
    const gB = BigInt(Math.floor(r() * 1e6)) * FP / 1000n
    const pct = Math.floor(r() * 101)
    const m = pairCycleMaths({ shares, growthA: gA, growthB: gB, markA: 0n, markB: 0n, pct, reserveA: RA, reserveB: RB, totalShares: S })
    assert.ok(m.burn <= shares)
    // Value of the shares redeemed (2 * RA * burn / S, in A units) never exceeds the claim's value.
    assert.ok(2n * RA * RB * m.burn <= S * (m.claimA * RB + m.claimB * RA), `case ${i}`)
    assert.ok(m.claimA <= m.earnedA && m.claimB <= m.earnedB)
    if (pct === 100) assert.equal(m.burn, 0n)
  }
  assert.ok(AC_MIN_NFT_ATOMIC > 0n)
})

test('V-AC7 solvency property: many NFTs and pair positions with random sliders, random sales and swaps; invariants after every step, no provider loses per share', async () => {
  for (const seed of [1, 2]) {
    const r = prng(seed)
    // NFTs: 5 holders, random sliders, random resales.
    const w = await nftWorld({ n: 5, options: { autocompound: { minNftAtomic: 1n } } })
    for (const n of w.nfts) {
      if (r() < 0.8) await setAc(w.ctx, { keys: n.keys, kind: 'nft', target: n.characterId, pct: Math.floor(r() * 101) })
    }
    let lockedBefore = w.ctx.book.characters.liabilityParts().backingAtomic
    for (let step = 0; step < 5; step++) {
      await saleOf(w, Math.floor(r() * w.nfts.length), XMR / 4n + BigInt(Math.floor(r() * 1e11)))
      if (r() < 0.3) {
        const n = w.nfts[Math.floor(r() * w.nfts.length)]
        await setAc(w.ctx, { keys: n.keys, kind: 'nft', target: n.characterId, pct: Math.floor(r() * 101) })
      }
      await cycle(w.ctx)
      const parts = w.ctx.book.characters.liabilityParts()
      assert.ok(parts.backingAtomic >= lockedBefore, `seed ${seed} step ${step}: backing never goes down`)
      lockedBefore = parts.backingAtomic
      clean(w.ctx, `nft seed ${seed} step ${step}`)
    }
    // Pairs: 4 providers, random sliders, random swaps.
    const p = await pairWorld({ options: { autocompound: { minPairUnits: 1n } } })
    const lps = [{ keys: p.lpk, lpRho: p.lpRho }]
    for (let i = 0; i < 3; i++) {
      const keys = keypair()
      const lp = await p.provide(keys, XMR)
      lps.push({ keys, lpRho: hex(lp.lpRho) })
    }
    for (const l of lps) if (r() < 0.75) await setAc(p.ctx, { keys: l.keys, kind: 'pair', target: l.lpRho, pct: Math.floor(r() * 101) })
    for (let step = 0; step < 6; step++) {
      p.ctx.book.autocompound.lastCycleHeight = Number.MAX_SAFE_INTEGER
      await p.swap(r() < 0.5 ? p.A : p.B, XMR / 4n + BigInt(Math.floor(r() * 5e11)))
      p.ctx.book.autocompound.lastCycleHeight = -1
      if (r() < 0.3) {
        const l = lps[Math.floor(r() * lps.length)]
        await setAc(p.ctx, { keys: l.keys, kind: 'pair', target: l.lpRho, pct: Math.floor(r() * 101) })
      }
      const before = p.ctx.book.pairs.get(p.pairId)
      const out = await cycle(p.ctx)
      const after = p.ctx.book.pairs.get(p.pairId)
      // A cycle only ever redeems shares at the pool's ratio, rounded toward the pool.
      assert.ok(after.reserveA * before.lpShares >= before.reserveA * after.lpShares, `seed ${seed} step ${step} A per share`)
      assert.ok(after.reserveB * before.lpShares >= before.reserveB * after.lpShares, `seed ${seed} step ${step} B per share`)
      for (const e of out.events) assert.ok(e.sharesRedeemed > 0n)
      clean(p.ctx, `pair seed ${seed} step ${step}`)
    }
  }
})

test('V-AC8 recovery: compounded backing is in the liability root and the manifest; a short reserve pays it pro-rata like any backing', async () => {
  const w = await nftWorld({ options: { autocompound: { minNftAtomic: 1n } } })
  await setAc(w.ctx, { keys: w.holder, kind: 'nft', target: w.mine.characterId, pct: 100 })
  await saleOf(w, 1)
  await saleOf(w, 2)
  const ch = w.ctx.book.characters.character(w.mine.characterId)
  const plain = w.ctx.book.characters.character(w.nfts[1].characterId)
  assert.ok(ch.backingAtomic > plain.backingAtomic, 'the compounding NFT carries more backing')
  const notes = w.ctx.book.receipts.outstandingNotes()
  const leaf = notes.find((n) => n.rho === `char:${ch.characterId}`)
  assert.equal(BigInt(leaf.units), ch.backingAtomic, 'the liability leaf is the whole backing')
  const addresses = new Map()
  for (const n of notes) if (n.rho.startsWith('char:')) addresses.set(`${n.ownerPk}:${n.rho}`, w.ctx.book.characters.addressFor(n.rho.slice(5)))
  const built = buildManifest({ network: 'stagenet', operatorPk: w.ctx.book.receipts.operatorPk, markets: [], notes, addresses, characterBalances: w.ctx.book.characters.manifestBalances(), height: 9 })
  assert.deepEqual(verifyManifest(signManifest(built, w.ctx.book.receipts.key)).problems, [])
  const holders = built.characters.collections.flatMap((c) => c.holders)
  assert.equal(BigInt(holders.find((h) => h.rho === `char:${ch.characterId}`).shareAtomic), ch.backingAtomic)
  assert.equal(BigInt(built.totals.owedAtomic), w.ctx.book.characters.liabilityParts().totalAtomic)
  // Half the backing available: every holder gets half, by its own backing.
  const total = holders.reduce((t, h) => t + BigInt(h.units), 0n)
  const pr = proRataShares({ reserveAtomic: total / 2n, holders: holders.map((h) => ({ rho: h.rho, units: BigInt(h.units) })) })
  assert.equal(pr.shares.length, holders.length)
  for (const s of pr.shares) {
    assert.ok(s.shareAtomic <= s.units / 2n + 1n && s.shareAtomic + 1n >= s.units / 2n, 'pro-rata by backing, compounded part included')
  }
  assert.equal(pr.shares.find((s) => s.rho === `char:${ch.characterId}`).shareAtomic, (total / 2n * ch.backingAtomic) / total)
  clean(w.ctx)
})

// Updated 2026-10-20: launchpad pools of markets that lock the dynamic LP fee
// now earn and have a slider (target kind POOL, test/autocompound-launchpad.test.mjs).
// A launchpad pool WITHOUT the fee (every market created before it) still has
// nothing to compound and no slider on its row.
test('V-AC9 launchpad pools without an LP fee have nothing to compound: no slider on their rows; POOL is the only new target kind', async () => {
  assert.deepEqual(Object.keys(AUTOCOMPOUND_TARGET).sort(), ['NFT', 'PAIR', 'POOL'])
  const ctx = bootChars()
  assert.ok(ctx.book.autocompound)
  const { positionsFor } = await import('../../server/positions.js')
  const read = await positionsFor(ctx.book, [hex(keypair().pub)])
  for (const row of read.launchpadPools) assert.equal(row.autoCompound, undefined)
  void signOp
})
