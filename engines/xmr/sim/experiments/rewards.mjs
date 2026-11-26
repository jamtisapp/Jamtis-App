// What does the reward ladder cost, and does it buy anything?
//
// A tier discount is revenue already earned and then given back. That is safe
// by construction — `rewards.js` expresses discounts as a fraction of the fee so
// they can never invert it — but safe is not free. The open question is whether
// the discount buys enough extra trading to pay for itself, and whether the
// people who reach the top tiers are the people it was meant for.
//
// Measured (engine): fee revenue, effective fee per account, points, tiers.
// Assumed (model): that a cheaper round trip makes a buyer likelier to trade.
// That assumption is the ONLY channel through which a discount can pay for
// itself here, so if a schedule still loses money under it, it loses money.

import { TIERS } from '../../server/rewards.js'
import { runWorld } from '../lib/metrics.js'
import { flatten } from './fee-sweep.mjs'
import { heading, pct, table, writeArtifacts, writeCsv, xmr } from '../lib/report.js'

export const meta = {
  name: 'rewards',
  question: 'Do tier discounts pay for themselves, and who reaches the top?',
  decides: 'TIERS[].feeDiscountPct and MAX_DISCOUNT_PCT',
}

const SCHEDULES = {
  none: { regular: 0n, trusted: 0n, veteran: 0n, founder: 0n },
  shipped: null, // whatever rewards.js ships with
  generous: { regular: 20n, trusted: 40n, veteran: 60n, founder: 80n },
  free: { regular: 100n, trusted: 100n, veteran: 100n, founder: 100n },
}

/** Tier census straight out of the rewards layer. */
function inspectTiers(world) {
  const census = {}
  const byArchetype = {}
  for (const agent of world.agents) {
    const profile = world.book.rewards.profile(agent.pk)
    census[profile.tier] = (census[profile.tier] ?? 0) + 1
    const b = (byArchetype[agent.archetype] ??= { agents: 0, points: 0n, topTier: 'newcomer' })
    b.agents++
    b.points += profile.points
    if (TIERS.findIndex((t) => t.name === profile.tier) > TIERS.findIndex((t) => t.name === b.topTier)) {
      b.topTier = profile.tier
    }
  }
  const referred = world.db.prepare('SELECT COUNT(*) AS n FROM referral_bindings').get().n
  const referralPoints = world.db
    .prepare("SELECT COALESCE(SUM(CAST(points AS INTEGER)),0) AS p FROM reward_events WHERE kind = 'referral'")
    .get().p
  const streakPoints = world.db
    .prepare("SELECT COALESCE(SUM(CAST(points AS INTEGER)),0) AS p FROM reward_events WHERE kind = 'streak'")
    .get().p
  const buyPoints = world.db
    .prepare("SELECT COALESCE(SUM(CAST(points AS INTEGER)),0) AS p FROM reward_events WHERE kind = 'buy'")
    .get().p
  return {
    census,
    byArchetype: Object.fromEntries(
      Object.entries(byArchetype).map(([k, v]) => [k, { ...v, points: String(v.points) }]),
    ),
    referredAccounts: referred,
    buyPoints: String(buyPoints),
    streakPoints: String(streakPoints),
    referralPoints: String(referralPoints),
    mintedOverBuyPct: buyPoints > 0 ? ((referralPoints + streakPoints) / buyPoints) * 100 : 0,
  }
}

export async function run({ seeds = 3, days = 14, agents = 120, quick = false }) {
  const ticks = Math.max(80, Math.round(days * 144))
  const rows = []
  const raw = []
  let baselineRevenue = null

  for (const [name, tiers] of Object.entries(SCHEDULES)) {
    const runs = []
    for (let seed = 1; seed <= seeds; seed++) {
      const result = await runWorld(
        {
          label: `rewards-${name}-seed-${seed}`,
          seed,
          agents,
          ticks,
          blocksPerTick: 5,
          sampleEvery: quick ? 20 : 40,
          tiers,
          market: { name: 'Rewards', symbol: 'RWD' },
        },
        inspectTiers,
      )
      runs.push(result)
      raw.push({ ...flatten(result, { schedule: name, seed }), ...flattenTiers(result.extra) })
    }

    const avg = (get) => runs.reduce((s, r) => s + Number(get(r)), 0) / runs.length
    const revenue = avg((r) => r.engine.operatorFeesAtomic)
    if (name === 'none') baselineRevenue = revenue

    rows.push({
      schedule: name,
      revenueXmr: xmr(BigInt(Math.round(revenue))),
      vsNone: baselineRevenue ? `${(((revenue - baselineRevenue) / baselineRevenue) * 100).toFixed(1)}%` : '-',
      volumeXmr: xmr(BigInt(Math.round(avg((r) => r.engine.buyVolumeAtomic)))),
      fills: avg((r) => r.engine.buyFills).toFixed(0),
      discounted: pct(avg((r) => r.model.discountedTraderShare)),
      abandon: pct(avg((r) => r.model.abandonRate)),
      mintedPct: `${avg((r) => r.extra.mintedOverBuyPct).toFixed(1)}%`,
      topTier: runs[0].extra.census,
    })
  }

  console.log(heading('Reward tiers'))
  console.log(
    table(rows, [
      { label: 'schedule', value: (r) => r.schedule },
      { label: 'operator XMR', value: (r) => r.revenueXmr },
      { label: 'vs no discounts', value: (r) => r.vsNone },
      { label: 'buy volume XMR', value: (r) => r.volumeXmr },
      { label: 'fills', value: (r) => r.fills },
      { label: 'traders discounted', value: (r) => r.discounted },
      { label: 'walked away', value: (r) => r.abandon },
      { label: 'minted pts over earned', value: (r) => r.mintedPct },
    ]),
  )
  console.log('\nTier census at the end of one run per schedule:')
  for (const row of rows) console.log(`  ${row.schedule.padEnd(9)} ${JSON.stringify(row.topTier)}`)
  console.log(`
"vs no discounts" is the whole answer: if a schedule does not beat 0% by more
than the spread across seeds, the discount is a cost with no measured return.

"minted pts over earned" is streak plus referral points as a share of points
earned by spending. Points are not redeemable, so this is not a liability — it
is the rate at which the ladder inflates, which is what decides how quickly a
farmed account reaches a tier meant for a long-standing one.

engine: revenue, volume, fills, points, tiers. model: abandonment, and therefore
any claim that a discount CAUSED extra volume.`)

  return {
    artifacts: [
      writeArtifacts('rewards', { meta, rows, raw }),
      writeCsv('rewards', raw),
    ].filter(Boolean),
  }
}

const flattenTiers = (extra) => ({
  referredAccounts: extra.referredAccounts,
  buyPoints: extra.buyPoints,
  streakPoints: extra.streakPoints,
  referralPoints: extra.referralPoints,
  mintedOverBuyPct: extra.mintedOverBuyPct,
  census: JSON.stringify(extra.census),
})
