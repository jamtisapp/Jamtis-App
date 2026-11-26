// What does an escrowed launch cost the people it protects?
//
// The promise is simple: miss the goal and every buyer gets their money back.
// `#refundEscrow` keeps it, minus one network fee per buyer, and voids the
// notes. Three things worth knowing before making escrow a recommended default:
//
//   1. how much of a buyer's money actually comes back, once the flat exit fee
//      has been taken off each refund
//   2. how often a buyer is told "no refund address" or "too small to refund",
//      which turns their money into a recorded debt rather than a payment
//   3. what the goal being unreachable does to the market that is still open,
//      because holdings cannot be sold while the outcome is undecided
//
// Measured (engine): outcome, refunds paid, refunds blocked, exits refused.
// Assumed (model): trade sizes and the rate of arrival, which decide whether
// the goal is reached at all.

import { ESCROW_DEFAULTS } from '../../server/config.js'
import { runWorld } from '../lib/metrics.js'
import { flatten } from './fee-sweep.mjs'
import { heading, pct, table, writeArtifacts, writeCsv, xmr } from '../lib/report.js'

export const meta = {
  name: 'escrow',
  question: 'What does a failed escrow launch cost its buyers?',
  decides: 'ESCROW_DEFAULTS.goalUnits and deadlineBlocks',
}

function inspectEscrow(world) {
  const market = world.book.market(world.assetId)
  const rows = world.db
    .prepare('SELECT status, reason, received_atomic, refund_atomic FROM orders WHERE asset_id = ?')
    .all(world.assetId)
  const paidIn = rows.reduce((s, r) => s + BigInt(r.received_atomic), 0n)
  // Only refunds the FAILED LAUNCH caused. An order refunded for being under
  // the minimum, or for breaching its own price limit, is an ordinary refund
  // and counting it here would flatter the promise being measured.
  const refunded = rows
    .filter((r) => r.status === 'refunded' && /did not reach its goal/.test(r.reason))
    .reduce((s, r) => s + BigInt(r.refund_atomic), 0n)
  const blocked = rows.filter((r) => r.status === 'refund_blocked')
  const failedRefunds = rows.filter((r) => r.status === 'refund_failed')
  // The promise is "every buyer gets their money back", so the denominator is
  // what the buyers who were refunded had actually paid in, not the whole book.
  const owedToRefunded = rows
    .filter((r) => r.status === 'refunded' && /did not reach its goal/.test(r.reason))
    .reduce((s, r) => s + BigInt(r.received_atomic), 0n)

  return {
    outcome: market.outcome || 'undecided',
    paidInAtomic: paidIn,
    owedToRefundedAtomic: owedToRefunded,
    refundedAtomic: refunded,
    returnedShare: owedToRefunded > 0n ? Number((refunded * 10_000n) / owedToRefunded) / 10_000 : null,
    refundBlocked: blocked.length,
    refundBlockedAtomic: blocked.reduce((s, r) => s + BigInt(r.received_atomic), 0n),
    refundFailed: failedRefunds.length,
  }
}

export async function run({ seeds = 3, days = 8, agents = 120, quick = false }) {
  const ticks = Math.max(80, Math.round(days * 144))
  const blocksPerTick = 5
  const runBlocks = ticks * blocksPerTick

  // Deadlines expressed relative to the run, so both outcomes are reachable.
  // A deadline that always passes, or never does, measures nothing.
  const ARMS = [
    { name: 'goal 40k, deadline mid-run', goalUnits: 40_000n, deadlineBlocks: Math.round(runBlocks * 0.5) },
    { name: 'goal 100k (shipped), mid-run', goalUnits: ESCROW_DEFAULTS.goalUnits, deadlineBlocks: Math.round(runBlocks * 0.5) },
    { name: 'goal 180k, mid-run', goalUnits: 180_000n, deadlineBlocks: Math.round(runBlocks * 0.5) },
    // Deliberately out of reach before the deadline, because the refund path is
    // the half of escrow nobody exercises until the day it matters.
    { name: 'goal 199k, deadline at 5%', goalUnits: 199_000n, deadlineBlocks: Math.round(runBlocks * 0.05) },
  ]

  const rows = []
  const raw = []

  for (const arm of ARMS) {
    const runs = []
    for (let seed = 1; seed <= seeds; seed++) {
      const result = await runWorld(
        {
          label: `escrow-${arm.goalUnits}-${arm.deadlineBlocks}-seed-${seed}`,
          seed,
          agents,
          ticks,
          blocksPerTick,
          sampleEvery: quick ? 20 : 40,
          market: {
            name: 'Escrowed',
            symbol: 'ESC',
            modes: { settlement: 'escrow' },
            escrow: { goalUnits: arm.goalUnits, deadlineBlocks: arm.deadlineBlocks },
          },
        },
        inspectEscrow,
      )
      runs.push(result)
      raw.push({ ...flatten(result, { arm: arm.name, seed }), ...result.extra })
    }

    const avg = (get) => runs.reduce((s, r) => s + Number(get(r) ?? 0), 0) / runs.length
    const failedRuns = runs.filter((r) => r.engine.outcome === 'failed')
    const returnedShares = failedRuns
      .map((r) => r.extra.returnedShare)
      .filter((v) => v !== null && v !== undefined)

    rows.push({
      arm: arm.name,
      failed: `${failedRuns.length}/${runs.length}`,
      paidInXmr: xmr(BigInt(Math.round(avg((r) => r.extra.paidInAtomic)))),
      refundedXmr: xmr(BigInt(Math.round(avg((r) => r.extra.refundedAtomic)))),
      returned:
        returnedShares.length === 0
          ? 'n/a — never failed'
          : pct(returnedShares.reduce((s, v) => s + v, 0) / returnedShares.length, 3),
      blocked: avg((r) => r.extra.refundBlocked).toFixed(1),
      refusedSells: avg((r) => r.model.sellsRefused).toFixed(0),
      owedXmr: xmr(BigInt(Math.round(avg((r) => r.engine.offBookOwedAtomic)))),
    })
  }

  console.log(heading('Escrowed launches'))
  console.log(
    table(rows, [
      { label: 'arm', value: (r) => r.arm },
      { label: 'failed', value: (r) => r.failed },
      { label: 'paid in XMR', value: (r) => r.paidInXmr },
      { label: 'refunded XMR', value: (r) => r.refundedXmr },
      { label: 'share returned', value: (r) => r.returned },
      { label: 'refunds blocked', value: (r) => r.blocked },
      { label: 'exits refused', value: (r) => r.refusedSells },
    ]),
  )
  console.log(`
"share returned" is the promise, measured. It cannot reach 100% while a flat
network fee is deducted from every refund, so the gap is the exact price of a
failed launch to the people who funded it — per buyer, not per launch.

"exits refused" counts sales the engine blocked because the outcome was still
undecided. That is the mode working as designed, and it is also the cost: money
that cannot be withdrawn for as long as the deadline runs.

engine: every column. model: whether the goal was reachable at all.`)

  return {
    artifacts: [
      writeArtifacts('escrow', { meta, rows, raw }),
      writeCsv('escrow', raw),
    ].filter(Boolean),
  }
}
