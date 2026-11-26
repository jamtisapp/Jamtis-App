// Book-wide safety rails. Each one is a reason to stop taking money in, or to
// stop sending money out, decided in one place so every entry point asks the
// same question and gets the same answer.
//
//   nettype gate     at startup: the wallet and every daemon must be on the
//                    configured network, or the process refuses to start
//   node quorum      optional second daemon; if the two disagree about the
//                    chain, money stops moving OUT until they agree again
//   solvency         wallet (+ vault) against what the book owes; read live,
//                    fail closed (503) when unreadable, and a known shortfall
//                    freezes new money IN
//   caps             per-order deposit cap, a per-market cap on what one
//                    market holds, and a global liabilities cap
//   halt             env kill switch and a signed operator halt/resume
//   allowlist        optional team-only key and address list (allowlist.js)
//
// The asymmetry is deliberate. Stopping money IN (orders, liquidity deposits,
// market creation) is always safe: nobody loses anything by not being able to
// buy. Stopping money OUT traps holders, so it happens only when the chain
// itself is in doubt (two daemons disagree), never because of a halt, a cap,
// or a shortfall: in a shortfall, exits are the holders' only protection.

import {
  DAEMON_RPC_2,
  DAEMON_TIP_TOLERANCE,
  HALT,
  ALLOWLIST_FILE,
  MAX_BOOK_LIABILITIES_ATOMIC,
  MAX_MARKET_LIABILITIES_ATOMIC,
  MAX_ORDER_ATOMIC,
  NETWORK,
} from './config.js'
import { DaemonClient } from './daemon.js'
import { HttpError } from './book.js'
import { Allowlist } from './allowlist.js'

/** How far below the lower tip the two daemons' block hashes are compared.
 *  Deep enough that ordinary propagation has settled, shallow enough to catch
 *  a node fed a private chain within minutes. */
export const QUORUM_DEPTH = 10

/**
 * Startup nettype gate. A simulated wallet has no chain and is skipped (and
 * says so); an RPC wallet and every daemon must report `network`. Throws on
 * any mismatch or unreadable endpoint: the caller exits.
 */
export async function nettypeGate({ wallet, daemons = [], network = NETWORK }) {
  if (wallet.mode === 'sim') {
    return { ok: true, network, skipped: 'simulated wallet: no chain to check', checkedAt: Date.now() }
  }
  const walletCheck = await wallet.assertNetwork(network)
  const daemonChecks = []
  for (const d of daemons.filter(Boolean)) daemonChecks.push(await d.assertNetwork(network))
  if (daemonChecks.length === 0) throw new Error('nettype gate: no daemon to check; refusing to start')
  return { ok: true, network, wallet: walletCheck.walletNettype, daemons: daemonChecks, checkedAt: Date.now() }
}

/**
 * Two-daemon agreement. With no second daemon configured it always agrees and
 * says it is unconfigured. With one, it agrees only when both tips are read,
 * sit within `tolerance` blocks, and report the same hash QUORUM_DEPTH below
 * the lower tip. Unreadable counts as disagreement: a second opinion that
 * cannot be asked is not a second opinion.
 */
export class NodeQuorum {
  constructor(secondary = null, { tolerance = DAEMON_TIP_TOLERANCE, depth = QUORUM_DEPTH } = {}) {
    this.secondary = secondary
    this.tolerance = tolerance
    this.depth = depth
    this.state = secondary
      ? { configured: true, agree: null, reason: 'not checked yet', checkedAt: null }
      : { configured: false, agree: true, reason: 'no second daemon configured (XMRPAD_DAEMON_URL_2)' }
  }

  async check(primary) {
    if (!this.secondary) return this.state
    const [a, b] = await Promise.all([primary.tipHeight(), this.secondary.tipHeight()])
    const base = { configured: true, primaryTip: a, secondaryTip: b, checkedAt: Date.now() }
    if (a === null || b === null) {
      this.state = { ...base, agree: false, reason: `${a === null ? 'primary' : 'second'} daemon could not be read` }
      return this.state
    }
    if (Math.abs(a - b) > this.tolerance) {
      this.state = { ...base, agree: false, reason: `tips differ by ${Math.abs(a - b)} blocks (tolerance ${this.tolerance})` }
      return this.state
    }
    const height = Math.max(0, Math.min(a, b) - this.depth)
    const [ha, hb] = await Promise.all([primary.blockHashAt(height), this.secondary.blockHashAt(height)])
    if (ha === null || hb === null) {
      this.state = { ...base, comparedHeight: height, agree: false, reason: `block hash at ${height} could not be read from both daemons` }
    } else if (ha !== hb) {
      this.state = { ...base, comparedHeight: height, agree: false, reason: `daemons disagree on the block at height ${height}` }
    } else {
      this.state = { ...base, comparedHeight: height, hash: ha, agree: true, reason: '' }
    }
    return this.state
  }
}

export class Safety {
  constructor(
    db,
    {
      haltEnv = HALT,
      maxOrderAtomic = MAX_ORDER_ATOMIC,
      maxLiabilitiesAtomic = MAX_BOOK_LIABILITIES_ATOMIC,
      maxMarketAtomic = MAX_MARKET_LIABILITIES_ATOMIC,
      allowlist = null,
      secondary = DAEMON_RPC_2 ? new DaemonClient({ url: DAEMON_RPC_2 }) : null,
    } = {},
  ) {
    this.db = db
    this.haltEnv = haltEnv
    this.maxOrderAtomic = BigInt(maxOrderAtomic)
    this.maxLiabilitiesAtomic = BigInt(maxLiabilitiesAtomic)
    this.maxMarketAtomic = BigInt(maxMarketAtomic)
    this.allowlist = allowlist ?? new Allowlist(ALLOWLIST_FILE)
    this.quorum = new NodeQuorum(secondary)
    /** The last book-wide solvency observation, from the tick. */
    this.lastSolvency = null
    /** Result of the startup nettype gate, set by the boot code. */
    this.nettype = null
    /** Bookkeeping freezes (server/reconcile.js): key -> { reason, since }.
     *  Each one closes money IN exactly like a halt; money OUT is untouched. */
    this.freezes = new Map()
    db.exec(`
      CREATE TABLE IF NOT EXISTS book_flags (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        reason     TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
    `)
  }

  // ------------------------------------------------------------ halt

  /** { halted, source, reason }. The env switch wins and cannot be resumed. */
  halt() {
    if (this.haltEnv) return { halted: true, source: 'env', reason: 'XMRPAD_HALT=on' }
    const row = this.db.prepare("SELECT value, reason, updated_at FROM book_flags WHERE key = 'halt'").get()
    if (row?.value === 'on') return { halted: true, source: 'operator', reason: row.reason, since: row.updated_at }
    return { halted: false, source: null, reason: '' }
  }

  setHalt(on, reason) {
    this.db
      .prepare(
        `INSERT INTO book_flags (key, value, reason, updated_at) VALUES ('halt', ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, reason = excluded.reason, updated_at = excluded.updated_at`,
      )
      .run(on ? 'on' : 'off', reason, Date.now())
    return this.halt()
  }

  // ------------------------------------------------------------ freezes

  /** Close money in for `key` until thaw(key). Re-freezing keeps `since`. */
  freeze(key, reason) {
    const prev = this.freezes.get(key)
    this.freezes.set(key, { reason, since: prev?.since ?? Date.now() })
  }

  thaw(key) {
    return this.freezes.delete(key)
  }

  /** The freeze reasons, one sentence, or null. */
  frozen() {
    if (this.freezes.size === 0) return null
    return [...this.freezes.entries()].map(([k, f]) => `${k}: ${f.reason}`).join('; ')
  }

  // ------------------------------------------------------------ gates

  /**
   * Why money may not go OUT right now, or null. Chain doubt qualifies, and
   * so does a restored book that has not yet matched the wallet's outgoing
   * history against its own: its log tail can end before payouts the lost
   * book made, and until that check passes it cannot tell a holder still owed
   * from one already paid (audit V-RS1/V-RS2). Recovery sets
   * `restoreOutflowChecked` when the check passes.
   */
  moneyOutBlocked() {
    if (this.db.prepare("SELECT 1 FROM book_flags WHERE key = 'balance-reorg' AND value = 'on'").get()) {
      return 'payouts are paused: balance funding after a chain reorg needs operator review'
    }
    const q = this.quorum.state
    if (q.configured && q.agree !== true) {
      return `payouts are paused: the two configured Monero daemons do not agree on the chain (${q.reason})`
    }
    if (this.freezes.has('restore') && !this.restoreOutflowChecked) {
      return (
        'payouts are paused: this book was restored from a snapshot and has not yet matched the wallet\'s outgoing ' +
        'transfers against its own records, so it cannot yet tell a payout still owed from one the lost book already made'
      )
    }
    return null
  }

  assertMoneyOut() {
    const why = this.moneyOutBlocked()
    if (why) throw new HttpError(503, why)
  }

  /**
   * Why new money may not come IN right now, or null. `liabilitiesAtomic` is
   * passed in rather than read, so this module never reaches into the book.
   */
  moneyInBlocked({ liabilitiesAtomic }) {
    const h = this.halt()
    if (h.halted) return `the book is halted (${h.source}: ${h.reason}); exits, refunds and withdrawals still work`
    const frozen = this.frozen()
    if (frozen) return `the book is not taking new money until its bookkeeping reconciles (${frozen}); exits, refunds and withdrawals still work`
    const out = this.moneyOutBlocked()
    if (out) return out
    if (this.lastSolvency?.solvent === false) {
      return `the book is not taking new money: its wallet holds ${this.lastSolvency.heldAtomic} atomic against ${this.lastSolvency.requiredAtomic} owed; exits still work`
    }
    if (this.maxLiabilitiesAtomic > 0n && BigInt(liabilitiesAtomic) >= this.maxLiabilitiesAtomic) {
      return `the book has reached its liabilities cap of ${this.maxLiabilitiesAtomic} atomic; new orders and deposits are refused until it falls`
    }
    return null
  }

  assertMoneyIn(ctx) {
    const why = this.moneyInBlocked(ctx)
    if (why) throw new HttpError(503, why)
  }

  /** Settlement hold: a deposit that arrived for an order placed before a
   *  halt waits rather than fills. Refunds of it still go out. */
  holdFills() {
    if (this.db.prepare("SELECT 1 FROM book_flags WHERE key = 'balance-reorg' AND value = 'on'").get()) {
      return 'held: balance funding after a chain reorg needs operator review'
    }
    const h = this.halt()
    if (h.halted) return `held: the book is halted (${h.reason})`
    const frozen = this.frozen()
    return frozen ? `held: the book's bookkeeping has not reconciled (${frozen})` : null
  }

  /** The part of a deposit that may fill; the rest is change. */
  capDeposit(receivedAtomic) {
    const r = BigInt(receivedAtomic)
    return this.maxOrderAtomic > 0n && r > this.maxOrderAtomic ? this.maxOrderAtomic : r
  }

  overCap(receivedAtomic) {
    return this.maxOrderAtomic > 0n && BigInt(receivedAtomic) > this.maxOrderAtomic
  }

  /** What one market holds against its cap: reserve plus escrow. */
  static marketHeld(market) {
    return BigInt(market.reserveAtomic ?? 0n) + BigInt(market.escrowAtomic ?? 0n)
  }

  /** Room left under the per-market cap, or null when there is no cap. */
  marketHeadroom(market) {
    if (this.maxMarketAtomic <= 0n) return null
    const left = this.maxMarketAtomic - Safety.marketHeld(market)
    return left > 0n ? left : 0n
  }

  /** Refuse new money into a market that already holds its cap. Exits are
   *  never asked this. */
  assertMarketRoom(market) {
    if (this.marketHeadroom(market) === 0n) {
      throw new HttpError(
        503,
        `this market has reached its cap of ${this.maxMarketAtomic} atomic; new orders and deposits into it are refused until it falls. Exits still work`,
      )
    }
  }

  // ------------------------------------------------------------ solvency

  /**
   * Book-wide solvency, read live. Throws HttpError 503 when the wallet
   * balance, the daemon (for a real wallet) or a configured vault cannot be
   * read: an unknown is never reported as a reassuring number.
   *
   * `requiredAtomic` is book.liabilitiesAtomic() plus escrow still held: an
   * escrowed launch owes every buyer their money back if it fails, and
   * liabilitiesAtomic() does not count it.
   */
  async liveSolvency(book) {
    let info
    try {
      info = await book.wallet.info()
    } catch (err) {
      throw new HttpError(503, 'solvency unknown: the wallet balance cannot be read', String(err.message ?? err))
    }
    if (info?.balanceAtomic === undefined || info?.balanceAtomic === null) {
      throw new HttpError(503, 'solvency unknown: the wallet reported no balance')
    }
    let tip = null
    if (!info.simulated) {
      tip = await book.daemon.tipHeight()
      if (tip === null) {
        throw new HttpError(503, 'solvency unknown: the daemon cannot be read', String(book.daemon.lastError ?? 'no answer'))
      }
    }
    let vault = 0n
    if (book.custody?.enabled) {
      if (book.custody.observed === null || book.custody.observed === undefined) {
        throw new HttpError(503, 'solvency unknown: a vault is configured but its balance has not been read')
      }
      vault = BigInt(book.custody.observed.atomic)
    }
    const liabilities = book.liabilitiesAtomic()
    const escrow = book.db
      .prepare('SELECT escrow_atomic FROM markets')
      .all()
      .reduce((sum, r) => sum + BigInt(r.escrow_atomic ?? 0), 0n)
    const required = liabilities + escrow
    const held = BigInt(info.balanceAtomic) + vault
    const solvent = held >= required
    const report = {
      solvent,
      walletBalanceAtomic: BigInt(info.balanceAtomic),
      walletUnlockedAtomic: info.unlockedAtomic ?? null,
      vaultAtomic: vault,
      heldAtomic: held,
      liabilitiesAtomic: liabilities,
      escrowHeldAtomic: escrow,
      requiredAtomic: required,
      surplusAtomic: held - required,
      shortfallAtomic: solvent ? 0n : required - held,
      daemonTip: tip,
      simulated: info.simulated === true,
      checkedAt: Date.now(),
      ...(solvent
        ? {}
        : {
            warning:
              'INSOLVENT: the wallet holds less than the book owes. New orders, deposits and market creation are refused; exits keep working.',
          }),
    }
    this.lastSolvency = report
    return report
  }

  /** The tick's solvency pass. Never throws; an unreadable wallet is recorded
   *  as unknown (and does not by itself freeze orders). */
  async checkSolvency(book) {
    try {
      return await this.liveSolvency(book)
    } catch (err) {
      this.lastSolvency = { solvent: null, unknown: String(err.message ?? err), checkedAt: Date.now() }
      return this.lastSolvency
    }
  }

  #marketsAtCap() {
    if (this.maxMarketAtomic <= 0n) return 0
    return this.db
      .prepare('SELECT reserve_atomic, escrow_atomic FROM markets')
      .all()
      .filter((r) => BigInt(r.reserve_atomic ?? 0) + BigInt(r.escrow_atomic ?? 0) >= this.maxMarketAtomic).length
  }

  /** For /api/health. */
  status({ liabilitiesAtomic }) {
    const h = this.halt()
    return {
      halt: h,
      caps: {
        maxOrderAtomic: this.maxOrderAtomic === 0n ? null : this.maxOrderAtomic,
        maxBookLiabilitiesAtomic: this.maxLiabilitiesAtomic === 0n ? null : this.maxLiabilitiesAtomic,
        maxMarketLiabilitiesAtomic: this.maxMarketAtomic === 0n ? null : this.maxMarketAtomic,
        marketsAtCap: this.#marketsAtCap(),
        liabilitiesAtomic: BigInt(liabilitiesAtomic),
        note:
          'A deposit above maxOrderAtomic fills up to the cap and the rest is returned (liquidity deposits and sealed bids above it are refunded whole). ' +
          'A market holding maxMarketLiabilitiesAtomic (reserve plus escrow) refuses new orders and deposits; a buy arriving near it fills up to the headroom and the rest is returned, while a sealed bid or liquidity deposit that would cross it is refunded whole. ' +
          'At maxBookLiabilitiesAtomic, new orders and deposits are refused. Exits are never refused by a cap. null means no cap.',
      },
      allowlist: this.allowlist.status(),
      newMoneyIn: this.moneyInBlocked({ liabilitiesAtomic }) ?? 'open',
      moneyOut: this.moneyOutBlocked() ?? 'open',
      freezes: Object.fromEntries(this.freezes),
      nodeQuorum: this.quorum.state,
      nettypeGate: this.nettype,
      lastSolvency: this.lastSolvency,
    }
  }
}
