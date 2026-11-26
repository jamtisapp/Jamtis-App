#!/usr/bin/env node
// Restore drill: prove a book can be rebuilt from a snapshot plus its log.
//
//   node tools/restore-drill.mjs --db data/book.db
//        [--snapshots <dir>]      real snapshots to restore from (default:
//                                 <db dir>/snapshots when it exists)
//        [--mirror <dir>]         sealed off-box copies (needs XMRPAD_SNAPSHOT_KEY)
//        [--operator-key <path>]  key the snapshots must be signed with
//        [--work <dir>] [--keep]  scratch directory, and keep it afterwards
//
// The source book is only ever READ: it is copied with SQLite's online backup
// API into a scratch directory, and everything below happens to the copy.
//
//   1. copy the book, record every table digest, the liability root, the log head
//   2. write the copy's log out as NDJSON (what an off-box tail looks like)
//   3. WIPE the copy: the file, its WAL and its shared-memory file
//   4. restore it from a snapshot plus the NDJSON tail, and compare
//
// Step 4 runs for every snapshot available: the newest real one (local or
// mirror) if any, and always a synthetic one at the midpoint of the log, so
// the drill exercises a real tail even on a book that was snapshotted a
// second ago. Exits 0 when every restore is identical, 1 on any difference,
// 2 when the drill itself cannot run.

import crypto from 'node:crypto'
import { DatabaseSync, backup } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { entriesAfter, head, registerOplogFunctions, replay, tableDigest, verifyChain, verifyState } from '../server/oplog.js'
import { describe, latestSnapshot, makeSnapshot, readSegments, restore } from '../server/snapshot.js'
import { loadOperatorKey } from '../server/receipts.js'
import { privateKeyFromSeed, rawPublicKey } from '../server/ops.js'
import { hex } from '../shared/ops-codec.js'

function args(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const k = a.slice(2)
    if (k === 'keep' || k === 'json') out[k] = true
    else out[k] = argv[++i]
  }
  return out
}

const say = (...m) => console.error('[restore-drill]', ...m)

export async function drill({ db: dbPath, snapshots = null, mirror = null, operatorKey = null, work = null, keep = false, secret = process.env.XMRPAD_SNAPSHOT_KEY }) {
  if (!dbPath || !existsSync(dbPath)) throw new Error(`no book at ${dbPath}`)
  const dir = work ? resolve(work) : mkdtempSync(join(tmpdir(), 'xmrpad-drill-'))
  mkdirSync(dir, { recursive: true })
  const copyPath = join(dir, 'book.db')
  const tailPath = join(dir, 'tail.ndjson')
  const report = { source: resolve(dbPath), work: dir, runs: [], ok: false }
  try {
    // 1. A consistent copy of the live file, taken without stopping it.
    const src = new DatabaseSync(dbPath, { readOnly: true })
    try {
      await backup(src, copyPath)
    } finally {
      src.close()
    }
    const copy = new DatabaseSync(copyPath)
    registerOplogFunctions(copy)
    let original
    let entries
    try {
      if (!copy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'oplog'").get()) {
        throw new Error('this book has no ops log yet: start it once with this version so the log can adopt its tables')
      }
      entries = entriesAfter(copy, 0)
      const chain = verifyChain(entries)
      if (!chain.ok) throw new Error(`the source log is broken at seq ${chain.break.seq}: ${chain.break.reason}`)
      const genesis = verifyState(copy)
      report.genesisReplay = { ok: genesis.ok, reason: genesis.reason, tables: genesis.tables }
      original = { ...describe(copy), oplogDigest: tableDigest(copy, 'oplog').digest }
    } finally {
      copy.close()
    }
    report.original = { head: original.oplog, stateDigest: original.stateDigest, liabilityRoot: original.liabilityRoot, rows: original.rows }

    // Exported segments, if there are any, must agree with the log they copy.
    const segDir = snapshots ? join(snapshots, 'oplog') : null
    if ((segDir && existsSync(segDir)) || mirror) {
      const segs = readSegments({ dir: segDir, mirrorDir: mirror, secret: mirror ? secret : null })
      const bySeq = new Map(entries.map((e) => [e.seq, e.hash]))
      const disagree = segs.filter((e) => bySeq.has(e.seq) && bySeq.get(e.seq) !== e.hash)
      report.segments = { entries: segs.length, coverTo: segs.at(-1)?.seq ?? 0, disagree: disagree.length }
      if (disagree.length) throw new Error(`exported log segments disagree with the book at seq ${disagree[0].seq}`)
    }

    // 2. The tail as a file: after the wipe, files are all there is.
    writeFileSync(tailPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')

    // Which snapshots to restore from.
    const key = operatorKey ? loadOperatorKey(operatorKey) : null
    const candidates = []
    const real = latestSnapshot({ dir: snapshots, mirrorDir: mirror, secret, operatorPk: key ? hex(key.publicKey) : null, maxSeq: original.oplog.seq })
    if (real?.manifest) {
      const at = entries.find((e) => e.seq === real.manifest.oplog.seq)
      // Without --operator-key a real snapshot is held to the key it names:
      // proof it is intact, not proof of who made it.
      const pk = key ? hex(key.publicKey) : real.manifest.operatorPk
      if (real.manifest.oplog.seq === 0 || at?.hash === real.manifest.oplog.hash) candidates.push({ label: `snapshot ${real.path}`, snapshot: real, pk })
      else report.skipped = `the newest snapshot (seq ${real.manifest.oplog.seq}) is not on this book's log history`
    }
    if (real?.rejected?.length) report.rejectedSnapshots = real.rejected
    const signer = key ?? (() => {
      const priv = privateKeyFromSeed(crypto.randomBytes(32))
      return { privateKey: priv, publicKey: rawPublicKey(crypto.createPublicKey(priv)) }
    })()
    const mid = Math.floor(entries.length / 2)
    const prefix = new DatabaseSync(':memory:')
    try {
      replay(prefix, entries.slice(0, mid))
      candidates.push({
        label: `synthetic snapshot at seq ${head(prefix).seq} of ${original.oplog.seq}`,
        snapshot: makeSnapshot(prefix, { height: 0, blockHash: 'drill', operatorKey: signer }),
        pk: hex(signer.publicKey),
      })
    } finally {
      prefix.close()
    }

    // 3 + 4, once per snapshot.
    for (const c of candidates) {
      for (const s of ['', '-wal', '-shm']) rmSync(copyPath + s, { force: true })
      const wiped = !['', '-wal', '-shm'].some((s) => existsSync(copyPath + s))
      const run = { label: c.label, wiped, identical: false, differences: [] }
      report.runs.push(run)
      if (!wiped) {
        run.differences.push('the copy could not be wiped')
        continue
      }
      const tail = readFileSync(tailPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      try {
        run.restore = restore({
          snapshot: c.snapshot,
          tail,
          targetPath: copyPath,
          operatorPk: c.pk,
          expect: { stateDigest: original.stateDigest, liabilityRoot: original.liabilityRoot.root, oplogHash: original.oplog.hash },
        })
      } catch (err) {
        run.differences.push(String(err.message ?? err))
        continue
      }
      const back = new DatabaseSync(copyPath, { readOnly: true })
      try {
        const now = describe(back)
        for (const t of new Set([...Object.keys(original.digests), ...Object.keys(now.digests)])) {
          if (original.digests[t] !== now.digests[t]) run.differences.push(`table ${t}`)
        }
        if (now.liabilityRoot.root !== original.liabilityRoot.root) run.differences.push('liability root')
        const atHead = back.prepare('SELECT hash FROM oplog WHERE seq = ?').get(original.oplog.seq)
        if (atHead?.hash !== original.oplog.hash) run.differences.push('log history')
        // The restored log is the original plus exactly one restore.performed entry.
        const extra = entriesAfter(back, original.oplog.seq)
        if (extra.length !== 1 || extra[0].kind !== 'restore.performed') run.differences.push('unexpected log entries after the original head')
      } finally {
        back.close()
      }
      run.identical = run.differences.length === 0
    }
    report.ok = report.genesisReplay.ok && report.runs.length > 0 && report.runs.every((r) => r.identical)
    return report
  } finally {
    if (!keep) rmSync(dir, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const a = args(process.argv.slice(2))
  if (!a.db) {
    console.error('usage: node tools/restore-drill.mjs --db <book.db> [--snapshots <dir>] [--mirror <dir>] [--operator-key <path>] [--work <dir>] [--keep]')
    process.exit(2)
  }
  const snapshots = a.snapshots ?? (existsSync(join(dirname(resolve(a.db)), 'snapshots')) ? join(dirname(resolve(a.db)), 'snapshots') : null)
  try {
    const report = await drill({ db: a.db, snapshots, mirror: a.mirror ?? null, operatorKey: a['operator-key'] ?? null, work: a.work ?? null, keep: Boolean(a.keep) })
    console.log(JSON.stringify(report, null, 2))
    for (const r of report.runs) say(`${r.identical ? 'IDENTICAL' : 'DIFFERENT'}: ${r.label}${r.differences.length ? ` (${r.differences.join('; ')})` : ''}`)
    if (!report.genesisReplay.ok) say(`genesis replay differs from the book: ${report.genesisReplay.reason}`)
    say(report.ok ? 'drill passed' : 'DRILL FAILED')
    process.exit(report.ok ? 0 : 1)
  } catch (err) {
    say(`cannot run: ${err.message ?? err}`)
    process.exit(2)
  }
}
