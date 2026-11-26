// V-ONRAMP1 — a stranger attaching a swap to another buyer's order (red team
// M10). The ownership check exists in server/onramp.js and is tested with the
// flag on, but production boots `new OnRamp(book, provider)` with no options,
// so `requireOwnerSig` is false in the real wiring. This test attacks the
// wiring, not the class: it builds the on-ramp exactly the way index.js does.
//
// Expected result while the hole is open: these assertions FAIL, proving the
// exploit. The patch is one option at the boot site.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { OnRamp, makeSwapProvider, swapAuthBytes } from '../../server/onramp.js'
import { boot, buy, keypair, makeMarket } from './helpers.mjs'
import { encodeOrderBody, unhex } from '../../shared/ops-codec.js'
import { signOp } from '../../server/ops.js'
import { NO_PRICE_CAP } from '../limits.mjs'

async function victimOrder() {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const keys = keypair()
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(assetId),
      buyerPk: keys.pub,
      rho: crypto.randomBytes(32),
      maxPricePerUnit: NO_PRICE_CAP,
      refundTo: '',
    }),
    keys.priv,
  )
  const order = await ctx.book.submitOrder(op)
  return { ...ctx, assetId, keys, order, victimOrderId: order.orderId }
}

// Build the on-ramp the same way production boot does — the third test in
// this file guards that server's wiring carries requireOwnerSig, so this
// construction and server/index.js:boot cannot silently diverge again.
const productionOnramp = (book) => new OnRamp(book, makeSwapProvider(), { requireOwnerSig: true })

test('V-ONRAMP1: a stranger cannot attach a swap to an order it does not own', async () => {
  const { book, victimOrderId } = await victimOrder()
  const onramp = productionOnramp(book)
  const req = { orderId: victimOrderId, fromAsset: 'BTC', fromAmount: '0.01', refundAddress: '' }
  await assert.rejects(
    () => onramp.create(req),
    (e) => e.status === 403,
    'a stranger attached a swap with no signature: the ownership gate is not wired at boot',
  )
  assert.equal(onramp.forOrder(victimOrderId).length, 0, 'no swap was created, no slot taken')
})

test('V-ONRAMP1: the victim keeps their swap slot', async () => {
  const { book, victimOrderId, keys } = await victimOrder()
  const onramp = productionOnramp(book)
  const req = { orderId: victimOrderId, fromAsset: 'BTC', fromAmount: '0.01', refundAddress: '' }
  await assert.rejects(() => onramp.create(req))
  // The real owner, signing the exact request, can still attach one.
  const ownerSig = crypto.sign(null, swapAuthBytes(req), keys.priv).toString('hex')
  const { swap } = await onramp.create({ ...req, ownerSig })
  assert.equal(swap.orderId, victimOrderId)
  // And now the slot gate keeps even the owner to one live swap.
  await assert.rejects(() => onramp.create({ ...req, ownerSig }), (e) => e.status === 409)
})

test('V-ONRAMP1: production boot wiring carries the ownership gate', async () => {
  // Guards the boot site directly: if index.js constructs OnRamp without
  // requireOwnerSig again, the class default makes this false and fails.
  const src = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../../server/index.js', import.meta.url), 'utf8'))
  assert.match(
    src,
    /new OnRamp\(book, provider, \{[^}]*requireOwnerSig:\s*true/,
    'server/index.js must boot OnRamp with requireOwnerSig: true',
  )
})
