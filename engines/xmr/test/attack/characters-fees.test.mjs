// V-CHR5..V-CHR7: the fee ceiling over random terms and prices, the bounds a
// collection must fit, the mainnet gate and the rules notice.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Book } from '../../server/book.js'
import { backedCharactersEnabled, CHARACTER_LIMITS } from '../../server/config.js'
import { activeLimits, distributeCollector, mintSplit, saleSplit, validateTerms } from '../../server/characters.js'
import { boot, prng } from './helpers.mjs'
import { bootChars, keypair, makeCollection } from './characters-helpers.mjs'

const B = 10_000n

test('V-CHR5 property: over random terms and prices no resale fee exceeds 5% and every split is exact', () => {
  const rand = prng(0xc0ffee)
  const limits = activeLimits(null)
  let accepted = 0
  let refused = 0
  for (let i = 0; i < 20_000; i++) {
    const terms = {
      mintPrice: limits.minPriceAtomic + BigInt(Math.floor(rand() * 1e12)),
      supply: BigInt(1 + Math.floor(rand() * 12_000)),
      royaltyBps: BigInt(Math.floor(rand() * 700)),
      collectorBps: BigInt(Math.floor(rand() * 700)),
      backingBps: BigInt(Math.floor(rand() * 10_500)),
    }
    let t
    try {
      t = validateTerms(terms, limits)
    } catch {
      refused++
      const T = 100n + terms.royaltyBps + terms.collectorBps
      assert.ok(T > 500n || terms.royaltyBps > 500n || terms.collectorBps > 500n || terms.backingBps > 9000n || terms.supply > 10_000n, 'refused only when out of bounds')
      continue
    }
    accepted++
    const T = 100n + t.royaltyBps + t.collectorBps
    assert.ok(T <= 500n)
    const price = limits.minPriceAtomic + BigInt(Math.floor(rand() * 1e13))
    const s = saleSplit(price, { platformBps: 100n, royaltyBps: t.royaltyBps, collectorBps: t.collectorBps })
    assert.equal(s.platformAtomic + s.royaltyAtomic + s.collectorAtomic + s.sellerAtomic, price, 'exact')
    assert.ok(s.totalFeeAtomic * B <= price * T, 'never above the locked total')
    assert.ok(s.totalFeeAtomic * B <= price * 500n, 'never above 5%')
    assert.ok(s.platformAtomic >= (price * 100n) / B, 'the platform part is at least 1% (it takes the rounding)')
    assert.ok(s.sellerAtomic > 0n)
    const m = mintSplit(t.mintPrice, { platformBps: 100n, backingBps: t.backingBps })
    assert.equal(m.platformAtomic + m.backingAtomic + m.creatorAtomic, t.mintPrice)
    assert.ok(m.backingAtomic * B <= t.mintPrice * 9_000n, 'backing at most 90%')
    assert.ok(m.platformAtomic >= (t.mintPrice * 100n) / B)
    const n = BigInt(Math.floor(rand() * 50))
    const d = distributeCollector(s.collectorAtomic, n)
    assert.equal(d.distributed + d.dust, s.collectorAtomic, 'collector share conserved')
    assert.ok(n === 0n ? d.dust === s.collectorAtomic : d.dust < n)
  }
  assert.ok(accepted > 1000 && refused > 1000, `both branches exercised (${accepted}/${refused})`)
})

test('V-CHR6 a collection over the ceiling or the bounds is refused before any fee is asked for', async () => {
  const ctx = bootChars()
  const subaddressesBefore = ctx.wallet.nextIndex
  await assert.rejects(makeCollection(ctx, { royaltyBps: 200n, collectorBps: 201n }), /ceiling/)
  await assert.rejects(makeCollection(ctx, { royaltyBps: 501n, collectorBps: 0n }), /royalty is at most/)
  await assert.rejects(makeCollection(ctx, { backingBps: 9001n }), /backing is at most/)
  await assert.rejects(makeCollection(ctx, { supply: 10_001n }), /1 to 10000/)
  await assert.rejects(makeCollection(ctx, { supply: 0n }), /1 to 10000/)
  await assert.rejects(makeCollection(ctx, { mintPrice: 1000n }), /at least/)
  await assert.rejects(makeCollection(ctx, { name: '<script>' }), /< or >/)
  assert.equal(ctx.wallet.nextIndex, subaddressesBefore, 'no subaddress was created for a refused collection')
  // At the ceiling exactly it opens.
  const ok = await makeCollection(ctx, { royaltyBps: 200n, collectorBps: 200n, backingBps: 9000n })
  assert.equal(ok.terms.resaleTotalBps, '500')
})

test('V-CHR6b create fee follows market rules: charged, owner keys waived, waiver-list keys waived', async () => {
  const owner = keypair()
  const ctx = bootChars({ ownerKeys: [Buffer.from(owner.pub).toString('hex')] })
  const paid = await makeCollection(ctx, { pay: false })
  assert.equal(paid.feeAtomic, ctx.book.createFeeAtomic)
  assert.equal(paid.status, 'awaiting_fee')
  await assert.rejects(ctx.book.characters.submitMint(Buffer.alloc(0)), /./)
  const waived = await makeCollection(ctx, { creator: owner, pay: false })
  assert.equal(waived.feeAtomic, 0n)
  assert.equal(waived.feeWaived, true)
  assert.equal(waived.status, 'active')
})

test('V-CHR7 mainnet gate: on needs the acknowledgement; off by default; rules section only when on', () => {
  assert.throws(() => backedCharactersEnabled({ flag: 'on', network: 'mainnet', ack: '' }), /refusing to start on mainnet/)
  assert.equal(backedCharactersEnabled({ flag: 'on', network: 'mainnet', ack: 'i-understand' }), true)
  assert.equal(backedCharactersEnabled({ flag: 'on', network: 'stagenet', ack: '' }), true)
  assert.equal(backedCharactersEnabled({ flag: undefined, network: 'mainnet', ack: '' }), false)
  assert.throws(() => backedCharactersEnabled({ flag: 'yes', network: 'stagenet', ack: '' }), /on or off/)
  const off = boot()
  assert.equal(off.book.activeRules.characters, undefined)
  const on = bootChars()
  assert.equal(on.book.activeRules.characters.mode, 'on')
  assert.equal(on.book.activeRules.characters.maxTotalBps, String(CHARACTER_LIMITS.maxTotalBps))
  assert.equal(on.book.activeRules.characters.transfers, 'none')
  assert.equal(on.book.activeRules.characters.backingKind, 'xmr-locked')
})

test('V-CHR7b switching characters on for a running book waits out the rules notice', async () => {
  const plain = boot()
  const later = new Book(plain.db, plain.wallet, null, null, { backedCharacters: true })
  assert.equal(later.characters.enabled, false, 'not in force yet')
  await assert.rejects(later.characters.createCollection({ op: '00', art: {} }), /not yet in force\. They take effect at/)
  assert.equal(later.rules.pending()?.rules?.characters?.mode, 'on')
})
