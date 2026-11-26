// The payout outbox. Every Monero payment the book makes goes through here.
//
// Why it exists: a Monero transfer is not idempotent and cannot be reversed.
// Before this file the book changed a business row AFTER sending (or rolled a
// claim back on ANY error), so a crash or a lost wallet response at the wrong
// moment paid someone twice or left a debt nobody would ever settle. The audit
// that led here found both: order refunds and dividend claims could double pay,
// and exits could be lost silently.
//
// The rules this file enforces:
//
//   1. One payment per business reference. (kind, ref) is the primary key, so
//      SQLite itself refuses a second intent for the same exit, order or claim.
//   2. The intent is written in the SAME database transaction as the business
//      change that creates the debt (`enqueue` is synchronous for that reason),
//      so a crash can never leave a debt without an intent or the reverse.
//   3. A send is claimed (`queued|refused -> sending`) before the wallet is
//      called, and only a wallet refusal raised BEFORE a transaction was built
//      (PREFLIGHT_REFUSAL) makes it safe to send again.
//   4. Anything else is `uncertain`. An uncertain payment is NEVER resent
//      automatically. `resolve()` looks for it in the wallet's own history; if
//      it is there it becomes `sent`, if not it waits for a human.

/**
 * Wallet errors raised BEFORE any transaction is built or relayed, so nothing
 * can have been sent. Only these make a failed payout safe to retry. Anything
 * else (a dropped connection, a timeout) is ambiguous and goes to an operator.
 * Codes are monero-wallet-rpc's: -37 not enough unlocked money, -16 tx not
 * possible, -17 not enough money, -18 transaction too large. "destination
 * address rejected" is raised by the wallets' own transfer() when
 * validate_address refuses the destination, before any transaction exists.
 */
export const PREFLIGHT_REFUSAL =
  /not enough (unlocked )?money|tx not possible|too large|transfer_split|destination address rejected|\((-37|-16|-17|-18)\)/i

/** Kinds whose queued or refused intents the tick sends again on its own. */
export const RETRYABLE_KINDS = ['exit', 'refund', 'escrow-refund', 'change', 'dividend', 'creator', 'referral', 'character', 'balance', 'balance-refund']

/** Statuses that still owe money (an uncertain one may have been paid). */
const OWED = ['queued', 'sending', 'refused', 'uncertain']

/**
 * Sends that move the book's own money, not a debt: a sweep to the vault and
 * a hot-float split to our own subaddress. Never counted as owed.
 */
export const OWN_MONEY_KINDS = ['sweep', 'split']

/** "Not enough unlocked money": the funds exist but are still locked (Monero
 *  locks every received output, change included, for 10 blocks). */
export const LOCKED_REFUSAL = /not enough unlocked money|\(-37\)/i

export class Outbox {
  constructor(db, wallet) {
    this.db = db
    this.wallet = wallet
    // Keys whose transfer call is in progress in THIS process. A `sending` row
    // not in here was left by a process that stopped mid-send.
    this.inflight = new Set()
    // (kind, ref) => reason | null. Set by account protections when
    // XMRPAD_ACCOUNTS is on: a frozen account's queued payouts stay queued
    // (still owed) instead of being sent. Null: nothing is ever held.
    this.hold = null
    db.exec(`
      CREATE TABLE IF NOT EXISTS payout_intents (
        kind          TEXT NOT NULL,
        ref           TEXT NOT NULL,
        address       TEXT NOT NULL,
        amount_atomic TEXT NOT NULL,
        status        TEXT NOT NULL,
        txid          TEXT NOT NULL DEFAULT '',
        fee_atomic    TEXT NOT NULL DEFAULT '0',
        reason        TEXT NOT NULL DEFAULT '',
        attempts      INTEGER NOT NULL DEFAULT 0,
        meta          TEXT NOT NULL DEFAULT '',
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL,
        PRIMARY KEY (kind, ref)
      );
      CREATE INDEX IF NOT EXISTS payout_intents_status ON payout_intents(status);
    `)
  }

  get(kind, ref) {
    return this.db.prepare('SELECT * FROM payout_intents WHERE kind = ? AND ref = ?').get(kind, String(ref))
  }

  /** The same row, shaped for callers (BigInt amounts, parsed meta). */
  intent(kind, ref) {
    return toIntent(this.get(kind, ref)) ?? null
  }

  /**
   * Record a debt as a queued payment. Synchronous on purpose: call it inside
   * the transaction that creates the debt. Enqueueing the identical intent
   * twice is a no-op; the same (kind, ref) with a different address or amount
   * is a programming error and throws, which rolls that transaction back.
   */
  enqueue({ kind, ref, address, amountAtomic, meta = null, status = 'queued', reason = '' }) {
    const amount = BigInt(amountAtomic)
    if (!address) throw new Error(`payout ${kind}:${ref} has no address`)
    if (amount <= 0n) throw new Error(`payout ${kind}:${ref} has a non-positive amount`)
    const at = Date.now()
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO payout_intents
           (kind, ref, address, amount_atomic, status, reason, meta, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(kind, String(ref), address, String(amount), status, reason, meta ? JSON.stringify(meta) : '', at, at)
    const row = this.get(kind, ref)
    if (r.changes !== 1) assertSame(row, address, amount)
    return toIntent(row)
  }

  /**
   * Pay an intent, at most once.
   *
   * Returns { status, txid, feeAtomic, reason, fresh } where status is one of
   *   sent       paid; `fresh` says whether THIS call sent it
   *   refused    the wallet refused before building a transaction; safe to retry
   *   uncertain  the money may or may not have left; never resent automatically
   *   inflight   another call in this process is sending it right now
   *   cancelled  the intent was withdrawn; nothing was or will be sent
   *   held       `hold` said wait (a frozen account); still queued and owed
   */
  async pay({ kind, ref, address, amountAtomic, meta = null }) {
    ref = String(ref)
    const amount = BigInt(amountAtomic)
    const key = `${kind}:${ref}`
    // Everything from here to the transfer call is synchronous, so no other
    // caller in this process can interleave between the check and the claim.
    let row = this.get(kind, ref)
    if (!row) {
      if (!address) throw new Error(`payout ${kind}:${ref} has no address`)
      if (amount <= 0n) throw new Error(`payout ${kind}:${ref} has a non-positive amount`)
      const at = Date.now()
      // A plain INSERT, not OR IGNORE: the primary key is the arbiter, and a
      // conflict means someone else owns this payment.
      let inserted = false
      try {
        this.db
          .prepare(
            `INSERT INTO payout_intents
               (kind, ref, address, amount_atomic, status, attempts, meta, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'sending', 1, ?, ?, ?)`,
          )
          .run(kind, ref, address, String(amount), meta ? JSON.stringify(meta) : '', at, at)
        inserted = true
      } catch (err) {
        if (!/UNIQUE|constraint/i.test(String(err.message ?? err))) throw err
      }
      if (inserted) return this.#send(kind, ref, address, amount, key)
      row = this.get(kind, ref)
    }
    assertSame(row, address, amount)

    if (row.status === 'sent') {
      return { status: 'sent', txid: row.txid, feeAtomic: BigInt(row.fee_atomic), reason: '', fresh: false }
    }
    if (row.status === 'cancelled') return { status: 'cancelled', reason: row.reason, fresh: false }
    if (row.status === 'sending' && this.inflight.has(key)) return { status: 'inflight', fresh: false }
    if (row.status === 'sending' || row.status === 'uncertain') {
      return { status: 'uncertain', reason: row.reason || 'a previous send did not finish', fresh: false }
    }
    const held = this.hold?.(kind, ref)
    if (held) return { status: 'held', reason: held, fresh: false }

    const claimed = this.db
      .prepare(
        `UPDATE payout_intents SET status = 'sending', attempts = attempts + 1, updated_at = ?
         WHERE kind = ? AND ref = ? AND status IN ('queued', 'refused')`,
      )
      .run(Date.now(), kind, ref)
    if (claimed.changes !== 1) {
      // Cannot happen within one process (no await since the read), but if
      // another process shares the database, its claim wins and we stand back.
      return { status: 'inflight', fresh: false }
    }
    return this.#send(kind, ref, address, amount, key)
  }

  async #send(kind, ref, address, amount, key) {
    this.inflight.add(key)
    try {
      let sent
      try {
        // A hot-float split is one intent paying `count` equal outputs to our
        // own subaddress in one transaction (server/hotfloat.js).
        const split = toIntent(this.get(kind, ref))?.meta?.split
        sent = split
          ? await this.wallet.transferMany({
              destinations: Array.from({ length: Number(split.count) }, () => ({ address, amountAtomic: amount })),
              subaddrIndices: split.fromSubaddr === undefined || split.fromSubaddr === null ? null : [Number(split.fromSubaddr)],
            })
          : await this.wallet.transfer({ address, amountAtomic: amount })
      } catch (err) {
        const reason = String(err.message ?? err)
        const status = PREFLIGHT_REFUSAL.test(reason) ? 'refused' : 'uncertain'
        this.#set(kind, ref, { status, reason })
        return { status, reason, fresh: false }
      }
      const fee = BigInt(sent.feeAtomic ?? 0)
      this.#set(kind, ref, { status: 'sent', txid: sent.txid, feeAtomic: fee, reason: '' })
      return { status: 'sent', txid: sent.txid, feeAtomic: fee, reason: '', fresh: true }
    } finally {
      this.inflight.delete(key)
    }
  }

  /**
   * Pay several queued or refused intents in ONE wallet transaction, each at
   * most once. Every intent is claimed (`-> sending`) in one database
   * transaction before the wallet is called, so the whole batch is owned by
   * this call or none of it is. Then, exactly like `pay`:
   *
   *   wallet accepts       every claimed intent is `sent` with the shared
   *                        txid and an equal share of the fee
   *   PREFLIGHT_REFUSAL    every one is `refused`: nothing was built, all of
   *                        them stay retryable, none is marked sent
   *   anything else        every one is `uncertain`; resolve() settles each
   *                        from the batch transaction's destinations by
   *                        address and amount, never by resending
   *
   * Returns Map<"kind:ref", result>. An intent this call could not claim
   * (already sent, sending elsewhere, cancelled) gets `{ status: 'skipped' }`
   * and is not part of the transaction.
   */
  async payBatch(intents) {
    const results = new Map()
    const claimed = []
    const claim = this.db.prepare(
      `UPDATE payout_intents SET status = 'sending', attempts = attempts + 1, updated_at = ?
       WHERE kind = ? AND ref = ? AND status IN ('queued', 'refused')`,
    )
    transaction(this.db, () => {
      const at = Date.now()
      for (const i of intents) {
        const ref = String(i.ref)
        const key = `${i.kind}:${ref}`
        const row = this.get(i.kind, ref)
        if (!row || OWN_MONEY_KINDS.includes(i.kind) || row.meta?.includes('"split"')) {
          results.set(key, { status: 'skipped', fresh: false })
          continue
        }
        assertSame(row, i.address, BigInt(i.amountAtomic))
        const held = (row.status === 'queued' || row.status === 'refused') && this.hold?.(i.kind, ref)
        if (held) {
          results.set(key, { status: 'held', reason: held, fresh: false })
          continue
        }
        if (claim.run(at, i.kind, ref).changes !== 1) {
          results.set(key, { status: 'skipped', fresh: false })
          continue
        }
        claimed.push({ kind: i.kind, ref, address: row.address, amount: BigInt(row.amount_atomic), key })
      }
    })
    if (claimed.length === 0) return results
    for (const c of claimed) this.inflight.add(c.key)
    try {
      let sent
      try {
        sent = await this.wallet.transferMany({
          destinations: claimed.map((c) => ({ address: c.address, amountAtomic: c.amount })),
        })
      } catch (err) {
        const reason = String(err.message ?? err)
        const status = PREFLIGHT_REFUSAL.test(reason) ? 'refused' : 'uncertain'
        transaction(this.db, () => {
          for (const c of claimed) this.#set(c.kind, c.ref, { status, reason })
        })
        for (const c of claimed) results.set(c.key, { status, reason, fresh: false, batch: claimed.length })
        return results
      }
      const shares = splitFee(BigInt(sent.feeAtomic ?? 0), claimed.length)
      transaction(this.db, () => {
        claimed.forEach((c, i) => this.#set(c.kind, c.ref, { status: 'sent', txid: sent.txid, feeAtomic: shares[i], reason: '' }))
      })
      claimed.forEach((c, i) =>
        results.set(c.key, { status: 'sent', txid: sent.txid, feeAtomic: shares[i], reason: '', fresh: true, batch: claimed.length }),
      )
      return results
    } finally {
      for (const c of claimed) this.inflight.delete(c.key)
    }
  }

  #set(kind, ref, { status, txid = null, feeAtomic = null, reason = null }) {
    this.db
      .prepare(
        `UPDATE payout_intents SET status = ?,
           txid = COALESCE(?, txid), fee_atomic = COALESCE(?, fee_atomic),
           reason = COALESCE(?, reason), updated_at = ?
         WHERE kind = ? AND ref = ?`,
      )
      .run(status, txid, feeAtomic === null ? null : String(feeAtomic), reason, Date.now(), kind, String(ref))
  }

  /**
   * Withdraw an intent nothing was sent for. Only queued or refused intents
   * qualify: those are the states in which the wallet provably sent nothing.
   */
  cancel(kind, ref, reason = 'withdrawn') {
    const r = this.db
      .prepare(
        `UPDATE payout_intents SET status = 'cancelled', reason = ?, updated_at = ?
         WHERE kind = ? AND ref = ? AND status IN ('queued', 'refused')`,
      )
      .run(reason, Date.now(), kind, String(ref))
    return r.changes === 1
  }

  /**
   * Settle what a crash or a lost response left unknown, by asking the wallet.
   *
   * `sending` rows that no call in this process is working on, and every
   * `uncertain` row, are looked up in the wallet's outgoing history. Found:
   * `sent`, with the wallet's txid. Not found: `uncertain`, for a human.
   * Never resent, because "not in the wallet's history" is not proof the money
   * did not leave (a wallet restored from seed, a transaction still being
   * relayed); it is only evidence, and money should not move on evidence.
   *
   * `unsent: true` also looks up every queued and refused intent. Only a book
   * restored from a snapshot needs it: its log tail can end before a retry
   * that the lost book made, so a payout the wallet already sent can come
   * back as 'refused' (audit V-RS1). Found: `sent`. Not found: left as it was.
   *
   * Returns the intents whose status changed, for the book to apply.
   */
  async resolve({ unsent = false } = {}) {
    const statuses = unsent ? ['sending', 'uncertain', 'queued', 'refused'] : ['sending', 'uncertain']
    const rows = this.db
      .prepare(
        `SELECT * FROM payout_intents WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at ASC`,
      )
      .all(...statuses)
      .filter((r) => !(r.status === 'sending' && this.inflight.has(`${r.kind}:${r.ref}`)))
    if (rows.length === 0) return []
    // An output already credited to one intent must not be credited to
    // another that happens to share its address and amount. Counted per
    // (txid, address, amount) rather than per txid, because a batch
    // transaction legitimately settles many intents, one destination each.
    const used = new Map()
    const credit = (txid, address, amount, n) => {
      const k = `${txid}|${address}|${amount}`
      used.set(k, (used.get(k) ?? 0) + n)
    }
    for (const s of this.db
      .prepare("SELECT address, amount_atomic, txid, meta FROM payout_intents WHERE status = 'sent' AND txid != ''")
      .all()) {
      credit(s.txid, s.address, BigInt(s.amount_atomic), splitCount(s.meta))
    }
    const changed = []
    for (const r of rows) {
      let found = null
      let lookupError = ''
      const count = splitCount(r.meta)
      try {
        found = await this.wallet.findTransfer({
          address: r.address,
          amountAtomic: BigInt(r.amount_atomic),
          sinceMs: r.created_at,
          used,
          count,
        })
      } catch (err) {
        lookupError = String(err.message ?? err)
      }
      // Re-read: an inline send may have finished while we were looking.
      const now = this.get(r.kind, r.ref)
      if (!now || !statuses.includes(now.status)) continue
      if (now.status === 'sending' && this.inflight.has(`${r.kind}:${r.ref}`)) continue
      if (found) {
        credit(found.txid, r.address, BigInt(r.amount_atomic), count)
        // A batch's fee is shared by its payouts; a split's is its own.
        const feeAtomic =
          count === 1 && Number(found.destinations ?? 1) > 1
            ? BigInt(found.feeAtomic ?? 0n) / BigInt(found.destinations)
            : BigInt(found.feeAtomic ?? 0n)
        this.#set(r.kind, r.ref, {
          status: 'sent',
          txid: found.txid,
          feeAtomic,
          reason: 'confirmed from the wallet history after an interrupted send',
        })
        changed.push({ ...toIntent(this.get(r.kind, r.ref)), result: { status: 'sent', txid: found.txid, feeAtomic, fresh: false, recovered: true } })
      } else if (now.status === 'sending') {
        const reason = lookupError
          ? `the send was interrupted and the wallet could not be checked (${lookupError}); needs review`
          : 'the send was interrupted and the wallet shows no matching transfer; needs review, never resent automatically'
        this.#set(r.kind, r.ref, { status: 'uncertain', reason })
        changed.push({ ...toIntent(this.get(r.kind, r.ref)), result: { status: 'uncertain', reason, fresh: false } })
      }
    }
    return changed
  }

  /** Queued and refused intents the tick may send again, oldest first. */
  retryable() {
    const kinds = RETRYABLE_KINDS.map(() => '?').join(',')
    return this.db
      .prepare(
        `SELECT * FROM payout_intents WHERE status IN ('queued', 'refused') AND kind IN (${kinds})
         ORDER BY created_at ASC`,
      )
      .all(...RETRYABLE_KINDS)
      .map(toIntent)
  }

  /** Is any intent of this kind still unsettled (sending, or unknown)? */
  unresolved(kind) {
    return !!this.db
      .prepare("SELECT 1 FROM payout_intents WHERE kind = ? AND status IN ('sending', 'uncertain') LIMIT 1")
      .get(kind)
  }

  /**
   * Money owed but not delivered, for health and for custody (which must not
   * sweep it away). Sweeps are excluded: they move our own money, not a debt.
   */
  status() {
    const rows = this.db
      .prepare('SELECT kind, ref, status, amount_atomic FROM payout_intents')
      .all()
    const byStatus = {}
    let owed = 0n
    let count = 0
    let retryable = 0
    let needsReview = 0
    for (const r of rows) {
      byStatus[r.status] = (byStatus[r.status] ?? 0) + 1
      if (!OWED.includes(r.status)) continue
      const stale = r.status === 'sending' && !this.inflight.has(`${r.kind}:${r.ref}`)
      if (r.status === 'uncertain' || stale) needsReview++
      if (OWN_MONEY_KINDS.includes(r.kind)) continue
      count++
      owed += BigInt(r.amount_atomic)
      if ((r.status === 'queued' || r.status === 'refused') && RETRYABLE_KINDS.includes(r.kind)) retryable++
    }
    return { count, retryable, needsReview, owedAtomic: owed, byStatus }
  }

  /**
   * Queue depth and time-to-paid, for /api/health and the payout load test.
   * Payouts only (RETRYABLE_KINDS); sweeps and splits move our own money.
   * Time-to-paid is from the intent's creation (the debt) to the moment it
   * was marked sent, across every attempt in between.
   */
  metrics({ now = Date.now(), recent = 200, list = 50 } = {}) {
    const marks = RETRYABLE_KINDS.map(() => '?').join(',')
    const queue = { queued: 0, refused: 0, sending: 0, uncertain: 0, depth: 0, oldestWaitingMs: null }
    for (const r of this.db
      .prepare(
        `SELECT status, COUNT(*) AS n, MIN(created_at) AS oldest FROM payout_intents
         WHERE kind IN (${marks}) AND status IN ('queued', 'refused', 'sending', 'uncertain') GROUP BY status`,
      )
      .all(...RETRYABLE_KINDS)) {
      queue[r.status] = r.n
      queue.depth += r.n
      const age = now - r.oldest
      if (queue.oldestWaitingMs === null || age > queue.oldestWaitingMs) queue.oldestWaitingMs = age
    }
    const sent = this.db
      .prepare(
        `SELECT kind, txid, attempts, created_at, updated_at FROM payout_intents
         WHERE kind IN (${marks}) AND status = 'sent' ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...RETRYABLE_KINDS, recent)
    const sizes = new Map()
    const txids = [...new Set(sent.map((s) => s.txid).filter(Boolean))]
    for (let i = 0; i < txids.length; i += 200) {
      const chunk = txids.slice(i, i + 200)
      for (const r of this.db
        .prepare(`SELECT txid, COUNT(*) AS n FROM payout_intents WHERE status = 'sent' AND txid IN (${chunk.map(() => '?').join(',')}) GROUP BY txid`)
        .all(...chunk)) {
        sizes.set(r.txid, r.n)
      }
    }
    const ms = sent.map((s) => Math.max(0, s.updated_at - s.created_at)).sort((a, b) => a - b)
    const pct = (p) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor((p / 100) * ms.length))] : null)
    return {
      queue,
      timeToPaid: {
        samples: ms.length,
        p50Ms: pct(50),
        p90Ms: pct(90),
        p99Ms: pct(99),
        maxMs: ms.length ? ms[ms.length - 1] : null,
        batchedShare: sent.length ? sent.filter((s) => (sizes.get(s.txid) ?? 1) > 1).length / sent.length : null,
        recent: sent.slice(0, list).map((s) => ({
          kind: s.kind,
          ms: Math.max(0, s.updated_at - s.created_at),
          attempts: s.attempts,
          batchSize: sizes.get(s.txid) ?? 1,
          paidAt: s.updated_at,
        })),
      },
    }
  }

  /** Owed amount for the given kinds only. */
  owedAtomic(kinds) {
    const marks = kinds.map(() => '?').join(',')
    // Summed in BigInt here, not with SUM(CAST(... AS INTEGER)): node:sqlite
    // reads that as a JS number and throws above 2^53 atomic (~9007 XMR), and
    // CAST silently saturates any single value above 2^63.
    return this.db
      .prepare(
        `SELECT amount_atomic FROM payout_intents
         WHERE status IN ('queued', 'sending', 'refused', 'uncertain') AND kind IN (${marks})`,
      )
      .all(...kinds)
      .reduce((sum, r) => sum + BigInt(r.amount_atomic), 0n)
  }
}

/** Outputs one intent pays: a split's count, otherwise one. */
function splitCount(meta) {
  if (!meta || !meta.includes('"split"')) return 1
  const n = Number(JSON.parse(meta)?.split?.count ?? 1)
  return Number.isInteger(n) && n > 0 ? n : 1
}

/** A transaction fee shared across `n` payouts: equal parts, the remainder
 *  on the first, so the shares sum to the fee exactly. */
function splitFee(fee, n) {
  const each = fee / BigInt(n)
  return Array.from({ length: n }, (_, i) => (i === 0 ? each + (fee - each * BigInt(n)) : each))
}

function assertSame(row, address, amount) {
  if (row.address !== address || BigInt(row.amount_atomic) !== BigInt(amount)) {
    throw new Error(
      `payout ${row.kind}:${row.ref} already exists for ${row.amount_atomic} to ${row.address}; ` +
        `refusing a different payment (${amount} to ${address}) under the same reference`,
    )
  }
}

function toIntent(row) {
  return (
    row && {
      kind: row.kind,
      ref: row.ref,
      address: row.address,
      amountAtomic: BigInt(row.amount_atomic),
      status: row.status,
      txid: row.txid,
      feeAtomic: BigInt(row.fee_atomic),
      reason: row.reason,
      attempts: row.attempts,
      meta: row.meta ? JSON.parse(row.meta) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  )
}

/**
 * Run `fn` atomically. `fn` must be synchronous: an await inside would let
 * unrelated writes on the same connection land inside this transaction. Nested
 * calls use a savepoint so an inner failure rolls back only the inner part.
 */
let savepoints = 0
export function transaction(db, fn) {
  if (db.isTransaction) {
    const name = `sp_${++savepoints}`
    db.exec(`SAVEPOINT ${name}`)
    try {
      const out = fn()
      db.exec(`RELEASE ${name}`)
      return out
    } catch (err) {
      db.exec(`ROLLBACK TO ${name}`)
      db.exec(`RELEASE ${name}`)
      throw err
    }
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    if (out && typeof out.then === 'function') throw new Error('transaction body must be synchronous')
    db.exec('COMMIT')
    return out
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw err
  }
}
