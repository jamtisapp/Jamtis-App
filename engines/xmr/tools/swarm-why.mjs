#!/usr/bin/env node
// Why did a drill's orders not fill? Reads the book's own orders table for
// the newest market and tallies statuses and reasons, so a CRITICAL
// settlement finding is explained from the record instead of guessed at.
//
//   node tools/swarm-why.mjs [path/to/book.db]
import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(process.argv[2] ?? 'data/regtest.db', { readOnly: true })
const market = db
  .prepare('SELECT asset_id, symbol, created_at FROM markets ORDER BY created_at DESC LIMIT 1')
  .get()
if (!market) {
  console.error('no markets in that database')
  process.exit(1)
}
console.log(`newest market: ${market.symbol} (${market.asset_id.slice(0, 12)}…)`)

const rows = db
  .prepare(
    `SELECT status, reason, min_atomic, received_atomic, COUNT(*) AS n
     FROM orders WHERE asset_id = ? GROUP BY status, reason ORDER BY n DESC`,
  )
  .all(market.asset_id)
for (const r of rows) {
  console.log(`  ${String(r.n).padStart(4)}  ${r.status.padEnd(16)} ${r.reason.slice(0, 90)}`)
}
const sample = db
  .prepare('SELECT min_atomic, received_atomic FROM orders WHERE asset_id = ? LIMIT 1')
  .get(market.asset_id)
if (sample) {
  const x = (a) => (Number(a) / 1e12).toFixed(6)
  console.log(`  sample order: quoted minimum ${x(sample.min_atomic)} XMR, received ${x(sample.received_atomic)} XMR`)
}
