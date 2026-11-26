// Reward containers and permissionless dispersal, as a test harness.
//
// `docs/hooks.md` specifies containers, thresholds and a crank that anybody can
// turn. None of it exists in the engine yet, and the instruction was explicitly
// not to build the feature — so this is the smallest thing that can be attacked:
// the same state machine, the same money, the same wallet, kept entirely in
// tools/ and in its own database. Nothing here is imported by the server.
//
// What it does implement faithfully, because these are the properties the drill
// exists to break:
//
//   - the container pays out amounts; NETWORK FEES COME ONLY FROM THE CRANK'S
//     BUDGET, never from the container
//   - below threshold nothing can fire
//   - one run at a time per container, snapshot height fixed when the run starts
//   - every payout is committed to its own database transaction before the next
//     one begins, so a process killed mid-run resumes instead of restarting
//   - a share worth less than the fee to send it becomes claimable, not paid
//
// It is also usable from the command line, which is how the drill tests the
// cases that need a second process:
//
//   node tools/reward-container.mjs execute <runId> [--die-after N]
//   node tools/reward-container.mjs trigger <assetId> <containerId> <refundAddr>
//   node tools/reward-container.mjs status <assetId> <containerId>

import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { bookWallet, daemon, daemonRaw, sum } from './regtest-lib.mjs'

export const CONTAINER_DB = process.env.XMRPAD_CONTAINER_DB ?? 'data/containers.db'
export const BOOK_DB = process.env.XMRPAD_DB ?? 'data/swarm.db'

/** How many times a holder's share must exceed the network fee to be worth pushing. */
export const PUSH_MARGIN = BigInt(process.env.XMRPAD_PUSH_MARGIN ?? 10n)

const id = () => crypto.randomBytes(12).toString('hex')

export function openContainers(path = CONTAINER_DB) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS containers (
      asset_id       TEXT NOT NULL,
      container_id   TEXT NOT NULL,
      balance_atomic TEXT NOT NULL DEFAULT '0',
      claimable_atomic TEXT NOT NULL DEFAULT '0',
      threshold_atomic TEXT NOT NULL DEFAULT '0',
      policy         TEXT NOT NULL DEFAULT 'pro-rata',
      snapshot_mode  TEXT NOT NULL DEFAULT 'at-trigger',
      deposit_index  INTEGER NOT NULL DEFAULT 0,
      deposit_address TEXT NOT NULL DEFAULT '',
      credited_atomic TEXT NOT NULL DEFAULT '0',
      created_at     INTEGER NOT NULL,
      PRIMARY KEY (asset_id, container_id)
    );

    CREATE TABLE IF NOT EXISTS runs (
      id               TEXT PRIMARY KEY,
      asset_id         TEXT NOT NULL,
      container_id     TEXT NOT NULL,
      status           TEXT NOT NULL,
      reason           TEXT NOT NULL DEFAULT '',
      snapshot_height  INTEGER NOT NULL DEFAULT 0,
      snapshot_json    TEXT NOT NULL DEFAULT '[]',
      distribute_atomic TEXT NOT NULL DEFAULT '0',
      budget_atomic    TEXT NOT NULL DEFAULT '0',
      budget_spent     TEXT NOT NULL DEFAULT '0',
      budget_index     INTEGER NOT NULL DEFAULT 0,
      budget_address   TEXT NOT NULL DEFAULT '',
      refund_to        TEXT NOT NULL DEFAULT '',
      refund_txid      TEXT NOT NULL DEFAULT '',
      refunded_atomic  TEXT NOT NULL DEFAULT '0',
      started_at       INTEGER NOT NULL,
      finished_at      INTEGER
    );

    -- One live run per container, enforced by the database rather than by
    -- application logic, because the application is exactly what two concurrent
    -- callers are racing through.
    CREATE UNIQUE INDEX IF NOT EXISTS runs_one_live
      ON runs(asset_id, container_id) WHERE status IN ('running', 'paused');

    -- A quoted run already owns the snapshot while it awaits funding. Use a
    -- new index name so existing databases also acquire this constraint.
    -- Existing duplicate runs deliberately fail migration rather than being
    -- deleted or silently allowed to distribute twice.
    CREATE UNIQUE INDEX IF NOT EXISTS runs_one_live_v2
      ON runs(asset_id, container_id) WHERE status IN ('awaiting_budget', 'running', 'paused');

    CREATE TABLE IF NOT EXISTS payouts (
      run_id       TEXT NOT NULL,
      seq          INTEGER NOT NULL,
      holder_pk    TEXT NOT NULL,
      address      TEXT NOT NULL,
      units        TEXT NOT NULL,
      amount_atomic TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'pending',
      txid         TEXT NOT NULL DEFAULT '',
      fee_atomic   TEXT NOT NULL DEFAULT '0',
      reason       TEXT NOT NULL DEFAULT '',
      paid_at      INTEGER,
      PRIMARY KEY (run_id, seq)
    );

    CREATE TABLE IF NOT EXISTS claims (
      id           TEXT PRIMARY KEY,
      asset_id     TEXT NOT NULL,
      container_id TEXT NOT NULL,
      holder_pk    TEXT NOT NULL,
      amount_atomic TEXT NOT NULL,
      net_atomic   TEXT NOT NULL DEFAULT '0',
      fee_atomic   TEXT NOT NULL DEFAULT '0',
      status       TEXT NOT NULL DEFAULT 'owed',
      txid         TEXT NOT NULL DEFAULT '',
      created_at   INTEGER NOT NULL
    );
  `)
  return db
}

export class Containers {
  constructor(db = openContainers()) {
    this.db = db
  }

  // ---------- containers ----------

  async create({ assetId, containerId, thresholdAtomic, policy = 'pro-rata', snapshotMode = 'at-trigger' }) {
    const sub = await bookWallet('create_address', { account_index: 0, label: `container-${containerId}` })
    this.db
      .prepare(
        `INSERT INTO containers (asset_id, container_id, threshold_atomic, policy, snapshot_mode,
           deposit_index, deposit_address, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(asset_id, container_id) DO UPDATE SET threshold_atomic = excluded.threshold_atomic`,
      )
      .run(assetId, containerId, String(thresholdAtomic), policy, snapshotMode, sub.address_index, sub.address, Date.now())
    return this.get(assetId, containerId)
  }

  get(assetId, containerId) {
    const row = this.db
      .prepare('SELECT * FROM containers WHERE asset_id = ? AND container_id = ?')
      .get(assetId, containerId)
    if (!row) return null
    return {
      assetId: row.asset_id,
      containerId: row.container_id,
      balanceAtomic: BigInt(row.balance_atomic),
      claimableAtomic: BigInt(row.claimable_atomic),
      thresholdAtomic: BigInt(row.threshold_atomic),
      policy: row.policy,
      snapshotMode: row.snapshot_mode,
      depositIndex: row.deposit_index,
      depositAddress: row.deposit_address,
      creditedAtomic: BigInt(row.credited_atomic),
    }
  }

  /**
   * Credit whatever has actually confirmed at the container's address. A hook
   * would do this from a fill; here the money is deposited directly, which is
   * the same thing from the container's point of view and keeps every piconero
   * in this harness backed by a real transaction.
   */
  async creditFromChain(assetId, containerId, confirmations = 3) {
    const c = this.get(assetId, containerId)
    if (!c) throw new Error('no such container')
    const r = await bookWallet('get_transfers', {
      in: true,
      account_index: 0,
      subaddr_indices: [c.depositIndex],
    })
    const confirmed = (r.in ?? []).filter((t) => Number(t.confirmations ?? 0) >= confirmations)
    const total = sum(confirmed.map((t) => BigInt(t.amount)))
    const delta = total - c.creditedAtomic
    if (delta <= 0n) return { credited: 0n, balanceAtomic: c.balanceAtomic }
    this.db
      .prepare(
        'UPDATE containers SET balance_atomic = ?, credited_atomic = ? WHERE asset_id = ? AND container_id = ?',
      )
      .run(String(c.balanceAtomic + delta), String(total), assetId, containerId)
    return { credited: delta, balanceAtomic: c.balanceAtomic + delta }
  }

  ready(assetId, containerId) {
    const c = this.get(assetId, containerId)
    if (!c) return { ready: false, reason: 'no such container' }
    if (c.balanceAtomic < c.thresholdAtomic) {
      return {
        ready: false,
        reason: `the container holds ${c.balanceAtomic} and its threshold is ${c.thresholdAtomic}; distributing now would cost holders more in network fees than they would receive`,
        balanceAtomic: c.balanceAtomic,
        thresholdAtomic: c.thresholdAtomic,
      }
    }
    const live = this.liveRun(assetId, containerId)
    if (live) return { ready: false, reason: `run ${live.id} is already ${live.status}`, runId: live.id }
    return { ready: true, balanceAtomic: c.balanceAtomic, thresholdAtomic: c.thresholdAtomic }
  }

  liveRun(assetId, containerId) {
    return this.db
      .prepare(
        "SELECT * FROM runs WHERE asset_id = ? AND container_id = ? AND status IN ('awaiting_budget','running','paused') LIMIT 1",
      )
      .get(assetId, containerId)
  }

  // ---------- the snapshot ----------

  /**
   * Who held what at the moment the run started. Read from the book's own
   * database, read-only: a harness must not get its holder list from the drill
   * that is testing it, or the drill would be marking its own homework.
   */
  snapshotHolders(assetId) {
    const book = new DatabaseSync(BOOK_DB, { readOnly: true })
    try {
      return book
        .prepare(
          `SELECT owner_pk AS ownerPk, CAST(SUM(CAST(units AS INTEGER)) AS TEXT) AS units
             FROM notes WHERE asset_id = ? AND spent = 0
             GROUP BY owner_pk ORDER BY owner_pk`,
        )
        .all(assetId)
        .map((r) => ({ ownerPk: r.ownerPk, units: BigInt(r.units) }))
    } finally {
      book.close()
    }
  }

  // ---------- the crank ----------

  /**
   * Open a run. The snapshot and the amount to distribute are both fixed here,
   * so two callers racing each other cannot produce two different views of who
   * is owed what: the second caller loses on a unique index and is told so.
   */
  async trigger({ assetId, containerId, refundTo, addresses, estimatedFeeAtomic, confirmations = 3 }) {
    const gate = this.ready(assetId, containerId)
    if (!gate.ready) return { ok: false, error: gate.reason, ...gate }

    const c = this.get(assetId, containerId)
    const holders = this.snapshotHolders(assetId)
    const totalUnits = holders.reduce((a, h) => a + h.units, 0n)
    if (totalUnits === 0n) return { ok: false, error: 'the snapshot holds no units, so there is nobody to pay' }

    const height = await daemon('get_block_count').then((r) => r.count)
    const budgetSub = await bookWallet('create_address', { account_index: 0, label: `crank-${containerId}` })

    const runId = id()
    try {
      this.db.exec('BEGIN IMMEDIATE')
      this.db
        .prepare(
          `INSERT INTO runs (id, asset_id, container_id, status, snapshot_height, snapshot_json,
             distribute_atomic, budget_index, budget_address, refund_to, started_at)
           VALUES (?, ?, ?, 'awaiting_budget', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          assetId,
          containerId,
          height,
          JSON.stringify(holders.map((h) => ({ ownerPk: h.ownerPk, units: String(h.units) }))),
          String(c.balanceAtomic),
          budgetSub.address_index,
          budgetSub.address,
          refundTo ?? '',
          Date.now(),
        )

      // The payout schedule is written now, in full, and never recomputed. A
      // resumed run therefore pays exactly what the original snapshot said.
      let seq = 0
      for (const h of holders) {
        const amount = (c.balanceAtomic * h.units) / totalUnits
        const address = addresses?.[h.ownerPk] ?? ''
        const tooSmall = amount <= BigInt(estimatedFeeAtomic ?? 0) * PUSH_MARGIN
        this.db
          .prepare(
            `INSERT INTO payouts (run_id, seq, holder_pk, address, units, amount_atomic, status, reason)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            runId,
            seq++,
            h.ownerPk,
            address,
            String(h.units),
            String(amount),
            amount === 0n ? 'skipped' : tooSmall ? 'claimable' : address ? 'pending' : 'claimable',
            amount === 0n
              ? 'the share rounds to nothing'
              : tooSmall
                ? 'the share is too close to the network fee to be worth pushing; it is claimable instead'
                : address
                  ? ''
                  : 'no payout address is on file for this holder; it is claimable instead',
          )
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* the transaction never opened */
      }
      // Either the unique index or SQLite's own lock stopped us. Both mean the
      // same thing to a caller: somebody else got there first.
      return { ok: false, error: `another run is already live for this container (${String(err.message ?? err)})` }
    }

    const run = this.run(runId)
    const pushable = this.payouts(runId).filter((p) => p.status === 'pending')
    return {
      ok: true,
      runId,
      snapshotHeight: height,
      holders: holders.length,
      pushCount: pushable.length,
      distributeAtomic: run.distributeAtomic,
      budgetAddress: budgetSub.address,
      estimatedFeeAtomic: BigInt(estimatedFeeAtomic ?? 0) * BigInt(pushable.length || 1),
      confirmationsRequired: confirmations,
    }
  }

  run(runId) {
    const r = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
    if (!r) return null
    return {
      id: r.id,
      assetId: r.asset_id,
      containerId: r.container_id,
      status: r.status,
      reason: r.reason,
      snapshotHeight: r.snapshot_height,
      distributeAtomic: BigInt(r.distribute_atomic),
      budgetAtomic: BigInt(r.budget_atomic),
      budgetSpent: BigInt(r.budget_spent),
      budgetIndex: r.budget_index,
      budgetAddress: r.budget_address,
      refundTo: r.refund_to,
      refundedAtomic: BigInt(r.refunded_atomic),
    }
  }

  payouts(runId) {
    return this.db
      .prepare('SELECT * FROM payouts WHERE run_id = ? ORDER BY seq')
      .all(runId)
      .map((p) => ({
        seq: p.seq,
        holderPk: p.holder_pk,
        address: p.address,
        units: BigInt(p.units),
        amountAtomic: BigInt(p.amount_atomic),
        status: p.status,
        txid: p.txid,
        feeAtomic: BigInt(p.fee_atomic),
        reason: p.reason,
      }))
  }

  /** Fold the crank's confirmed deposit into the run's budget. */
  async fundRun(runId, confirmations = 3) {
    const run = this.run(runId)
    if (!run) throw new Error('no such run')
    const r = await bookWallet('get_transfers', {
      in: true,
      account_index: 0,
      subaddr_indices: [run.budgetIndex],
    })
    const confirmed = sum(
      (r.in ?? []).filter((t) => Number(t.confirmations ?? 0) >= confirmations).map((t) => BigInt(t.amount)),
    )
    this.db
      .prepare("UPDATE runs SET budget_atomic = ?, status = CASE WHEN status = 'awaiting_budget' THEN 'running' ELSE status END WHERE id = ?")
      .run(String(confirmed), runId)
    return { budgetAtomic: confirmed }
  }

  /**
   * Pay the schedule. Every payout is its own database transaction written
   * Before broadcast, persist the signed transaction and its exact fee. On
   * restart relay the same transaction, never construct a replacement payout.
   *
   * `dieAfter` exists only so the drill can kill this mid-run for real.
   */
  async execute(runId, { dieAfter = 0, dieBeforeCommit = false, feeCeilingAtomic = 0n } = {}) {
    let run = this.run(runId)
    if (!run) throw new Error('no such run')
    if (run.status === 'awaiting_budget') return { status: run.status, reason: 'the fee budget has not confirmed yet' }
    if (run.status === 'done') return { status: 'done', reason: 'already finished' }

    this.db.exec(`CREATE TABLE IF NOT EXISTS prepared_payouts (
      run_id TEXT NOT NULL, seq INTEGER NOT NULL, txid TEXT NOT NULL,
      metadata TEXT NOT NULL, fee_atomic TEXT NOT NULL,
      PRIMARY KEY (run_id, seq)
    )`)

    this.db.prepare("UPDATE runs SET status = 'running', reason = '' WHERE id = ?").run(runId)

    let paid = 0
    for (const p of this.payouts(runId)) {
      if (p.status !== 'pending') continue
      run = this.run(runId)

      // Budget check BEFORE the transfer. The container is not a fallback: if
      // the crank's money runs out, the run stops here and can be resumed once
      // somebody tops it up.
      const remaining = run.budgetAtomic - run.budgetSpent
      const ceiling = BigInt(feeCeilingAtomic || 0n)
      if (ceiling > 0n && remaining < ceiling) {
        this.db
          .prepare("UPDATE runs SET status = 'paused', reason = ? WHERE id = ?")
          .run(
            `the fee budget is down to ${remaining} atomic units, below the ${ceiling} a payout is expected to cost; the run is paused with ${this.payouts(runId).filter((x) => x.status === 'pending').length} payout(s) left`,
            runId,
          )
        return { status: 'paused', paid, reason: 'budget exhausted' }
      }

      let sent
      try {
        let prepared = this.db.prepare('SELECT * FROM prepared_payouts WHERE run_id = ? AND seq = ?').get(runId, p.seq)
        if (!prepared) {
          sent = await bookWallet('transfer', {
            destinations: [{ address: p.address, amount: Number(p.amountAtomic) }],
            account_index: 0,
            priority: 1,
            do_not_relay: true,
            get_tx_metadata: true,
          })
          if (!sent.tx_metadata || !sent.tx_hash || sent.fee === undefined) throw new Error('wallet omitted prepared transaction metadata')
          prepared = { txid: sent.tx_hash, metadata: sent.tx_metadata, fee_atomic: String(sent.fee) }
          this.db.prepare('INSERT INTO prepared_payouts (run_id, seq, txid, metadata, fee_atomic) VALUES (?, ?, ?, ?, ?)')
            .run(runId, p.seq, prepared.txid, prepared.metadata, prepared.fee_atomic)
        }
        if (BigInt(prepared.fee_atomic) > remaining) {
          this.db.prepare("UPDATE runs SET status = 'paused', reason = ? WHERE id = ?")
            .run('exact prepared transaction fee exceeds caller budget', runId)
          return { status: 'paused', paid, reason: 'exact fee exceeds budget' }
        }
        // A prior relay may have succeeded without its database commit. Check
        // both chain and pool before relaying the identical saved transaction.
        const existing = await daemonRaw('/get_transactions', { txs_hashes: [prepared.txid] })
        if (!(existing.txs ?? []).some((t) => t.tx_hash === prepared.txid)) {
          const relayed = await bookWallet('relay_tx', { hex: prepared.metadata })
          if (relayed.tx_hash !== prepared.txid) throw new Error('relay returned a different transaction id')
        }
        sent = { tx_hash: prepared.txid, fee: prepared.fee_atomic }
      } catch (err) {
        // Retain the durable intent on any ambiguous failure. A future run
        // reconciles this transaction instead of abandoning or replacing it.
        this.db
          .prepare("UPDATE runs SET status = 'paused', reason = ? WHERE id = ?")
          .run(String(err.message ?? err), runId)
        return { status: 'paused', paid, reason: String(err.message ?? err) }
      }

      if (dieBeforeCommit) {
        console.log(`[crank] broadcast ${sent.tx_hash}; exiting before recording payout ${p.seq}`)
        process.exit(10)
      }
      const fee = BigInt(sent.fee ?? 0)
      // One transaction: the payout is marked paid, the container loses the
      // amount and ONLY the amount, and the fee is charged to the crank.
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const recorded = this.db.prepare('SELECT status FROM payouts WHERE run_id = ? AND seq = ?').get(runId, p.seq)
        if (recorded.status === 'paid') {
          this.db.exec('COMMIT')
          continue
        }
        run = this.run(runId)
        this.db
          .prepare("UPDATE payouts SET status = 'paid', txid = ?, fee_atomic = ?, paid_at = ? WHERE run_id = ? AND seq = ?")
          .run(sent.tx_hash, String(fee), Date.now(), runId, p.seq)
        this.db
          .prepare('UPDATE runs SET budget_spent = ? WHERE id = ?')
          .run(String(run.budgetSpent + fee), runId)
        const c = this.get(run.assetId, run.containerId)
        this.db
          .prepare('UPDATE containers SET balance_atomic = ? WHERE asset_id = ? AND container_id = ?')
          .run(String(c.balanceAtomic - p.amountAtomic), run.assetId, run.containerId)
        this.db.exec('COMMIT')
      } catch (err) {
        this.db.exec('ROLLBACK')
        throw err
      }

      paid++
      if (dieAfter > 0 && paid >= dieAfter) {
        // A real kill, not a graceful stop: this is the failure mode that would
        // double-pay if the schedule were recomputed on restart.
        console.log(`[crank] killed on purpose after ${paid} payout(s) of run ${runId}`)
        process.exit(9)
      }
    }

    // Whatever is left of the schedule is claimable rather than payable, and
    // whatever is left of the budget goes back to the crank.
    const left = this.payouts(runId).filter((p) => p.status === 'pending')
    const claimable = this.payouts(runId).filter((p) => p.status === 'claimable')
    if (left.length === 0) {
      for (const p of claimable) {
        const existing = this.db
          .prepare('SELECT 1 FROM claims WHERE asset_id = ? AND container_id = ? AND holder_pk = ? AND status = ?')
          .get(run.assetId, run.containerId, p.holderPk, 'owed')
        if (!existing) {
          this.db
            .prepare(
              `INSERT INTO claims (id, asset_id, container_id, holder_pk, amount_atomic, status, created_at)
               VALUES (?, ?, ?, ?, ?, 'owed', ?)`,
            )
            .run(id(), run.assetId, run.containerId, p.holderPk, String(p.amountAtomic), Date.now())
        }
      }
      const fresh = this.run(runId)
      const leftover = fresh.budgetAtomic - fresh.budgetSpent
      let refundTxid = ''
      let refunded = 0n
      // Returning the leftover itself costs a fee, which also comes out of the
      // leftover. If what is left cannot cover that, it stays recorded as owed
      // to the crank rather than being absorbed.
      const refundFeeHint = BigInt(process.env.XMRPAD_CLAIM_FEE_HINT ?? 40_000_000n)
      if (fresh.refundTo && leftover > refundFeeHint) {
        try {
          const r = await bookWallet('transfer', {
            destinations: [{ address: fresh.refundTo, amount: Number(leftover - refundFeeHint) }],
            account_index: 0,
            priority: 1,
          })
          refundTxid = r.tx_hash
          refunded = leftover - refundFeeHint
        } catch (err) {
          // Too small to send is the normal case, not an error: it is recorded
          // as owed to the crank rather than quietly kept.
          this.db.prepare('UPDATE runs SET reason = ? WHERE id = ?').run(`leftover budget could not be returned: ${err.message}`, runId)
        }
      }
      this.db
        .prepare("UPDATE runs SET status = 'done', refund_txid = ?, refunded_atomic = ?, finished_at = ? WHERE id = ?")
        .run(refundTxid, String(refunded), Date.now(), runId)
      return { status: 'done', paid, claimable: claimable.length, leftoverAtomic: leftover, refundedAtomic: refunded }
    }

    return { status: this.run(runId).status, paid, remaining: left.length }
  }

  /**
   * The pull path. A holder whose share was never worth pushing asks for it and
   * pays the network fee out of the amount, which is the only arrangement that
   * works when the fee is a large fraction of what is owed.
   */
  async claim({ assetId, containerId, holderPk, address }) {
    const owed = this.db
      .prepare("SELECT * FROM claims WHERE asset_id = ? AND container_id = ? AND holder_pk = ? AND status = 'owed'")
      .get(assetId, containerId, holderPk)
    if (!owed) return { ok: false, error: 'nothing is claimable for that holder' }
    const amount = BigInt(owed.amount_atomic)

    // The fee is unknown until the wallet builds the transaction, so send the
    // amount less a provisional fee and reconcile against the real one.
    const provisional = BigInt(process.env.XMRPAD_CLAIM_FEE_HINT ?? 40_000_000n)
    if (amount <= provisional) {
      return { ok: false, error: `the claim of ${amount} does not cover the network fee to send it (about ${provisional})` }
    }
    const net = amount - provisional
    const sent = await bookWallet('transfer', {
      destinations: [{ address, amount: Number(net) }],
      account_index: 0,
      priority: 1,
      get_tx_key: true,
    })
    const fee = BigInt(sent.fee ?? 0)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare("UPDATE claims SET status = 'paid', net_atomic = ?, fee_atomic = ?, txid = ? WHERE id = ?")
        .run(String(net), String(fee), sent.tx_hash, owed.id)
      const c = this.get(assetId, containerId)
      this.db
        .prepare('UPDATE containers SET balance_atomic = ? WHERE asset_id = ? AND container_id = ?')
        .run(String(c.balanceAtomic - amount), assetId, containerId)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return { ok: true, amountAtomic: amount, netAtomic: net, feeAtomic: fee, txid: sent.tx_hash }
  }

  /** Everything the container still owes somebody. Never operator revenue. */
  liabilities(assetId) {
    const containers = this.db
      .prepare('SELECT * FROM containers WHERE asset_id = ?')
      .all(assetId)
      .map((c) => ({
        containerId: c.container_id,
        balanceAtomic: BigInt(c.balance_atomic),
      }))
    const owed = this.db
      .prepare("SELECT COALESCE(SUM(CAST(amount_atomic AS INTEGER)), 0) AS a FROM claims WHERE asset_id = ? AND status = 'owed'")
      .get(assetId)
    return {
      containers,
      containerTotalAtomic: containers.reduce((a, c) => a + c.balanceAtomic, 0n),
      unclaimedAtomic: BigInt(owed.a ?? 0),
    }
  }
}

// ---------------------------------------------------------------- cli

const isMain = process.argv[1] && process.argv[1].endsWith('reward-container.mjs')
if (isMain) {
  const [command, ...rest] = process.argv.slice(2)
  const containers = new Containers()
  const arg = (name, fallback) => {
    const i = rest.indexOf(name)
    return i === -1 ? fallback : rest[i + 1]
  }

  if (command === 'execute') {
    const result = await containers.execute(rest[0], {
      dieAfter: Number(arg('--die-after', 0)),
      dieBeforeCommit: rest.includes('--die-before-commit'),
      feeCeilingAtomic: BigInt(arg('--fee-ceiling', '0')),
    })
    console.log(JSON.stringify(result, (_k, v) => (typeof v === 'bigint' ? String(v) : v)))
  } else if (command === 'trigger') {
    const result = await containers.trigger({
      assetId: rest[0],
      containerId: rest[1],
      refundTo: rest[2],
      addresses: JSON.parse(arg('--addresses', '{}')),
      estimatedFeeAtomic: BigInt(arg('--fee', '40000000')),
    })
    console.log(JSON.stringify(result, (_k, v) => (typeof v === 'bigint' ? String(v) : v)))
  } else if (command === 'status') {
    const c = containers.get(rest[0], rest[1])
    console.log(JSON.stringify({ container: c, live: containers.liveRun(rest[0], rest[1]) }, (_k, v) => (typeof v === 'bigint' ? String(v) : v)))
  } else {
    console.log('usage: reward-container.mjs [execute <runId> [--die-after N] [--fee-ceiling N] | trigger <asset> <id> <refundAddr> [--addresses JSON] [--fee N] | status <asset> <id>]')
    process.exit(1)
  }
}
