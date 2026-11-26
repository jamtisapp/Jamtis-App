#!/usr/bin/env node
// Compare every payout the book recorded with what its wallet actually sent.
//
// Written for the crash test in tasks/crash-safety-outbox.md: kill the book
// mid exit-storm, restart it, tick, then run this. For every payout intent it
// counts the wallet's outgoing transfers (mined, pending or in the pool) that
// pay exactly that amount to exactly that address, and reports:
//
//   double paid     more than one matching transfer: someone was paid twice
//   silently unpaid an intent recorded as sent with no matching transfer, or
//                   an owed exit with no intent at all
//   flagged         uncertain or stale-sending intents: a human must look
//
// It reads the database read-only and only calls get_transfers on the wallet.
//
//   node tools/payout-audit.mjs [path/to/book.db] [wallet-rpc-url]

import { DatabaseSync } from 'node:sqlite'

const dbPath = process.argv[2] ?? 'data/regtest.db'
const walletUrl = process.argv[3] ?? 'http://127.0.0.1:38085/json_rpc'
const db = new DatabaseSync(dbPath, { readOnly: true })
const x = (a) => (Number(a) / 1e12).toFixed(9)

const res = await fetch(walletUrl, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: '0',
    method: 'get_transfers',
    params: { out: true, pending: true, pool: true, account_index: 0 },
  }),
})
const r = (await res.json()).result ?? {}
const outs = [...(r.out ?? []), ...(r.pending ?? []), ...(r.pool ?? [])]
// (address, amount) -> list of txids that paid it
const paid = new Map()
for (const t of outs) {
  for (const d of t.destinations ?? []) {
    const k = `${d.address}|${BigInt(d.amount)}`
    if (!paid.has(k)) paid.set(k, [])
    paid.get(k).push(t.txid)
  }
}

const intents = db.prepare('SELECT * FROM payout_intents').all()
let doublePaid = 0
let silentlyUnpaid = 0
let flagged = 0
let chainTotal = 0n
let bookOwedOrPaid = 0n
const problems = []
// Two intents may legitimately share an address and amount; each wallet
// transfer can satisfy only one of them.
const groups = new Map()
for (const i of intents) {
  if (i.status === 'cancelled') continue
  const k = `${i.address}|${BigInt(i.amount_atomic)}`
  if (!groups.has(k)) groups.set(k, [])
  groups.get(k).push(i)
}
for (const [k, list] of groups) {
  const txs = paid.get(k) ?? []
  const amount = BigInt(list[0].amount_atomic)
  chainTotal += amount * BigInt(txs.length)
  bookOwedOrPaid += amount * BigInt(list.length)
  if (txs.length > list.length) {
    doublePaid += txs.length - list.length
    problems.push(`DOUBLE PAID ${list.map((i) => `${i.kind}:${i.ref.slice(0, 8)}`).join(',')}: ${txs.length} transfers for ${list.length} intent(s)`)
  }
  for (const i of list) {
    if (i.status === 'sent' && !txs.includes(i.txid)) {
      silentlyUnpaid++
      problems.push(`SENT BUT NOT IN WALLET ${i.kind}:${i.ref.slice(0, 8)} txid ${i.txid.slice(0, 12)}`)
    }
    if (i.status === 'uncertain' || i.status === 'sending') flagged++
  }
}

// Exits that debited a note but have no intent at all would be the old
// silent loss.
const orphanExits = db
  .prepare(
    `SELECT COUNT(*) AS n FROM exits e WHERE e.status != 'paid'
       AND NOT EXISTS (SELECT 1 FROM payout_intents p WHERE p.kind = 'exit' AND p.ref = e.id)`,
  )
  .get().n
silentlyUnpaid += orphanExits

const byStatus = db
  .prepare('SELECT kind, status, COUNT(*) AS n FROM payout_intents GROUP BY kind, status ORDER BY kind, status')
  .all()
console.log('intents:')
for (const s of byStatus) console.log(`  ${String(s.n).padStart(5)} ${s.kind.padEnd(14)} ${s.status}`)
console.log(`exits owed with no intent : ${orphanExits}`)
console.log(`double paid               : ${doublePaid}`)
console.log(`silently unpaid           : ${silentlyUnpaid}`)
console.log(`flagged for review        : ${flagged}`)
console.log(`chain paid to these sinks : ${x(chainTotal)} XMR`)
console.log(`book owes or paid them    : ${x(bookOwedOrPaid)} XMR`)
console.log(`chain exceeds book        : ${chainTotal > bookOwedOrPaid ? 'YES' : 'no'}`)
for (const p of problems.slice(0, 20)) console.log(`  ${p}`)
process.exit(doublePaid > 0 || silentlyUnpaid > 0 || chainTotal > bookOwedOrPaid ? 1 : 0)
