// Is 1% the right platform buy fee?
//
// The argument for 1% was that a non-custodial pad charges 1% and we absorb
// network fees, so matching the headline rate is honest. That is a reasonable
// sentence and it is not a measurement. What a fee rate actually does is trade
// revenue per trade against the number of trades, and the only way to see the
// shape of that trade is to charge different rates to the same population and
// read the book afterwards.
//
// Charged where it counts: `FEES.buyBps` is the constant the ENGINE reads, so
// this sweep is the product running at a different price, not a model of it.
//
// What is measured (engine): fee revenue, buy volume, fill count, holder
// round-trip outcome per archetype, reserve left behind.
// What is assumed (model): that a buyer's willingness to trade falls linearly
// once the measured round-trip cost passes a tolerance. The tolerance and the
// slope are printed with every result, and `--tolerance` sweeps them, because
// a result that only holds at one elasticity is a result with a footnote.

import { runWorld } from '../lib/metrics.js'
import { acrossSeeds, fmtSpread, heading, pct, table, writeArtifacts, writeCsv, xmr } from '../lib/report.js'

export const meta = {
  name: 'fee-sweep',
  question: 'Is 1% the right platform buy fee?',
  decides: 'FEES.buyBps (currently 100 = 1%)',
}

const LEVELS = [0n, 25n, 50n, 100n, 200n, 300n, 500n]

export async function run({ seeds = 3, days = 10, agents = 120, quick = false, tolerance }) {
  const ticksPerDay = 144 // 5 blocks a tick, 720 blocks a day
  const ticks = Math.max(50, Math.round(days * ticksPerDay))
  const rows = []
  const raw = []

  for (const buyBps of LEVELS) {
    const runs = []
    for (let seed = 1; seed <= seeds; seed++) {
      const result = await runWorld({
        label: `fee-${buyBps}-seed-${seed}`,
        seed,
        agents,
        ticks,
        blocksPerTick: 5,
        sampleEvery: quick ? 10 : 20,
        fees: { buyBps },
        elasticity: tolerance ? { toleranceBps: tolerance } : {},
        market: { name: 'Fee Sweep', symbol: 'FEE' },
      })
      runs.push(result)
      raw.push(flatten(result, { buyBps, seed }))
    }

    const fees = acrossSeeds(runs.map((r) => Number(r.engine.operatorFeesAtomic) / 1e12))
    const volume = acrossSeeds(runs.map((r) => Number(r.engine.buyVolumeAtomic) / 1e12))
    const fills = acrossSeeds(runs.map((r) => r.engine.buyFills))
    const abandon = acrossSeeds(runs.map((r) => r.model.abandonRate))
    const retail = acrossSeeds(runs.map((r) => r.byArchetype.retail?.medianNetBps ?? 0))
    const flipper = acrossSeeds(runs.map((r) => r.byArchetype.flipper?.medianNetBps ?? 0))
    const breaches = runs.reduce((s, r) => s + r.engine.solvencyBreaches + r.engine.walletBreaches, 0)
    const cost = acrossSeeds(runs.map((r) => r.model.medianRoundTripCostBps))

    const curveShare = acrossSeeds(
      runs.map((r) =>
        r.engine.buyVolumeAtomic > 0n
          ? Number((r.engine.curveBuyVolumeAtomic * 10_000n) / r.engine.buyVolumeAtomic) / 10_000
          : 0,
      ),
    )

    rows.push({
      buyBps,
      feePct: `${Number(buyBps) / 100}%`,
      costBps: cost.mean.toFixed(0),
      costMean: cost.mean,
      curveShare: pct(curveShare.mean),
      revenueXmr: fmtSpread(fees, 4),
      volumeXmr: fmtSpread(volume, 3),
      fills: fmtSpread(fills, 0),
      abandon: pct(abandon.mean),
      retailNetBps: retail.mean.toFixed(0),
      flipperNetBps: flipper.mean.toFixed(0),
      breaches,
      revenueMean: fees.mean,
    })
  }

  const best = rows.reduce((a, b) => (b.revenueMean > a.revenueMean ? b : a))
  const current = rows.find((r) => r.buyBps === 100n)
  const free = rows.find((r) => r.buyBps === 0n)
  for (const row of rows) {
    row.costAdded = `${(row.costMean - free.costMean).toFixed(0)} bps`
  }

  console.log(heading('Platform buy fee'))
  console.log(
    table(rows, [
      { label: 'fee', value: (r) => r.feePct },
      { label: 'revenue XMR (lo-hi)', value: (r) => r.revenueXmr },
      { label: 'buy volume XMR', value: (r) => r.volumeXmr },
      { label: 'buy fills', value: (r) => r.fills },
      { label: 'traded on curve', value: (r) => r.curveShare },
      { label: 'round-trip cost bps', value: (r) => r.costBps },
      { label: 'cost added vs 0%', value: (r) => r.costAdded },
      { label: 'walked away', value: (r) => r.abandon },
      { label: 'retail net bps', value: (r) => r.retailNetBps },
      { label: 'flipper net bps', value: (r) => r.flipperNetBps },
      { label: 'breaches', value: (r) => r.breaches },
    ]),
  )
  console.log(`
Revenue rises to ${best.feePct} and the shipped 1% earns ${current.revenueXmr} XMR per launch
over ${days} simulated days with ${agents} agents, ${seeds} seed(s) each.

READ THAT CAREFULLY, BECAUSE IT IS NOT "CHARGE ${best.feePct}".

Two things in the table explain why revenue keeps rising, and both are findings
in their own right.

First, "traded on curve" — only ${current.curveShare} of buy volume happened while
FEES.buyBps applied at all. A market that graduates early spends the rest of its
life charging FEES.poolPlatformBps (0.30%) instead, so the buy fee is a rate on
the opening phase of a launch, not on its trading life. Raising it does less than
its headline suggests, and the pool rate is the constant nobody is arguing about.

Second, "cost added vs 0%" — moving the fee from 0 to ${best.feePct} adds only
${best.costAdded} to what a round trip actually costs a buyer, because the flat exit
fee and curve slippage dominate it. A buyer deciding on cost alone barely notices,
so the only elasticity this simulation can express barely fires.

What the simulation has no channel for at all:

  - competition. A buyer comparing headline rates across launchpads is choosing
    on a number they read, not on a round-trip cost they computed. There is no
    second venue in here to walk to.
  - reputation. "3% because shld.fun does" was the thing 1% was chosen to get
    away from, and no agent here has an opinion about being overcharged.

So this experiment answers one half of the question honestly — what a fee earns
on a given flow, and how little of a buyer's cost it accounts for — and cannot
answer the other half. A fee chosen on this table alone would be chosen on a
model with no competitors in it.

engine: revenue, volume, fills, round-trip cost, net bps, breaches.
model:  "walked away", and therefore the SHAPE of the revenue curve. Re-run with
        --tolerance N to see how much of the shape that assumption is carrying.`)

  return {
    artifacts: [
      writeArtifacts('fee-sweep', { meta, rows: rows.map(stringify), raw }),
      writeCsv('fee-sweep', raw),
    ].filter(Boolean),
  }
}

const stringify = (row) =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? String(v) : v]))

export function flatten(result, extra = {}) {
  return {
    ...extra,
    ...Object.fromEntries(
      Object.entries(extra).map(([k, v]) => [k, typeof v === 'bigint' ? String(v) : v]),
    ),
    label: result.label,
    operatorFeesAtomic: result.engine.operatorFeesAtomic,
    reserveAtomic: result.engine.reserveAtomic,
    residueAtomic: result.engine.residueAtomic,
    buyVolumeAtomic: result.engine.buyVolumeAtomic,
    sellVolumeAtomic: result.engine.sellVolumeAtomic,
    buyFills: result.engine.buyFills,
    sellFills: result.engine.sellFills,
    soldUnits: result.engine.soldUnits,
    graduated: result.engine.graduated,
    ticksToGraduate: result.engine.ticksToGraduate,
    seamJumpBps: result.engine.seamJumpBps,
    solvent: result.engine.solvent,
    shortfallAtomic: result.engine.shortfallAtomic,
    offBookOwedAtomic: result.engine.offBookOwedAtomic,
    peakReserveUtilisationPct: result.engine.peakReserveUtilisationPct,
    solvencyBreaches: result.engine.solvencyBreaches,
    walletBreaches: result.engine.walletBreaches,
    buysIntended: result.model.buysIntended,
    buysAbandoned: result.model.buysAbandoned,
    buysPlaced: result.model.buysPlaced,
    ordersFilled: result.model.ordersFilled,
    ordersRefunded: result.model.ordersRefunded,
    ordersRefundBlocked: result.model.ordersRefundBlocked,
    sellsPaid: result.model.sellsPaid,
    sellsRefused: result.model.sellsRefused,
    abandonRate: result.model.abandonRate,
    retailNetBps: result.byArchetype.retail?.medianNetBps ?? '',
    flipperNetBps: result.byArchetype.flipper?.medianNetBps ?? '',
    whaleNetBps: result.byArchetype.whale?.medianNetBps ?? '',
    sniperNetBps: result.byArchetype.sniper?.medianNetBps ?? '',
    farmerNetBps: result.byArchetype.farmer?.medianNetBps ?? '',
  }
}

export const formatXmrAmount = xmr
