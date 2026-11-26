// Platform earnings sweep: kept platform fees move into the operator's
// balance, never more than the live surplus minus a buffer, never twice.
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeMarket, buy } from './attack/helpers.mjs'
import { XMR, balBoot, balanceOf, keypair, pkOf } from './balances-helpers.mjs'
import { checkInvariants, summarize } from '../audit/invariants.mjs'

test('sweep moves kept platform fees to the owner balance, capped by surplus, idempotent', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  for (let i = 0; i < 3; i++) await buy({ ...env, assetId, atomic: XMR, keys: keypair() })
  const owner = keypair()
  const ownerPk = pkOf(owner)
  const kept = env.book.revenue.bySource().total.keptAtomic
  assert.ok(kept > 0n, 'trades paid platform fees')
  const before = env.book.liabilitiesAtomic()

  const r = await env.book.balances.sweepPlatformEarnings({ ownerPk, bufferAtomic: 0n })
  assert.ok(r.movedAtomic > 0n && r.movedAtomic <= kept)
  assert.equal(balanceOf(env, owner), r.movedAtomic)
  assert.equal(env.book.liabilitiesAtomic() - before, r.movedAtomic, 'the swept amount is now owed to the owner balance')
  const s = await env.book.safety.liveSolvency(env.book)
  assert.equal(s.solvent, true, 'the book is still covered')

  const again = await env.book.balances.sweepPlatformEarnings({ ownerPk, bufferAtomic: 0n })
  assert.equal(again.movedAtomic, 0n, 'nothing is swept twice')

  const huge = await env.book.balances.sweepPlatformEarnings({ ownerPk, bufferAtomic: 10_000n * XMR })
  assert.equal(huge.movedAtomic, 0n, 'a buffer above the surplus moves nothing')
  await assert.rejects(env.book.balances.sweepPlatformEarnings({ ownerPk: 'nope' }), /no owner balance key/)
  assert.deepEqual(checkInvariants(env.db, { book: env.book }), [], summarize(checkInvariants(env.db, { book: env.book })))
})
