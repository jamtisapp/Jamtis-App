#!/usr/bin/env node
// Exits on the newest market, grouped by status and reason, with totals.
// Explains a drill's "paid N/100" from the book's own record.
//
//   node tools/exits-why.mjs [path/to/book.db]
import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(process.argv[2] ?? 'data/regtest.db', { readOnly: true })
const m = db.prepare('SELECT asset_id, symbol FROM markets ORDER BY created_at DESC LIMIT 1').get()
console.log(`newest market: ${m.symbol}`)
const x = (a) => (Number(a) / 1e12).toFixed(6)
const rows = db
  .prepare(
    `SELECT status, substr(reason, 1, 90) AS reason, COUNT(*) AS n,
            SUM(CAST(gross_atomic AS INTEGER)) AS gross, SUM(CAST(payout_atomic AS INTEGER)) AS payout
     FROM exits WHERE asset_id = ? GROUP BY status, reason ORDER BY n DESC`,
  )
  .all(m.asset_id)
for (const r of rows) {
  console.log(`  ${String(r.n).padStart(3)} ${r.status.padEnd(14)} gross ${x(r.gross)}  payout ${x(r.payout)}  ${r.reason ?? ''}`)
}
const paidNoTx = db
  .prepare("SELECT COUNT(*) AS n FROM exits WHERE asset_id = ? AND status = 'paid' AND txid = ''")
  .get(m.asset_id).n
console.log(`  paid exits with no txid: ${paidNoTx}`)

// Every payout across all markets, as the outbox sees it. 'uncertain' and a
// 'sending' left by a dead process are the rows a human has to look at.
const hasOutbox = db
  .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'payout_intents'")
  .get()
if (hasOutbox) {
  console.log('payout outbox (all markets):')
  const intents = db
    .prepare(
      `SELECT kind, status, COUNT(*) AS n, SUM(CAST(amount_atomic AS INTEGER)) AS amount
       FROM payout_intents GROUP BY kind, status ORDER BY kind, status`,
    )
    .all()
  for (const r of intents) {
    console.log(`  ${String(r.n).padStart(4)} ${r.kind.padEnd(14)} ${r.status.padEnd(10)} ${x(r.amount)}`)
  }
  const dupTx = db
    .prepare(
      `SELECT COUNT(*) AS n FROM (SELECT txid FROM payout_intents WHERE status = 'sent' AND txid != ''
         GROUP BY txid HAVING COUNT(*) > 1)`,
    )
    .get().n
  console.log(`  txids credited to more than one intent: ${dupTx}`)
}
