#!/usr/bin/env node
// Operator commands for the bookkeeping safety net (docs/recovery.md).
// Every command that writes works on a STOPPED book: stop the server first.
//
//   verify      --db <book.db>                       chain + replay check, no writes
//   restore     --to <new.db> [--snapshots <dir>] [--mirror <dir>] [--log-from <old.db>]
//               restore the newest verified snapshot plus every log entry after
//               it (exported segments, and the old file's log if it still opens)
//   rebuild     --snapshots <dir> [--mirror <dir>] [--write <new.db>]
//               replay the signed log and compare it with the wallet's own
//               history (XMRPAD_WALLET=rpc settings); prints every difference
//   repair      --db <book.db> --reason <text>       make the tables what the log says
//   accept-live --db <book.db> --tables a,b --reason <text>
//               the tables are right, the log missed a change: adopt them on the record
//   ack-outflow --db <book.db> --txid <txid> --reason <text>
//               an outgoing transfer the book did not make was the operator's
//
// --operator-key <path> (default XMRPAD_OPERATOR_KEY or data/operator.key) is
// the key snapshots and segments must be signed with. XMRPAD_SNAPSHOT_KEY
// opens the mirror. Prints JSON; exits 1 when the answer is "not safe".

import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { OpLog, entriesAfter, registerOplogFunctions, verifyChain, verifyState } from '../server/oplog.js'
import { latestSnapshot, readSegments, restore } from '../server/snapshot.js'
import { rebuildFromChain, writeRebuilt } from '../server/rebuild.js'
import { loadOperatorKey } from '../server/receipts.js'
import { makeWallet } from '../server/wallet.js'
import { hex } from '../shared/ops-codec.js'

const [cmd, ...rest] = process.argv.slice(2)
const a = {}
for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) a[rest[i].slice(2)] = rest[i + 1]?.startsWith('--') ? true : rest[++i]
const print = (o) => console.log(JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? String(v) : v), 2))
const die = (m, code = 2) => {
  console.error(`[recovery] ${m}`)
  process.exit(code)
}
const operatorPk = () => hex(loadOperatorKey(a['operator-key'] ?? process.env.XMRPAD_OPERATOR_KEY ?? 'data/operator.key').publicKey)
const secret = process.env.XMRPAD_SNAPSHOT_KEY || null

function openBook(path) {
  if (!path || !existsSync(path)) die(`no book at ${path}`)
  const db = new DatabaseSync(path)
  registerOplogFunctions(db)
  return db
}

/** The newest verified snapshot and every entry after it from every source. */
function sources() {
  const pk = operatorPk()
  const snapshot = latestSnapshot({ dir: a.snapshots ?? null, mirrorDir: a.mirror ?? null, secret, operatorPk: pk })
  if (!snapshot?.manifest) die(`no snapshot verifies${snapshot?.rejected?.length ? `: ${snapshot.rejected.map((r) => r.reason).join('; ')}` : ''}`)
  let entries = readSegments({ dir: a.snapshots ? join(a.snapshots, 'oplog') : null, mirrorDir: a.mirror ?? null, secret, operatorPk: pk })
  if (a['log-from'] && existsSync(a['log-from'])) {
    try {
      const old = new DatabaseSync(a['log-from'], { readOnly: true })
      const more = entriesAfter(old, 0)
      old.close()
      if (verifyChain(more).ok) {
        const have = new Map(entries.map((e) => [e.seq, e]))
        for (const e of more) {
          if (have.has(e.seq) && have.get(e.seq).hash !== e.hash) die(`the old file's log and the exported log disagree at seq ${e.seq}`)
          have.set(e.seq, e)
        }
        entries = [...have.values()].sort((x, y) => x.seq - y.seq)
      } else console.error('[recovery] the old file\'s log is broken; using exported segments only')
    } catch (err) {
      console.error(`[recovery] the old file does not open (${err.message}); using exported segments only`)
    }
  }
  return { snapshot, entries, pk }
}

switch (cmd) {
  case 'verify': {
    const db = openBook(a.db)
    const chain = verifyChain(entriesAfter(db, 0))
    const state = chain.ok ? verifyState(db) : null
    print({ chain, state })
    process.exit(chain.ok && state.ok ? 0 : 1)
    break
  }
  case 'restore': {
    if (!a.to) die('restore needs --to <new.db>')
    const { snapshot, entries, pk } = sources()
    const report = restore({ snapshot, tail: entries, targetPath: a.to, operatorPk: pk })
    print({ restoredTo: a.to, ...report, next: 'start the server on this file: new money stays closed until the first reconciliation passes' })
    break
  }
  case 'rebuild': {
    const { snapshot, entries, pk } = sources()
    const r = await rebuildFromChain({ wallet: makeWallet(), snapshot, entries, operatorPk: pk })
    if (a.write) await writeRebuilt(r.state, a.write)
    r.state.close()
    print({ ok: r.ok, critical: r.critical, coverage: r.coverage, summary: r.summary, snapshotDiff: r.snapshotDiff, differences: r.differences, written: a.write ?? null })
    process.exit(r.ok ? 0 : 1)
    break
  }
  case 'repair': {
    if (!a.reason) die('repair needs --reason')
    const db = openBook(a.db)
    print(new OpLog(db).repairFromLog({ reason: a.reason }))
    break
  }
  case 'accept-live': {
    if (!a.reason || !a.tables) die('accept-live needs --tables and --reason')
    const db = openBook(a.db)
    print(new OpLog(db).acceptLive(String(a.tables).split(','), a.reason))
    break
  }
  case 'ack-outflow': {
    if (!a.reason || !a.txid) die('ack-outflow needs --txid and --reason')
    const db = openBook(a.db)
    print(new OpLog(db).event('reconcile.ack-outflow', { txid: a.txid, reason: a.reason }))
    break
  }
  default:
    die('usage: node tools/recovery.mjs verify|restore|rebuild|repair|accept-live|ack-outflow ... (see the header of this file)')
}
