// Probe: why did sealed-30 refuse 1,210-1,671 sells when continuous refused 0?
// Reruns one arm/seed of sealed-vs-continuous and prints the refusal reasons,
// which the experiment's saved output dropped.
import { runWorld } from './lib/metrics.js'
import { quoteSell } from '../server/curve.js'

const [arm = 'sealed30', seedArg = '2'] = process.argv.slice(2)
const modes = arm === 'continuous' ? { fill: 'continuous' } : { fill: 'sealed' }
const sealed = arm === 'sealed90' ? { windowBlocks: 90 } : arm === 'sealed30' ? { windowBlocks: 30 } : {}

const result = await runWorld(
  {
    label: `probe-${arm}-${seedArg}`,
    seed: Number(seedArg),
    agents: 120,
    ticks: 1152,
    blocksPerTick: 5,
    sampleEvery: 200,
    market: { name: 'Fill Mode', symbol: 'FILL', modes, sealed },
  },
  (world) => {
    const market = world.book.market(world.assetId)
    const fee = world.book.exitFeeQuote().atomic
    const notes = world.db
      .prepare('SELECT units FROM notes WHERE asset_id = ? AND spent = 0')
      .all(world.assetId)
      .map((r) => BigInt(r.units))
    const worth = (u) => {
      try { return quoteSell(market, u).grossAtomic } catch { return 0n }
    }
    const dust = notes.filter((u) => worth(u) <= fee)
    // Where did each dust note come from, and what was it worth when issued?
    const origins = world.db
      .prepare(
        `SELECT n.units, n.order_id, o.status, o.clearing_price, o.spent_atomic, o.units_filled, o.received_atomic
         FROM notes n LEFT JOIN orders o ON o.id = n.order_id
         WHERE n.asset_id = ? AND n.spent = 0`,
      )
      .all(world.assetId)
      .filter((r) => worth(BigInt(r.units)) <= fee)
      .map((r) => ({
        units: r.units,
        fromOrder: r.order_id ? r.order_id.slice(0, 8) : '(no order)',
        clearing: r.clearing_price,
        orderUnits: r.units_filled,
        spent: r.spent_atomic,
        worthNow: String(worth(BigInt(r.units))),
      }))
    console.error('dust origins:', JSON.stringify(origins))
    const unitsSorted = notes.slice().sort((a, b) => (a < b ? -1 : 1))
    return {
      refusals: [...world.refusals.entries()].sort((a, b) => b[1] - a[1]),
      unspent: notes.length,
      dust: dust.length,
      dustUnits: dust.slice(0, 8).map(String),
      medianUnits: String(unitsSorted[Math.floor(unitsSorted.length / 2)] ?? 0n),
      exitFee: String(fee),
      spot: String(market.spotAtomic ?? ''),
    }
  },
)
console.log(`unspent notes: ${result.extra.unspent}, worth <= exit fee: ${result.extra.dust}`)
console.log(`median note units: ${result.extra.medianUnits}; dust examples (units): ${result.extra.dustUnits.join(', ')}`)
console.log(`exit fee in force: ${result.extra.exitFee} atomic`)
console.log(`${arm} seed ${seedArg}: sellsRefused=${result.engine?.sellsRefused ?? '?'}`)
for (const [reason, n] of result.extra.refusals.slice(0, 8)) console.log(`  ${String(n).padStart(5)}  ${reason}`)
