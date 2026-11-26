// V-FEE2 — the fee floor under a lying-zero observation history. SimWallet
// reports feeAtomic 0 on every transfer; if the meter ever learned THAT, exit
// fees would drift to zero and every payout would be priced as free. Assert
// the floor always holds.
//
// V-REF1 — referral binding WAS unauthenticated (red team low): a stranger
// could bind a victim key to their code. Fixed 2026-10-15: a book reads its
// referrers only from REFERRAL_BIND ops signed by the referred key, the
// unsigned rows are never read, and the unsigned HTTP route is gone. This
// file proves an unsigned binding earns the attacker nothing.

import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, buy, makeMarket, sell } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { FEES } from '../../server/config.js'

test('V-FEE2: exit fee never drops below its floor no matter how many zero-fee payouts it observed', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  // Generate payouts (sim wallet fees are 0n by construction).
  for (let i = 0; i < 6; i++) {
    const b = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n })
    await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.units, value: b.units })
  }
  const q = ctx.book.exitFeeQuote()
  assert.ok(q.atomic >= FEES.exitAtomic, `exit fee ${q.atomic} fell under the floor ${FEES.exitAtomic}`)
  assert.ok(q.atomic <= FEES.exitAtomic * 40n, `exit fee ${q.atomic} broke the ceiling`)
})

test('V-REF1: an unsigned binding of a victim key earns the attacker nothing, in points or XMR', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const victim = (await import('./helpers.mjs')).keypair()
  const attacker = (await import('./helpers.mjs')).keypair()
  const victimHex = Buffer.from(victim.pub).toString('hex')
  const attackerHex = Buffer.from(attacker.pub).toString('hex')
  const rewards = ctx.book.rewards

  // Attacker mints a code, then writes an UNSIGNED binding of the victim's
  // key straight into the legacy table (no route reaches it any more).
  const code = rewards.codeFor(attackerHex)
  rewards.useCode({ ownerPk: victimHex, code })

  const r = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n, keys: victim })
  assert.ok(r.units > 0n)
  assert.equal(rewards.points(attackerHex), 0n, 'an unsigned binding is never read: no referral points')
  assert.equal(ctx.book.referrals.referrerOf(victimHex), null)
  assert.equal(ctx.book.referrals.owedAtomic(attackerHex), 0n, 'no XMR referral share either')
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
  const intents = ctx.db.prepare("SELECT COUNT(*) AS n FROM payout_intents WHERE kind IN ('reward','referral')").get().n
  assert.equal(intents, 0, 'rewards created a money intent')
})
