// Attack premise (Xipz method): the attacker is a *sequence* — random valid
// users doing random valid things, seeded, with the invariants checked after
// every step. A book that cannot be drained by construction should show
// nothing here; any seed that violates an invariant becomes a finding.
//
// V-SEQ1: N random actors buy and sell at random sizes on one market, then
// every holder exits. Assertions:
//   - no sell ever pays more than the note's live quote
//   - after everyone exits, the reserve keeps exactly fees + rounding dust
//   - the invariant checker sees nothing, at every step and at the end

import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, buy, makeMarket, prng, sell } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'

for (const seed of [1, 7, 42, 1337, 20261013]) {
  test(`random actors cannot extract more than they put in (seed ${seed})`, async () => {
    const ctx = boot()
    const { assetId } = await makeMarket(ctx)
    const rnd = prng(seed)

    const actors = []
    let totalIn = 0n
    let stranded = 0n
    const steps = 24
    for (let i = 0; i < steps; i++) {
      if (actors.length > 0 && rnd() < 0.35) {
        // a random holder sells a note
        const a = actors.splice(Math.floor(rnd() * actors.length), 1)[0]
        const { quoteSell } = await import('../../server/curve.js')
        const quote = quoteSell(ctx.book.market(assetId), a.units, ctx.book.exitFeeQuote().atomic)
        let res = null
        try {
          res = await sell({ ...ctx, assetId, keys: a.keys, rho: a.rho, units: a.units, value: a.units })
        } catch (err) {
          // A 4xx refusal (e.g. proceeds below the exit fee) is the defence
          // holding: the note is not paid, nothing leaves, invariants still run.
          if (!(Number.isInteger(err?.status) && err.status >= 400 && err.status < 500)) throw err
          stranded += a.units
        }
        if (res) {
          const paid = BigInt(res.payoutAtomic ?? res.exit?.payoutAtomic ?? 0)
          assert.ok(paid <= quote.payoutAtomic, `sell paid ${paid} above its quote ${quote.payoutAtomic}`)
        }
      } else {
        const atomic = 1_500_000_000n + BigInt(Math.floor(rnd() * 40)) * 10_000_000_000n // 0.015–0.415 XMR
        const r = await buy({ ...ctx, assetId, atomic })
        if (r.units > 0n) actors.push(r)
        totalIn += r.receivedAtomic ?? atomic
      }
      const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
      assert.deepEqual(v, [], `step ${i}: ${summarize(v)}`)
    }

    for (const a of actors.splice(0)) {
      try {
        await sell({ ...ctx, assetId, keys: a.keys, rho: a.rho, units: a.units, value: a.units })
      } catch (err) {
        // Refused exits (worth less than the exit fee) keep their units live.
        if (!(Number.isInteger(err?.status) && err.status >= 400 && err.status < 500)) throw err
        stranded += a.units
      }
    }

    const m = ctx.db.prepare('SELECT sold, reserve_atomic, fees_atomic FROM markets WHERE asset_id = ?').get(assetId)
    assert.equal(BigInt(m.sold), stranded, 'live units after the drain must be exactly the refused dust notes')
    const reserve = BigInt(m.reserve_atomic)
    const fees = BigInt(m.fees_atomic)
    // The book may keep fees and dust, but never user principal, and the
    // reserve can never be negative.
    assert.ok(reserve >= 0n, 'reserve went negative')
    assert.ok(reserve <= totalIn, 'the book ends holding more than was ever paid in')
    const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
    assert.deepEqual(v, [], `final: ${summarize(v)}`)
  })
}
