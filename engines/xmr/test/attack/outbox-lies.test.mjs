// V-OUT1 — response-lost recovery: the wallet transfer SUCCEEDED but the
// response was lost, so the intent must land 'uncertain', and the restart
// reconciler must find it in the wallet history and mark it 'sent' — once,
// never resending the money.
//
// V-OUT2 — paid payout whose transaction later leaves the chain (reorg of the
// outgoing transfer): 'sent' is terminal by design (money does not move on
// evidence). This test pins the boundary and what the human recovery path is.

import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, buy, makeMarket, sell } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'

test('V-OUT1: a response-lost send is recovered from wallet history, paid exactly once', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const b = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })

  // Sabotage the NEXT transfer so the money moves but the response is lost.
  const wallet = ctx.wallet
  const realTransfer = wallet.transfer.bind(wallet)
  let sabotaged = true
  wallet.transfer = async (args) => {
    if (sabotaged) {
      sabotaged = false
      const sent = await realTransfer(args)
      throw new Error(`the wire died after the transfer left (lost txid ${sent.txid})`)
    }
    return realTransfer(args)
  }

  // The exit pays out via the outbox; with the sabotage it must go uncertain.
  await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.units, value: b.units, payoutTo: 'SIM-out1' })
  const intent = ctx.db.prepare("SELECT * FROM payout_intents WHERE kind = 'exit'").get()
  assert.equal(intent.status, 'uncertain', `expected uncertain, got ${intent.status}`)
  assert.equal(wallet.sent.filter((t) => t.address === 'SIM-out1').length, 1, 'the money DID leave the wallet')

  // Restart reconciliation: it finds the transfer in the history and settles.
  const changed = await ctx.book.outbox.resolve()
  const settled = ctx.db.prepare("SELECT * FROM payout_intents WHERE kind = 'exit'").get()
  assert.equal(settled.status, 'sent', `resolve must settle the interrupted send, got ${settled.status}`)
  assert.ok(settled.txid, 'settled without the wallet txid')
  assert.ok(changed.some((c) => c.kind === 'exit' && c.result.status === 'sent'))

  // Retrying must NOT send the money again.
  const before = wallet.sent.length
  await ctx.book.retryPayouts()
  await ctx.book.outbox.resolve()
  assert.equal(wallet.sent.length, before, 'a recovered intent resent the payout')

  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-OUT2: a sent payout whose transfer later vanishes STAYS sent — recovery is a human decision', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const b = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })
  await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.units, value: b.units, payoutTo: 'SIM-out2' })
  const intent = ctx.db.prepare("SELECT * FROM payout_intents WHERE kind = 'exit'").get()
  assert.equal(intent.status, 'sent')

  // The chain reorged the payout transaction away: the wallet no longer has it.
  ctx.wallet.sent.splice(ctx.wallet.sent.findIndex((t) => t.txid === intent.txid), 1)

  // Reconciliation never un-sends a sent intent, and retry never resends it:
  // "not in the history" is not proof the money did not leave.
  await ctx.book.outbox.resolve()
  await ctx.book.retryPayouts()
  const after = ctx.db.prepare("SELECT * FROM payout_intents WHERE kind = 'exit'").get()
  assert.equal(after.status, 'sent', `sent row must be terminal, got ${after.status}`)
  assert.equal(after.txid, intent.txid, 'the txid of record must not be rewritten by a vanish')
  assert.equal(ctx.wallet.sent.filter((t) => t.address === 'SIM-out2').length, 0, 'no silent re-send')

  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
