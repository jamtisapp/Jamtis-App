// Gold Rush was removed (owner decision 2026-11-07). Its tables held money:
// jackpot and leaderboard pots, committed draws, owed prize rights and fee
// allocations. A database, snapshot, ops log or signed rules version from a
// release that still had it must be REFUSED with a clear error, never replayed
// with those rows skipped, so no ledger or liability root changes silently.

import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { OpLog, entriesAfter, replayFresh } from '../server/oplog.js'
import { rebuildFromChain } from '../server/rebuild.js'
import { BOOT_CONFIG, rulesFrom } from '../server/rules.js'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { checkInvariants } from '../audit/invariants.mjs'

const REFUSED = /Gold Rush, which was removed from this release/

function goldLog() {
  const db = new DatabaseSync(':memory:')
  db.exec("CREATE TABLE kept (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO kept (v) VALUES ('a')")
  db.exec("CREATE TABLE gold_pools (id TEXT PRIMARY KEY, atomic TEXT NOT NULL DEFAULT '0'); INSERT INTO gold_pools VALUES ('jackpot', '123')")
  new OpLog(db, { enabled: true }).install()
  return { db, entries: entriesAfter(db, 0) }
}

test('an ops log carrying Gold Rush rows is refused on replay, not skipped', () => {
  const { entries } = goldLog()
  assert.ok(entries.some((e) => e.tbl === 'gold_pools'), 'fixture logs a gold table')
  assert.throws(() => replayFresh(entries), REFUSED)
  // A log with no removed-feature table still replays row for row.
  const db = new DatabaseSync(':memory:')
  db.exec("CREATE TABLE kept (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO kept (v) VALUES ('a')")
  new OpLog(db, { enabled: true }).install()
  const replayed = replayFresh(entriesAfter(db, 0))
  assert.equal(replayed.prepare('SELECT v FROM kept').get().v, 'a')
})

test('a rebuild from a log carrying Gold Rush rows is refused', async () => {
  const { entries } = goldLog()
  const wallet = { incomingTransfers: async () => [], outgoingTransfers: async () => [] }
  await assert.rejects(rebuildFromChain({ wallet, entries }), REFUSED)
})

test('a book whose database holds Gold Rush tables refuses to start', () => {
  const db = openDb(':memory:')
  db.exec("CREATE TABLE gold_prizes (id TEXT PRIMARY KEY, account_pk TEXT, atomic TEXT, state TEXT); INSERT INTO gold_prizes VALUES ('1', 'ab', '5', 'owed')")
  assert.throws(() => new Book(db, new SimWallet()), /starting the book refused: table gold_prizes belongs to Gold Rush/)
  assert.ok(checkInvariants(db).some((v) => v.invariant === 'I22'), 'the audit flags leftover Gold state')
})

test('signed rules carrying a Gold Rush section are refused, not put into force without it', () => {
  for (const extra of [{ gold: { mode: 'on' } }, { goldHistory: [] }]) {
    const db = openDb(':memory:')
    const config = { ...rulesFrom(BOOT_CONFIG), ...extra }
    assert.throws(
      () => new Book(db, new SimWallet(), null, null, { rulesOptions: { now: () => 1_800_000_000_000, notify: null, config } }),
      /carries a Gold Rush section/,
    )
  }
})

test('default signed rules carry no Gold section', () => {
  const r = rulesFrom(BOOT_CONFIG)
  assert.equal(r.gold, undefined)
  assert.equal(r.goldHistory, undefined)
})
