#!/usr/bin/env node
// What is the exit-fee meter actually pricing from? Prints the payout-fee
// window the meter sees, its spread, and how the recent history evolved, so a
// fee spike is explained from the record rather than guessed at.
//
//   node tools/fee-why.mjs [path/to/book.db]
import { DatabaseSync } from 'node:sqlite'
import { PAYOUT_KINDS } from '../server/feemeter.js'

const db = new DatabaseSync(process.argv[2] ?? 'data/regtest.db', { readOnly: true })
const x = (a) => (Number(a) / 1e12).toFixed(6)
const ph = PAYOUT_KINDS.map(() => '?').join(',')

const rows = db
  .prepare(`SELECT id, kind, fee_atomic, bytes FROM payout_fees WHERE kind IN (${ph}) ORDER BY id DESC LIMIT 300`)
  .all(...PAYOUT_KINDS)
  .reverse()
console.log(`payout-shaped records: ${rows.length} (showing last 300, oldest first)`)
console.log(`bytes recorded on any row: ${rows.some((r) => r.bytes > 0) ? 'yes' : 'NO — every row has bytes = 0'}`)

// Rolling view: what the 50-sample window's p90 was after each record.
const WINDOW = 50
let peak = { p90: 0n, at: 0 }
for (let i = WINDOW; i <= rows.length; i += 10) {
  const w = rows.slice(i - WINDOW, i).map((r) => BigInt(r.fee_atomic)).sort((a, b) => (a < b ? -1 : 1))
  const p90 = w[Math.floor(w.length * 0.9)]
  const med = w[Math.floor(w.length / 2)]
  if (p90 > peak.p90) peak = { p90, at: i }
  console.log(`  after #${String(i).padStart(3)}: median ${x(med)}  p90 ${x(p90)}  max ${x(w[w.length - 1])}`)
}
console.log(`peak p90: ${x(peak.p90)} at record #${peak.at}`)

const all = rows.map((r) => BigInt(r.fee_atomic)).sort((a, b) => (a < b ? -1 : 1))
const big = rows.filter((r) => BigInt(r.fee_atomic) > 3_000_000_000n)
console.log(`records above 0.003 XMR: ${big.length} of ${rows.length} (kinds: ${[...new Set(big.map((r) => r.kind))].join(', ') || 'none'})`)
console.log(`overall min ${x(all[0])}  median ${x(all[Math.floor(all.length / 2)])}  max ${x(all[all.length - 1])}`)
