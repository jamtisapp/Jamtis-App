// What happens when everybody leaves at once?
//
// `/api/solvency` publishes the claim that the reserve covers a simultaneous
// exit by every holder. On a bonding curve that is an identity rather than a
// hope — the reserve IS the integral of what was paid in — but an identity that
// has never been run is still only an identity. This experiment makes every
// holder exit from one tick onwards and watches the engine service it.
//
// The interesting part is not whether the book stays solvent. It is what the
// exodus costs the people in it: the last seller out of a linear curve is paid
// at a far lower price than the first, and the flat exit fee eats the smallest
// positions entirely.
//
// Measured (engine): shortfall, payouts, refusals, price path, wallet balance
// against published obligations at every sample.
// Assumed (model): that everyone panics at the same moment, which is the worst
// case rather than a forecast.

import { runWorld } from '../lib/metrics.js'
import { flatten } from './fee-sweep.mjs'
import { heading, pct, table, writeArtifacts, writeCsv, xmr } from '../lib/report.js'

export const meta = {
  name: 'bank-run',
  question: 'Does a simultaneous exit by every holder break the book?',
  decides: 'whether the published solvency claim survives contact with a bank run',
}

function inspectRun(world) {
  const exits = world.db
    .prepare('SELECT status, gross_atomic, payout_atomic FROM exits WHERE asset_id = ?')
    .all(world.assetId)
  const paid = exits.filter((e) => e.status === 'paid')
  const failed = exits.filter((e) => e.status !== 'paid')
  const first = paid[0]
  const last = paid.at(-1)
  return {
    exitsPaid: paid.length,
    exitsFailed: failed.length,
    payoutTotalAtomic: paid.reduce((s, e) => s + BigInt(e.payout_atomic), 0n),
    firstPayoutAtomic: first ? BigInt(first.payout_atomic) : 0n,
    lastPayoutAtomic: last ? BigInt(last.payout_atomic) : 0n,
    unspentNotesLeft: world.db
      .prepare('SELECT COUNT(*) AS n FROM notes WHERE asset_id = ? AND spent = 0')
      .get(world.assetId).n,
  }
}

const ARMS = [
  { name: 'curve, panic at 50%', panicAt: 0.5, curve: undefined },
  { name: 'curve, panic at 80%', panicAt: 0.8, curve: undefined },
]

export async function run({ seeds = 3, days = 8, agents = 140, quick = false }) {
  const ticks = Math.max(80, Math.round(days * 144))
  const rows = []
  const raw = []

  for (const arm of ARMS) {
    const runs = []
    for (let seed = 1; seed <= seeds; seed++) {
      const result = await runWorld(
        {
          label: `bankrun-${arm.panicAt}-seed-${seed}`,
          seed,
          agents,
          ticks,
          blocksPerTick: 5,
          sampleEvery: quick ? 5 : 10,
          panicFromTick: Math.round(ticks * arm.panicAt),
          market: { name: 'Bank Run', symbol: 'RUN', curve: arm.curve },
        },
        inspectRun,
      )
      runs.push(result)
      raw.push({ ...flatten(result, { arm: arm.name, seed }), ...result.extra })
    }

    const avg = (get) => runs.reduce((s, r) => s + Number(get(r) ?? 0), 0) / runs.length
    const worstShortfall = runs.reduce(
      (m, r) => (r.engine.shortfallAtomic > m ? r.engine.shortfallAtomic : m),
      0n,
    )

    rows.push({
      arm: arm.name,
      breaches: runs.reduce((s, r) => s + r.engine.solvencyBreaches + r.engine.walletBreaches, 0),
      worstShortfall: xmr(worstShortfall),
      exitsPaid: avg((r) => r.extra.exitsPaid).toFixed(0),
      exitsFailed: avg((r) => r.extra.exitsFailed).toFixed(0),
      refusedSells: avg((r) => r.model.sellsRefused).toFixed(0),
      notesLeft: avg((r) => r.extra.unspentNotesLeft).toFixed(0),
      firstOut: xmr(BigInt(Math.round(avg((r) => r.extra.firstPayoutAtomic)))),
      lastOut: xmr(BigInt(Math.round(avg((r) => r.extra.lastPayoutAtomic)))),
      reserveLeft: xmr(BigInt(Math.round(avg((r) => r.engine.reserveAtomic)))),
      owed: xmr(BigInt(Math.round(avg((r) => r.engine.offBookOwedAtomic)))),
      graduated: runs.filter((r) => r.engine.graduated).length,
      refusals: runs[0].model.refusals,
    })
  }

  console.log(heading('Bank run'))
  console.log(
    table(rows, [
      { label: 'arm', value: (r) => r.arm },
      { label: 'solvency breaches', value: (r) => String(r.breaches) },
      { label: 'worst shortfall', value: (r) => r.worstShortfall },
      { label: 'exits paid', value: (r) => r.exitsPaid },
      { label: 'exits refused', value: (r) => r.refusedSells },
      { label: 'notes still held', value: (r) => r.notesLeft },
      { label: 'first payout XMR', value: (r) => r.firstOut },
      { label: 'last payout XMR', value: (r) => r.lastOut },
      { label: 'reserve left XMR', value: (r) => r.reserveLeft },
    ]),
  )
  for (const row of rows) {
    if (row.refusals.length === 0) continue
    console.log(`\nwhy the engine refused exits — ${row.arm}:`)
    for (const r of row.refusals) console.log(`  ${String(r.count).padStart(5)}x ${r.reason}`)
  }
  console.log(`
Reserve left behind after every holder has gone is not a rounding error. Once a
market graduates, exits sell INTO a constant-product pool, and a constant-product
pool cannot be drained: the last units returned are worth less and less XMR. What
remains sits against pool units nobody owns. Whether that residue is operator
surplus, a buffer, or value that should have gone back to the last sellers is a
decision, and the number above is its size.

"solvency breaches" counts samples where the book owed more than it held, or the
wallet held less than the book published as its minimum. Anything other than
zero is the headline finding and everything else on this line is noise.

"exits refused" counts ATTEMPTS, not people: a stranded holder tries again every
tick for the rest of the run, so the number is large by construction. The number
of holders actually left behind is "notes still held" — notes the engine would
not pay out because the proceeds did not cover the flat exit fee. Those are the
smallest positions, and they are locked in by a constant rather than by the
market.

engine: every column. model: the assumption that everyone runs at once.`)

  return {
    artifacts: [
      writeArtifacts('bank-run', { meta, rows, raw }),
      writeCsv('bank-run', raw),
    ].filter(Boolean),
  }
}
