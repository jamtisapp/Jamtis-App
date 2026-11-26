// V-LP4 — two-sided LP-add note race. An LP op that names a funding note is
// placed against an unspent note, then the attacker SELLS the note before the
// XMR deposit confirms. The settle must refund the XMR, must not mint shares,
// and must not double-spend the note's exit.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { boot, buy, graduate, keypair, makeMarket, sell, signOp, unhex } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS } from '../../server/config.js'
import { encodeLpAddBody } from '../../shared/ops-codec.js'
import { spendMarkerFor } from '../../server/ops.js'
import { ANY_FLOOR } from '../limits.mjs'

test('V-LP4: selling the funding note between placement and settle turns the deposit into a refund', async () => {
  const ctx = boot()
  const { book, wallet, db } = ctx
  const { assetId } = await makeMarket(ctx)

  // Attacker buys a note at the curve, waits for graduation.
  const owned = await buy({ book, wallet, assetId, atomic: 2_000_000_000_000n, keys: keypair() })
  assert.ok(owned.units > 0n)
  await graduate({ book, wallet, assetId })

  // Step 1: place a two-sided LP add naming the note.
  const lpRho = crypto.randomBytes(32)
  const op = signOp(
    encodeLpAddBody({
      assetId: unhex(assetId),
      ownerPk: owned.keys.pub,
      lpRho,
      noteRho: owned.rho,
      noteValue: owned.units,
      spendMarker: spendMarkerFor(owned.rho, owned.keys.pub),
      minShares: ANY_FLOOR,
      notAfterHeight: BigInt(wallet.blockHeight + 1000),
      refundTo: 'SIM-lp4',
    }),
    owned.keys.priv,
  )
  const placed = await book.submitLpAdd(op)
  const lpOrder = book.orderStatus(placed.orderId)

  // Step 2: the race — sell the note BEFORE paying the deposit. The exit
  // takes finality; the deposit lands meanwhile.
  await sell({ book, wallet, assetId, keys: owned.keys, rho: owned.rho, units: owned.units, value: owned.units })
  wallet.pay(lpOrder.addressIndex, 2_000_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)

  // Settle must REFUND the XMR (the note is gone), mint no shares, and the
  // single exit payout stands exactly once.
  await book.settleOrders()
  await book.tick()
  const after = db.prepare('SELECT status, reason FROM orders WHERE id = ?').get(placed.orderId)
  assert.ok(
    ['refunded', 'refund_queued', 'refunding'].includes(after.status),
    `expected refund of the raced deposit, got ${after.status}`,
  )
  assert.match(after.reason ?? '', /note/i)

  const positions = db.prepare('SELECT COUNT(*) AS n FROM lp_positions WHERE lp_rho = ?')
    .get(Buffer.from(lpRho).toString('hex')).n
  assert.equal(positions, 0, 'a raced two-sided deposit minted shares')

  // The note is spent once: one marker, one exit, no second use anywhere.
  const markers = db.prepare('SELECT COUNT(*) AS n FROM spend_markers WHERE asset_id = ?').get(assetId).n
  const exits = db.prepare("SELECT COUNT(*) AS n FROM exits WHERE asset_id = ?").get(assetId).n
  assert.ok(markers >= 1 && exits >= 1)
  const v = db.prepare("SELECT COUNT(*) AS n FROM notes WHERE rho = ? AND spent = 1")
    .get(Buffer.from(owned.rho).toString('hex')).n
  assert.equal(v, 1, 'funding note not exactly once spent')

  const check = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(check, [], summarize(check))
})

test('V-LP4: same race where the note spends AFTER the deposit confirms still mints nothing twice', async () => {
  const ctx = boot()
  const { book, wallet, db } = ctx
  const { assetId } = await makeMarket(ctx)
  const owned = await buy({ book, wallet, assetId, atomic: 2_000_000_000_000n, keys: keypair() })
  await graduate({ book, wallet, assetId })

  const lpRho = crypto.randomBytes(32)
  const op = signOp(
    encodeLpAddBody({
      assetId: unhex(assetId),
      ownerPk: owned.keys.pub,
      lpRho,
      noteRho: owned.rho,
      noteValue: owned.units,
      spendMarker: spendMarkerFor(owned.rho, owned.keys.pub),
      minShares: ANY_FLOOR,
      notAfterHeight: BigInt(wallet.blockHeight + 1000),
      refundTo: 'SIM-lp4b',
    }),
    owned.keys.priv,
  )
  const placed = await book.submitLpAdd(op)
  const lpOrder = book.orderStatus(placed.orderId)

  // Pay first (deposit confirms), THEN race the note sale before settle.
  wallet.pay(lpOrder.addressIndex, 2_000_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await sell({ book, wallet, assetId, keys: owned.keys, rho: owned.rho, units: owned.units, value: owned.units })
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  await book.settleOrders()

  const after = db.prepare('SELECT status, reason FROM orders WHERE id = ?').get(placed.orderId)
  assert.ok(
    ['refunded', 'refund_queued', 'refunding', 'refund_blocked'].includes(after.status),
    `deposit with a spent note must refund, got ${after.status} (${after.reason})`,
  )
  const positions = db.prepare('SELECT COUNT(*) AS n FROM lp_positions WHERE lp_rho = ?')
    .get(Buffer.from(lpRho).toString('hex')).n
  assert.equal(positions, 0, 'raced deposit minted shares')

  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
