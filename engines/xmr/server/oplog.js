// The operations log: an append-only, hash-chained record of every change the
// book makes, kept in the same SQLite database and written in the SAME
// statement as the change itself.
//
// Why it is built from triggers rather than calls sprinkled through book.js:
// a log that the application remembers to write is a log that the application
// can forget to write. Every state change in this codebase is a row written to
// a table, so the log is attached to the tables. An AFTER trigger on each one
// appends the row's new image to `oplog` inside the statement that changed it.
// SQLite then guarantees the property this file exists for: a change and its
// log entry commit together or not at all. There is no window, crash or throw
// that can leave one without the other, because they are one write.
//
// Each entry is chained: hash = sha256(prevHash + "\n" + canonical JSON of the
// entry). Rewriting, removing or reordering any entry breaks every hash after
// it. UPDATE and DELETE on `oplog` are refused by triggers, and an INSERT that
// does not extend the current head is refused too, so the table can only grow
// at its end.
//
// What the log can rebuild: every tracked table, row for row, rowid for rowid
// (see replay()). That is markets, orders, notes, exits, fills, liquidity,
// payout intents, dividend and creator balances, receipts, published roots,
// flags: the whole book. Replaying the log into an empty database reproduces
// the same table digests and therefore the same liability root.
//
// What it cannot see: a write made by a connection that dropped the triggers
// first, or by a tool that edits the file directly. Those are not prevented,
// they are DETECTED: verifyState() replays the log and compares it with the
// live tables, and the reconciler freezes new money when they differ.

import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { parseJsonBig } from './jsonbig.js'
import { transaction } from './outbox.js'
import { Receipts, buildTree, leafHash } from './receipts.js'
import { hex } from '../shared/ops-codec.js'
import { assertNoRemovedFeatureEntries } from './removed-features.js'

/** The hash the first entry chains from. */
export const GENESIS_HASH = '0'.repeat(64)

/** Tables that are the log's own machinery, never logged themselves. */
const INFRA = new Set(['oplog', 'oplog_tables', 'sqlite_sequence'])
const isTrackable = (name) => !INFRA.has(name) && !name.startsWith('sqlite_')

const quoteId = (name) => `"${String(name).replace(/"/g, '""')}"`
const quoteStr = (s) => `'${String(s).replace(/'/g, "''")}'`
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex')

// ------------------------------------------------------------ hashing

/**
 * The canonical bytes of an entry: a fixed-order JSON array, so there is
 * exactly one serialisation and no key-ordering question to argue about.
 * `data` is the row image exactly as SQLite's json_object wrote it.
 */
export const canonicalEntry = (e) =>
  JSON.stringify([
    Number(e.seq),
    Number(e.ts),
    e.tbl,
    e.op,
    e.rid === null || e.rid === undefined ? null : Number(e.rid),
    e.old_rid === null || e.old_rid === undefined ? null : Number(e.old_rid),
    e.kind,
    e.data,
    e.types,
  ])

export const entryHash = (prevHash, e) => sha256hex(`${prevHash}\n${canonicalEntry(e)}`)

/** Fault injection for crash tests: called with each entry as it is hashed,
 *  i.e. after the row is written and before its log entry exists. A throw
 *  aborts the statement, which is exactly what a crash at that point does. */
const faults = new WeakMap()
export function setOplogFault(db, fn) {
  if (fn) faults.set(db, fn)
  else faults.delete(db)
}

/**
 * Register the SQL function the triggers call. Every connection that writes to
 * a book must have it, which is why openDb() calls this before migrating: a
 * trigger left by a previous run fires on the first write, and a connection
 * without the function would refuse that write rather than skip the log.
 */
export function registerOplogFunctions(db) {
  db.function('xp_oplog_hash', { deterministic: false, directOnly: false }, (prev, seq, ts, tbl, op, rid, oldRid, kind, data, types) => {
    const e = { seq, ts, tbl, op, rid, old_rid: oldRid, kind, data, types }
    const fault = faults.get(db)
    if (fault) fault(e)
    return entryHash(prev, e)
  })
}

// ------------------------------------------------------------ schema

export function ensureInfra(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oplog (
      seq        INTEGER PRIMARY KEY,
      ts         INTEGER NOT NULL,
      tbl        TEXT NOT NULL,
      op         TEXT NOT NULL,
      rid        INTEGER,
      old_rid    INTEGER,
      kind       TEXT NOT NULL,
      data       TEXT NOT NULL,
      types      TEXT NOT NULL,
      prev_hash  TEXT NOT NULL,
      hash       TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS oplog_tables (
      tbl         TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS oplog_events ON oplog(kind, seq) WHERE op = 'event';
    CREATE TRIGGER IF NOT EXISTS oplog_append_only_update BEFORE UPDATE ON oplog
    BEGIN SELECT RAISE(ABORT, 'oplog is append-only: entries cannot be changed'); END;
    CREATE TRIGGER IF NOT EXISTS oplog_append_only_delete BEFORE DELETE ON oplog
    BEGIN SELECT RAISE(ABORT, 'oplog is append-only: entries cannot be removed'); END;
    CREATE TRIGGER IF NOT EXISTS oplog_append_at_head BEFORE INSERT ON oplog
    WHEN NEW.seq IS NOT COALESCE((SELECT MAX(seq) FROM oplog), 0) + 1
      OR NEW.prev_hash IS NOT COALESCE((SELECT hash FROM oplog ORDER BY seq DESC LIMIT 1), '${GENESIS_HASH}')
    BEGIN SELECT RAISE(ABORT, 'oplog: an entry must extend the current head'); END;
  `)
}

const columnsOf = (db, tbl) => db.prepare(`PRAGMA table_info(${quoteId(tbl)})`).all().map((c) => c.name)

const tableSql = (db, tbl) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tbl)?.sql ?? ''

const indexSqls = (db, tbl) =>
  db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name")
    .all(tbl)
    .map((r) => r.sql)

/** Everything about a table's shape that replay must reproduce: its CREATE
 *  statement (SQLite rewrites it on ALTER) and its indexes, which decide what
 *  an INSERT OR REPLACE replaces. */
export const fingerprint = (db, tbl) => sha256hex(JSON.stringify([tableSql(db, tbl), indexSqls(db, tbl)]))

export const trackableTables = (db) =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name)
    .filter(isTrackable)

/** json_object over a row, with BLOB and REAL written as exact text (JSON has
 *  no blob and SQLite's default real formatting rounds). Chunked under the
 *  127-argument limit of older SQLite builds. */
function dataExpr(cols, ref) {
  const pairs = cols.map((c) => {
    const v = `${ref}.${quoteId(c)}`
    return `${quoteStr(c)}, CASE typeof(${v}) WHEN 'blob' THEN hex(${v}) WHEN 'real' THEN printf('%!.17g', ${v}) ELSE ${v} END`
  })
  const chunks = []
  for (let i = 0; i < pairs.length; i += 50) chunks.push(`json_object(${pairs.slice(i, i + 50).join(', ')})`)
  return chunks.reduce((acc, c) => (acc ? `json_patch(${acc}, ${c})` : c), '')
}

/** One letter per column (i t n b r): the storage class, so replay writes
 *  back exactly the type that was there. */
const typesExpr = (cols, ref) => `(${cols.map((c) => `substr(typeof(${ref}.${quoteId(c)}), 1, 1)`).join(' || ')})`

const LABELS = {
  markets: 'market',
  orders: 'order',
  notes: 'note',
  exits: 'exit',
  fills: 'fill',
  payout_intents: 'payout',
  lp_positions: 'lp.position',
  lp_removals: 'lp.remove',
  dividend_payouts: 'claim.dividend',
  creator_payouts: 'claim.creator',
  referral_bindings: 'referral.bind',
  referral_inflows: 'referral.credit',
  referral_payouts: 'claim.referral',
  referral_payout_parts: 'claim.referral.part',
  spend_markers: 'spend',
  receipts: 'receipt',
  liability_roots: 'root',
  onramp_swaps: 'onramp',
  custody_sweeps: 'sweep',
  pairs: 'pair',
  pair_requests: 'pair.request',
  pair_positions: 'pair.position',
  pair_removals: 'pair.remove',
  pair_swaps: 'pair.swap',
  pair_events: 'pair.event',
  route_orders: 'route',
  market_link_events: 'links.update',
}

/** A human label for the entry (market.live, exit.pending, payout.sent,
 *  lp.add, flag.halt=on...). Replay never reads it; auditors do. */
function kindExpr(tbl, cols, op) {
  const ref = op === 'del' ? 'OLD' : 'NEW'
  if (tbl === 'book_flags') return `'flag.' || ${ref}.key || '=' || ${ref}.value`
  if (tbl === 'lp_events') return `'lp.' || ${ref}.kind`
  if (tbl === 'creator_transfer_events') return `'creator.transfer.' || ${ref}.kind`
  const label = LABELS[tbl] ?? tbl
  if (op === 'del') return quoteStr(`${label}.delete`)
  if (tbl === 'notes' && op === 'upd') {
    return "CASE WHEN OLD.spent IS NOT NEW.spent THEN 'note.spent' ELSE 'note.update' END"
  }
  if (cols.includes('status')) {
    return op === 'ins'
      ? `${quoteStr(`${label}.`)} || NEW.status`
      : `CASE WHEN OLD.status IS NOT NEW.status THEN ${quoteStr(`${label}.`)} || NEW.status ELSE ${quoteStr(`${label}.update`)} END`
  }
  return quoteStr(`${label}.${op === 'ins' ? 'create' : 'update'}`)
}

const triggerName = (tbl, op) => quoteId(`oplog_${tbl}_${op}`)

function triggerSql(tbl, cols, op) {
  const ref = op === 'del' ? 'OLD' : 'NEW'
  const event = { ins: 'INSERT', upd: 'UPDATE', del: 'DELETE' }[op]
  const when =
    op === 'upd'
      ? ` WHEN OLD.rowid IS NOT NEW.rowid OR ${cols.map((c) => `OLD.${quoteId(c)} IS NOT NEW.${quoteId(c)}`).join(' OR ')}`
      : ''
  const rid = op === 'del' ? 'OLD.rowid' : 'NEW.rowid'
  const oldRid = op === 'upd' ? 'OLD.rowid' : 'NULL'
  const t = quoteStr(tbl)
  const o = quoteStr(op)
  return `CREATE TRIGGER IF NOT EXISTS ${triggerName(tbl, op)} AFTER ${event} ON ${quoteId(tbl)}${when}
BEGIN
  INSERT INTO oplog (seq, ts, tbl, op, rid, old_rid, kind, data, types, prev_hash, hash)
  SELECT x.seq, x.ts, ${t}, ${o}, x.rid, x.orid, x.kind, x.data, x.types, x.prev,
         xp_oplog_hash(x.prev, x.seq, x.ts, ${t}, ${o}, x.rid, x.orid, x.kind, x.data, x.types)
  FROM (SELECT
          COALESCE((SELECT MAX(seq) FROM oplog), 0) + 1 AS seq,
          COALESCE((SELECT hash FROM oplog ORDER BY seq DESC LIMIT 1), '${GENESIS_HASH}') AS prev,
          CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS ts,
          ${rid} AS rid, ${oldRid} AS orid,
          ${kindExpr(tbl, cols, op)} AS kind,
          ${dataExpr(cols, ref)} AS data,
          ${typesExpr(cols, ref)} AS types) AS x;
END`
}

/** Drop every row trigger the log owns (not the log's own guards). */
export function dropRowTriggers(db) {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'oplog\\_%' ESCAPE '\\' AND tbl_name != 'oplog'")
    .all()
  for (const r of rows) db.exec(`DROP TRIGGER IF EXISTS ${quoteId(r.name)}`)
  return rows.length
}

// ------------------------------------------------------------ reading

export function head(db) {
  const row = db.prepare('SELECT seq, hash FROM oplog ORDER BY seq DESC LIMIT 1').get()
  return row ? { seq: row.seq, hash: row.hash } : { seq: 0, hash: GENESIS_HASH }
}

export const entriesAfter = (db, seq = 0) => db.prepare('SELECT * FROM oplog WHERE seq > ? ORDER BY seq ASC').all(seq)

/**
 * Check a run of entries is one unbroken chain from `anchor`. Returns
 * { ok, count, head, break } where `break` names the first bad entry.
 */
export function verifyChain(entries, anchor = { seq: 0, hash: GENESIS_HASH }) {
  let prev = anchor
  let count = 0
  for (const e of entries) {
    const at = { seq: e.seq }
    if (Number(e.seq) !== Number(prev.seq) + 1) {
      return { ok: false, count, head: prev, break: { ...at, reason: `expected seq ${Number(prev.seq) + 1}, found ${e.seq}` } }
    }
    if (e.prev_hash !== prev.hash) {
      return { ok: false, count, head: prev, break: { ...at, reason: 'prev_hash does not name the entry before it' } }
    }
    if (entryHash(e.prev_hash, e) !== e.hash) {
      return { ok: false, count, head: prev, break: { ...at, reason: 'hash does not match the entry: it was altered' } }
    }
    prev = { seq: Number(e.seq), hash: e.hash }
    count++
  }
  return { ok: true, count, head: prev, break: null }
}

// ------------------------------------------------------------ digests

/**
 * A digest of one table: every row in rowid order, every value through
 * SQLite's quote(), which is exact for all five storage classes. Two tables
 * with the same digest hold the same rows with the same rowids and types.
 */
export function tableDigest(db, tbl) {
  const cols = columnsOf(db, tbl)
  const h = crypto.createHash('sha256').update(`${tbl}\u001f${cols.join('\u001f')}\n`)
  const sel = cols.map((c) => `quote(${quoteId(c)})`).join(` || char(31) || `)
  const stmt = db.prepare(`SELECT rowid AS r, ${sel} AS v FROM ${quoteId(tbl)} ORDER BY rowid`)
  let rows = 0
  for (const row of stmt.iterate()) {
    h.update(`${row.r}\u001e${row.v}\n`)
    rows++
  }
  return { digest: h.digest('hex'), rows }
}

/** Digests of every tracked table, plus one digest over all of them. */
export function stateDigests(db, tables = null) {
  const names = (tables ?? trackableTables(db)).slice().sort()
  const digests = {}
  const rows = {}
  for (const t of names) {
    const d = tableDigest(db, t)
    digests[t] = d.digest
    rows[t] = d.rows
  }
  const stateDigest = sha256hex(JSON.stringify(names.map((t) => [t, digests[t]])))
  return { digests, rows, stateDigest }
}

/** The liability root of whatever state `db` holds, computed exactly as
 *  Receipts.publishRoot computes it. */
export function liabilityRootOf(db) {
  // A replay that stops partway through adopting an older book can hold some
  // tables and not yet the ones the notes live in. Such a state owes nothing,
  // so its root is the empty tree rather than an error.
  let notes
  try {
    notes = Receipts.prototype.outstandingNotes.call({ db })
  } catch (err) {
    if (!/no such table/.test(String(err.message))) throw err
    notes = []
  }
  const { root } = buildTree(notes.map(leafHash))
  return {
    root: hex(root),
    leafCount: notes.length,
    totalUnits: String(notes.reduce((s, n) => s + BigInt(n.units), 0n)),
  }
}

export function stateSummary(db) {
  const { digests, rows, stateDigest } = stateDigests(db)
  return { digests, rows, stateDigest, liabilityRoot: liabilityRootOf(db), oplog: head(db) }
}

/** Table names whose digests differ between two summaries (either side). */
export function diffDigests(a, b) {
  const names = new Set([...Object.keys(a), ...Object.keys(b)])
  return [...names].sort().filter((t) => a[t] !== b[t])
}

// ------------------------------------------------------------ replay

function decodeRow(e) {
  const data = parseJsonBig(e.data)
  const cols = Object.keys(data)
  const vals = cols.map((c, i) => {
    const v = data[c]
    const t = e.types[i]
    if (v === null) return null
    if (t === 'b') return Buffer.from(String(v), 'hex')
    if (t === 'r') return Number(v)
    return v
  })
  return { cols, vals }
}

/**
 * Apply entries to `target`, in order, and append them verbatim to its log.
 *
 * `target` either is empty (replay from genesis) or holds a state whose log
 * head is the entry before the first one given (a snapshot plus its tail).
 * The chain is verified first; a broken chain applies nothing. Row triggers
 * are dropped for the duration, because the entries already ARE the log, and
 * foreign keys are off because the original order already satisfied them.
 * Returns { applied, head }. The caller reinstalls triggers (OpLog.install).
 */
export function replay(target, entries) {
  registerOplogFunctions(target)
  ensureInfra(target)
  const anchor = head(target)
  const chain = verifyChain(entries, anchor)
  if (!chain.ok) {
    throw new Error(`replay refused: the log does not chain from the target's head at seq ${anchor.seq}: ${chain.break.reason} (seq ${chain.break.seq})`)
  }
  assertNoRemovedFeatureEntries(entries, 'replay')
  dropRowTriggers(target)
  const fk = target.prepare('PRAGMA foreign_keys').get()?.foreign_keys
  target.exec('PRAGMA foreign_keys = OFF')
  const cache = new Map()
  const stmt = (sql) => {
    let s = cache.get(sql)
    if (!s) cache.set(sql, (s = target.prepare(sql)))
    return s
  }
  const putLog = target.prepare(
    `INSERT INTO oplog (seq, ts, tbl, op, rid, old_rid, kind, data, types, prev_hash, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  try {
    transaction(target, () => {
      for (const e of entries) {
        applyEntry(target, e, stmt, cache)
        putLog.run(e.seq, e.ts, e.tbl, e.op, e.rid ?? null, e.old_rid ?? null, e.kind, e.data, e.types, e.prev_hash, e.hash)
      }
    })
  } finally {
    if (fk) target.exec('PRAGMA foreign_keys = ON')
  }
  return { applied: entries.length, head: head(target) }
}

function applyEntry(db, e, stmt, cache) {
  const t = quoteId(e.tbl)
  switch (e.op) {
    case 'table': {
      // The table's full shape at the moment it was adopted (or changed): drop
      // whatever is there and recreate it; its rows follow as 'ins' entries.
      const { sql, indexes } = JSON.parse(e.data)
      db.exec(`DROP TABLE IF EXISTS ${t}`)
      db.exec(sql)
      for (const i of indexes) db.exec(i)
      cache.clear()
      db.prepare(
        `INSERT INTO oplog_tables (tbl, fingerprint, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(tbl) DO UPDATE SET fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`,
      ).run(e.tbl, fingerprint(db, e.tbl), e.ts)
      return
    }
    case 'drop':
      db.exec(`DROP TABLE IF EXISTS ${t}`)
      db.prepare('DELETE FROM oplog_tables WHERE tbl = ?').run(e.tbl)
      cache.clear()
      return
    case 'event':
      return // a statement for auditors; it changed no row
    case 'ins': {
      const { cols, vals } = decodeRow(e)
      stmt(`INSERT OR REPLACE INTO ${t} (rowid, ${cols.map(quoteId).join(', ')}) VALUES (?${', ?'.repeat(cols.length)})`).run(e.rid, ...vals)
      return
    }
    case 'upd': {
      const { cols, vals } = decodeRow(e)
      stmt(`UPDATE OR REPLACE ${t} SET rowid = ?, ${cols.map((c) => `${quoteId(c)} = ?`).join(', ')} WHERE rowid = ?`).run(e.rid, ...vals, e.old_rid)
      return
    }
    case 'del':
      stmt(`DELETE FROM ${t} WHERE rowid = ?`).run(e.rid)
      return
    default:
      throw new Error(`replay: unknown op '${e.op}' at seq ${e.seq}`)
  }
}

/** Replay `entries` from genesis into a fresh in-memory database. */
export function replayFresh(entries) {
  const db = new DatabaseSync(':memory:')
  replay(db, entries)
  return db
}

/** An in-memory copy of a database file or buffer (for replaying on top of a
 *  snapshot without touching it). */
export function memoryCopy(bytes) {
  const db = new DatabaseSync(':memory:')
  const image = Uint8Array.from(bytes)
  // Bytes 18-19 are the WAL flag; an in-memory image cannot be in WAL mode.
  if (image.length > 19 && image[18] === 2) image[18] = image[19] = 1
  db.deserialize(image)
  registerOplogFunctions(db)
  return db
}

/**
 * Is the live state exactly what the log says it should be?
 *
 * Replays the log (from genesis, or from `base`: { bytes } of a snapshot whose
 * log is a prefix of this one) into memory and compares every tracked table's
 * digest with the live one. Synchronous from first read to last, so no other
 * write can land in between on this connection.
 */
export function verifyState(db, { base = null } = {}) {
  const r = replayedState(db, { base })
  if (!r.ok) return { ok: false, reason: r.reason, tables: [] }
  const { target, from, chain } = r
  const { tables, live } = compareTracked(db, target)
  target.close()
  return {
    ok: tables.length === 0,
    reason: tables.length ? `the live state differs from the replayed log in: ${tables.join(', ')}` : '',
    tables,
    replayedFrom: from,
    head: chain.head,
    stateDigest: live.stateDigest,
  }
}

/**
 * What the log says the state is: `db`'s own log replayed into memory, from
 * genesis or from a snapshot (`base`) that lies on this log's history. The
 * whole chain is checked first; a broken chain replays nothing.
 * Returns { ok, reason } or { ok, target, from, chain }; the caller closes target.
 */
export function replayedState(db, { base = null } = {}) {
  let target
  let from = 0
  if (base) {
    target = memoryCopy(base.bytes)
    from = head(target).seq
    const ours = db.prepare('SELECT hash FROM oplog WHERE seq = ?').get(from)
    if (from > 0 && ours?.hash !== head(target).hash) {
      target.close()
      target = new DatabaseSync(':memory:')
      from = 0 // the snapshot is not on this log's history; start from genesis
    }
  } else {
    target = new DatabaseSync(':memory:')
  }
  const all = entriesAfter(db, 0)
  const chain = verifyChain(all)
  if (!chain.ok) {
    target.close()
    return { ok: false, reason: `the log's hash chain is broken at seq ${chain.break.seq}: ${chain.break.reason}` }
  }
  replay(target, all.slice(from))
  return { ok: true, target, from, chain }
}

const registryOf = (db) => {
  try {
    return db.prepare('SELECT tbl FROM oplog_tables ORDER BY tbl').all().map((r) => r.tbl)
  } catch {
    return []
  }
}

/** Digest every table either side's log tracks; a table present on one side
 *  only is a difference too. */
export function compareTracked(live, replayed) {
  const names = [...new Set([...registryOf(live), ...registryOf(replayed)])].sort()
  const a = stateDigests(live, names.filter((t) => tableSql(live, t)))
  const b = stateDigests(replayed, names.filter((t) => tableSql(replayed, t)))
  return { tables: diffDigests(a.digests, b.digests), live: a, replayed: b }
}

/** Replace whole tables in `db` with `src`'s rows, rowid for rowid, exact
 *  types. The caller has dropped the row triggers and holds a transaction. */
function copyTables(src, db, tables) {
  for (const t of tables) {
    if (!tableSql(src, t)) {
      db.exec(`DROP TABLE IF EXISTS ${quoteId(t)}`)
      continue
    }
    if (!tableSql(db, t) || fingerprint(db, t) !== fingerprint(src, t)) {
      db.exec(`DROP TABLE IF EXISTS ${quoteId(t)}`)
      db.exec(tableSql(src, t))
      for (const i of indexSqls(src, t)) db.exec(i)
    }
    db.exec(`DELETE FROM ${quoteId(t)}`)
    const cols = columnsOf(src, t)
    const sel = src.prepare(`SELECT rowid AS "__rid", ${cols.map(quoteId).join(', ')} FROM ${quoteId(t)} ORDER BY rowid`)
    sel.setReadBigInts(true) // an INTEGER above 2^53 must not round on its way across
    const put = db.prepare(`INSERT INTO ${quoteId(t)} (rowid, ${cols.map(quoteId).join(', ')}) VALUES (?${', ?'.repeat(cols.length)})`)
    for (const row of sel.iterate()) put.run(row.__rid, ...cols.map((c) => row[c]))
  }
}

// ------------------------------------------------------------ the live log

export class OpLog {
  constructor(db, { enabled = process.env.XMRPAD_OPLOG !== 'off' } = {}) {
    this.db = db
    this.enabled = enabled
    /** Last entry the chain has been checked up to, for incremental checks. */
    this.verified = { seq: 0, hash: GENESIS_HASH }
    registerOplogFunctions(db)
    ensureInfra(db)
    if (!enabled) {
      // Switching the log off is a decision, so it is written down: the row
      // triggers go, and the log says when. Anything changed while it is off is
      // not in the chain, and verifyState() reports exactly those tables once
      // it is back on.
      if (dropRowTriggers(db) > 0) this.#appendMeta('', 'event', 'oplog.disabled', { by: 'XMRPAD_OPLOG=off' })
    }
  }

  /**
   * Put a trigger on every table, and adopt into the log any table it has not
   * seen (or whose shape changed): its CREATE statement, then every row it
   * holds. Idempotent and cheap when nothing changed, so the tick calls it to
   * pick up tables created after startup.
   */
  install() {
    if (!this.enabled) return { adopted: [] }
    const db = this.db
    // SQLite bumps schema_version on every CREATE, ALTER and DROP, so an
    // unchanged number means there is nothing to adopt and no trigger missing.
    const schemaVersion = () => db.prepare('PRAGMA schema_version').get().schema_version
    if (this.schemaSeen !== undefined && schemaVersion() === this.schemaSeen) return { adopted: [] }
    const registry = new Map(db.prepare('SELECT tbl, fingerprint FROM oplog_tables').all().map((r) => [r.tbl, r.fingerprint]))
    const triggers = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all().map((r) => r.name))
    const tables = trackableTables(db)
    const adopted = []
    transaction(db, () => {
      for (const tbl of tables) {
        const cols = columnsOf(db, tbl)
        const fp = fingerprint(db, tbl)
        if (registry.get(tbl) === fp) {
          const missing = ['ins', 'upd', 'del'].filter((op) => !triggers.has(`oplog_${tbl}_${op}`))
          if (missing.length) db.exec(missing.map((op) => triggerSql(tbl, cols, op)).join(';\n'))
          continue
        }
        for (const op of ['ins', 'upd', 'del']) db.exec(`DROP TRIGGER IF EXISTS ${triggerName(tbl, op)}`)
        this.#appendMeta(tbl, 'table', registry.has(tbl) ? 'schema.reset' : 'schema.adopt', {
          sql: tableSql(db, tbl),
          indexes: indexSqls(db, tbl),
        })
        const rows = db
          .prepare(`SELECT rowid AS rid, ${dataExpr(cols, 't')} AS data, ${typesExpr(cols, 't')} AS types FROM ${quoteId(tbl)} AS t ORDER BY rowid`)
          .all()
        for (const r of rows) this.#append({ tbl, op: 'ins', rid: r.rid, old_rid: null, kind: 'adopt', data: r.data, types: r.types })
        db.exec(['ins', 'upd', 'del'].map((op) => triggerSql(tbl, cols, op)).join(';\n'))
        db.prepare(
          `INSERT INTO oplog_tables (tbl, fingerprint, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(tbl) DO UPDATE SET fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`,
        ).run(tbl, fp, Date.now())
        adopted.push(tbl)
      }
      for (const tbl of registry.keys()) {
        if (tables.includes(tbl)) continue
        this.#appendMeta(tbl, 'drop', 'schema.drop', {})
        db.prepare('DELETE FROM oplog_tables WHERE tbl = ?').run(tbl)
      }
    })
    this.schemaSeen = schemaVersion()
    return { adopted }
  }

  #append({ tbl, op, rid = null, old_rid = null, kind, data, types = '' }) {
    const h = head(this.db)
    const e = { seq: h.seq + 1, ts: Date.now(), tbl, op, rid, old_rid, kind, data, types }
    const fault = faults.get(this.db)
    if (fault) fault(e)
    e.prev_hash = h.hash
    e.hash = entryHash(h.hash, e)
    this.putStmt ??= this.db.prepare(
      `INSERT INTO oplog (seq, ts, tbl, op, rid, old_rid, kind, data, types, prev_hash, hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    this.putStmt.run(e.seq, e.ts, e.tbl, e.op, e.rid, e.old_rid, e.kind, e.data, e.types, e.prev_hash, e.hash)
    return e
  }

  #appendMeta(tbl, op, kind, payload) {
    return this.#append({ tbl, op, kind, data: JSON.stringify(payload) })
  }

  /**
   * A statement for the record that changes no row: a snapshot taken, a
   * restore performed, an environment halt observed. Replay skips it.
   */
  event(kind, payload = {}) {
    if (!this.enabled) return null
    return this.#appendMeta('', 'event', kind, payload)
  }

  head() {
    return this.enabled ? head(this.db) : { seq: 0, hash: GENESIS_HASH }
  }

  /** The newest event of `kind` as { seq, ts, payload }, or null. */
  lastEvent(kind) {
    const row = this.db.prepare("SELECT seq, ts, data FROM oplog WHERE op = 'event' AND kind = ? ORDER BY seq DESC LIMIT 1").get(kind)
    return row ? { seq: row.seq, ts: row.ts, payload: JSON.parse(row.data) } : null
  }

  /** Every event of `kind`, oldest first. */
  events(kind) {
    return this.db
      .prepare("SELECT seq, ts, data FROM oplog WHERE op = 'event' AND kind = ? ORDER BY seq ASC")
      .all(kind)
      .map((r) => ({ seq: r.seq, ts: r.ts, payload: JSON.parse(r.data) }))
  }

  /** Check the entries appended since the last check. Cheap enough per tick. */
  verifyIncremental() {
    if (!this.enabled) return { ok: true, count: 0, head: this.verified, break: null }
    const r = verifyChain(entriesAfter(this.db, this.verified.seq), this.verified)
    if (r.ok) this.verified = r.head
    return r
  }

  /**
   * Make the live tables what the log says they are. For the case where the
   * log holds a change the tables do not (a write that reached the log and not
   * the row: impossible through the triggers, possible through a tool or a
   * damaged file). Every differing table is replaced whole from the replayed
   * log, and the repair is itself an entry. Refuses on a broken chain: a log
   * that cannot be trusted is never used to overwrite anything.
   */
  repairFromLog({ base = null, reason = '' } = {}) {
    const r = replayedState(this.db, { base })
    if (!r.ok) throw new Error(`repair refused: ${r.reason}`)
    const { target } = r
    try {
      const { tables } = compareTracked(this.db, target)
      if (tables.length === 0) return { repaired: [] }
      const fk = this.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys
      this.db.exec('PRAGMA foreign_keys = OFF')
      try {
        transaction(this.db, () => {
          dropRowTriggers(this.db)
          copyTables(target, this.db, tables)
          this.#appendMeta('', 'event', 'repair.from-log', { tables, reason })
        })
      } finally {
        if (fk) this.db.exec('PRAGMA foreign_keys = ON')
      }
      this.install()
      return { repaired: tables }
    } finally {
      target.close()
    }
  }

  /**
   * The other way round: the tables are right and the log missed a change
   * (a write made with the triggers off). The named tables are adopted again,
   * whole, as a `schema.reset`, behind an entry that says who accepted it and
   * why. After this the log reproduces the live state, and the acceptance is
   * on the record forever.
   */
  acceptLive(tables, reason) {
    if (!reason) throw new Error('accepting the live state needs a reason for the record')
    transaction(this.db, () => {
      this.#appendMeta('', 'event', 'repair.accept-live', { tables, reason })
      const del = this.db.prepare('DELETE FROM oplog_tables WHERE tbl = ?')
      for (const t of tables) del.run(t)
    })
    this.schemaSeen = undefined // the registry changed, the schema did not
    return this.install()
  }

  /** The whole chain from genesis. */
  verifyAll() {
    const r = verifyChain(entriesAfter(this.db, 0))
    if (r.ok) this.verified = r.head
    return r
  }

  status() {
    if (!this.enabled) return { enabled: false }
    const h = this.head()
    return {
      enabled: true,
      head: h,
      verifiedTo: this.verified.seq,
      tables: this.db.prepare('SELECT COUNT(*) AS n FROM oplog_tables').get().n,
    }
  }
}
