// Turning a finished run into numbers.
//
// Every figure below is either read straight out of the book's own tables or
// quoted from `server/curve.js` against the state the run ended in. None of it
// is recomputed here, which is why a result can be trusted further than the
// agents that produced it.
//
// Each result is tagged with its BASIS:
//
//   engine        the number came out of the product. Changing the agents
//                 changes the scenario, not the arithmetic.
//   model         the number depends on the behavioural assumptions in
//                 `agents.js` and on the elasticity setting. Directional.
//
// A report that mixes those two without saying which is which is a report that
// launders an assumption into a measurement.

import { quoteSell, spotPrice } from '../../server/curve.js'
import { World } from './world.js'

const BLOCKS_PER_DAY = 720

/**
 * Open a world, run it, measure it, put the process back as it was.
 *
 * `inspect` runs while the database is still open and the swept constants are
 * still in force, which is the only moment a bespoke question can be asked of
 * the book directly.
 */
export async function runWorld(options, inspect = null) {
  const world = new World(options)
  try {
    await world.open()
    await world.run()
    const summary = summarise(world)
    if (inspect) summary.extra = inspect(world, summary)
    return summary
  } finally {
    world.close()
  }
}

/** Average of BigInt values as a Number, for ratios only — never for money. */
const mean = (values) =>
  values.length === 0 ? 0 : values.reduce((s, v) => s + Number(v), 0) / values.length

const median = (values) => {
  if (values.length === 0) return 0
  const sorted = [...values].map(Number).sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function summarise(world) {
  const market = world.book.market(world.assetId)
  const solvency = world.book.solvency(world.assetId)
  const fills = world.book.fills(world.assetId, 1_000_000)

  const buys = fills.filter((f) => f.kind === 'buy')
  const sells = fills.filter((f) => f.kind === 'sell')
  const buyVolume = buys.reduce((s, f) => s + f.atomic, 0n)
  const sellVolume = sells.reduce((s, f) => s + f.atomic, 0n)

  // The graduation seam, measured from fills that really happened rather than
  // from the formula that predicts it.
  const lastCurveBuy = buys.filter((f) => f.venue === 'curve').at(0)
  const firstPoolBuy = buys.filter((f) => f.venue === 'pool').at(-1)
  const seamJumpBps =
    lastCurveBuy && firstPoolBuy && lastCurveBuy.pricePerUnit > 0n
      ? ((firstPoolBuy.pricePerUnit - lastCurveBuy.pricePerUnit) * 10_000n) /
        lastCurveBuy.pricePerUnit
      : null

  const graduationSample = world.samples.find((s) => s.graduated)

  // Per-agent outcome. `paid` is what the agent sent to subaddresses; `received`
  // is what the wallet actually sent back to its address, including change,
  // refunds and exit proceeds. Neither is computed by the simulation.
  const perAgent = world.agents.map((agent) => {
    const notes = world.book
      .notesOf(agent.pk)
      .filter((n) => n.assetId === world.assetId && !n.spent)
    const units = notes.reduce((s, n) => s + n.units, 0n)
    let holdingsAtomic = 0n
    if (units > 0n) {
      try {
        const q = quoteSell(market, units)
        holdingsAtomic = q.payable ? q.payoutAtomic : 0n
      } catch {
        holdingsAtomic = 0n
      }
    }
    const received = world.receivedBy(agent)
    const value = received + holdingsAtomic
    return {
      archetype: agent.archetype,
      paidAtomic: agent.paidAtomic,
      receivedAtomic: received,
      holdingUnits: units,
      holdingsAtomic: holdingsAtomic,
      netAtomic: value - agent.paidAtomic,
      netBps:
        agent.paidAtomic > 0n ? ((value - agent.paidAtomic) * 10_000n) / agent.paidAtomic : 0n,
      fills: agent.fills,
      exits: agent.exits,
      pointsTier: world.book.rewards.profile(agent.pk).tier,
      points: world.book.rewards.points(agent.pk),
      effectiveBuyFeeBps: world.book.rewards.buyFeeBpsFor(agent.pk),
    }
  })

  const byArchetype = {}
  for (const row of perAgent) {
    const b = (byArchetype[row.archetype] ??= {
      agents: 0,
      paidAtomic: 0n,
      receivedAtomic: 0n,
      holdingsAtomic: 0n,
      fills: 0,
      exits: 0,
      netBps: [],
      effectiveFeeBps: [],
    })
    b.agents++
    b.paidAtomic += row.paidAtomic
    b.receivedAtomic += row.receivedAtomic
    b.holdingsAtomic += row.holdingsAtomic
    b.fills += row.fills
    b.exits += row.exits
    if (row.paidAtomic > 0n) b.netBps.push(row.netBps)
    b.effectiveFeeBps.push(row.effectiveBuyFeeBps)
  }
  for (const b of Object.values(byArchetype)) {
    b.netAtomic = b.receivedAtomic + b.holdingsAtomic - b.paidAtomic
    b.medianNetBps = median(b.netBps)
    b.meanEffectiveFeeBps = mean(b.effectiveFeeBps)
    delete b.netBps
    delete b.effectiveFeeBps
  }

  // What the discount schedule cost. The rate an account with no points would
  // pay is asked of the rewards layer itself, so a change to the tier table is
  // reflected here without this file knowing the table exists.
  const baseFeeBps = world.book.rewards.buyFeeBpsFor('0'.repeat(64))
  const traders = perAgent.filter((a) => a.fills > 0)
  const discountedShare =
    traders.length === 0
      ? 0
      : traders.filter((a) => a.effectiveBuyFeeBps < baseFeeBps).length / traders.length

  const peakUtilisation = world.samples.reduce((max, s) => {
    if (s.reserveAtomic === 0n) return max
    const u = Number((s.collectiveExitAtomic * 10_000n) / s.reserveAtomic) / 100
    return u > max ? u : max
  }, 0)

  return {
    label: world.label,
    seed: world.seed,
    basis: 'mixed — every money figure is engine, every rate figure is model',
    config: {
      agents: world.agents.length,
      ticks: world.ticks,
      blocksPerTick: world.blocksPerTick,
      days: (world.ticks * world.blocksPerTick) / BLOCKS_PER_DAY,
      fees: Object.fromEntries(
        Object.entries(world.feeOverrides).map(([k, v]) => [k, String(v)]),
      ),
      tiers: world.tierOverrides ?? null,
      elasticity: {
        toleranceBps: String(world.elasticity.toleranceBps),
        spreadBps: String(world.elasticity.spreadBps),
      },
      market: world.marketConfig,
    },

    engine: {
      operatorFeesAtomic: market.feesAtomic,
      reserveAtomic: market.reserveAtomic,
      escrowAtomic: market.escrowAtomic,
      residueAtomic: market.residueAtomic,
      outcome: market.outcome || 'n/a',
      soldUnits: market.sold,
      spotAtomic: spotPrice(market),
      graduated: market.graduated,
      ticksToGraduate: graduationSample ? graduationSample.tick : null,
      buyFills: buys.length,
      sellFills: sells.length,
      buyVolumeAtomic: buyVolume,
      sellVolumeAtomic: sellVolume,
      // Which venue the trading actually happened in. This matters more than it
      // looks: `FEES.buyBps` is charged on the CURVE, and once a market
      // graduates the operator's cut is `FEES.poolPlatformBps` instead. A launch
      // that graduates on day one spends the rest of its life at the pool rate,
      // so a buy-fee result read without this split is read wrong.
      curveBuyFills: buys.filter((f) => f.venue === 'curve').length,
      poolBuyFills: buys.filter((f) => f.venue === 'pool').length,
      curveBuyVolumeAtomic: buys
        .filter((f) => f.venue === 'curve')
        .reduce((s, f) => s + f.atomic, 0n),
      poolBuyVolumeAtomic: buys
        .filter((f) => f.venue === 'pool')
        .reduce((s, f) => s + f.atomic, 0n),
      feeShareOfBuyVolumeBps:
        buyVolume > 0n ? (market.feesAtomic * 10_000n) / buyVolume : 0n,
      // Two different questions, deliberately reported separately:
      //   fillSeamJumpBps      what the average fill price did across the seam
      //   marginalSeamJumpBps  what the price of ONE unit did across the seam
      // Only the second is comparable with `graduationJump()`, which is a
      // statement about marginal price. The first is what a buyer would have
      // seen on their own receipt, which is why it is kept rather than dropped.
      seamJumpBps,
      fillSeamJumpBps: seamJumpBps,
      marginalSeamJumpBps: world.seam?.jumpBps ?? null,
      marginalSeamBeforeAtomic: world.seam?.beforeAtomic ?? null,
      marginalSeamAfterAtomic: world.seam?.afterAtomic ?? null,
      lastCurvePriceAtomic: lastCurveBuy?.pricePerUnit ?? null,
      firstPoolPriceAtomic: firstPoolBuy?.pricePerUnit ?? null,
      solvent: solvency.solvent,
      shortfallAtomic: solvency.shortfallAtomic,
      offBookOwedAtomic: solvency.offBookOwedAtomic,
      undeliveredPayoutsAtomic: solvency.undeliveredPayoutsAtomic,
      outstandingUnits: solvency.outstandingUnits,
      collectiveExitAtomic: solvency.collectiveExitAtomic,
      peakReserveUtilisationPct: peakUtilisation,
      solvencyBreaches: world.counters.solvencyBreaches,
      walletBreaches: world.counters.walletBreaches,
      liabilityRoot: world.book.receipts.latestRoot()?.root ?? null,
    },

    // Settlement latency, measured. The quote is what the engine said when the
    // order was signed; the fill is what the engine did when the payment had
    // three confirmations. Everything in here is engine except the fact that
    // agents chose to trade at those moments at all.
    latency: {
      samples: world.slippage.length,
      medianSlippageBps: median(world.slippage.map((s) => s.bps)),
      meanSlippageBps: mean(world.slippage.map((s) => s.bps)),
      worseThanQuotedShare:
        world.slippage.length === 0
          ? 0
          : world.slippage.filter((s) => s.bps > 0n).length / world.slippage.length,
      medianWaitTicks: median(world.slippage.map((s) => s.waitedTicks)),
      medianUnitShortfallBps: median(
        world.slippage
          .filter((s) => s.quotedUnits > 0n)
          .map((s) => ((s.quotedUnits - s.filledUnits) * 10_000n) / s.quotedUnits),
      ),
    },

    model: {
      ...world.counters,
      // What a buyer was really up against, quoted by the engine at the moment
      // they were deciding: fee, plus slippage in and out, plus the exit fee.
      medianRoundTripCostBps: median(world.costSamples),
      abandonRate:
        world.counters.buysIntended === 0
          ? 0
          : world.counters.buysAbandoned / world.counters.buysIntended,
      discountedTraderShare: discountedShare,
      refusals: [...world.refusals.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([reason, count]) => ({ reason, count })),
    },

    byArchetype,
    samples: world.samples,
  }
}
