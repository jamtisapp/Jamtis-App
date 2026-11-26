// Do sealed-bid windows actually remove the sniper's edge?
//
// `config.js` says a sealed window means "being early buys no advantage", and
// `curve.js` goes further: it refuses to distribute a rounding remainder
// because every tie-break available would be an advantage bought with something
// other than price. Both are arguments. The measurement is simpler: run the
// SAME population, seed for seed, under continuous fills and under sealed
// windows, and compare what the snipers ended up with against what everyone
// else ended up with.
//
// Measured (engine): every fill, every clearing price, every payout.
// Assumed (model): the sniper archetype — that some buyers rush the open and
// leave on the first move. Remove that assumption and the question disappears.

import { runWorld } from '../lib/metrics.js'
import { flatten } from './fee-sweep.mjs'
import { heading, table, writeArtifacts, writeCsv, xmr } from '../lib/report.js'

export const meta = {
  name: 'sealed-vs-continuous',
  question: 'Do sealed-bid windows remove the sniper advantage?',
  decides: 'whether sealed should be the default fill mode, and SEALED_DEFAULTS.windowBlocks',
}

// `span` is the bucket used to measure early-arrival advantage. Continuous
// is measured at both spans so each sealed arm has a like-for-like baseline.
const ARMS = [
  { name: 'continuous (30-block spans)', modes: { fill: 'continuous' }, sealed: {}, span: 30 },
  { name: 'continuous (90-block spans)', modes: { fill: 'continuous' }, sealed: {}, span: 90 },
  { name: 'sealed 30 blocks', modes: { fill: 'sealed' }, sealed: { windowBlocks: 30 }, span: 30 },
  { name: 'sealed 90 blocks', modes: { fill: 'sealed' }, sealed: { windowBlocks: 90 }, span: 90 },
]

/**
 * The claim itself, measured directly: inside one window, does arriving
 * EARLIER buy a better price?
 *
 * The first version of this experiment reported only "sniper edge", the
 * sniper archetype's median outcome minus retail's. That mixes entry price
 * with exit behaviour, and it moves whenever retail's baseline moves: under
 * sealed-90, snipers LOST 19-40% but the "edge" rose because retail lost
 * more. It read as "snipers gain under batching" and was nothing of the kind.
 *
 * So: group filled orders into windows, split each window's orders by
 * arrival height into an early and a late half, and compare the average
 * price per unit each half paid. Sealed windows are identified by their
 * clearing price. Continuous fills have no windows, so they are bucketed by
 * the same number of blocks, which is exactly the span a sniper would race
 * across. Positive = early arrivals paid less = an advantage for being first.
 */
function earlyArrivalAdvantageBps(world, windowBlocks) {
  const orders = world.db
    .prepare(
      `SELECT created_height, clearing_price, spent_atomic, units_filled FROM orders
       WHERE asset_id = ? AND status = 'filled' AND units_filled != '0'`,
    )
    .all(world.assetId)
  const groups = new Map()
  for (const o of orders) {
    const key =
      o.clearing_price !== '0'
        ? `c:${o.clearing_price}`
        : `b:${Math.floor(o.created_height / windowBlocks)}`
    const price = Number(BigInt(o.spent_atomic)) / Number(BigInt(o.units_filled))
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ h: o.created_height, price })
  }
  const advantages = []
  for (const g of groups.values()) {
    if (g.length < 4) continue // too few arrivals to have an early and a late half
    g.sort((a, b) => a.h - b.h)
    const half = Math.floor(g.length / 2)
    const mean = (xs) => xs.reduce((s, x) => s + x.price, 0) / xs.length
    const early = mean(g.slice(0, half))
    const late = mean(g.slice(g.length - half))
    advantages.push(((late - early) / early) * 10_000)
  }
  if (advantages.length === 0) return { windows: 0, medianBps: null }
  advantages.sort((a, b) => a - b)
  return {
    windows: advantages.length,
    medianBps: advantages[Math.floor(advantages.length / 2)],
  }
}

/** Clearing prices the engine wrote onto the orders it batched. */
function inspectClearing(world, windowBlocks = 30) {
  const rows = world.db
    .prepare("SELECT clearing_price FROM orders WHERE asset_id = ? AND clearing_price != '0'")
    .all(world.assetId)
    .map((r) => BigInt(r.clearing_price))
  const distinct = new Set(rows.map(String))
  const adv = earlyArrivalAdvantageBps(world, windowBlocks)
  return {
    batchedOrders: rows.length,
    distinctClearingPrices: distinct.size,
    earlyAdvantageBps: adv.medianBps,
    windowsMeasured: adv.windows,
  }
}

export async function run({ seeds = 3, days = 8, agents = 120, quick = false }) {
  const ticks = Math.max(80, Math.round(days * 144))
  const rows = []
  const raw = []

  for (const arm of ARMS) {
    const runs = []
    for (let seed = 1; seed <= seeds; seed++) {
      const result = await runWorld(
        {
          label: `${arm.name.replace(/\s+/g, '-')}-seed-${seed}`,
          seed,
          agents,
          ticks,
          blocksPerTick: 5,
          sampleEvery: quick ? 20 : 40,
          market: {
            name: 'Fill Mode',
            symbol: 'FILL',
            modes: arm.modes,
            sealed: arm.sealed,
          },
        },
        (world) => inspectClearing(world, arm.span),
      )
      runs.push(result)
      raw.push({ ...flatten(result, { arm: arm.name, seed }), ...result.extra })
    }

    const avg = (get) => runs.reduce((s, r) => s + Number(get(r) ?? 0), 0) / runs.length
    const sniper = avg((r) => r.byArchetype.sniper?.medianNetBps ?? 0)
    const retail = avg((r) => r.byArchetype.retail?.medianNetBps ?? 0)

    const advs = runs.map((r) => r.extra.earlyAdvantageBps).filter((v) => v !== null)
    const spread = advs.length
      ? `${Math.min(...advs).toFixed(0)}..${Math.max(...advs).toFixed(0)}`
      : 'n/a'
    rows.push({
      arm: arm.name,
      earlyAdvBps: advs.length ? (advs.reduce((a, b) => a + b, 0) / advs.length).toFixed(1) : 'n/a',
      earlyAdvRange: spread,
      windows: avg((r) => r.extra.windowsMeasured).toFixed(0),
      sniperNetBps: sniper.toFixed(0),
      retailNetBps: retail.toFixed(0),
      edgeBps: (sniper - retail).toFixed(0),
      fills: avg((r) => r.engine.buyFills).toFixed(0),
      batched: avg((r) => r.extra.batchedOrders).toFixed(0),
      prices: avg((r) => r.extra.distinctClearingPrices).toFixed(0),
      slipBps: avg((r) => r.latency.medianSlippageBps).toFixed(0),
      revenueXmr: xmr(BigInt(Math.round(avg((r) => r.engine.operatorFeesAtomic)))),
    })
  }

  console.log(heading('Fill mode'))
  console.log(
    table(rows, [
      { label: 'arm', value: (r) => r.arm },
      { label: 'early-arrival advantage bps', value: (r) => r.earlyAdvBps },
      { label: 'range across seeds', value: (r) => r.earlyAdvRange },
      { label: 'windows', value: (r) => r.windows },
      { label: 'sniper net bps', value: (r) => r.sniperNetBps },
      { label: 'retail net bps', value: (r) => r.retailNetBps },
      { label: 'sniper edge', value: (r) => r.edgeBps },
      { label: 'buy fills', value: (r) => r.fills },
      { label: 'orders batched', value: (r) => r.batched },
      { label: 'distinct clearing prices', value: (r) => r.prices },
      { label: 'operator XMR', value: (r) => r.revenueXmr },
    ]),
  )
  console.log(`
"early-arrival advantage" is the claim, measured directly: within a window,
how much less the earlier half of arrivals paid per unit than the later half.
Positive under continuous is the sniper's real edge. Near zero under sealed
is the claim in config.js holding.

"sniper edge" (sniper median minus retail median) is kept for continuity but
it is NOT a fairness measure: it mixes entry price with exit timing and moves
with retail's baseline. An earlier run read a positive sealed "edge" as
snipers gaining from batching, when snipers had in fact lost 19-40% and
retail had lost more.

engine: outcomes, fills, clearing prices. model: the existence of snipers.`)

  return {
    artifacts: [
      writeArtifacts('sealed-vs-continuous', { meta, rows, raw }),
      writeCsv('sealed-vs-continuous', raw),
    ].filter(Boolean),
  }
}
