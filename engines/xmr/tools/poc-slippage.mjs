#!/usr/bin/env node
// The PoC slippage tables (docs/mainnet-poc-plan.md), computed with the real
// quote code (server/curve.js poolBuyFill / poolSellFill) on the pool a pool
// launch opens with: the seed as reserve, the whole default supply in the
// pool, 1% platform fee, creator part 0% and 1%, no LP cut (config.js
// POOL_LP_BPS = 0, owner decision 2026-10-16).
//
//   node tools/poc-slippage.mjs            # seeds 0.1 and 0.4, markdown
//   node tools/poc-slippage.mjs 0.25       # any seed, in XMR
//
// Reads nothing and writes nothing: pure arithmetic over the shipped code.

import { CURVE_DEFAULTS, POOL_LP_BPS } from '../server/config.js'
import { poolBuyFill, poolSellFill } from '../server/curve.js'

const XMR = 1_000_000_000_000n
const BUYS = ['0.001', '0.005', '0.01', '0.02', '0.05', '0.1']
const toAtomic = (s) => {
  const [w, f = ''] = String(s).split('.')
  return BigInt(w || '0') * XMR + BigInt((f + '000000000000').slice(0, 12))
}
const fmt = (a, digits = 6) => (Number(a) / 1e12).toFixed(digits)
const pct = (num, den) => `${num >= 0 ? '+' : ''}${((Number(num) / Number(den)) * 100).toFixed(2)}%`

export function table(seedXmr, creatorBps) {
  const x = toAtomic(seedXmr)
  const y = CURVE_DEFAULTS.supply
  const terms = { platformBps: 100n, creatorBps: BigInt(creatorBps), lpBps: POOL_LP_BPS }
  const rows = []
  for (const b of BUYS) {
    const atomicIn = toAtomic(b)
    const buy = poolBuyFill({ reserveAtomic: x, reserveUnits: y, atomicIn, ...terms })
    // avg price paid vs spot, both as atomic per unit, compared exactly: spent*y vs units*x
    const avgVsSpot = pct(buy.spentAtomic * y - buy.unitsOut * x, buy.unitsOut * x)
    // price impact: new spot vs old spot = (x1/y1) / (x/y) - 1
    const impact = pct(buy.nextReserveAtomic * y - x * buy.nextReserveUnits, x * buy.nextReserveUnits)
    const back = poolSellFill({ reserveAtomic: buy.nextReserveAtomic, reserveUnits: buy.nextReserveUnits, units: buy.unitsOut, ...terms })
    const loss = ((Number(buy.spentAtomic - back.netAtomic) / Number(buy.spentAtomic)) * 100).toFixed(2) + '%'
    rows.push({
      buy: b,
      unitsOut: buy.unitsOut,
      avgVsSpot,
      impact,
      platform: buy.platformFeeAtomic,
      creator: buy.creatorFeeAtomic,
      lp: buy.lpFeeAtomic,
      sellBack: back.netAtomic,
      loss,
    })
  }
  return { seed: seedXmr, creatorBps, spotAtomic: x / y, x, y, rows }
}

export function markdown(t) {
  const head =
    t.creatorBps > 0
      ? '| Buy (XMR) | Units out | Avg vs spot | Price impact | Platform + creator | Sell-back (XMR) | Round-trip loss |'
      : '| Buy (XMR) | Units out | Avg vs spot | Price impact | Platform | Sell-back (XMR) | Round-trip loss |'
  const out = [head, '|---|---|---|---|---|---|---|']
  for (const r of t.rows) {
    const fee = t.creatorBps > 0 ? `${fmt(r.platform)} + ${fmt(r.creator)}` : fmt(r.platform)
    out.push(`| ${r.buy} | ${r.unitsOut.toLocaleString('en-US')} | ${r.avgVsSpot} | ${r.impact} | ${fee} | ${fmt(r.sellBack)} | ${r.loss} |`)
  }
  return out.join('\n')
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('poc-slippage.mjs')) {
  const seeds = process.argv.slice(2).length ? process.argv.slice(2) : ['0.1', '0.4']
  for (const s of seeds) {
    for (const c of [0, 100]) {
      const t = table(s, c)
      console.log(`\n### Seed ${s} XMR, creator part ${c / 100}% (total ${(100 + Number(POOL_LP_BPS) + c) / 100}%)`)
      console.log(`reserve ${fmt(t.x)} XMR, ${t.y.toLocaleString('en-US')} units, spot ${fmt(t.spotAtomic, 10)} XMR per unit\n`)
      console.log(markdown(t))
    }
  }
}
