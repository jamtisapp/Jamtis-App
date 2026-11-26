// The invariant checker is only worth anything if it is quiet on a healthy
// book and loud on a corrupted one. Both directions are asserted here before
// any attack test is allowed to rely on it.

import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, buy, makeMarket, sell } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'

async function healthy() {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const b = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })
  await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.units, value: b.units })
  return { ...ctx, assetId }
}

test('a normal create -> buy -> sell flow violates nothing', async () => {
  const { db, book } = await healthy()
  const violations = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(violations, [], summarize(violations))
})

test('checker catches a negative reserve', async () => {
  const { db, assetId } = await healthy()
  db.prepare('UPDATE markets SET reserve_atomic = ? WHERE asset_id = ?').run('-1', assetId)
  const v = checkInvariants(db)
  assert.ok(v.some((x) => x.invariant === 'I1'), `expected I1, got ${summarize(v)}`)
})

test('checker catches a spent note with no spend marker', async () => {
  const { db, assetId } = await healthy()
  const note = db.prepare('SELECT * FROM notes WHERE spent = 1 LIMIT 1').get()
  assert.ok(note, 'the flow produced a spent note')
  db.prepare('DELETE FROM spend_markers').run()
  const v = checkInvariants(db)
  assert.ok(v.some((x) => x.invariant === 'I3'), `expected I3, got ${summarize(v)}`)
})

test('checker catches an exit with no spent note', async () => {
  const { db, assetId } = await healthy()
  db.prepare('UPDATE notes SET spent = 0 WHERE spent = 1').run()
  const v = checkInvariants(db)
  assert.ok(v.some((x) => x.invariant === 'I3'), `expected I3, got ${summarize(v)}`)
})

test('checker catches a stuck sending intent and a txid-less sent one', async () => {
  const { db, assetId } = await healthy()
  db.prepare(
    "INSERT INTO payout_intents (kind, ref, address, amount_atomic, status, created_at, updated_at) VALUES ('exit','ghost','SIM-x','5','sending',0,0)",
  ).run()
  db.prepare(
    "INSERT INTO payout_intents (kind, ref, address, amount_atomic, status, created_at, updated_at) VALUES ('refund','ghost2','SIM-x','5','sent',0,0)",
  ).run()
  const v = checkInvariants(db)
  assert.ok(v.filter((x) => x.invariant === 'I4').length >= 2, `expected two I4, got ${summarize(v)}`)
})

test('checker catches free money creation', async () => {
  const { db, assetId } = await healthy()
  // Pay out far more than ever arrived: enlarge an exit's recorded payout.
  db.prepare('UPDATE exits SET payout_atomic = ? WHERE asset_id = ?').run('999999999999999', assetId)
  const v = checkInvariants(db)
  assert.ok(v.some((x) => x.invariant === 'I5'), `expected I5, got ${summarize(v)}`)
})
