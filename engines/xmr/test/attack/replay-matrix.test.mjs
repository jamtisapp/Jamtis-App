// Replay matrix: every signed op must be worth exactly one effect, however
// many times it is resubmitted. Claim nonces have their own file
// (test/claim-nonce.test.js); this file covers ORDER, EXIT and LP_REMOVE.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { boot, buy, graduate, lpAdd, lpRemove, makeMarket, sell, signOp, unhex } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { encodeExitBody, encodeLpRemoveBody, encodeOrderBody } from '../../shared/ops-codec.js'
import { spendMarkerFor } from '../../server/ops.js'
import { ANY_FLOOR, NO_PRICE_CAP } from '../limits.mjs'

test('ORDER replay: the same signed op cannot mint a second order or subaddress', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const keys = (await import('./helpers.mjs')).keypair()
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-r' }),
    keys.priv,
  )
  const first = await ctx.book.submitOrder(op)
  assert.ok(first.orderId)
  await assert.rejects(() => ctx.book.submitOrder(op), /already|409|used/i)
  const orders = ctx.db.prepare('SELECT COUNT(*) AS n FROM orders WHERE buyer_pk = ?').get(Buffer.from(keys.pub).toString('hex')).n
  assert.equal(orders, 1, 'the replay created a second order row')
})

test('EXIT replay: whole-note exit pays once, the replay is refused', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const b = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })
  const build = () =>
    signOp(
      encodeExitBody({
        assetId: unhex(assetId), value: b.units, ownerPk: b.keys.pub, rho: b.rho,
        unitsToSell: b.units, minProceeds: ANY_FLOOR, spendMarker: spendMarkerFor(b.rho, b.keys.pub),
        notAfterHeight: BigInt(ctx.wallet.blockHeight + 1000), payoutTo: 'SIM-r2',
      }),
      b.keys.priv,
    )
  const paid = await ctx.book.submitExit(build())
  assert.ok(paid)
  await assert.rejects(() => ctx.book.submitExit(build()), /already spent|409/i)
  const markers = ctx.db.prepare('SELECT COUNT(*) AS n FROM spend_markers WHERE asset_id = ?').get(assetId).n
  assert.equal(markers, 1)
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('LP_REMOVE replay: one withdrawal op pays once even while shares remain', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  await graduate({ ...ctx, assetId })
  const lp = await lpAdd({ ...ctx, assetId, atomic: 20_000_000_000_000n })
  const shares = BigInt(
    ctx.db.prepare('SELECT shares FROM lp_positions WHERE owner_pk = ? AND lp_rho = ?')
      .get(Buffer.from(lp.keys.pub).toString('hex'), Buffer.from(lp.lpRho).toString('hex')).shares,
  )
  const newRho = crypto.randomBytes(32)
  const build = () =>
    signOp(
      encodeLpRemoveBody({
        minUnits: ANY_FLOOR,
        minAtomic: ANY_FLOOR,
        assetId: unhex(assetId), ownerPk: lp.keys.pub, lpRho: lp.lpRho,
        shares: shares / 2n, newRho, // only HALF the shares: money is still left
        notAfterHeight: BigInt(ctx.wallet.blockHeight + 1000), payoutTo: 'SIM-r3',
      }),
      lp.keys.priv,
    )
  const first = await ctx.book.submitLpRemove(build())
  assert.ok(first)
  // The position still holds shares, yet the replay must die on the single-use
  // newRho — otherwise it pays the same half again.
  const left = BigInt(
    ctx.db.prepare('SELECT shares FROM lp_positions WHERE owner_pk = ? AND lp_rho = ?')
      .get(Buffer.from(lp.keys.pub).toString('hex'), Buffer.from(lp.lpRho).toString('hex')).shares,
  )
  assert.ok(left > 0n, 'setup: shares remain after the half removal')
  await assert.rejects(() => ctx.book.submitLpRemove(build()), /already|used|409/i)
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
