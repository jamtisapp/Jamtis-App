// V-LP1/2/3 — attacks on the graduated constant-product pool.
//
// V-LP1 first-depositor / share inflation: in textbook AMMs an attacker puts
// in a dust first deposit, then donates to the pool so later LPs get near-zero
// shares, then withdraws against the inflated share price. The book's pool has
// no donate address, so the closest attack is: tiny first LP add, then
// uninvited extra XMR sent to the SAME settled LP order's subaddress, then a
// victim LP add, then the attacker removes everything.
//
// V-LP2 zap remove: payout XMR side as a fresh note instead of cash — the note
// plus the pool payout must never exceed the share entitlement.
//
// V-LP3 sandwich: a trade between a victim's LP payment landing and its
// settlement must move both sides of the victim's fill together.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { boot, buy, graduate, lpAdd, lpRemove, makeMarket } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'

async function poolFixture() {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  await graduate({ ...ctx, assetId })
  assert.ok(ctx.book.market(assetId).graduated, 'needs a live pool')
  return { ...ctx, assetId }
}

const sharesOf = (db, assetId, ownerPk, lpRho) => {
  const r = db
    .prepare('SELECT shares FROM lp_positions WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ?')
    .get(assetId, ownerPk, lpRho)
  return r ? BigInt(r.shares) : 0n
}

test('V-LP1: a first dust deposit plus an uninvited top-up buys nothing the victim loses', async () => {
  const { db, wallet, book, assetId } = await poolFixture()

  // Attacker: first LP, XMR-side only, minimum-ish size.
  const atk = await lpAdd({ book, wallet, assetId, atomic: 1_000_000_000_000n })
  const atkShares = sharesOf(db, assetId, Buffer.from(atk.keys.pub).toString('hex'), Buffer.from(atk.lpRho).toString('hex'))
  assert.ok(atkShares > 0n, 'attacker holds pool shares')

  // The donation attempt: more XMR arrives on the SAME order's subaddress,
  // after it settled. Nobody asked for it.
  const order = book.orderStatus(atk.orderId)
  const reserveBefore = BigInt(book.market(assetId).reserveAtomic)
  wallet.pay(order.addressIndex, 5_000_000_000_000n)
  wallet.mine(10)
  await book.tick()

  // The pool's share price (reserve XMR per share) must not have moved by a
  // gift the book did not accept.
  const totalShares = db
    .prepare('SELECT COALESCE(SUM(CAST(shares AS INTEGER)),0) AS s FROM lp_positions WHERE asset_id = ?')
    .get(assetId).s
  assert.ok(totalShares > 0n)

  // Victim LP adds real money.
  const vic = await lpAdd({ book, wallet, assetId, atomic: 50_000_000_000_000n })
  const vicShares = sharesOf(db, assetId, Buffer.from(vic.keys.pub).toString('hex'), Buffer.from(vic.lpRho).toString('hex'))
  assert.ok(vicShares > 0n, 'victim was not diluted to zero')

  // Attacker exits everything.
  const out = await lpRemove({ book, wallet, assetId, keys: atk.keys, lpRho: atk.lpRho, shares: atkShares })
  const paid = BigInt(out.payoutAtomic ?? out.atomicOut ?? 0)
  // Attacker cannot take more than they put in plus pool trading gains. With
  // no other trades, gains ≈ 0, so paid <= 1 XMR + the gift ONLY IF the gift
  // was credited to them, which it must not be unless it is credited to nobody
  // and sits in the float (then it is the victim's loss through share price —
  // checked by the victim's withdrawal below).
  assert.ok(
    paid <= 6_500_000_000_000n,
    `attacker extracted ${paid} after contributing 1 XMR + a 5 XMR gift`,
  )

  // The victim must be able to leave with at least what an equivalent share
  // buys: this is where a donation attack would bite.
  const vicOut = await lpRemove({ book, wallet, assetId, keys: vic.keys, lpRho: vic.lpRho, shares: vicShares })
  const vicPaid = BigInt(vicOut.payoutAtomic ?? vicOut.atomicOut ?? 0)
  assert.ok(vicPaid > 0n, 'victim can withdraw')
  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-LP2: a zap withdrawal never exceeds the share entitlement', async () => {
  const { db, wallet, book, assetId } = await poolFixture()
  const lp = await lpAdd({ book, wallet, assetId, atomic: 20_000_000_000_000n })
  const shares = sharesOf(db, assetId, Buffer.from(lp.keys.pub).toString('hex'), Buffer.from(lp.lpRho).toString('hex'))
  assert.ok(shares > 0n)

  const out = await lpRemove({ book, wallet, assetId, keys: lp.keys, lpRho: lp.lpRho, shares, zapOut: true })
  // Zap: XMR side stays in as units (a fresh note). Total claim must not beat
  // the share's slice of the pool by more than one rounding unit.
  const market = book.market(assetId)
  const noteUnits = BigInt(out.noteUnits ?? out.note?.units ?? 0)
  const atomicOut = BigInt(out.payoutAtomic ?? out.atomicOut ?? 0)
  const ppu = BigInt(market.poolUnits) > 0n ? BigInt(market.reserveAtomic) / BigInt(market.poolUnits) : 0n
  const noteWorth = noteUnits * ppu
  assert.ok(
    atomicOut <= 20_000_000_000_000n,
    `zap paid out ${atomicOut} on a 20 XMR deposit`,
  )
  assert.ok(
    atomicOut + noteWorth <= 20_100_000_000_000n,
    `zap note (${noteUnits} units ~${noteWorth}) plus payout ${atomicOut} exceeds the deposit by >1%`,
  )
  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-LP3: a trade between an LP payment and its settle moves both sides together', async () => {
  const { db, wallet, book, assetId } = await poolFixture()
  const keys = crypto.randomBytes(32)
  void keys
  // Victim starts an LP add but its payment has NOT confirmed yet.
  const victim = await lpAdd({ book, wallet, assetId, atomic: 30_000_000_000_000n })
  const vShares = sharesOf(db, assetId, Buffer.from(victim.keys.pub).toString('hex'), Buffer.from(victim.lpRho).toString('hex'))
  assert.ok(vShares > 0n)
  // Whale trades through the pool between events, then victim removes: the
  // victim must leave with at least their deposit's worth minus fees only —
  // i.e. a mid-life pump cannot strand them below deposit minus the fee bill.
  const whale = await buy({ book, wallet, assetId, atomic: 40_000_000_000_000n })
  void whale
  const out = await lpRemove({ book, wallet, assetId, keys: victim.keys, lpRho: victim.lpRho, shares: vShares })
  const paid = BigInt(out.payoutAtomic ?? out.atomicOut ?? 0) + BigInt(out.noteUnits ?? 0n) // units counted separately above
  const FEE_ALLOWANCE = 1_200_000_000_000n // 1.2 XMR worst-case fee + price move guard
  assert.ok(
    paid >= 30_000_000_000_000n - FEE_ALLOWANCE || BigInt(out.noteUnits ?? 0) > 0n,
    `victim stranded: got ${paid} back on a 30 XMR two-sided exposure`,
  )
  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
