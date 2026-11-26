/**
 * Reorg detection: noticing when the chain we acted on stops existing.
 *
 * The book fills an order after DEPOSIT_CONFIRMATIONS (ten blocks by default)
 * and lets the resulting note be sold only after EXIT_FINALITY_CONFIRMATIONS. A fill issues bearer notes, and notes cannot be clawed back. So a
 * reorg deeper than three blocks is the one event that can make the book owe
 * real tokens against money that no longer exists — and until now nothing
 * would even have noticed. The solvency report would drift quietly and the
 * first sign would have been an exit that could not be paid.
 *
 * Detection is a checkpoint trail. Every tick records the daemon's block hash
 * at the tip; every tick re-reads a window of recorded heights and compares.
 * A hash that changed for a height we already recorded is proof the chain
 * reorganised at least that deep — not a heuristic, the definition. The trail
 * is persisted, so a reorg that happens while the book is down is caught by
 * the first tick after restart, which is precisely when it is most likely to
 * be missed.
 *
 * What detection does NOT do is equally deliberate: it never undoes a fill,
 * never burns a note, never edits a balance. The notes are in buyers' hands
 * and rewriting the ledger to match a rewritten chain would make the book as
 * revisionist as the reorg. Instead the affected market freezes — no new
 * fills, no exits — while every deposit near the divergence is re-verified
 * against the wallet's post-reorg view, and the incident is published. An
 * operator decides what happens next, with the receipts and the guardian
 * machinery to fall back on. Freezing punishes honest holders of a healthy
 * market for a while; paying exits out of a voided reserve punishes them
 * forever. That is the trade and it is taken with eyes open.
 */

import { EXIT_FINALITY_CONFIRMATIONS } from './config.js'

/** How many recent checkpoints are re-verified each tick. It must reach at
 *  least as deep as the exit-finality hold: a reorg shallower than that hold
 *  is exactly the one that could void a deposit whose note is about to become
 *  sellable, so it must never fall outside the window. Checkpoints are taken
 *  once per tick, so a window of N checkpoints spans at least N blocks. */
export const VERIFY_WINDOW = Math.max(30, EXIT_FINALITY_CONFIRMATIONS * 2)

/** Checkpoints older than this are pruned. At Monero's two-minute target this
 *  is roughly a day — a reorg deeper than a day is a network catastrophe that
 *  no automatic response inside one book is fit to handle. */
const TRAIL_LENGTH = 720

export function migrateReorg(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chain_checkpoints (
      height  INTEGER PRIMARY KEY,
      hash    TEXT NOT NULL,
      seen_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reorg_incidents (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      diverged_at  INTEGER NOT NULL,
      old_tip      INTEGER NOT NULL,
      new_tip      INTEGER NOT NULL,
      depth        INTEGER NOT NULL,
      verdict      TEXT NOT NULL,
      detail       TEXT NOT NULL DEFAULT '',
      detected_at  INTEGER NOT NULL
    );
  `)
}

/**
 * The sanity band on a reported tip, relative to the last checkpoint.
 *
 * The daemon is unauthenticated, and the trail is pruned relative to the tip,
 * so one bogus count used to delete every checkpoint at once (red team H3c:
 * 12 checkpoints to 1 from a single `count: 1e15`), after which the honest
 * daemon's answer read as a reorg 1e15 blocks deep. A tip is therefore only
 * believed if it is reachable from what the book last recorded:
 *
 *   up to   last + TIP_ADVANCE_SLACK + TIP_RATE_ALLOWANCE x (blocks the
 *           elapsed wall-clock time could hold at the two-minute target)
 *   down to last - TRAIL_LENGTH (a shorter chain deeper than a day is the
 *           catastrophe this module does not handle automatically anyway)
 *
 * The slack absorbs a burst of regtest mining between ticks; the rate term
 * lets a book that was down for a week accept the week of blocks it missed.
 * An out-of-band tip is treated as a blind spot — same as an unreachable
 * daemon — and surfaced in status() so an operator sees the daemon lying.
 */
export const TIP_ADVANCE_SLACK = TRAIL_LENGTH
const TIP_RATE_ALLOWANCE = 4
const BLOCK_TARGET_MS = 120_000

export class ReorgWatch {
  /**
   * @param now        clock, injectable so the band can be tested
   * @param tipSlack   override for TIP_ADVANCE_SLACK
   */
  constructor(db, daemon, { now = () => Date.now(), tipSlack = TIP_ADVANCE_SLACK } = {}) {
    this.db = db
    this.daemon = daemon
    this.now = now
    this.tipSlack = tipSlack
    /** The last observation refused as implausible, for health. */
    this.lastRefusal = null
    migrateReorg(db)
  }

  #refuse(reason) {
    this.lastRefusal = { reason, at: this.now() }
    return null
  }

  /** Is this tip reachable from the last recorded checkpoint? */
  #tipImplausible(tip) {
    const last = this.db
      .prepare('SELECT height, seen_at FROM chain_checkpoints ORDER BY height DESC LIMIT 1')
      .get()
    if (!last) return null // nothing to measure against: the first tip is taken as given
    const elapsedBlocks = Math.max(0, Math.floor((this.now() - last.seen_at) / BLOCK_TARGET_MS))
    const maxTip = last.height + this.tipSlack + TIP_RATE_ALLOWANCE * elapsedBlocks
    const minTip = last.height - TRAIL_LENGTH
    if (tip > maxTip) return `tip ${tip} is beyond reach of the last checkpoint ${last.height} (max ${maxTip})`
    if (tip < minTip) return `tip ${tip} is more than ${TRAIL_LENGTH} below the last checkpoint ${last.height}`
    return null
  }

  /**
   * One observation pass. Returns null when the chain agrees with the trail,
   * or { divergedAt, oldTip, newTip, depth } when it does not.
   *
   * A null from the daemon (unreachable) returns null here too: a blind spot
   * is not a reorg, and freezing markets because a daemon restarted would
   * train operators to ignore freezes. The daemon status in health is the
   * place where blindness is surfaced.
   */
  async check() {
    const tip = await this.daemon.tipHeight()
    if (tip === null) return null
    const implausible = this.#tipImplausible(tip)
    if (implausible) return this.#refuse(implausible)

    // On a real chain no two heights share a hash. A daemon that returns the
    // same hash for different heights is lying, and a lie is a blind spot,
    // not a reorg: answering it with an incident would page an operator for
    // nothing every tick (red team H3d).
    const seenHashes = new Map()
    const duplicated = (height, hash) => {
      const other = seenHashes.get(hash)
      if (other !== undefined && other !== height) return true
      seenHashes.set(hash, height)
      return false
    }

    const stored = this.db
      .prepare(
        'SELECT height, hash FROM chain_checkpoints ORDER BY height DESC LIMIT ?',
      )
      .all(VERIFY_WINDOW)

    let incident = null
    let divergedAt = null
    for (const cp of stored) {
      if (cp.height > tip) {
        // The chain got SHORTER past this point: those blocks are gone.
        divergedAt = Math.min(divergedAt ?? cp.height, tip + 1)
        continue
      }
      const nowHash = await this.daemon.blockHashAt(cp.height)
      if (nowHash === null) return null // blind, not diverged
      if (duplicated(cp.height, nowHash)) {
        return this.#refuse(`daemon reported one hash for two heights, near ${cp.height}`)
      }
      if (nowHash !== cp.hash) {
        divergedAt = cp.height // keep walking: divergence may run deeper
      } else if (divergedAt !== null) {
        break // found the deepest divergent height; below this we agree
      }
    }

    // Fetch the tip's hash before acting on any divergence, so a duplicate
    // there refuses the whole pass instead of half-applying it.
    const hash = await this.daemon.blockHashAt(tip)
    if (hash !== null && duplicated(tip, hash)) {
      return this.#refuse(`daemon reported one hash for two heights, at tip ${tip}`)
    }

    if (divergedAt !== null) {
      const oldTip = stored.length ? stored[0].height : tip
      incident = {
        divergedAt,
        oldTip,
        newTip: tip,
        depth: oldTip - divergedAt + 1,
      }
      // The trail above the divergence describes a chain that no longer
      // exists. Drop it so the next pass records the new chain instead of
      // reporting the same reorg forever.
      this.db.prepare('DELETE FROM chain_checkpoints WHERE height >= ?').run(divergedAt)
    }

    // Record the current tip and prune the tail.
    if (hash !== null) {
      this.db
        .prepare(
          `INSERT INTO chain_checkpoints (height, hash, seen_at) VALUES (?, ?, ?)
           ON CONFLICT(height) DO UPDATE SET hash = excluded.hash, seen_at = excluded.seen_at`,
        )
        .run(tip, hash, this.now())
      this.db
        .prepare('DELETE FROM chain_checkpoints WHERE height < ?')
        .run(tip - TRAIL_LENGTH)
    }

    return incident
  }

  record(incident, verdict, detail = '') {
    this.db
      .prepare(
        `INSERT INTO reorg_incidents (diverged_at, old_tip, new_tip, depth, verdict, detail, detected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        incident.divergedAt,
        incident.oldTip,
        incident.newTip,
        incident.depth,
        verdict,
        detail,
        Date.now(),
      )
  }

  /** For /api/health: the most recent incident, if any ever happened. */
  status() {
    const last = this.db
      .prepare('SELECT * FROM reorg_incidents ORDER BY id DESC LIMIT 1')
      .get()
    const trail = this.db
      .prepare('SELECT COUNT(*) AS n, MAX(height) AS tip FROM chain_checkpoints')
      .get()
    return {
      checkpoints: trail.n,
      tipRecorded: trail.tip ?? null,
      // An observation refused as implausible: the daemon said something no
      // real chain says. Not an incident, but not something to keep quiet.
      lastRefusal: this.lastRefusal,
      lastIncident: last
        ? {
            divergedAt: last.diverged_at,
            depth: last.depth,
            verdict: last.verdict,
            detail: last.detail,
            detectedAt: last.detected_at,
          }
        : null,
    }
  }
}
