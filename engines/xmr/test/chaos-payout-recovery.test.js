import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { boot, keypair, makeMarket, hex, signOp, unhex, DEPOSIT_CONFIRMATIONS } from './attack/helpers.mjs'
import { encodeOrderBody } from '../shared/ops-codec.js'
import { checkInvariants } from '../audit/invariants.mjs'

test('chaos payout fault: a send lost during a tick is conservatively held, then reconciled next tick without resending', async t => {
  const e = boot()
  t.after(() => e.db.close())
  const { assetId } = await makeMarket(e), k = keypair()
  const placed = await e.book.submitOrder(signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: k.pub, rho: crypto.randomBytes(32), maxPricePerUnit: 1n, refundTo: 'SIM-chaos-late-refund' }), k.priv))
  const order = e.book.orderStatus(placed.orderId)
  e.wallet.pay(order.addressIndex, order.minAtomic + 10n ** 12n) // refund on the impossible signed price, larger than platform revenue
  e.wallet.mine(DEPOSIT_CONFIRMATIONS)
  const real = e.wallet.transfer.bind(e.wallet)
  let lose = true
  e.wallet.transfer = async args => { const out = await real(args); if (lose) { lose = false; throw new Error('ECONNRESET local fault after send') } return out }
  await e.book.tick()
  assert.equal(e.book.outbox.get('refund', placed.orderId).status, 'uncertain')
  assert.equal((await e.book.safety.checkSolvency(e.book)).solvent, false, 'uncertain sent money is still conservatively owed')
  await assert.rejects(e.book.createMarket({ name: 'Recovery wait', symbol: 'RCVW' }), error => error.status === 503 && /bookkeeping reconciles/.test(error.message))
  const sends = e.wallet.sent.length
  await e.book.tick()
  assert.equal(e.book.outbox.get('refund', placed.orderId).status, 'sent')
  assert.equal((await e.book.safety.checkSolvency(e.book)).solvent, true)
  assert.equal(e.wallet.sent.length, sends, 'recovery never resends a paid refund')
  assert.deepEqual(checkInvariants(e.db, { book: e.book }), [])
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE owner_pk = ?').get(hex(k.pub)).n, 0)
})
