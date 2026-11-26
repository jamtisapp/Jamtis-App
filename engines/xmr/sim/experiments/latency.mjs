// What does waiting for confirmations cost a buyer?
//
// `docs/settlement.md` names this as the question that decides whether offering
// per-order and credit side by side is a genuine choice or a trap: if per-order
// buyers reliably get worse prices than instant ones, then "more private" has a
// price, and users deserve to be told its size rather than left to find it.
//
// The measurement needs no credit implementation. A credit trade is, by
// definition, filled at the price quoted when it was submitted. So the cost of
// per-order settlement is exactly the gap between the quote the engine gave
// when the order was signed and the fill the engine performed once the payment
// had its confirmations — and both of those are already recorded.
//
// Measured (engine): quoted price, filled price, units quoted, units received.
// Assumed (model): how busy the market is while the buyer waits.

import { DEPOSIT_CONFIRMATIONS } from '../../server/config.js'
import { runWorld } from '../lib/metrics.js'
import { flatten } from './fee-sweep.mjs'
import { heading, pct, table, writeArtifacts, writeCsv } from '../lib/report.js'

export const meta = {
  name: 'latency',
  question: 'Do per-order buyers systematically get a worse price than they were quoted?',
  decides: 'whether credit (instant settlement) is a different product or a better one',
}

const ARMS = [
  { name: 'quiet market', agents: 40 },
  { name: 'normal market', agents: 120 },
  { name: 'busy market', agents: 220 },
]

// Deliberately shorter than the other experiments. Every tick is one block
// here, so a day costs 720 of them, and the question only needs enough fills to
// have a distribution.
export async function run({ seeds = 3, days = 2, quick = false }) {
  // One block per tick, so the wait between signing and filling is measured at
  // the resolution the chain actually has.
  const blocksPerTick = 1
  const ticks = Math.max(200, Math.round(days * 720))
  const rows = []
  const raw = []

  for (const arm of ARMS) {
    const runs = []
    for (let seed = 1; seed <= seeds; seed++) {
      const result = await runWorld({
        label: `latency-${arm.agents}-seed-${seed}`,
        seed,
        agents: arm.agents,
        ticks,
        blocksPerTick,
        sampleEvery: quick ? 100 : 200,
        market: { name: 'Latency', symbol: 'LAT' },
      })
      runs.push(result)
      raw.push({
        ...flatten(result, { arm: arm.name, agents: arm.agents, seed }),
        medianSlippageBps: result.latency.medianSlippageBps,
        meanSlippageBps: result.latency.meanSlippageBps,
        worseThanQuotedShare: result.latency.worseThanQuotedShare,
        medianUnitShortfallBps: result.latency.medianUnitShortfallBps,
        medianWaitTicks: result.latency.medianWaitTicks,
        samples: result.latency.samples,
      })
    }

    const avg = (get) => runs.reduce((s, r) => s + Number(get(r) ?? 0), 0) / runs.length

    rows.push({
      arm: arm.name,
      fills: avg((r) => r.engine.buyFills).toFixed(0),
      medianBps: avg((r) => r.latency.medianSlippageBps).toFixed(1),
      meanBps: avg((r) => r.latency.meanSlippageBps).toFixed(1),
      worse: pct(avg((r) => r.latency.worseThanQuotedShare)),
      unitsLost: avg((r) => r.latency.medianUnitShortfallBps).toFixed(1),
      waited: avg((r) => r.latency.medianWaitTicks).toFixed(1),
    })
  }

  console.log(heading(`Settlement latency at ${DEPOSIT_CONFIRMATIONS} confirmations`))
  console.log(
    table(rows, [
      { label: 'market', value: (r) => r.arm },
      { label: 'buy fills', value: (r) => r.fills },
      { label: 'median price drift bps', value: (r) => r.medianBps },
      { label: 'mean drift bps', value: (r) => r.meanBps },
      { label: 'filled worse than quoted', value: (r) => r.worse },
      { label: 'units short of quote bps', value: (r) => r.unitsLost },
      { label: 'blocks waited', value: (r) => r.waited },
    ]),
  )
  console.log(`
Positive drift means the buyer paid more per unit than the quote they were shown
when they signed. "filled worse than quoted" above 50% is the systematic
disadvantage docs/settlement.md warns about; near 50% means the wait is a coin
toss rather than a tax, and the honest headline is variance, not cost.

This runs at the shipped ${DEPOSIT_CONFIRMATIONS} confirmations. To price a different setting,
re-run the whole experiment with the engine configured for it:

    XMRPAD_CONFIRMATIONS=1 node sim/run.mjs latency

engine: quotes, fills, units. model: how busy the market is while you wait.`)

  return {
    artifacts: [
      writeArtifacts('latency', { meta, rows, raw }),
      writeCsv('latency', raw),
    ].filter(Boolean),
  }
}
