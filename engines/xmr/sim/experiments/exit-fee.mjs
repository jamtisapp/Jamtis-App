// Is a flat 0.0005 XMR exit fee defensible, and who pays it?
//
// `config.js` already says a flat charge is wrong in principle, because Monero
// network fees move and a fixed number is a bet that they never spike. The
// unmeasured half is the other direction: a flat fee is REGRESSIVE. It is the
// whole of a small holder's proceeds and a rounding error to a whale, and the
// same constant decides when a refund is "too small to send on chain" and so
// becomes an undeliverable obligation instead of the buyer's money.
//
// Measured (engine): exit fee as a share of each payout, exits refused because
// proceeds do not cover the fee, refunds blocked as too small, residue owed.
// Assumed (model): only which sizes people trade in.

import { runWorld } from '../lib/metrics.js'
import { flatten } from './fee-sweep.mjs'
import { heading, pct, table, writeArtifacts, writeCsv, xmr } from '../lib/report.js'

export const meta = {
  name: 'exit-fee',
  question: 'Who actually pays the flat 0.0005 XMR exit fee?',
  decides: 'FEES.exitAtomic (currently 500000000)',
}

const LEVELS = [
  { exitAtomic: 0n, note: 'no exit fee at all' },
  { exitAtomic: 100_000_000n, note: '0.0001 XMR, roughly one real network fee' },
  { exitAtomic: 500_000_000n, note: '0.0005 XMR, shipped' },
  { exitAtomic: 2_000_000_000n, note: '0.002 XMR, a congested chain' },
  { exitAtomic: 10_000_000_000n, note: '0.01 XMR, a fee spike' },
]

/** Ask the book directly what every exit it performed actually cost. */
function inspectExits(world) {
  const exits = world.db
    .prepare('SELECT gross_atomic, fee_atomic, payout_atomic, status FROM exits WHERE asset_id = ?')
    .all(world.assetId)
    .map((r) => ({
      gross: BigInt(r.gross_atomic),
      fee: BigInt(r.fee_atomic),
      payout: BigInt(r.payout_atomic),
      status: r.status,
    }))
  const blocked = world.db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(CAST(received_atomic AS INTEGER)),0) AS a FROM orders WHERE asset_id = ? AND status = 'refund_blocked'")
    .get(world.assetId)

  const shares = exits
    .filter((e) => e.gross > 0n)
    .map((e) => Number((e.fee * 10_000n) / e.gross))
    .sort((a, b) => a - b)

  const at = (q) => (shares.length === 0 ? 0 : shares[Math.min(shares.length - 1, Math.floor(q * shares.length))])

  return {
    exits: exits.length,
    feeShareMedianBps: at(0.5),
    feeShareWorstBps: shares.at(-1) ?? 0,
    feeShareP90Bps: at(0.9),
    smallestPayoutAtomic: exits.reduce((m, e) => (m === null || e.payout < m ? e.payout : m), null),
    refundBlockedCount: blocked.n,
    refundBlockedAtomic: BigInt(blocked.a ?? 0),
  }
}

export async function run({ seeds = 3, days = 10, agents = 120, quick = false }) {
  const ticks = Math.max(50, Math.round(days * 144))
  const rows = []
  const raw = []

  for (const level of LEVELS) {
    const runs = []
    for (let seed = 1; seed <= seeds; seed++) {
      const result = await runWorld(
        {
          label: `exit-${level.exitAtomic}-seed-${seed}`,
          seed,
          agents,
          ticks,
          blocksPerTick: 5,
          sampleEvery: quick ? 10 : 20,
          fees: { exitAtomic: level.exitAtomic },
          market: { name: 'Exit Fee', symbol: 'EXIT' },
        },
        inspectExits,
      )
      runs.push(result)
      raw.push({ ...flatten(result, { exitAtomic: level.exitAtomic, seed }), ...result.extra })
    }

    const sum = (get) => runs.reduce((s, r) => s + Number(get(r)), 0)
    const avg = (get) => sum(get) / runs.length

    rows.push({
      note: level.note,
      exitXmr: xmr(level.exitAtomic),
      exits: avg((r) => r.extra.exits).toFixed(0),
      medianShare: `${(avg((r) => r.extra.feeShareMedianBps) / 100).toFixed(2)}%`,
      worstShare: `${(avg((r) => r.extra.feeShareWorstBps) / 100).toFixed(2)}%`,
      refusedSells: avg((r) => r.model.sellsRefused).toFixed(1),
      blocked: avg((r) => r.extra.refundBlockedCount).toFixed(1),
      owedXmr: xmr(BigInt(Math.round(avg((r) => Number(r.engine.offBookOwedAtomic))))),
      revenueXmr: xmr(BigInt(Math.round(avg((r) => Number(r.engine.operatorFeesAtomic))))),
    })
  }

  console.log(heading('Flat exit fee'))
  console.log(
    table(rows, [
      { label: 'exit fee XMR', value: (r) => r.exitXmr },
      { label: 'exits', value: (r) => r.exits },
      { label: 'median share of proceeds', value: (r) => r.medianShare },
      { label: 'worst share', value: (r) => r.worstShare },
      { label: 'exits refused', value: (r) => r.refusedSells },
      { label: 'refunds blocked', value: (r) => r.blocked },
      { label: 'owed off book XMR', value: (r) => r.owedXmr },
      { label: 'operator XMR', value: (r) => r.revenueXmr },
    ]),
  )
  console.log(`
"median share of proceeds" is the flat fee expressed as a percentage of what the
exit actually paid out. A flat fee is regressive exactly to the extent that the
worst share exceeds the median one.

"exits refused" are sales the engine would not perform because the proceeds did
not cover the fee: a holder locked in by a constant. "refunds blocked" are
payments the engine could not return for the same reason, which are recorded as
a debt rather than absorbed — see offBookOwedAtomic.

engine: every column. model: only the distribution of trade sizes that produced
them.`)

  return {
    artifacts: [
      writeArtifacts('exit-fee', { meta, rows, raw }),
      writeCsv('exit-fee', raw),
    ].filter(Boolean),
  }
}
