// Dividends, using the magnified-per-share model ported from the EVM
// distributor. The tests below are the ones that would catch somebody being
// paid for a distribution that happened before they held anything, or losing
// entitlement they had already earned.

import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../server/db.js'
import { Dividends, MAGNITUDE } from '../server/dividends.js'

const ASSET = 'aa'.repeat(32)
const A = '11'.repeat(32)
const B = '22'.repeat(32)
const C = '33'.repeat(32)

const fresh = () => new Dividends(openDb(':memory:'))

test('a distribution splits by units held', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.setUnits({ assetId: ASSET, ownerPk: B, units: 300 })

  d.distribute({ assetId: ASSET, amountAtomic: 4_000_000n })

  assert.equal(d.claimable(ASSET, A), 1_000_000n)
  assert.equal(d.claimable(ASSET, B), 3_000_000n)
})

test('buying AFTER a distribution earns nothing from it', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })

  // B shows up late.
  d.setUnits({ assetId: ASSET, ownerPk: B, units: 100 })

  assert.equal(d.claimable(ASSET, A), 1_000_000n, 'the holder at the time keeps it all')
  assert.equal(d.claimable(ASSET, B), 0n, 'a latecomer must not be paid retroactively')
})

test('selling does not forfeit what was already earned', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })

  d.setUnits({ assetId: ASSET, ownerPk: A, units: 0 })

  assert.equal(
    d.claimable(ASSET, A),
    1_000_000n,
    'entitlement earned while holding survives selling the position',
  )
})

test('a holder who sells then rebuys is not double-paid', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 0 })
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })

  assert.equal(d.claimable(ASSET, A), 1_000_000n, 'still exactly one distribution owed')
})

test('changing a holding mid-stream splits later distributions correctly', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.setUnits({ assetId: ASSET, ownerPk: B, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 2_000_000n }) // 1m each

  d.setUnits({ assetId: ASSET, ownerPk: A, units: 300 }) // A now holds 3/4
  d.distribute({ assetId: ASSET, amountAtomic: 4_000_000n }) // 3m to A, 1m to B

  assert.equal(d.claimable(ASSET, A), 4_000_000n)
  assert.equal(d.claimable(ASSET, B), 2_000_000n)
})

test('money arriving before anyone holds anything is parked, not lost', () => {
  const d = fresh()
  const first = d.distribute({ assetId: ASSET, amountAtomic: 5_000_000n })
  assert.equal(first.credited, 0n)
  assert.equal(first.parked, 5_000_000n)

  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 0n })
  assert.equal(d.claimable(ASSET, A), 0n, 'a zero distribution does not flush the park')

  d.distribute({ assetId: ASSET, amountAtomic: 1n })
  assert.ok(
    d.claimable(ASSET, A) >= 5_000_000n,
    'the parked amount joins the first real distribution',
  )
})

test('nothing is created out of rounding', () => {
  const d = fresh()
  // Three holders and an amount that does not divide cleanly.
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 1 })
  d.setUnits({ assetId: ASSET, ownerPk: B, units: 1 })
  d.setUnits({ assetId: ASSET, ownerPk: C, units: 1 })

  let handedIn = 0n
  for (const amount of [1_000n, 7n, 999_999n, 3n, 1n]) {
    d.distribute({ assetId: ASSET, amountAtomic: amount })
    handedIn += amount
  }

  const owedToHolders =
    d.claimable(ASSET, A) + d.claimable(ASSET, B) + d.claimable(ASSET, C)
  const parked = d.pot(ASSET).undistributed

  assert.ok(
    owedToHolders + parked <= handedIn,
    `holders owed ${owedToHolders} plus parked ${parked} exceeds the ${handedIn} handed in`,
  )
})

test('totalOwed is an upper bound, which is what makes it a safe solvency test', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 7 })
  d.setUnits({ assetId: ASSET, ownerPk: B, units: 11 })
  d.setUnits({ assetId: ASSET, ownerPk: C, units: 13 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_003n })

  const real = d.claimable(ASSET, A) + d.claimable(ASSET, B) + d.claimable(ASSET, C)
  const bound = d.totalOwed(ASSET)
  assert.ok(bound >= real, `bound ${bound} must be at least the real sum ${real}`)
})

test('a claim is settled once and cannot be repeated', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })

  const claim = d.claim({ assetId: ASSET, ownerPk: A, address: '4addr' })
  assert.equal(claim.amount, 1_000_000n)
  assert.equal(d.claimable(ASSET, A), 0n)
  assert.throws(() => d.claim({ assetId: ASSET, ownerPk: A, address: '4addr' }), /nothing to claim/)
})

test('a claim below the floor is refused rather than paid at a loss', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 100n })
  assert.throws(
    () => d.claim({ assetId: ASSET, ownerPk: A, address: '4addr', minAtomic: 500_000n }),
    /below the 500000 floor/,
  )
  assert.equal(d.claimable(ASSET, A), 100n, 'a refused claim leaves the entitlement intact')
})

test('a claim must name a destination', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 1 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000n })
  assert.throws(() => d.claim({ assetId: ASSET, ownerPk: A, address: '' }), /must name where/)
})

test('a failed payout is reversed, not silently swallowed', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })
  const claim = d.claim({ assetId: ASSET, ownerPk: A, address: '4addr' })

  assert.equal(d.claimable(ASSET, A), 0n)
  assert.equal(d.unclaim(claim.id), true)
  assert.equal(d.claimable(ASSET, A), 1_000_000n, 'the holder is owed it again')
  assert.equal(d.unclaim(claim.id), false, 'reversing twice must not credit twice')
})

test('a paid payout cannot be reversed', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })
  const claim = d.claim({ assetId: ASSET, ownerPk: A, address: '4addr' })
  d.settlePayout({ id: claim.id, txid: 'abc', status: 'paid' })
  assert.equal(d.unclaim(claim.id), false)
})

test('distribution stays O(1) with many holders', () => {
  // Measures what the name claims — that cost does not grow with holders —
  // rather than an absolute wall-clock limit. The earlier version asserted
  // "under 50ms at 2000 holders" and failed at random whenever the machine
  // was busy (240ms once, with a regtest daemon and five wallets running).
  // Comparing 200 against 2000 holders cancels the machine out: O(1) gives a
  // ratio near 1, O(n) near 10. Best-of-several removes scheduling noise.
  const bestMicros = (holders) => {
    let best = Infinity
    for (let run = 0; run < 7; run++) {
      const d = fresh()
      for (let i = 0; i < holders; i++) {
        d.setUnits({ assetId: ASSET, ownerPk: String(i).padStart(64, '0'), units: 10 })
      }
      const started = process.hrtime.bigint()
      d.distribute({ assetId: ASSET, amountAtomic: BigInt(holders) * 10_000n })
      best = Math.min(best, Number(process.hrtime.bigint() - started) / 1000)
    }
    return best
  }
  const small = bestMicros(200)
  const large = bestMicros(2_000)
  assert.ok(
    large < small * 3 + 500,
    `10x the holders cost ${(large / small).toFixed(1)}x the time (${small.toFixed(0)}us vs ${large.toFixed(0)}us): not O(1)`,
  )

  const d = fresh()
  for (let i = 0; i < 2_000; i++) {
    d.setUnits({ assetId: ASSET, ownerPk: String(i).padStart(64, '0'), units: 10 })
  }
  d.distribute({ assetId: ASSET, amountAtomic: 20_000_000n })
  assert.equal(d.claimable(ASSET, String(0).padStart(64, '0')), 10_000n)
  assert.equal(d.claimable(ASSET, String(1999).padStart(64, '0')), 10_000n)
})

test('the magnitude scale actually preserves small distributions', () => {
  const d = fresh()
  // A tiny amount across many units would floor to zero without scaling.
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 1_000_000 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })
  assert.equal(d.claimable(ASSET, A), 1_000_000n)
  assert.ok(MAGNITUDE > 1n)
})

// ---------------------------------------------------------------- ported guards
//
// These cases come from BescDividendDistributor.t.sol in the dominoIndex EVM
// work. The test names there read as a catalogue of production incidents, and
// none of these concepts existed in my original design.

test('an insolvent pot refuses to distribute or pay', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })

  // The pot is supposed to hold 1,000,000. Somebody took most of it.
  assert.throws(
    () => d.distribute({ assetId: ASSET, amountAtomic: 1n, heldAtomic: 10n }),
    /Refusing to operate on an insolvent pot/,
  )
  assert.throws(
    () => d.claim({ assetId: ASSET, ownerPk: A, address: '4addr', heldAtomic: 10n }),
    /Refusing to operate on an insolvent pot/,
  )
})

test('a healthy pot passes the solvency check', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })
  const check = d.assertSolvent(ASSET, 1_000_000n)
  assert.equal(check.owed, 1_000_000n)
  assert.equal(check.surplus, 0n)
})

test('surplus is takeable, holder entitlement never is', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })

  // Someone sent 250,000 extra to the pot by mistake.
  assert.equal(d.rescuableSurplus(ASSET, 1_250_000n), 250_000n)
  // Exactly enough to cover holders: nothing is takeable.
  assert.equal(d.rescuableSurplus(ASSET, 1_000_000n), 0n)
  // Less than owed: still nothing, and never negative.
  assert.equal(d.rescuableSurplus(ASSET, 10n), 0n)
})

test('surplus shrinks correctly after a partial claim', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.setUnits({ assetId: ASSET, ownerPk: B, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 2_000_000n })

  d.claim({ assetId: ASSET, ownerPk: A, address: '4addr' })
  // A took 1,000,000, so the pot should hold 1,000,000 and owe B 1,000,000.
  assert.equal(d.rescuableSurplus(ASSET, 1_000_000n), 0n, 'B must still be fully covered')
  assert.equal(d.rescuableSurplus(ASSET, 1_400_000n), 400_000n)
})

test('fuzz: taking the surplus can never breach what holders are owed', () => {
  // The EVM suite fuzzes this precisely because "just take the leftover" is
  // where an operator quietly takes somebody's dividend.
  let seed = 20260928n
  const rand = (max) => {
    seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n)
    return (seed >> 33n) % max
  }

  for (let i = 0; i < 300; i++) {
    const d = fresh()
    const ua = rand(1_000n) + 1n
    const ub = rand(1_000n) + 1n
    const fund = rand(10_000_000n) + 1n
    const stray = rand(5_000_000n)

    d.setUnits({ assetId: ASSET, ownerPk: A, units: ua })
    d.setUnits({ assetId: ASSET, ownerPk: B, units: ub })
    d.distribute({ assetId: ASSET, amountAtomic: fund })

    const held = fund + stray
    const surplus = d.rescuableSurplus(ASSET, held)
    const owed = d.totalOwed(ASSET)
    const realEntitlement = d.claimable(ASSET, A) + d.claimable(ASSET, B)

    assert.ok(surplus <= stray, `surplus ${surplus} exceeded the stray ${stray}`)
    assert.ok(held - surplus >= owed, 'taking the surplus left less than is owed')
    assert.ok(
      held - surplus >= realEntitlement,
      'taking the surplus left less than holders can actually claim',
    )
  }
})

test('a pause stops money moving but not share accounting', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })

  d.setPaused(ASSET, true, 'investigating')
  assert.equal(d.isPaused(ASSET), true)
  assert.throws(() => d.distribute({ assetId: ASSET, amountAtomic: 1n }), /paused: investigating/)
  assert.throws(() => d.claim({ assetId: ASSET, ownerPk: A, address: '4addr' }), /paused/)

  // Holdings must keep tracking through a pause, or unpausing would pay people
  // for a period they did not hold through.
  d.setUnits({ assetId: ASSET, ownerPk: B, units: 100 })
  assert.equal(d.share(ASSET, B).units, 100n)
})

test('unpausing restores every entitlement intact', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 1_000_000n })
  const before = d.claimable(ASSET, A)

  d.setPaused(ASSET, true, 'drill')
  d.setPaused(ASSET, false)

  assert.equal(d.isPaused(ASSET), false)
  assert.equal(d.claimable(ASSET, A), before, 'a pause must not alter what anyone is owed')
  const claim = d.claim({ assetId: ASSET, ownerPk: A, address: '4addr' })
  assert.equal(claim.amount, before)
})

test('total claimed never exceeds total distributed', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 3 })
  d.setUnits({ assetId: ASSET, ownerPk: B, units: 5 })
  for (const amount of [1_000n, 99n, 123_456n, 7n]) {
    d.distribute({ assetId: ASSET, amountAtomic: amount })
  }
  d.claim({ assetId: ASSET, ownerPk: A, address: '4a' })
  d.claim({ assetId: ASSET, ownerPk: B, address: '4b' })

  const pot = d.pot(ASSET)
  assert.ok(
    pot.totalClaimed <= pot.totalDistributed,
    `claimed ${pot.totalClaimed} exceeded distributed ${pot.totalDistributed}`,
  )
})

test('owed falls by exactly what was settled', () => {
  const d = fresh()
  d.setUnits({ assetId: ASSET, ownerPk: A, units: 100 })
  d.setUnits({ assetId: ASSET, ownerPk: B, units: 100 })
  d.distribute({ assetId: ASSET, amountAtomic: 2_000_000n })

  const before = d.totalOwed(ASSET)
  const claim = d.claim({ assetId: ASSET, ownerPk: A, address: '4addr' })
  assert.equal(d.totalOwed(ASSET), before - claim.amount)
})
