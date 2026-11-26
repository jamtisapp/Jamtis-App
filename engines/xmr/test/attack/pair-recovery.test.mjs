// V-PAIR8 — recovery valuation manipulation through a thin pair, and the
// soundness of the pair invariants (I14).
//
// Rule (docs/pairs.md): a pair position is owed its UNITS of each coin, one
// liability leaf per coin, and a recovery pays every unit of a coin pro-rata
// from that coin's own reserve. No pair price is ever read. So an attacker who
// owns a thin pair and swings its price before a recovery manifest is built
// gains nothing: the swing only moves units between the attacker's own notes
// and the attacker's own position, minus fees, and fee units leave the claim
// set (they are sold into the coin's XMR pool, which nobody owns).
//
// For contrast the test computes what a naive "value the position at the
// pair's spot price" rule would have paid; the attack moves that number, which
// is exactly why the rule is not used.

import test from 'node:test'
import assert from 'node:assert/strict'
import { buy, keypair } from './helpers.mjs'
import { XMR, bootPairs, coin, makePair, pairLpAdd, unitSwap, hex } from './pair-helpers.mjs'
import { buildManifest } from '../../server/guardians.js'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'

function owedTo(book, ownerPk) {
  const notes = book.receipts.outstandingNotes()
  const manifest = buildManifest({ network: 'stagenet', operatorPk: book.receipts.operatorPk, markets: book.markets(), notes })
  let total = 0n
  for (const a of manifest.assets) {
    assert.ok(BigInt(a.distributedAtomic) <= BigInt(a.reserveAtomic), `${a.symbol}: recovery pays more than the reserve`)
    for (const p of a.payouts) if (p.ownerPk === ownerPk) total += BigInt(p.shareAtomic)
  }
  return total
}

test('V-PAIR8: swinging a thin pair before a recovery never raises what the attacker is owed', async () => {
  const ctx = bootPairs()
  const A = (await coin(ctx, { creatorBps: 200n })).assetId
  const B = (await coin(ctx)).assetId
  const victim = keypair()
  await buy({ ...ctx, assetId: A, atomic: 3n * XMR, keys: victim })
  await buy({ ...ctx, assetId: B, atomic: 3n * XMR, keys: victim })

  const atk = keypair()
  const nA = await buy({ ...ctx, assetId: A, atomic: XMR / 5n, keys: atk })
  const nB = await buy({ ...ctx, assetId: B, atomic: XMR / 5n, keys: atk })
  const pair = await makePair(ctx, A, B)
  const [noteA, noteB] = A < B ? [nA, nB] : [nB, nA]
  await pairLpAdd(ctx, { pairId: pair.pairId, keys: atk, noteA, noteB })
  const big = await buy({ ...ctx, assetId: A, atomic: 2n * XMR, keys: atk })

  const pk = hex(atk.pub)
  const before = owedTo(ctx.book, pk)
  const victimBefore = owedTo(ctx.book, hex(victim.pub))
  const spotValue = () => {
    // The rule we do NOT use: position valued at the pair's price, in B.
    const p = ctx.book.pairs.get(pair.pairId)
    const pos = ctx.book.pairs.positionsOf(pk)[0]
    const aSide = A === p.assetA ? pos.unitsA : pos.unitsB
    const bSide = A === p.assetA ? pos.unitsB : pos.unitsA
    const [ra, rb] = A === p.assetA ? [p.reserveA, p.reserveB] : [p.reserveB, p.reserveA]
    return bSide + (aSide * rb) / ra
  }
  const naiveBefore = spotValue()

  // Dump a lot of A into the thin pair: its price of A collapses.
  const swing = await unitSwap(ctx, { keys: atk, note: { assetId: A, rho: big.rho, units: big.units }, assets: [A, B] })
  assert.ok(swing.unitsOut > 0n)

  const after = owedTo(ctx.book, pk)
  assert.ok(after <= before, `the swing raised the attacker's recovery claim from ${before} to ${after}`)
  // An honest holder is touched only the way any sale touches them: the fee
  // units were sold into A's XMR pool and that XMR left A's reserve as fees.
  // The holder's recovery claim can fall by no more than that XMR.
  const feeXmr = swing.steps.reduce((t, s) => t + (s.feeGrossAtomic ?? 0n), 0n)
  const victimAfter = owedTo(ctx.book, hex(victim.pub))
  assert.ok(victimBefore - victimAfter <= feeXmr, `an honest holder lost ${victimBefore - victimAfter}, more than the ${feeXmr} the fee took`)
  assert.notEqual(spotValue(), naiveBefore, 'contrast: a spot-price rule WOULD have moved')

  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('I14 is sound: a tampered pair reserve, share ledger or note is caught', async () => {
  const ctx = bootPairs()
  const A = (await coin(ctx)).assetId
  const B = (await coin(ctx)).assetId
  const pair = await makePair(ctx, A, B)
  const lp = keypair()
  const nA = await buy({ ...ctx, assetId: A, atomic: XMR, keys: lp })
  const nB = await buy({ ...ctx, assetId: B, atomic: XMR, keys: lp })
  const [noteA, noteB] = A < B ? [nA, nB] : [nB, nA]
  await pairLpAdd(ctx, { pairId: pair.pairId, keys: lp, noteA, noteB })
  const clean = checkInvariants(ctx.db, { book: ctx.book })
  assert.deepEqual(clean, [], summarize(clean))

  const row = ctx.db.prepare('SELECT reserve_a, lp_shares FROM pairs WHERE pair_id = ?').get(pair.pairId)
  ctx.db.prepare('UPDATE pairs SET reserve_a = ? WHERE pair_id = ?').run(String(BigInt(row.reserve_a) + 1n), pair.pairId)
  const minted = checkInvariants(ctx.db, { book: ctx.book }).filter((v) => v.invariant === 'I14').map((v) => v.detail)
  assert.ok(minted.some((d) => /recorded flows/.test(d)))
  assert.ok(minted.some((d) => /not conserved/.test(d)))
  ctx.db.prepare('UPDATE pairs SET reserve_a = ?, lp_shares = ? WHERE pair_id = ?').run(row.reserve_a, String(BigInt(row.lp_shares) + 5n), pair.pairId)
  assert.ok(checkInvariants(ctx.db, { book: ctx.book }).some((v) => v.invariant === 'I14' && /positions do not sum/.test(v.detail)))
  ctx.db.prepare('UPDATE pairs SET lp_shares = ? WHERE pair_id = ?').run(row.lp_shares, pair.pairId)
  const n = ctx.db.prepare('SELECT id, units FROM notes WHERE asset_id = ? AND spent = 0 LIMIT 1').get(A)
  ctx.db.prepare('UPDATE notes SET units = ? WHERE id = ?').run(String(BigInt(n.units) + 3n), n.id)
  assert.ok(checkInvariants(ctx.db, { book: ctx.book }).some((v) => v.invariant === 'I14' && /not conserved/.test(v.detail)))
})
