// Continuous reconciliation: the job that makes a bookkeeping error loud.
//
// Every tick it asks four questions, and any wrong answer FREEZES new money
// (orders, liquidity deposits, market creation, and the filling of deposits
// that arrive meanwhile) while exits, refunds and withdrawals stay open. It is
// the same asymmetry as a halt (server/safety.js): refusing to take money is
// always safe, refusing to give it back never is.
//
//   oplog.chain        is the ops log one unbroken hash chain?
//   oplog.state        are the live tables exactly what replaying the log
//                      produces? (from the latest snapshot, every few minutes)
//   reconcile.solvency does the wallet (+ vault) hold what the book owes?
//   reconcile.ledger   is every stored amount a non-negative integer?
//   reconcile.outflow  did any money leave the wallet that the book did not
//                      send? (every outgoing transfer since the baseline must
//                      be a payout intent, a custody sweep, or acknowledged)
//
// A freeze clears itself when its own check passes again, except `restore`,
// which a restored book starts with and which clears only when every check
// has passed once. The reasons are in /api/health under safety.freezes and
// in full under recovery.
//
// Snapshots (server/snapshot.js) are taken from here too, on a timer, with
// the chain height and block hash they were taken at.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { OpLog, verifyState } from './oplog.js'
import { Snapshots } from './snapshot.js'

/** Check timers run on the monotonic clock: the simulator moves Date.now by
 *  days per step, and a replay per simulated ten minutes is not a check. */
const mono = () => performance.now()

const envMs = (name, fallback) => {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v >= 0 ? v : fallback
}

/** Columns that hold an amount and must always read as a non-negative integer. */
const AMOUNT_COLUMNS = {
  markets: ['sold', 'reserve_atomic', 'pool_units', 'fees_atomic', 'escrow_atomic', 'seed_paid', 'fee_paid', 'lp_shares'],
  notes: ['units'],
  exits: ['units', 'gross_atomic', 'fee_atomic', 'payout_atomic'],
  orders: ['received_atomic', 'spent_atomic', 'refund_atomic', 'units_filled'],
  payout_intents: ['amount_atomic'],
  lp_positions: ['shares'],
  referral_inflows: ['volume_atomic', 'fee_atomic', 'amount_atomic'],
  referral_payouts: ['amount'],
  referral_payout_parts: ['amount'],
  pairs: ['reserve_a', 'reserve_b', 'lp_shares', 'fee_paid'],
  pair_positions: ['shares'],
}

export class Recovery {
  constructor(
    book,
    {
      snapshotDir = process.env.XMRPAD_SNAPSHOT_DIR || null,
      mirrorDir = process.env.XMRPAD_SNAPSHOT_MIRROR_DIR || null,
      secret = process.env.XMRPAD_SNAPSHOT_KEY || null,
      snapshotEveryMs = envMs('XMRPAD_SNAPSHOT_EVERY_MS', 3_600_000),
      stateEveryMs = envMs('XMRPAD_RECONCILE_STATE_MS', 600_000),
      exportEveryMs = envMs('XMRPAD_OPLOG_EXPORT_MS', 60_000),
      ledgerEveryMs = envMs('XMRPAD_RECONCILE_LEDGER_MS', 60_000),
    } = {},
  ) {
    this.book = book
    this.db = book.db
    this.safety = book.safety
    this.oplog = new OpLog(book.db)
    this.oplog.install()
    const location = typeof book.db.location === 'function' ? book.db.location() : null
    const dir = snapshotDir ?? (location ? join(dirname(location), 'snapshots') : null)
    this.snapshots =
      dir && this.oplog.enabled
        ? new Snapshots(book.db, { dir, mirrorDir, secret, operatorKey: book.receipts.key, oplog: this.oplog })
        : null
    this.snapshotEveryMs = snapshotEveryMs
    this.stateEveryMs = stateEveryMs
    this.exportEveryMs = exportEveryMs
    this.ledgerEveryMs = ledgerEveryMs
    this.lastSnapshotAt = this.#latestSnapshotTime()
    // A book file is replayed against its log on the first tick: that is when
    // an edit made while the server was down would show. An in-memory book
    // has no "while it was down", so it waits for the timer.
    this.lastStateAt = location ? -Infinity : mono()
    this.lastExportAt = -Infinity
    this.lastLedgerAt = -Infinity
    this.baseCache = null
    this.checks = {}
    this.lastRun = null
    // A restored book keeps new money closed until it has reconciled once.
    const restored = this.oplog.enabled ? this.oplog.lastEvent('restore.performed') : null
    const verified = this.oplog.enabled ? this.oplog.lastEvent('restore.verified') : null
    if (restored && (!verified || verified.seq < restored.seq)) {
      this.safety.freeze('restore', 'this book was restored from a snapshot and has not yet passed reconciliation')
    }
  }

  #latestSnapshotTime() {
    const last = this.snapshots?.list().at(-1)
    if (!last) return 0
    try {
      // Only the timer reads this; the snapshot itself is verified when used.
      return JSON.parse(readFileSync(join(this.snapshots.dir, `${last.name}.json`), 'utf8')).takenAt ?? 0
    } catch {
      return 0
    }
  }

  /** Record a check's outcome and freeze or thaw its key to match. */
  #mark(key, ok, detail) {
    this.checks[key] = { ok, ...detail, checkedAt: Date.now() }
    if (ok === true) this.safety.thaw(key)
    else if (ok === false) this.safety.freeze(key, detail.reason)
    // ok === null: unknown. Leave the key as it was: an unreadable wallet
    // neither raises nor clears a freeze.
  }

  /** The base for a state check: the newest local snapshot, cached by seq. */
  #base() {
    if (!this.snapshots) return null
    const last = this.snapshots.list().at(-1)
    if (!last) return null
    if (this.baseCache?.seq === last.seq) return this.baseCache.snap
    const snap = this.snapshots.latest()
    if (!snap?.manifest) return null
    this.baseCache = { seq: last.seq, snap }
    return snap
  }

  /**
   * Run every check now. `full` forces the state replay regardless of its
   * timer. Never throws: a check that cannot run is recorded as failed (for
   * the log checks) or unknown (for the wallet).
   */
  async reconcile({ full = false } = {}) {
    const now = Date.now()
    // A restored book is not trusted on a timer: it is replayed now.
    if (this.safety.freezes.has('restore') && !this.checks['oplog.state']?.ok) full = true
    if (this.oplog.enabled) {
      try {
        this.oplog.install() // tables created since the last pass join the log
      } catch (err) {
        this.#mark('oplog.state', false, { reason: `the log could not adopt new tables: ${err.message}` })
      }
      const chain = this.oplog.verifyIncremental()
      this.#mark('oplog.chain', chain.ok, chain.ok ? { head: chain.head } : { reason: `the ops log's hash chain is broken at seq ${chain.break.seq}: ${chain.break.reason}` })
      if (full || mono() - this.lastStateAt >= this.stateEveryMs) {
        this.lastStateAt = mono()
        try {
          const s = verifyState(this.db, { base: this.#base() })
          this.#mark('oplog.state', s.ok, s.ok ? { replayedFrom: s.replayedFrom, head: s.head } : { reason: s.reason, tables: s.tables })
        } catch (err) {
          this.#mark('oplog.state', false, { reason: `the log could not be replayed: ${err.message}` })
        }
      }
    }
    // A scan of every amount column: on the ledger timer, not every tick.
    if (full || !this.checks['reconcile.ledger'] || mono() - this.lastLedgerAt >= this.ledgerEveryMs) {
      this.lastLedgerAt = mono()
      this.#checkLedger()
    }
    this.#checkSolvency()
    await this.#checkOutflows()

    const failing = Object.entries(this.checks).filter(([, c]) => c.ok === false).map(([k]) => k)
    const allKnown = Object.values(this.checks).every((c) => c.ok !== null)
    if (this.safety.freezes.has('restore') && failing.length === 0 && allKnown && this.checks['oplog.state']?.ok) {
      this.safety.thaw('restore')
      this.oplog.event('restore.verified', { head: this.oplog.head(), checks: Object.keys(this.checks) })
    }
    this.lastRun = { at: now, ok: failing.length === 0, failing }
    return { ok: failing.length === 0, failing, checks: this.checks }
  }

  #checkLedger() {
    const bad = []
    for (const [tbl, cols] of Object.entries(AMOUNT_COLUMNS)) {
      let have
      try {
        have = new Set(this.db.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => c.name))
      } catch {
        continue
      }
      for (const c of cols.filter((x) => have.has(x))) {
        const n = this.db.prepare(`SELECT COUNT(*) AS n FROM ${tbl} WHERE typeof(${c}) != 'text' OR ${c} = '' OR ${c} GLOB '*[^0-9]*'`).get().n
        if (n > 0) bad.push(`${tbl}.${c} (${n} rows)`)
      }
    }
    this.#mark('reconcile.ledger', bad.length === 0, bad.length ? { reason: `amounts that are not non-negative integers: ${bad.join(', ')}` } : {})
  }

  /** Wallet (+ vault) against reserves and everything owed, from the
   *  solvency reading the tick just took. */
  #checkSolvency() {
    const s = this.safety.lastSolvency
    if (!s || s.solvent === null || s.solvent === undefined) {
      this.#mark('reconcile.solvency', null, { reason: s?.unknown ?? 'solvency not read yet' })
      return
    }
    const reserve = this.db
      .prepare('SELECT reserve_atomic FROM markets')
      .all()
      .reduce((sum, r) => sum + BigInt(r.reserve_atomic), 0n)
    const detail = {
      walletAtomic: String(s.walletBalanceAtomic),
      vaultAtomic: String(s.vaultAtomic),
      reserveAtomic: String(reserve),
      escrowAtomic: String(s.escrowHeldAtomic),
      liabilitiesAtomic: String(s.liabilitiesAtomic),
      requiredAtomic: String(s.requiredAtomic),
    }
    if (s.solvent) this.#mark('reconcile.solvency', true, detail)
    else {
      this.#mark('reconcile.solvency', false, {
        ...detail,
        reason: `the wallet holds ${s.heldAtomic} atomic against ${s.requiredAtomic} owed (reserves ${reserve})`,
      })
    }
  }

  /** The height outgoing transfers are checked from: the first time this
   *  book reconciled, so history from before the log existed is not judged. */
  async #baseline() {
    if (this.baselineHeight !== undefined) return this.baselineHeight
    const ev = this.oplog.enabled ? this.oplog.lastEvent('reconcile.baseline') : null
    if (ev) return (this.baselineHeight = Number(ev.payload.height))
    const height = Number(await this.book.wallet.height())
    this.oplog.event('reconcile.baseline', { height })
    return (this.baselineHeight = height)
  }

  async #checkOutflows() {
    const wallet = this.book.wallet
    if (typeof wallet.outgoingTransfers !== 'function') return
    const restored = this.safety.freezes.has('restore')
    if (restored) {
      // Before judging outflows on a restored book, settle every intent the
      // wallet already paid (queued and refused ones included), so a payout
      // made after the last exported log entry is recorded as sent and not
      // explained away as "in flight" and then sent again (audit V-RS1).
      try {
        await this.book.resolvePayouts()
      } catch (err) {
        this.#mark('reconcile.outflow', null, { reason: `the restored book's payouts could not be checked against the wallet: ${err.message}` })
        return
      }
    }
    let out
    try {
      out = await wallet.outgoingTransfers({ minHeight: await this.#baseline() })
    } catch (err) {
      this.#mark('reconcile.outflow', null, { reason: `the wallet's outgoing transfers cannot be read: ${err.message}` })
      return
    }
    const known = new Set()
    const col = (sql) => {
      try {
        for (const r of this.db.prepare(sql).all()) if (r.txid) known.add(r.txid)
      } catch {
        // a table from a feature this book has never used
      }
    }
    col("SELECT txid FROM payout_intents WHERE txid != ''")
    col("SELECT txid FROM custody_sweeps WHERE txid != ''")
    col("SELECT txid FROM exits WHERE txid != ''")
    if (this.oplog.enabled) for (const e of this.oplog.events('reconcile.ack-outflow')) known.add(e.payload.txid)
    // A send in flight has left the wallet before its txid is written back.
    const inflight = this.db
      .prepare("SELECT address, amount_atomic FROM payout_intents WHERE status IN ('queued', 'sending', 'uncertain', 'refused')")
      .all()
      .map((r) => `${r.address}|${r.amount_atomic}`)
    const pending = new Set(inflight)
    const unexplained = out.filter(
      (t) => !known.has(t.txid) && !(t.destinations.length > 0 && t.destinations.every((d) => pending.has(`${d.address}|${d.amount}`))),
    )
    if (unexplained.length === 0) {
      this.#mark('reconcile.outflow', true, { checked: out.length })
      if (restored) this.safety.restoreOutflowChecked = true
    } else {
      const total = unexplained.reduce((s, t) => s + BigInt(t.amount), 0n)
      this.#mark('reconcile.outflow', false, {
        reason: `${unexplained.length} outgoing transfer(s) totalling ${total} atomic that the book did not send (${unexplained
          .slice(0, 3)
          .map((t) => t.txid.slice(0, 16))
          .join(', ')})`,
        txids: unexplained.map((t) => t.txid),
      })
    }
  }

  /** An operator says an outgoing transfer was theirs. On the record, forever. */
  acknowledgeOutflow(txid, reason) {
    if (!txid || !reason) throw new Error('acknowledging an outflow needs a txid and a reason')
    return this.oplog.event('reconcile.ack-outflow', { txid, reason })
  }

  async maybeSnapshot({ force = false } = {}) {
    if (!this.snapshots) return null
    const now = Date.now()
    const head = this.oplog.head()
    if (!force && now - this.lastSnapshotAt < this.snapshotEveryMs) {
      if (mono() - this.lastExportAt >= this.exportEveryMs) {
        this.lastExportAt = mono()
        this.snapshots.exportLog()
      }
      return null
    }
    if (!force && this.snapshots.last?.seq === head.seq) return null
    const wallet = this.book.wallet
    const height = Number(await wallet.height())
    let blockHash = ''
    if (wallet.mode === 'sim') blockHash = `sim:${height}`
    else {
      try {
        blockHash = (await this.book.daemon.blockHashAt(height - 1)) ?? ''
      } catch {
        blockHash = ''
      }
    }
    this.lastSnapshotAt = now
    this.lastExportAt = mono()
    return this.snapshots.take({ height, blockHash })
  }

  /** Called at the end of every tick. Never throws. */
  async onTick() {
    try {
      const r = await this.reconcile()
      try {
        await this.maybeSnapshot()
      } catch (err) {
        console.error('[xmrpad] snapshot failed:', err.message)
      }
      for (const k of r.failing) console.error(`[xmrpad] reconciliation: ${k}: ${this.checks[k].reason}`)
      return r
    } catch (err) {
      console.error('[xmrpad] reconciliation could not run:', err.message)
      return null
    }
  }

  status() {
    return {
      ok: this.lastRun?.ok ?? null,
      lastRun: this.lastRun,
      checks: this.checks,
      freezes: Object.fromEntries(this.safety.freezes),
      oplog: this.oplog.status(),
      snapshots: this.snapshots?.status() ?? null,
    }
  }
}
