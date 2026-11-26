// V-ESC3 — found by the chaos runner (cycle 8, seeds 9101-9103, first time
// its rounds created escrow markets): the per-market solvency the book
// publishes (`book.solvency`, GET /api/solvency?asset=) reported every
// UNDECIDED escrow market with a single buy as insolvent. Its notes are
// backed by the escrow pot, not the reserve (which stays 0 until the launch
// succeeds), and the check compared the exit value with the reserve alone.
// No money moved on it, but the book's published custody claim was false.

import test from 'node:test'
import assert from 'node:assert/strict'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { boot, buy, makeMarket } from './helpers.mjs'

test('V-ESC3 an undecided escrow market is reported solvent: its notes are backed by the escrow pot', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx, { modes: { settlement: 'escrow' }, escrow: { goalUnits: 200_000n, deadlineBlocks: 40 } })
  for (let i = 0; i < 3; i++) await buy({ ...ctx, assetId, atomic: 20_000_000_000n, refundTo: `SIM-esc3-${i}` })
  const s = ctx.book.solvency(assetId)
  assert.equal(s.reserveAtomic, 0n, 'escrow is held apart from the reserve')
  assert.ok(s.escrowHeldAtomic > 0n)
  assert.ok(s.collectiveExitAtomic > 0n)
  assert.equal(s.shortfallAtomic, 0n, `reported shortfall ${s.shortfallAtomic} with ${s.escrowHeldAtomic} in escrow`)
  assert.equal(s.solvent, true)
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))

  // A real shortfall is still reported: take money out of the escrow pot.
  ctx.db.prepare("UPDATE markets SET escrow_atomic = '1' WHERE asset_id = ?").run(assetId)
  assert.equal(ctx.book.solvency(assetId).solvent, false, 'an emptied escrow is a shortfall')
})
