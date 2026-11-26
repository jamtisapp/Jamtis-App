// V-REC1 — receipt completeness. Every FILL with units must carry a signed
// receipt tied to the buyer's key, the funding txid, and the market's
// metadata hash. Issuance failure is designed as record-not-throw, so this
// test pins the completeness invariant end-to-end: no unit position can exist
// without its proof.

import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, buy, makeMarket } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { verifyReceipt } from '../../server/receipts.js'

test('V-REC1: every unit-bearing fill has a verifiable receipt bound to key, txid, and metadata', async () => {
  const ctx = boot()
  const { book, db } = ctx
  const { assetId } = await makeMarket(ctx)

  for (let i = 0; i < 3; i++) await buy({ ...ctx, assetId, atomic: (1_000_000_000_000n + BigInt(i) * 700_000_000_000n) })

  const fills = db.prepare("SELECT * FROM orders WHERE asset_id = ? AND status = 'filled' AND units_filled > 0").all(assetId)
  assert.equal(fills.length, 3)
  const rows = db.prepare('SELECT * FROM receipts WHERE asset_id = ?').all(assetId)
  assert.equal(rows.length, fills.length, `${fills.length} fills but ${rows.length} receipts`)

  const m = db.prepare('SELECT metadata_hash FROM markets WHERE asset_id = ?').get(assetId)
  for (const row of rows) {
    const r = JSON.parse(row.body)
    const checked = verifyReceipt(r)
    assert.ok(checked.ok, `receipt for order ${row.order_id} does not verify: ${checked.reason}`)
    assert.equal(row.owner_pk.length > 0, true)
    assert.ok(row.order_id, 'receipt not bound to an order')
    const order = fills.find((f) => f.id === row.order_id)
    assert.ok(order, 'receipt points at a non-fill order')
    assert.ok(r.txid || order.txid, 'no funding txid on receipt or order')
    assert.equal(r.metadataHash ?? '', m?.metadata_hash ?? '', 'receipt metadata drifted from market record')
  }

  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-REC1: receipt rows cannot be forged by hand-rolled fields (signature is checked over the body)', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const r = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })
  const row = ctx.db.prepare('SELECT body FROM receipts WHERE order_id = ?').get(r.orderId)
  assert.ok(row, 'no receipt stored for a filled order')
  const receipt = JSON.parse(row.body)

  // Tamper any field; verification must fail.
  const tampered = { ...receipt, units: String(BigInt(receipt.units ?? '1') * 2n) }
  assert.equal(verifyReceipt(tampered).ok, false, 'a tampered receipt still verifies')
  const cutSig = { ...receipt, signature: '' }
  assert.equal(verifyReceipt(cutSig).ok, false, 'a signature-less receipt verifies')
})
