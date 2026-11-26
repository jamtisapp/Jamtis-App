// In-app XMR balances and wallet-to-wallet transfers (tasks/multi-wallet-
// trading-balance.md sections 1-3, docs/balances.md).
//
// Today every buy is pay-per-order: a one-time subaddress, filled after the
// deposit confirms. This module adds an optional balance per wallet key:
//
//   BALANCE_DEPOSIT   a subaddress for the balance; whatever confirms there is
//                     credited at the fill depth, through its balance-deposit
//                     cap, liabilities cap and halt rails
//   BALANCE_BUY       an instant buy debited from the balance; the debit and
//                     the fill commit in ONE synchronous transaction, under the
//                     balance's lock and the market's, so two buys can never
//                     both spend the same XMR
//   BALANCE_SELL      a note sold into the curve or pool; the proceeds are
//                     credited to a balance instead of paid out (no network
//                     fee, so no exit fee)
//   BALANCE_WITHDRAW  a payout through the outbox, gated by account
//                     protections exactly like an exit (second factor, 48 h
//                     allowlist, daily limit, freeze)
//   TRANSFER          XMR, a note, a pool position or a character from one key
//                     to another; the receiving key cosigns
//
// Finality mirrors the note rule. A deposit is credited at the fill depth
// (DEPOSIT_CONFIRMATIONS) and may be traded with at once, as an order's note
// may be; nothing credited from a deposit below exit finality can leave the
// balance (withdrawal, XMR transfer, royalty) until that deposit is final,
// read live from the wallet; and a note bought while the balance held such a
// deposit cannot be sold until every such deposit is final, through the
// book's own #assertDepositFinal.
//
// Balances are liabilities: liabilitiesAtomic (solvency, the liabilities cap,
// custody), one liability-root leaf per balance (server/receipts.js), and a
// section of the recovery manifest (server/guardians.js).
//
// Behind XMRPAD_BALANCES=on|off (off by default); on mainnet also
// XMRPAD_BALANCES_MAINNET=i-understand. Off: the book never constructs this,
// no bal_* table exists, every /api/balance* route is 404 and every op is
// refused as unknown.

import crypto from 'node:crypto'
import { MIN_BUY_ATOMIC, NETWORK, NETWORK_BYTE } from './config.js'
import { now } from './db.js'
import { quoteBuy, quoteSell } from './curve.js'
import { hex, markersEqual, opDigest, publicKeyFromRaw, sha256, spendMarkerFor } from './ops.js'
import { COSIGN_ROLE, OPCODE, TRANSFER_KIND, transferCosignPayload, unhex } from '../shared/ops-codec.js'
import { withLock } from './mutex.js'
import { transaction } from './outbox.js'
import { hasPoolLpSchema, markPosition, settleMarkFor } from './poollp.js'
import { referralReceiptFields } from './referral-v2.js'

export const BALANCES_MAINNET_ACK = 'i-understand'
/** The liability-root leaf of a balance: assetId and rho (`bal:<balancePk>`). */
export const BALANCE_ASSET = 'xmr-balance'
export const balanceRho = (pk) => `bal:${pk}`
/** Prefix of a balance buy's id where a note would name its order. */
export const BALANCE_FUNDING_PREFIX = 'bal:'
export const isBalanceFunding = (id) => typeof id === 'string' && id.startsWith(BALANCE_FUNDING_PREFIX)
/** Outbox kinds owned here: a withdrawal, and the over-cap part of a deposit going back. */
export const BALANCE_PAYOUT_KINDS = Object.freeze(['balance', 'balance-refund'])
/** Longest validity an op may carry, in blocks (as character ops). */
export const BALANCE_OP_MAX_BLOCKS = 720
/** Character transfers: one per character per this many blocks, and at most perKey by one key in that window. */
export const NFT_TRANSFER_LIMITS = Object.freeze({ windowBlocks: 720, perKey: 5 })
export const BALANCE_RECEIPT_DOMAIN = 'XPAD-BALANCE-RECEIPT-V1'
/** Identifier of the note the unsold rest of a partial balance sell comes back as: sha256("XPAD-SELL-CHANGE-V1" || parent rho). */
export const sellChangeRho = (rhoHex) =>
  crypto.createHash('sha256').update('XPAD-SELL-CHANGE-V1').update(Buffer.from(rhoHex, 'hex')).digest('hex')

function onOff(name, flag) {
  const f = String(flag ?? 'off').trim().toLowerCase()
  if (f === 'on') return true
  if (f === 'off' || f === '') return false
  throw new Error(`${name} must be on or off, got ${flag}`)
}

/** XMRPAD_BALANCES=on|off; on mainnet only with XMRPAD_BALANCES_MAINNET=i-understand. */
export function balancesEnabled({ flag = process.env.XMRPAD_BALANCES, network = NETWORK, ack = process.env.XMRPAD_BALANCES_MAINNET ?? '' } = {}) {
  const on = onOff('XMRPAD_BALANCES', flag)
  if (on && network === 'mainnet' && ack !== BALANCES_MAINNET_ACK) {
    throw new Error(
      'refusing to start on mainnet with XMRPAD_BALANCES=on: in-app balances keep user money on the platform. ' +
        `Set XMRPAD_BALANCES_MAINNET=${BALANCES_MAINNET_ACK} as well if this is deliberate (legal opinion first).`,
    )
  }
  return on
}

/** XMRPAD_TRANSFERS_TO_OTHERS=on|off (default off). */
export const transfersToOthersEnabled = (flag = process.env.XMRPAD_TRANSFERS_TO_OTHERS) => onOff('XMRPAD_TRANSFERS_TO_OTHERS', flag)

export function ensureBalanceSchema(db) {
  db.exec(`
    -- One row per balance key. atomic is what the book owes it.
    CREATE TABLE IF NOT EXISTS bal_accounts (
      balance_pk  TEXT PRIMARY KEY,
      atomic      TEXT NOT NULL DEFAULT '0',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    -- Every change to a balance, signed (+/-). sum(delta) = atomic (I17).
    CREATE TABLE IF NOT EXISTS bal_ledger (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      balance_pk  TEXT NOT NULL,
      delta       TEXT NOT NULL,
      kind        TEXT NOT NULL,
      ref         TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bal_ledger_pk ON bal_ledger(balance_pk, id);
    CREATE TABLE IF NOT EXISTS bal_deposits (
      id              TEXT PRIMARY KEY,
      balance_pk      TEXT NOT NULL,
      account_index   INTEGER NOT NULL,
      address_index   INTEGER NOT NULL,
      subaddress      TEXT NOT NULL,
      refund_to       TEXT NOT NULL,
      op_hex          TEXT NOT NULL,
      created_height  INTEGER NOT NULL,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bal_deposits_pk ON bal_deposits(balance_pk);
    -- One row per incoming transfer at a deposit address, once it reached the
    -- fill depth. final: seen at exit finality (live). voided: no longer on
    -- chain as recorded.
    CREATE TABLE IF NOT EXISTS bal_credits (
      deposit_id      TEXT NOT NULL,
      txid            TEXT NOT NULL,
      balance_pk      TEXT NOT NULL,
      amount_atomic   TEXT NOT NULL,
      credited_atomic TEXT NOT NULL,
      refunded_atomic TEXT NOT NULL DEFAULT '0',
      residue_atomic  TEXT NOT NULL DEFAULT '0',
      height          INTEGER NOT NULL,
      final           INTEGER NOT NULL DEFAULT 0,
      voided          INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL,
      PRIMARY KEY (deposit_id, txid)
    );
    CREATE INDEX IF NOT EXISTS bal_credits_pk ON bal_credits(balance_pk, final);
    CREATE TABLE IF NOT EXISTS bal_buys (
      id            TEXT PRIMARY KEY,
      balance_pk    TEXT NOT NULL,
      asset_id      TEXT NOT NULL,
      note_pk       TEXT NOT NULL,
      rho           TEXT NOT NULL,
      spent_atomic  TEXT NOT NULL,
      units         TEXT NOT NULL,
      deps          TEXT NOT NULL,
      op_hex        TEXT NOT NULL,
      height        INTEGER NOT NULL,
      created_at    INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bal_sells (
      id              TEXT PRIMARY KEY,
      balance_pk      TEXT NOT NULL,
      asset_id        TEXT NOT NULL,
      owner_pk        TEXT NOT NULL,
      units           TEXT NOT NULL,
      gross_atomic    TEXT NOT NULL,
      proceeds_atomic TEXT NOT NULL,
      op_hex          TEXT NOT NULL,
      height          INTEGER NOT NULL,
      created_at      INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bal_withdrawals (
      id             TEXT PRIMARY KEY,
      balance_pk     TEXT NOT NULL,
      amount_atomic  TEXT NOT NULL,
      fee_atomic     TEXT NOT NULL,
      payout_atomic  TEXT NOT NULL,
      payout_to      TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'pending',
      reason         TEXT NOT NULL DEFAULT '',
      txid           TEXT NOT NULL DEFAULT '',
      op_hex         TEXT NOT NULL,
      created_at     INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bal_transfers (
      id             TEXT PRIMARY KEY,
      kind           TEXT NOT NULL,
      from_pk        TEXT NOT NULL,
      to_pk          TEXT NOT NULL,
      subject        TEXT NOT NULL,
      ref            TEXT NOT NULL,
      new_ref        TEXT NOT NULL,
      amount         TEXT NOT NULL,
      royalty_atomic TEXT NOT NULL DEFAULT '0',
      payer_pk       TEXT NOT NULL DEFAULT '',
      same_account   INTEGER NOT NULL DEFAULT 0,
      to_other       INTEGER NOT NULL DEFAULT 0,
      recovery_to    TEXT NOT NULL DEFAULT '',
      op_digest      TEXT NOT NULL UNIQUE,
      op_hex         TEXT NOT NULL,
      height         INTEGER NOT NULL,
      created_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bal_transfers_subject ON bal_transfers(kind, subject, height);
    CREATE TABLE IF NOT EXISTS bal_nonces (
      signer_pk   TEXT NOT NULL,
      opcode      INTEGER NOT NULL,
      nonce       TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (signer_pk, opcode, nonce)
    );
    -- Where a recovery pays a note, position or character that arrived by
    -- transfer (the op's recoveryTo): keyed by the leaf it became.
    CREATE TABLE IF NOT EXISTS bal_moved (
      owner_pk     TEXT NOT NULL,
      leaf_rho     TEXT NOT NULL,
      recovery_to  TEXT NOT NULL,
      transfer_id  TEXT NOT NULL,
      funding      TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (owner_pk, leaf_rho)
    );
    CREATE TABLE IF NOT EXISTS bal_receipts (
      id          TEXT PRIMARY KEY,
      owner_pk    TEXT NOT NULL,
      kind        TEXT NOT NULL,
      ref         TEXT NOT NULL,
      body        TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bal_receipts_owner ON bal_receipts(owner_pk, created_at);
    -- A market's create fee (and seed) paid from a balance (BALANCE_LAUNCH).
    -- paid_atomic is the ledger debit 'launch:<id>'; buy_id names the
    -- creator's first buy (a bal_buys row) when the op carried one.
    CREATE TABLE IF NOT EXISTS bal_launches (
      id            TEXT PRIMARY KEY,
      balance_pk    TEXT NOT NULL,
      asset_id      TEXT NOT NULL,
      paid_atomic   TEXT NOT NULL,
      fee_atomic    TEXT NOT NULL,
      seed_atomic   TEXT NOT NULL,
      buy_id        TEXT NOT NULL DEFAULT '',
      op_hex        TEXT NOT NULL,
      height        INTEGER NOT NULL,
      created_at    INTEGER NOT NULL
    );
  `)
}

export const hasBalanceSchema = (db) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bal_accounts'").get()

const newId = () => crypto.randomBytes(16).toString('hex')
const big = (v) => BigInt(v ?? 0)
const ZERO_HEX = '0'.repeat(64)
const minBig = (a, b) => (a < b ? a : b)

/** Deterministic JSON (sorted keys) for receipts. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  return JSON.stringify(typeof v === 'bigint' ? String(v) : v)
}

const receiptDigest = (fields) => sha256(Buffer.from(`${BALANCE_RECEIPT_DOMAIN}\n${canonical(fields)}`, 'utf8'))

export function signBalanceReceipt(fields, operatorKey) {
  const body = { ...fields, operatorPk: hex(operatorKey.publicKey) }
  const signature = crypto.sign(null, Buffer.from(receiptDigest(body)), operatorKey.privateKey).toString('hex')
  return { ...body, signature }
}

export function verifyBalanceReceipt(receipt) {
  try {
    const { signature, ...body } = receipt
    return crypto.verify(null, Buffer.from(receiptDigest(body)), publicKeyFromRaw(unhex(body.operatorPk)), Buffer.from(signature, 'hex'))
  } catch {
    return false
  }
}

/** A cosignature over a TRANSFER (shared/ops-codec.js transferCosignPayload). */
export function signTransferCosig(op, bodyLen, role, privateKey) {
  return new Uint8Array(crypto.sign(null, Buffer.from(sha256(transferCosignPayload(op, bodyLen, role))), privateKey))
}

function verifyCosig(op, bodyLen, role, pk, sig) {
  try {
    return crypto.verify(null, Buffer.from(sha256(transferCosignPayload(op, bodyLen, role))), publicKeyFromRaw(pk), Buffer.from(sig))
  } catch {
    return false
  }
}

const KIND_NAME = { [TRANSFER_KIND.XMR]: 'xmr', [TRANSFER_KIND.NOTE]: 'note', [TRANSFER_KIND.LP]: 'lp', [TRANSFER_KIND.NFT]: 'nft' }

export class BalanceBook {
  /**
   * `book` is the Book; `hooks` are the private book methods this module may
   * call (the same shape PairBook and CharacterBook get), plus test options:
   * `transfersToOthers` overrides XMRPAD_TRANSFERS_TO_OTHERS.
   */
  constructor(book, hooks) {
    this.book = book
    this.db = book.db
    this.h = hooks
    this.E = hooks.HttpError
    this.transfersToOthers = hooks.transfersToOthers ?? transfersToOthersEnabled()
    ensureBalanceSchema(this.db)
    // A team-only allowlist may pay earnings back into any Pad-owned balance
    // address. Funds stay in custody and retain the ordinary finality gate.
    if (this.book.safety.allowlist) {
      this.book.safety.allowlist.internalAddress = (address) => Boolean(this.db.prepare('SELECT 1 FROM bal_deposits WHERE subaddress = ?').get(address))
    }
  }

  get schema() {
    return true
  }

  ownsPayoutKind(kind) {
    return BALANCE_PAYOUT_KINDS.includes(kind)
  }

  beginReorgReview() {
    if (!this.db.prepare('SELECT 1 FROM bal_credits LIMIT 1').get()) return false
    const previous = this.db.prepare("SELECT value FROM book_flags WHERE key = 'balance-reorg'").get()?.value === 'on'
    this.db.prepare("INSERT INTO book_flags (key, value, reason, updated_at) VALUES ('balance-reorg', 'on', 'balance reorg funding review pending', ?) ON CONFLICT(key) DO UPDATE SET value = 'on', updated_at = excluded.updated_at").run(now())
    return { previous }
  }

  /** Recheck even final credits: a deep reorg can void previously final funding. */
  async onReorg(review, walletCurrent) {
    if (!review) return false
    let invalid = !walletCurrent
    const byIndex = new Map()
    try {
      if (walletCurrent) for (const row of this.db.prepare('SELECT c.*, d.address_index FROM bal_credits c JOIN bal_deposits d ON d.id = c.deposit_id').all()) {
        if (!byIndex.has(row.address_index)) byIndex.set(row.address_index, await this.book.wallet.incomingFor(row.address_index))
        const transfer = byIndex.get(row.address_index).find(t => t.txid === row.txid && !t.pending)
        if (!transfer || big(transfer.amount) < big(row.amount_atomic) || Number(transfer.confirmations) < this.book.depositConfirmations) {
          this.db.prepare('UPDATE bal_credits SET voided = 1, final = 0 WHERE deposit_id = ? AND txid = ?').run(row.deposit_id, row.txid)
          invalid = true
        } else if (row.voided) invalid = true
        else this.db.prepare('UPDATE bal_credits SET final = ? WHERE deposit_id = ? AND txid = ?').run(Number(transfer.confirmations) >= this.book.exitFinality ? 1 : 0, row.deposit_id, row.txid)
      }
    } catch {
      invalid = true // Unverifiable funding is never a pass.
    }
    if (!invalid && !review.previous) this.db.prepare("DELETE FROM book_flags WHERE key = 'balance-reorg'").run()
    return invalid || review.previous
  }

  // ---------------------------------------------------------------- liabilities

  /** Balances, dust kept from refunds, and withdrawals/refunds owed but not delivered. */
  liabilityParts() {
    let balances = 0n
    for (const r of this.db.prepare('SELECT atomic FROM bal_accounts').all()) balances += big(r.atomic)
    let residue = 0n
    for (const r of this.db.prepare("SELECT residue_atomic FROM bal_credits WHERE residue_atomic != '0'").all()) residue += big(r.residue_atomic)
    const undelivered = this.book.outbox.owedAtomic([...BALANCE_PAYOUT_KINDS])
    return { balancesAtomic: balances, residueAtomic: residue, undeliveredAtomic: undelivered, totalAtomic: balances + residue + undelivered }
  }

  liabilitiesAtomic() {
    return this.liabilityParts().totalAtomic
  }

  /** Liability-root leaves: one per non-zero balance (server/receipts.js reads the table directly). */
  leaves() {
    return this.db
      .prepare("SELECT balance_pk, atomic FROM bal_accounts WHERE atomic != '0' ORDER BY balance_pk")
      .all()
      .map((r) => ({ assetId: BALANCE_ASSET, ownerPk: r.balance_pk, rho: balanceRho(r.balance_pk), units: r.atomic }))
  }

  // ---------------------------------------------------------------- helpers

  #balance(pk) {
    const r = this.db.prepare('SELECT atomic FROM bal_accounts WHERE balance_pk = ?').get(pk)
    return r ? big(r.atomic) : 0n
  }

  /** Synchronous; inside a transaction. Throws on a debit below zero. */
  #move(pk, delta, kind, ref) {
    const at = now()
    this.db.prepare("INSERT OR IGNORE INTO bal_accounts (balance_pk, atomic, created_at, updated_at) VALUES (?, '0', ?, ?)").run(pk, at, at)
    const next = this.#balance(pk) + delta
    if (next < 0n) throw new this.E(409, 'the balance does not hold that much')
    this.db.prepare('UPDATE bal_accounts SET atomic = ?, updated_at = ? WHERE balance_pk = ?').run(String(next), at, pk)
    this.db.prepare('INSERT INTO bal_ledger (balance_pk, delta, kind, ref, created_at) VALUES (?, ?, ?, ?, ?)').run(pk, String(delta), kind, ref, at)
    return next
  }

  /**
   * Credit the XMR part of launchpad LP fees an auto-compound cycle took out
   * of a position (server/autocompound.js), to the position key's own
   * balance, inside the caller's transaction. Synchronous; the ledger entry
   * is `lp-fees:<event id>`. It came out of the market's reserve in the same
   * transaction, so what the book owes in total does not move.
   */
  creditLpFees(pk, atomic, ref) {
    const a = big(atomic)
    if (a <= 0n) throw new this.E(400, 'nothing to credit')
    return this.#move(pk, a, 'lp-fees', ref)
  }

  /**
   * Move the platform's kept fees into the operator's own balance
   * (XMRPAD_OWNER_BALANCE_PK). Pays the smaller of: kept platform revenue not
   * yet moved, and the live surplus (held minus everything owed, less money
   * that only just arrived) minus `bufferAtomic`. So it can only ever move
   * money nobody else is owed; afterwards the book is still covered by at
   * least the buffer. Idempotent per call: one ledger entry 'platform-earnings'.
   */
  async sweepPlatformEarnings({ ownerPk, bufferAtomic = 10_000_000_000n } = {}) {
    if (!/^[0-9a-f]{64}$/.test(String(ownerPk ?? ''))) throw new this.E(400, 'no owner balance key is configured')
    return withLock(`balance:${ownerPk}`, async () => {
      const kept = this.book.revenue.bySource().total.keptAtomic
      const moved = this.db
        .prepare("SELECT delta FROM bal_ledger WHERE kind = 'platform-earnings'")
        .all()
        .reduce((t, r) => t + big(r.delta), 0n)
      const unswept = kept - moved
      const surplus = await this.book.hotFloat.surplusAtomic()
      if (surplus === null || surplus === undefined) return { movedAtomic: 0n, reason: 'the reserve cannot be read right now' }
      const room = BigInt(surplus) - BigInt(bufferAtomic)
      const amount = unswept < room ? unswept : room
      if (amount <= 0n) return { movedAtomic: 0n, unsweptAtomic: unswept > 0n ? unswept : 0n, surplusAtomic: BigInt(surplus), reason: 'nothing to move' }
      const ref = `sweep:${Date.now()}`
      transaction(this.db, () => this.#move(ownerPk, amount, 'platform-earnings', ref))
      return { movedAtomic: amount, unsweptAtomic: unswept - amount, surplusAtomic: BigInt(surplus), ref }
    })
  }

  /** Credited from deposits that are not yet final (from the table; refresh first for a live answer). */
  #unfinal(pk) {
    let t = 0n
    for (const r of this.db.prepare('SELECT credited_atomic FROM bal_credits WHERE balance_pk = ? AND final = 0').all(pk)) t += big(r.credited_atomic)
    return t
  }

  #voided(pk) {
    return !!this.db.prepare('SELECT 1 FROM bal_credits WHERE balance_pk = ? AND voided = 1').get(pk)
  }

  /** What may leave the balance now: the balance less anything credited from a deposit not yet final. */
  #available(pk) {
    const b = this.#balance(pk)
    const u = this.#unfinal(pk)
    return b > u ? b - u : 0n
  }

  /**
   * Read every not-yet-final credit of `pk` live from the wallet (never the
   * stored view: the attack is that it stops being true). Marks final at
   * exit finality; marks voided when the recorded transfer is gone.
   */
  async #refreshFinality(pk) {
    const rows = this.db
      .prepare('SELECT c.deposit_id, c.txid, d.address_index FROM bal_credits c JOIN bal_deposits d ON d.id = c.deposit_id WHERE c.balance_pk = ? AND c.final = 0 AND c.voided = 0')
      .all(pk)
    await this.#refreshRows(rows)
  }

  async #refreshRows(rows) {
    const byIndex = new Map()
    for (const r of rows) {
      if (!byIndex.has(r.address_index)) byIndex.set(r.address_index, await this.book.wallet.incomingFor(r.address_index))
      const t = byIndex.get(r.address_index).find((x) => x.txid === r.txid && !x.pending)
      if (!t) this.db.prepare('UPDATE bal_credits SET voided = 1 WHERE deposit_id = ? AND txid = ?').run(r.deposit_id, r.txid)
      else if (Number(t.confirmations) >= this.book.exitFinality) this.db.prepare('UPDATE bal_credits SET final = 1 WHERE deposit_id = ? AND txid = ?').run(r.deposit_id, r.txid)
    }
    return byIndex
  }

  async #height() {
    return Number(await this.book.wallet.height())
  }

  #checkExpiry(notAfterHeight, height, what) {
    if (BigInt(height) > BigInt(notAfterHeight)) throw new this.E(409, `this ${what} expired at height ${notAfterHeight}; the chain is at ${height}`)
    if (BigInt(notAfterHeight) > BigInt(height) + BigInt(BALANCE_OP_MAX_BLOCKS)) {
      throw new this.E(400, `a ${what} may be valid for at most ${BALANCE_OP_MAX_BLOCKS} blocks; sign one with an earlier expiry`)
    }
  }

  #useNonce(signerPk, opcode, nonce) {
    try {
      this.db.prepare('INSERT INTO bal_nonces (signer_pk, opcode, nonce, created_at) VALUES (?, ?, ?, ?)').run(signerPk, opcode, nonce, now())
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err.message ?? err))) throw new this.E(409, 'this op was already used; sign a fresh one')
      throw err
    }
  }

  #verify(opBytes, opcode, what) {
    const parsed = this.h.verifyOp(opBytes)
    if (parsed.opcode !== opcode) throw new this.E(400, `that is not a ${what} op`)
    return parsed
  }

  /** The team dry-run allowlist (server/allowlist.js), for ops it does not know. */
  #teamGate(signerPk, what, address = null, addressWhat = 'payout') {
    const a = this.book.safety.allowlist
    if (!a?.enabled) return
    a.assertKey(signerPk, what)
    if (address) a.assertAddress(address, addressWhat)
  }

  async #guard(parsed, auth) {
    const resting = await this.book.terminalOrders?.guardExecution(parsed, auth?.terminalExecution)
    if (resting !== undefined) return resting
    return this.book.protections ? this.book.protections.guardOp(parsed, auth?.secondFactor ?? null) : null
  }

  /** Placement checks only: no balance debit, note consumption or nonce use. */
  async prepareRestingExecution(opBytes, auth = {}) {
    const parsed = this.h.verifyOp(opBytes), f = parsed.fields
    if (![OPCODE.BALANCE_BUY, OPCODE.BALANCE_SELL].includes(parsed.opcode)) throw new this.E(400, 'a resting execution must buy or sell a balance')
    const buying = parsed.opcode === OPCODE.BALANCE_BUY
    const owner = hex(parsed.signerPk), target = hex(buying ? f.notePk : f.balancePk)
    this.#teamGate(owner, 'place a terminal order')
    this.#honourLink(auth, buying ? target : owner)
    const guard = await this.#guard(parsed, auth)
    this.#perimeter(owner, target, 'a protected terminal execution')
    const height = await this.#height()
    this.#checkExpiry(f.notAfterHeight, height, 'terminal execution')
    const market = this.book.market(hex(f.assetId), height)
    if (!market || market.status !== 'active' || market.frozen) throw new this.E(409, 'the project is unavailable or frozen')
    if (buying) this.#assertInstantBuyable(market)
    else {
      const note = this.db.prepare('SELECT units,spent FROM notes WHERE asset_id = ? AND owner_pk = ? AND rho = ?').get(hex(f.assetId),owner,hex(f.rho))
      if (!note || note.spent || big(note.units) !== f.value) throw new this.E(409, 'the terminal sell must name a whole unspent note of its owner')
      if (!markersEqual(spendMarkerFor(f.rho, parsed.signerPk), f.spendMarker)) throw new this.E(400, 'the terminal sell spend marker is not derived from its note')
    }
    return { parsed, guard }
  }

  /**
   * Value moved by a key whose account has protections stays under that
   * account: the receiving key must resolve to the same account (link it
   * first, POST /api/security/link). Without protections on the sender
   * nothing is checked, as for every other op.
   */
  #perimeter(fromPk, toPk, what) {
    const p = this.book.protections
    if (!p) return { sameAccount: false }
    const a = p.accountOf(fromPk)
    const b = p.accountOf(toPk)
    const same = a.protected && a.accountPk === b.accountPk
    if (a.protected && !same) {
      throw new this.E(409, `${what}: the receiving key is not under this account. Link it to the account first (POST /api/security/link), or send it as a transfer to another user`)
    }
    return { sameAccount: same }
  }

  #receipt(ownerPk, kind, ref, fields) {
    const r = signBalanceReceipt({ kind, network: NETWORK, ownerPk, issuedAt: String(now()), ...fields }, this.book.receipts.key)
    this.db.prepare('INSERT INTO bal_receipts (id, owner_pk, kind, ref, body, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(newId(), ownerPk, kind, ref, JSON.stringify(r), now())
    return r
  }

  // ---------------------------------------------------------------- deposit

  async submitDeposit(opBytes) {
    const parsed = this.#verify(opBytes, OPCODE.BALANCE_DEPOSIT, 'balance deposit')
    const f = parsed.fields
    const pk = hex(f.balancePk)
    this.#teamGate(pk, 'deposit into a balance', f.refundTo || null, 'refund')
    // New money in: the same rails as an order (halt, chain doubt, known
    // insolvency, the liabilities cap).
    this.book.safety.assertMoneyIn({ liabilitiesAtomic: this.book.liabilitiesAtomic() })
    if (f.refundTo) {
      const check = await this.h.vetAddress(f.refundTo)
      if (!check.ok) throw new this.E(400, `refund address rejected: ${check.reason}`)
    }
    const height = await this.#height()
    this.#checkExpiry(f.notAfterHeight, height, 'balance deposit')
    const sub = await this.book.wallet.createSubaddress('balance')
    const id = newId()
    transaction(this.db, () => {
      this.#useNonce(pk, OPCODE.BALANCE_DEPOSIT, hex(f.nonce))
      this.db
        .prepare('INSERT INTO bal_deposits (id, balance_pk, account_index, address_index, subaddress, refund_to, op_hex, created_height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, pk, sub.accountIndex, sub.addressIndex, sub.address, f.refundTo, hex(parsed.raw), height, now())
    })
    return {
      depositId: id,
      balancePk: pk,
      payTo: sub.address,
      creditedAfterConfirmations: this.book.depositConfirmations,
      withdrawableAfterConfirmations: this.book.exitFinality,
      note:
        'Send any amount from a Monero wallet. It is credited to the balance once it has the fill confirmations and can be traded with at once; it can leave the balance (withdrawal, transfer) once it has the exit-finality confirmations.',
    }
  }

  /** The tick: credit every deposit transfer that reached the fill depth. */
  async tick() {
    const deposits = this.db.prepare('SELECT * FROM bal_deposits').all()
    if (deposits.length === 0) return { credited: [] }
    const held = this.book.safety.holdFills()
    if (held) return { credited: [], held }
    const byIndex = new Map(deposits.map((d) => [d.address_index, d]))
    let transfers
    if (typeof this.book.wallet.incomingTransfers === 'function') {
      transfers = (await this.book.wallet.incomingTransfers()).filter((t) => byIndex.has(t.addressIndex))
    } else {
      transfers = []
      for (const d of deposits) for (const t of await this.book.wallet.incomingFor(d.address_index)) transfers.push({ ...t, addressIndex: d.address_index })
    }
    const credited = []
    for (const t of transfers) {
      if (t.pending || Number(t.confirmations) < this.book.depositConfirmations) continue
      const d = byIndex.get(t.addressIndex)
      if (this.db.prepare('SELECT 1 FROM bal_credits WHERE deposit_id = ? AND txid = ?').get(d.id, t.txid)) continue
      const out = await withLock(`balance:${d.balance_pk}`, () => this.#credit(d, t))
      if (out) credited.push(out)
      if (out?.refund) await this.h.payIntent(out.refund)
    }
    // Keep finality current for the views (display; every gate reads live again).
    const open = this.db
      .prepare('SELECT c.deposit_id, c.txid, d.address_index FROM bal_credits c JOIN bal_deposits d ON d.id = c.deposit_id WHERE c.final = 0 AND c.voided = 0 LIMIT 200')
      .all()
    try {
      await this.#refreshRows(open)
    } catch {
      // display bookkeeping only
    }
    return { credited: credited.map(({ refund, ...r }) => r) }
  }

  #credit(d, t) {
    const amount = big(t.amount)
    return transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM bal_credits WHERE deposit_id = ? AND txid = ?').get(d.id, t.txid)) return null
      // XMR already received at a reusable account address belongs to its
      // sender. Intake controls can stop new addresses, but never clip funds.
      const credited = amount
      const refund = 0n
      const residue = 0n
      this.db
        .prepare(
          `INSERT INTO bal_credits (deposit_id, txid, balance_pk, amount_atomic, credited_atomic, refunded_atomic, residue_atomic, height, final, voided, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(d.id, t.txid, d.balance_pk, String(amount), String(credited), String(refund), String(residue), Number(t.height ?? 0), Number(t.confirmations) >= this.book.exitFinality ? 1 : 0, now())
      if (credited > 0n) this.#move(d.balance_pk, credited, 'deposit', `${d.id}:${t.txid}`)
      if (credited > 0n) this.#receipt(d.balance_pk, 'balance-deposit', d.id, { depositId: d.id, txid: t.txid, creditedAtomic: String(credited), refundedAtomic: String(refund) })
      return { depositId: d.id, txid: t.txid, creditedAtomic: credited, refundAtomic: refund, residueAtomic: residue, refund: null }
    })
  }

  // ---------------------------------------------------------------- buy

  /**
   * An instant buy from the balance. `auth.accountLink` (the
   * x-xmrpad-account-link header) links the new note key to the account
   * before anything else; a protected balance refuses to mint a note key
   * outside its account.
   */
  async submitBuy(opBytes, auth = {}) {
    const parsed = this.#verify(opBytes, OPCODE.BALANCE_BUY, 'balance buy')
    const f = parsed.fields
    const pk = hex(f.balancePk)
    const notePk = hex(f.notePk)
    const assetId = hex(f.assetId)
    const rho = hex(f.rho)
    this.#teamGate(pk, 'buy from a balance')
    this.#honourLink(auth, notePk)
    const guard = await this.#guard(parsed, auth)
    this.#perimeter(pk, notePk, 'a buy from a protected balance')
    const held = this.book.safety.holdFills()
    if (held) throw new this.E(503, held.replace(/^held: /, 'buys are paused: '))
    if (f.spendAtomic < MIN_BUY_ATOMIC) throw new this.E(400, `a balance buy must spend at least ${MIN_BUY_ATOMIC} atomic`)
    if (this.book.safety.overCap(f.spendAtomic)) throw new this.E(400, `a buy may spend at most the per-order cap of ${this.book.safety.maxOrderAtomic} atomic`)
    const height = await this.#height()
    this.#checkExpiry(f.notAfterHeight, height, 'balance buy')
    // Only what is still not final becomes a dependency of the new note, so
    // read the wallet for the credits that may have become final since.
    await this.#refreshFinality(pk)
    return withLock(`balance:${pk}`, () =>
      withLock(`asset:${assetId}`, () => {
        // Priced at this height: a dynamic LP fee is a function of it.
        const market = this.book.market(assetId, height)
        if (!market) throw new this.E(404, 'no such market')
        if (market.status !== 'active') throw new this.E(409, `this market is ${market.status.replace('_', ' ')} and cannot be bought`)
        this.#assertInstantBuyable(market)
        if (this.#voided(pk)) throw new this.E(409, 'a deposit credited to this balance is no longer on chain as recorded; it cannot be spent until an operator reviews it')
        const { quote, execPrice } = this.#quoteInstantBuy(market, { notePk, rho, spendAtomic: f.spendAtomic, maxPricePerUnit: f.maxPricePerUnit, venue: f.venue })
        const buyId = newId()
        // ONE synchronous transaction: the debit, the fill, the note. Nothing
        // can interleave, so two buys cannot both pass on the same XMR.
        const result = transaction(this.db, () => {
          this.#useNonce(pk, OPCODE.BALANCE_BUY, hex(f.nonce))
          this.book.protections?.assertSpend(guard)
          const filled = this.#debitAndFill({ pk, buyId, market, assetId, notePk, rho, quote, maxPricePerUnit: f.maxPricePerUnit, opHex: hex(parsed.raw), height })
          this.book.terminalOrders?.commitExecution(parsed, auth.terminalExecution, { tradeId: buyId, quote, height, receipt: this.book.receipts.forNote(notePk,rho) })
          return filled
        })
        return {
          buyId,
          assetId,
          ownerPk: notePk,
          rho,
          unitsOut: quote.unitsOut,
          spentAtomic: quote.spentAtomic,
          pricePerUnitAtomic: execPrice,
          venue: quote.venue,
          orderVenue: quote.orderVenue,
          terminalFeeAtomic: quote.terminalFeeAtomic,
          balanceAtomic: this.#balance(pk),
          // Units bought while the balance held a deposit below exit finality
          // are sellable once that deposit is final (the note rule).
          sellableNow: result.deps.length === 0,
          receipt: this.book.receipts.forNote(notePk, rho),
        }
      }),
    )
  }

  /** The x-xmrpad-account-link header: link the new note key to the account before anything else. */
  #honourLink(auth, notePk) {
    if (!auth?.accountLink) return
    if (!this.book.protections) throw new this.E(400, 'this book has no account protections, so an account link cannot be honoured')
    let body
    try {
      body = JSON.parse(auth.accountLink)
    } catch {
      throw new this.E(400, 'the account link header must be the JSON of a link statement')
    }
    if (String(body?.key ?? '').toLowerCase() !== notePk) throw new this.E(400, 'the account link names a different key than the note key this buy creates')
    this.book.protections.link(body)
  }

  /** Market modes an instant fill from a balance cannot serve. */
  #assertInstantBuyable(market) {
    if (market.frozen) throw new this.E(409, `this market is frozen: ${market.frozenReason}`)
    // A sealed window clears every bid at one price at its close, and an
    // undecided escrow refunds through its orders: neither can take an
    // instant fill from a balance. Pay per order there.
    if (market.fillMode === 'sealed') throw new this.E(409, 'this market clears sealed bids at the window close; buy it with a per-order payment')
    if (market.settlementMode === 'escrow' && market.outcome === '') throw new this.E(409, 'this launch is still in escrow; buy it with a per-order payment so a failed launch can refund you')
  }

  /** The resting engine must use exactly the pricing path settlement uses. */
  quoteRestingExecution(parsed, market) {
    const f = parsed.fields
    if (hex(f.assetId) !== market.assetId) throw new this.E(400, 'terminal quote asset differs from its signed execution')
    if (parsed.opcode === OPCODE.BALANCE_BUY) return this.#quoteInstantBuy(market, {
      notePk: hex(f.notePk), rho: hex(f.rho), spendAtomic: f.spendAtomic, maxPricePerUnit: f.maxPricePerUnit, venue: 'terminal',
    }).quote
    if (parsed.opcode === OPCODE.BALANCE_SELL) return quoteSell(market,f.value,0n,{terminalBps:this.book.terminalBpsFor('terminal')})
    throw new this.E(400, 'not a resting balance execution')
  }

  /** Quote an instant buy under the market cap and check the signed price limit. Synchronous. */
  #quoteInstantBuy(market, { notePk, rho, spendAtomic, maxPricePerUnit, venue = 'pad' }) {
    if (this.db.prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?').get(notePk, rho)) throw new this.E(409, 'that note identifier is already used; generate a new one')
    let budget = spendAtomic
    const room = this.book.safety.marketHeadroom(market)
    if (room !== null) {
      if (room < MIN_BUY_ATOMIC) throw new this.E(503, `this market has reached its cap of ${this.book.safety.maxMarketAtomic} atomic`)
      budget = minBig(budget, room)
    }
    let quote
    try {
      // A terminal buy (venue signed into the op) pays the terminal fee on top,
      // inside spendAtomic; the debit and the price limit are on the total.
      quote = {
        ...quoteBuy(market, budget, { platformDiscountPct: this.book.rewards.discountPctFor(notePk), terminalBps: this.book.terminalBpsFor(venue) }),
        orderVenue: venue ?? 'pad',
      }
    } catch (err) {
      throw new this.E(409, String(err.message ?? err))
    }
    const execPrice = quote.spentAtomic / quote.unitsOut
    if (execPrice > maxPricePerUnit) {
      throw new this.E(409, `price moved to ${execPrice} per unit, above the ${maxPricePerUnit} limit set in the buy; nothing was spent`)
    }
    return { quote, execPrice }
  }

  /**
   * The debit and the fill of one instant buy. Synchronous and only inside a
   * transaction the caller holds (with the balance and market locks): the
   * balance read, the debit and the note cannot be interleaved.
   */
  #debitAndFill({ pk, buyId, market, assetId, notePk, rho, quote, maxPricePerUnit, opHex, height }) {
    if (this.#balance(pk) < quote.spentAtomic) throw new this.E(409, `the balance holds ${this.#balance(pk)} atomic; this buy costs ${quote.spentAtomic}`)
    const deps = this.db
      .prepare('SELECT deposit_id, txid FROM bal_credits WHERE balance_pk = ? AND final = 0 ORDER BY created_at')
      .all(pk)
      .map((r) => `${r.deposit_id}:${r.txid}`)
    this.#move(pk, -quote.spentAtomic, 'buy', buyId)
    this.db
      .prepare('INSERT INTO bal_buys (id, balance_pk, asset_id, note_pk, rho, spent_atomic, units, deps, op_hex, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(buyId, pk, assetId, notePk, rho, String(quote.spentAtomic), String(quote.unitsOut), JSON.stringify(deps), opHex, height, now())
    this.h.applyBuy({
      market,
      order: { id: `${BALANCE_FUNDING_PREFIX}${buyId}`, assetId, buyerPk: notePk, rho, refundTo: '', maxPrice: maxPricePerUnit },
      quote,
      height,
      txid: `balance:${buyId}`,
      received: quote.spentAtomic,
    })
    return { deps }
  }

  // ---------------------------------------------------------------- launch

  /**
   * BALANCE_LAUNCH: pay a waiting market's create fee and seed from the
   * balance, and optionally the creator's first buy, all in ONE transaction
   * under the balance's lock and the market's. The op names the exact amount
   * due (payAtomic), so a fee change between quote and signature cannot take
   * more than was agreed. A waived launch (nothing due) may still carry the
   * first buy, also when the market already went live on its own.
   *
   * Refused: a market that is not waiting (and was not a free launch), one
   * whose fee address already received a payment (it activates from that),
   * a first buy on a sealed or undecided escrow market (pay per order there),
   * not enough in the balance for everything the op spends.
   */
  async submitLaunch(opBytes, auth = {}) {
    const parsed = this.#verify(opBytes, OPCODE.BALANCE_LAUNCH, 'launch from a balance')
    const f = parsed.fields
    const pk = hex(f.balancePk)
    const assetId = hex(f.assetId)
    const notePk = hex(f.notePk)
    const rho = hex(f.rho)
    const buying = f.spendAtomic > 0n
    this.#teamGate(pk, 'launch from a balance')
    if (buying) this.#honourLink(auth, notePk)
    const guard = await this.#guard(parsed, auth)
    if (buying) this.#perimeter(pk, notePk, 'a first buy from a protected balance')
    const held = this.book.safety.holdFills()
    if (held) throw new this.E(503, held.replace(/^held: /, 'launches are paused: '))
    if (buying && f.spendAtomic < MIN_BUY_ATOMIC) throw new this.E(400, `a first buy must spend at least ${MIN_BUY_ATOMIC} atomic`)
    if (buying && this.book.safety.overCap(f.spendAtomic)) throw new this.E(400, `a first buy may spend at most the per-order cap of ${this.book.safety.maxOrderAtomic} atomic`)
    const height = await this.#height()
    this.#checkExpiry(f.notAfterHeight, height, 'launch')
    const first = this.book.market(assetId)
    if (!first) throw new this.E(404, 'no such market')
    const waiting = first.status === 'awaiting_fee'
    const due = first.feeRequired + first.seedAtomic
    if (!waiting && !(first.status === 'active' && due === 0n && buying)) {
      throw new this.E(409, `this market is ${first.status.replace('_', ' ')}, not waiting for its create fee`)
    }
    if (waiting) {
      // Money already sent to the fee address activates the market by itself
      // (settleCreateFees); paying again from a balance would pay twice.
      const seen = await this.book.wallet.incomingFor(first.feeAddrIndex)
      if (seen.length > 0) throw new this.E(409, 'a payment has already arrived at this market\'s fee address; the market goes live from that payment, so nothing is taken from the balance')
    }
    if (buying) this.#assertInstantBuyable(first)
    await this.#refreshFinality(pk)
    return withLock(`balance:${pk}`, () =>
      withLock(`asset:${assetId}`, () => {
        const market = this.book.market(assetId)
        const dueNow = market.feeRequired + market.seedAtomic
        const activate = market.status === 'awaiting_fee'
        if (!activate && !(market.status === 'active' && dueNow === 0n && buying)) {
          throw new this.E(409, `this market is ${market.status.replace('_', ' ')}, not waiting for its create fee`)
        }
        const pay = activate ? dueNow : 0n
        if (f.payAtomic !== pay) {
          throw new this.E(409, `this launch costs ${pay} atomic from the balance (create fee ${activate ? market.feeRequired : 0n}, seed ${activate ? market.seedAtomic : 0n}); the op agrees to ${f.payAtomic}. Sign it again with the amount due`)
        }
        if (this.#voided(pk)) throw new this.E(409, 'a deposit credited to this balance is no longer on chain as recorded; it cannot be spent until an operator reviews it')
        const launchId = newId()
        const buyId = buying ? newId() : ''
        const out = transaction(this.db, () => {
          this.#useNonce(pk, OPCODE.BALANCE_LAUNCH, hex(f.nonce))
          this.book.protections?.assertSpend(guard)
          if (this.#balance(pk) < pay) throw new this.E(409, `the balance holds ${this.#balance(pk)} atomic; this launch costs ${pay}`)
          let activated = null
          if (activate) {
            if (pay > 0n) this.#move(pk, -pay, 'launch', launchId)
            activated = this.h.activateMarket(market, { paid: pay, txids: `balance:${launchId}`, height })
            if (!activated) throw new this.E(409, 'this market is no longer waiting for its create fee')
          }
          this.db
            .prepare('INSERT INTO bal_launches (id, balance_pk, asset_id, paid_atomic, fee_atomic, seed_atomic, buy_id, op_hex, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(launchId, pk, assetId, String(pay), String(activate ? market.feeRequired : 0n), String(activate ? market.seedAtomic : 0n), buyId, hex(parsed.raw), height, now())
          let bought = null
          if (buying) {
            // Priced on the market as it now stands: live, with its seed.
            const live = this.book.market(assetId, height)
            const { quote, execPrice } = this.#quoteInstantBuy(live, { notePk, rho, spendAtomic: f.spendAtomic, maxPricePerUnit: f.maxPricePerUnit })
            const { deps } = this.#debitAndFill({ pk, buyId, market: live, assetId, notePk, rho, quote, maxPricePerUnit: f.maxPricePerUnit, opHex: hex(parsed.raw), height })
            bought = { buyId, ownerPk: notePk, rho, unitsOut: quote.unitsOut, spentAtomic: quote.spentAtomic, pricePerUnitAtomic: execPrice, venue: quote.venue, sellableNow: deps.length === 0 }
          }
          return { activated, bought }
        })
        const receipt = this.#receipt(pk, 'balance-launch', launchId, {
          launchId,
          assetId,
          paidAtomic: String(pay),
          feeAtomic: String(activate ? market.feeRequired : 0n),
          seedAtomic: String(activate ? market.seedAtomic : 0n),
          firstBuyAtomic: String(out.bought?.spentAtomic ?? 0n),
          height: String(height),
        })
        return {
          launchId,
          assetId,
          status: this.book.market(assetId).status,
          paidAtomic: pay,
          feeAtomic: activate ? market.feeRequired : 0n,
          feeWaived: activate ? market.feeRequired === 0n : true,
          seedAtomic: activate ? market.seedAtomic : 0n,
          firstBuy: out.bought ? { ...out.bought, receipt: this.book.receipts.forNote(notePk, rho) } : null,
          balanceAtomic: this.#balance(pk),
          receipt,
        }
      }),
    )
  }

  /** #assertDepositFinal for a note whose funding is a balance buy (`bal:<buyId>`). */
  async assertFundingFinal(fundingId) {
    const buy = this.db.prepare('SELECT * FROM bal_buys WHERE id = ?').get(String(fundingId).slice(BALANCE_FUNDING_PREFIX.length))
    if (!buy) throw new this.E(409, 'the deposit behind this note cannot be found, so it cannot be sold until an operator reviews it')
    const deps = JSON.parse(buy.deps || '[]')
    if (deps.length === 0) return
    const rows = deps
      .map((d) => {
        const i = d.indexOf(':')
        return this.db
          .prepare('SELECT c.deposit_id, c.txid, c.final, c.voided, d.address_index FROM bal_credits c JOIN bal_deposits d ON d.id = c.deposit_id WHERE c.deposit_id = ? AND c.txid = ?')
          .get(d.slice(0, i), d.slice(i + 1))
      })
      .filter(Boolean)
    if (rows.length !== deps.length) throw new this.E(409, 'the deposit behind this note cannot be found, so it cannot be sold until an operator reviews it')
    const byIndex = await this.#refreshRows(rows.filter((r) => !r.final && !r.voided))
    let weakest = Infinity
    for (const r of rows) {
      const now2 = this.db.prepare('SELECT final, voided FROM bal_credits WHERE deposit_id = ? AND txid = ?').get(r.deposit_id, r.txid)
      if (now2.voided) {
        throw new this.E(409, 'the deposit that funded this note is no longer on chain as the book recorded it (a chain reorganisation can do this), so the note cannot be sold until an operator reviews it')
      }
      if (!now2.final) {
        const t = (byIndex.get(r.address_index) ?? []).find((x) => x.txid === r.txid)
        weakest = Math.min(weakest, Number(t?.confirmations ?? 0))
      }
    }
    if (weakest === Infinity) return
    const blocks = this.book.exitFinality - weakest
    throw new this.E(
      409,
      `this note becomes sellable once the deposit that paid for it has ${this.book.exitFinality} ` +
        `confirmations; it has ${weakest}, so about ${blocks} more block${blocks === 1 ? '' : 's'} ` +
        `(roughly ${blocks * 2} minutes). The wait protects every holder from a deposit being reorganised away after it is paid out.`,
    )
  }

  // ---------------------------------------------------------------- sell

  /** Sell a note, or `value` units of it, into its market; the proceeds go to a balance. */
  async submitSell(opBytes, auth = {}) {
    const parsed = this.#verify(opBytes, OPCODE.BALANCE_SELL, 'balance sell')
    const f = parsed.fields
    const ownerPk = hex(f.ownerPk)
    const balancePk = hex(f.balancePk)
    const assetId = hex(f.assetId)
    const rho = hex(f.rho)
    // Gated on the balance the proceeds land in: every note gets a fresh key,
    // so listing note keys one by one would block every team sale. A note can
    // only exist here after an allowlisted buy, and the XMR stays in an
    // allowlisted balance.
    this.#teamGate(balancePk, 'sell into a balance')
    const guard = await this.#guard(parsed, auth)
    this.#perimeter(ownerPk, balancePk, 'a sell from a protected key')
    return withLock(`balance:${balancePk}`, () =>
      withLock(`asset:${assetId}`, async () => {
        const market = this.book.market(assetId)
        if (!market) throw new this.E(404, 'no such market')
        if (market.frozen) throw new this.E(409, `this market is frozen: ${market.frozenReason}`)
        if (market.settlementMode === 'escrow' && market.outcome === '') throw new this.E(409, 'this launch is still in escrow: holdings cannot be sold yet')
        if (market.outcome === 'failed') throw new this.E(409, 'this launch failed and every buyer was refunded, so there is nothing to sell')
        const noteRow = this.db.prepare('SELECT * FROM notes WHERE owner_pk = ? AND rho = ? AND asset_id = ?').get(ownerPk, rho, assetId)
        if (!noteRow) throw new this.E(404, 'no note of yours matches that identifier')
        if (noteRow.spent === 1) throw new this.E(409, 'that note is already spent')
        const noteUnits = big(noteRow.units)
        // f.value is the units sold: the whole note, or part of it with the
        // rest coming back as a change note (sellChangeRho) for the same key.
        if (f.value <= 0n) throw new this.E(400, 'a sell must sell at least one unit')
        if (f.value > noteUnits) throw new this.E(400, `the op sells ${f.value} units; the note holds ${noteUnits}`)
        const units = f.value
        const changeUnits = noteUnits - units
        const changeRho = changeUnits > 0n ? sellChangeRho(rho) : ''
        if (changeRho && this.db.prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?').get(ownerPk, changeRho)) {
          throw new this.E(409, 'the change note identifier of this sell is already in use')
        }
        const expected = spendMarkerFor(unhex(rho), unhex(ownerPk))
        if (!markersEqual(expected, f.spendMarker)) throw new this.E(400, 'the spend marker is not the one this note derives')
        const markerHex = hex(expected)
        if (this.db.prepare('SELECT 1 FROM spend_markers WHERE marker = ?').get(markerHex)) throw new this.E(409, 'that note is already spent')
        // The note rule, unchanged: a note sells only once its deposit (or
        // the balance deposits that funded it) is final, read live.
        await this.h.assertDepositFinal(noteRow.order_id)
        const height = await this.#height()
        this.#checkExpiry(f.notAfterHeight, height, 'balance sell')
        const fresh = this.book.market(assetId, height)
        // No payout, so no network fee: the exit fee is 0 here and is charged
        // when XMR actually leaves (BALANCE_WITHDRAW).
        // A terminal sell pays the terminal fee on the gross; the credit and
        // the signed floor are net of it.
        const venue = f.venue ?? 'pad'
        const quote = quoteSell(fresh, units, 0n, { terminalBps: this.book.terminalBpsFor(venue) })
        if (!quote.payable) throw new this.E(409, 'the proceeds of this sell would be nothing')
        if (f.minProceeds > 0n && quote.payoutAtomic < f.minProceeds) throw new this.E(409, `the sell would credit ${quote.payoutAtomic}, below the ${f.minProceeds} floor set in the op`)
        if (quote.grossAtomic > fresh.reserveAtomic) throw new this.E(500, 'the reserve cannot cover this sell')
        const sellId = newId()
        const routed = transaction(this.db, () => {
          this.book.protections?.assertSpend(guard)
          const spent = this.db.prepare('UPDATE notes SET spent = 1 WHERE id = ? AND spent = 0').run(noteRow.id)
          if (spent.changes !== 1) throw new this.E(409, 'that note is already spent')
          if (changeUnits > 0n) {
            // Same order_id: the change note waits on the same deposit
            // finality as the note it came from.
            this.db
              .prepare('INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
              .run(newId(), assetId, ownerPk, changeRho, String(changeUnits), noteRow.order_id, now())
          }
          this.h.syncDividendShare(assetId, ownerPk)
          this.db.prepare('INSERT INTO spend_markers (marker, asset_id, created_at) VALUES (?, ?, ?)').run(markerHex, assetId, now())
          const nextSold = fresh.graduated ? fresh.sold : fresh.sold - units
          const nextPoolUnits = fresh.graduated ? quote.nextReserveUnits : 0n
          const referral = this.h.routePlatformFee(fresh, { traderPk: ownerPk, feeAtomic: quote.platformFeeAtomic, volumeAtomic: quote.grossAtomic, height, source: 'sell' })
          const terminal = this.h.routeTerminalFee(fresh, { traderPk: ownerPk, quote, height, source: 'sell' })
          this.db
            .prepare('UPDATE markets SET sold = ?, reserve_atomic = ?, pool_units = ?, fees_atomic = ? WHERE asset_id = ?')
            .run(String(nextSold), String(quote.nextReserveAtomic), String(nextPoolUnits), String(fresh.feesAtomic + referral.keptAtomic + terminal.keptAtomic), assetId)
          if (quote.venue === 'pool') this.book.commitPoolLp(fresh, quote, { kind: 'balance-sell', ref: sellId, height })
          this.h.routeCreatorFee(fresh, quote.creatorPartsAtomic ?? quote.creatorFeeAtomic ?? 0n, height, 'sell')
          this.db
            .prepare(`INSERT INTO fills (asset_id, kind, venue, units, atomic, price_per_unit, height, created_at) VALUES (?, 'sell', ?, ?, ?, ?, ?, ?)`)
            .run(assetId, quote.venue, String(units), String(quote.grossAtomic), String(quote.grossAtomic / units), height, now())
          this.#move(balancePk, quote.payoutAtomic, 'sell', sellId)
          this.db
            .prepare('INSERT INTO bal_sells (id, balance_pk, asset_id, owner_pk, units, gross_atomic, proceeds_atomic, op_hex, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(sellId, balancePk, assetId, ownerPk, String(units), String(quote.grossAtomic), String(quote.payoutAtomic), hex(parsed.raw), height, now())
          const receipt = this.#receipt(balancePk, 'balance-sell', sellId, {
            sellId, assetId, units: String(units), creditedAtomic: String(quote.payoutAtomic), height: String(height),
            ...(changeUnits > 0n ? { changeRho, changeUnits: String(changeUnits) } : {}),
            ...referralReceiptFields(referral, terminal),
            ...(quote.lpDynamic ? { lpBps: String(quote.lpBps), lpFeeAtomic: String(quote.lpFeeAtomic), baseFeeBps: String(quote.baseFeeBps), variableFeeBps: String(quote.variableFeeBps) } : {}),
            ...(venue === 'terminal' ? { orderVenue: venue, terminalBps: String(quote.terminalBps), terminalFeeAtomic: String(quote.terminalFeeAtomic) } : {}),
          })
          this.book.terminalOrders?.commitExecution(parsed, auth.terminalExecution, { tradeId: sellId, quote, height, receipt })
          return { referral, terminal, receipt }
        })
        return {
          sellId,
          units,
          ...(changeUnits > 0n ? { changeRho, changeUnits } : {}),
          grossAtomic: quote.grossAtomic,
          creditedAtomic: quote.payoutAtomic,
          venue: quote.venue,
          orderVenue: venue,
          terminalFeeAtomic: quote.terminalFeeAtomic,
          balanceAtomic: this.#balance(balancePk),
          receipt: routed.receipt,
        }
      }),
    )
  }

  // ---------------------------------------------------------------- withdraw

  async submitWithdraw(opBytes, auth = {}) {
    const parsed = this.#verify(opBytes, OPCODE.BALANCE_WITHDRAW, 'withdrawal')
    const f = parsed.fields
    this.book.withdrawals.assertMinimum(f.minPayout)
    const pk = hex(f.balancePk)
    this.#teamGate(pk, 'withdraw', f.payoutTo)
    // Account protections first, outside any lock (cheap refusals before a
    // one-time code is spent), then again inside the commit transaction.
    const guard = await this.#guard(parsed, auth)
    this.book.safety.assertMoneyOut()
    const height = await this.#height()
    this.#checkExpiry(f.notAfterHeight, height, 'withdrawal')
    const payout = await this.h.vetAddress(f.payoutTo)
    if (!payout.ok) throw new this.E(400, `payout address rejected: ${payout.reason}`)
    const done = await withLock(`balance:${pk}`, async () => {
      await this.#refreshFinality(pk)
      if (this.#voided(pk)) throw new this.E(409, 'a deposit credited to this balance is no longer on chain as recorded; nothing can leave it until an operator reviews it')
      const exitFee = this.book.exitFeeQuote().atomic
      const withdrawal = this.book.withdrawals.quote(f.amountAtomic, { networkFeeAtomic: exitFee })
      const payoutAtomic = withdrawal.payoutAtomic
      if (payoutAtomic <= 0n) throw new this.E(409, `the withdrawal does not cover the network fee of ${exitFee} atomic and platform withdrawal fee of ${withdrawal.withdrawalFeeAtomic} atomic`)
      if (f.minPayout > 0n && payoutAtomic < f.minPayout) throw new this.E(409, `the withdrawal would pay ${payoutAtomic}, below the ${f.minPayout} floor set in the op`)
      const id = newId()
      transaction(this.db, () => {
        this.#useNonce(pk, OPCODE.BALANCE_WITHDRAW, hex(f.nonce))
        const available = this.#available(pk)
        if (f.amountAtomic > available) {
          const pending = this.#unfinal(pk)
          throw new this.E(
            409,
            pending > 0n
              ? `${available} atomic can leave this balance now; ${pending} atomic was credited from deposits that are not yet at ${this.book.exitFinality} confirmations`
              : `the balance holds ${available} atomic; this withdrawal takes ${f.amountAtomic}`,
          )
        }
        this.#move(pk, -f.amountAtomic, 'withdraw', id)
        this.book.withdrawals.record({ kind: 'balance', ref: id, ownerPk: pk, quote: withdrawal, height, opHex: hex(parsed.raw), address: f.payoutTo })
        this.db
          .prepare("INSERT INTO bal_withdrawals (id, balance_pk, amount_atomic, fee_atomic, payout_atomic, payout_to, status, op_hex, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)")
          .run(id, pk, String(f.amountAtomic), String(exitFee), String(payoutAtomic), f.payoutTo, hex(parsed.raw), now())
        this.book.protections?.commitPayout(guard, { kind: 'balance', ref: id, address: f.payoutTo, amountAtomic: payoutAtomic })
        this.book.outbox.enqueue({ kind: 'balance', ref: id, address: f.payoutTo, amountAtomic: payoutAtomic })
      })
      return { id, exitFee, payoutAtomic, withdrawal }
    })
    const result = await this.h.payIntent({ kind: 'balance', ref: done.id, address: f.payoutTo, amountAtomic: done.payoutAtomic })
    const row = this.db.prepare('SELECT status, reason, txid FROM bal_withdrawals WHERE id = ?').get(done.id)
    return {
      withdrawalId: done.id,
      status: row.status,
      reason: row.reason,
      amountAtomic: f.amountAtomic,
      exitFeeAtomic: done.exitFee,
      withdrawalFeeAtomic: done.withdrawal.withdrawalFeeAtomic,
      withdrawalReceipt: this.book.withdrawals.receipt('balance', done.id),
      payoutAtomic: done.payoutAtomic,
      payoutTo: f.payoutTo,
      txid: result.status === 'sent' ? result.txid : '',
      balanceAtomic: this.#balance(pk),
    }
  }

  /** Outbox outcomes for 'balance' (withdrawal) and 'balance-refund'. Mirrors an exit. */
  applyPayoutResult(kind, ref, r) {
    if (kind !== 'balance') return
    const reason = String(r?.reason ?? '')
    if (r?.status === 'sent') {
      this.db.prepare("UPDATE bal_withdrawals SET status = 'paid', txid = ?, reason = '' WHERE id = ? AND status != 'paid'").run(r.txid, ref)
    } else if (r?.status === 'refused') {
      this.db.prepare("UPDATE bal_withdrawals SET status = 'payout_failed', reason = ? WHERE id = ? AND status != 'paid'").run(`queued, retried automatically on every tick: ${reason}`, ref)
    } else if (r?.status === 'uncertain') {
      this.db.prepare("UPDATE bal_withdrawals SET status = 'payout_uncertain', reason = ? WHERE id = ? AND status != 'paid'").run(`outcome unknown, needs review, never resent automatically: ${reason}`, ref)
    }
  }

  // ---------------------------------------------------------------- transfer

  async submitTransfer(opBytes, auth = {}) {
    const parsed = this.#verify(opBytes, OPCODE.TRANSFER, 'transfer')
    const f = parsed.fields
    const fromPk = hex(f.fromPk)
    const toPk = hex(f.toPk)
    const payerPk = hex(f.payerPk)
    const hasPayer = payerPk !== ZERO_HEX
    // Both wallets agree: the receiving key cosigns the exact op, and so does
    // the balance paying a royalty. The outer signature covers both.
    if (!verifyCosig(parsed.raw, parsed.bodyLen, COSIGN_ROLE.TO, f.toPk, f.toSig)) throw new this.E(403, 'the receiving key did not cosign this transfer')
    if (hasPayer && !verifyCosig(parsed.raw, parsed.bodyLen, COSIGN_ROLE.PAYER, f.payerPk, f.payerSig)) throw new this.E(403, 'the paying balance did not cosign this transfer')
    this.#teamGate(fromPk, 'transfer')
    if (f.recoveryTo) {
      const check = await this.h.vetAddress(f.recoveryTo)
      if (!check.ok) throw new this.E(400, `recovery address rejected: ${check.reason}`)
    }
    const guard = await this.#guard(parsed, auth)
    let sameAccount = false
    if (f.toOther) {
      if (!this.transfersToOthers) throw new this.E(403, 'transfers to other users are switched off on this book')
      // Behind the second factor, always: an account without one cannot send
      // to another user at all.
      if (!guard?.verified) throw new this.E(403, 'second factor required: a transfer to another user needs a second factor on the account, and a proof for this op')
    } else {
      sameAccount = this.#perimeter(fromPk, toPk, 'a transfer between wallets').sameAccount
      if (hasPayer) this.#perimeter(fromPk, payerPk, 'a royalty from a protected account')
    }
    const height = await this.#height()
    this.#checkExpiry(f.notAfterHeight, height, 'transfer')
    const kind = KIND_NAME[f.kind]
    const digest = hex(opDigest(parsed.raw, parsed.bodyLen))
    if (this.db.prepare('SELECT 1 FROM bal_transfers WHERE op_digest = ?').get(digest)) throw new this.E(409, 'this transfer was already applied')
    const ctx = { parsed, f, fromPk, toPk, payerPk: hasPayer ? payerPk : '', guard, sameAccount, height, digest, kind, id: newId() }
    if (f.kind === TRANSFER_KIND.XMR) return this.#transferXmr(ctx)
    if (f.kind === TRANSFER_KIND.NOTE) return withLock(`asset:${hex(f.subject)}`, () => this.#transferNote(ctx))
    if (f.kind === TRANSFER_KIND.LP) return withLock(`asset:${hex(f.subject)}`, () => this.#transferLp(ctx))
    return this.#transferNft(ctx)
  }

  #record(ctx, { subject = '', ref = '', newRef = '', amount = 0n, royalty = 0n, leafRho = null, funding = '' }) {
    this.#useNonce(ctx.fromPk, OPCODE.TRANSFER, hex(ctx.f.nonce))
    this.book.protections?.assertSpend(ctx.guard)
    this.db
      .prepare(
        `INSERT INTO bal_transfers (id, kind, from_pk, to_pk, subject, ref, new_ref, amount, royalty_atomic, payer_pk, same_account, to_other, recovery_to, op_digest, op_hex, height, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.id, ctx.kind, ctx.fromPk, ctx.toPk, subject, ref, newRef, String(amount), String(royalty), ctx.payerPk, ctx.sameAccount ? 1 : 0, ctx.f.toOther ? 1 : 0, ctx.f.recoveryTo, ctx.digest, hex(ctx.parsed.raw), ctx.height, now())
    // Always recorded, '' when the op names no address: a character's default
    // recovery address is its mint order's refund address, which is the
    // SENDER's, and must never pay the old owner for the new owner's leaf.
    if (leafRho) {
      this.db
        .prepare(
          `INSERT INTO bal_moved (owner_pk, leaf_rho, recovery_to, transfer_id, funding) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(owner_pk, leaf_rho) DO UPDATE SET recovery_to = excluded.recovery_to, transfer_id = excluded.transfer_id, funding = excluded.funding`,
        )
        .run(ctx.toPk, leafRho, ctx.f.recoveryTo, ctx.id, funding)
    }
    // Receipts never name the other side: a key's receipts are readable by
    // anyone holding the key's public half, and naming the counterpart there
    // would link the two wallets in public.
    const fields = { transferId: ctx.id, transferKind: ctx.kind, subject, amount: String(amount), height: String(ctx.height), opDigest: ctx.digest }
    return {
      out: this.#receipt(ctx.fromPk, 'transfer-out', ctx.id, { ...fields, ref, royaltyAtomic: String(royalty) }),
      in: this.#receipt(ctx.toPk, 'transfer-in', ctx.id, { ...fields, ref: newRef }),
    }
  }

  async #transferXmr(ctx) {
    const [a, b] = [ctx.fromPk, ctx.toPk].sort()
    return withLock(`balance:${a}`, () =>
      withLock(`balance:${b}`, async () => {
        await this.#refreshFinality(ctx.fromPk)
        if (this.#voided(ctx.fromPk)) throw new this.E(409, 'a deposit credited to this balance is no longer on chain as recorded; nothing can leave it until an operator reviews it')
        const amount = ctx.f.amount
        const receipts = transaction(this.db, () => {
          const available = this.#available(ctx.fromPk)
          if (amount > available) throw new this.E(409, `${available} atomic can leave this balance now (anything credited from a deposit below ${this.book.exitFinality} confirmations waits); this transfer moves ${amount}`)
          this.#move(ctx.fromPk, -amount, 'transfer-out', ctx.id)
          this.#move(ctx.toPk, amount, 'transfer-in', ctx.id)
          return this.#record(ctx, { amount })
        })
        return { transferId: ctx.id, kind: ctx.kind, amountAtomic: amount, fromBalanceAtomic: this.#balance(ctx.fromPk), toBalanceAtomic: this.#balance(ctx.toPk), receipts }
      }),
    )
  }

  #transferNote(ctx) {
    const f = ctx.f
    const assetId = hex(f.subject)
    const rho = hex(f.ref)
    const newRho = hex(f.newRef)
    const market = this.book.market(assetId)
    if (!market) throw new this.E(404, 'no such market')
    if (market.frozen) throw new this.E(409, `this market is frozen: ${market.frozenReason}`)
    if (market.outcome === 'failed') throw new this.E(409, 'this launch failed and every buyer was refunded, so there is nothing to move')
    const note = this.db.prepare('SELECT * FROM notes WHERE owner_pk = ? AND rho = ? AND asset_id = ?').get(ctx.fromPk, rho, assetId)
    if (!note) throw new this.E(404, 'no note of yours matches that identifier')
    if (note.spent === 1) throw new this.E(409, 'that note is already spent')
    if (big(note.units) !== f.amount) throw new this.E(400, `the op moves ${f.amount} units; the note holds ${note.units} (a note moves whole)`)
    if (this.db.prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?').get(ctx.toPk, newRho)) throw new this.E(409, 'the new note identifier is already used; generate a new one')
    const markerHex = hex(spendMarkerFor(unhex(rho), unhex(ctx.fromPk)))
    if (this.db.prepare('SELECT 1 FROM spend_markers WHERE marker = ?').get(markerHex)) throw new this.E(409, 'that note is already spent')
    const receipts = transaction(this.db, () => {
      const spent = this.db.prepare('UPDATE notes SET spent = 1 WHERE id = ? AND spent = 0').run(note.id)
      if (spent.changes !== 1) throw new this.E(409, 'that note is already spent')
      this.db.prepare('INSERT INTO spend_markers (marker, asset_id, created_at) VALUES (?, ?, ?)').run(markerHex, assetId, now())
      // The funding (order or balance buy) travels with the units, so the
      // finality rule follows them: moving a note never makes it sellable sooner.
      this.db
        .prepare('INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
        .run(newId(), assetId, ctx.toPk, newRho, note.units, note.order_id, now())
      this.h.syncDividendShare(assetId, ctx.fromPk)
      this.h.syncDividendShare(assetId, ctx.toPk)
      return this.#record(ctx, { subject: assetId, ref: rho, newRef: newRho, amount: f.amount, leafRho: newRho })
    })
    return { transferId: ctx.id, kind: ctx.kind, assetId, units: f.amount, ownerPk: ctx.toPk, rho: newRho, receipts }
  }

  #transferLp(ctx) {
    const f = ctx.f
    const assetId = hex(f.subject)
    const lpRho = hex(f.ref)
    const newLpRho = hex(f.newRef)
    const pos = this.db.prepare('SELECT * FROM lp_positions WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ?').get(assetId, ctx.fromPk, lpRho)
    if (!pos || big(pos.shares) === 0n) throw new this.E(404, 'no liquidity position of yours matches that identifier')
    if (f.amount > big(pos.shares)) throw new this.E(409, `the position holds ${pos.shares} shares; this transfer moves ${f.amount}`)
    if (this.db.prepare('SELECT 1 FROM lp_positions WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ?').get(assetId, ctx.toPk, newLpRho)) {
      throw new this.E(409, 'the new position identifier is already used; generate a new one')
    }
    const receipts = transaction(this.db, () => {
      const left = big(pos.shares) - f.amount
      const moved = this.db
        .prepare('UPDATE lp_positions SET shares = ?, updated_at = ? WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ? AND shares = ?')
        .run(String(left), now(), assetId, ctx.fromPk, lpRho, pos.shares)
      if (moved.changes !== 1) throw new this.E(409, 'the position changed while this transfer settled')
      this.db
        .prepare('INSERT INTO lp_positions (asset_id, owner_pk, lp_rho, shares, order_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(assetId, ctx.toPk, newLpRho, String(f.amount), pos.order_id, now(), now())
      // Launchpad LP fees (server/poollp.js): what the moved shares earned so
      // far stays attributed to the sender; the new position earns from now.
      if (hasPoolLpSchema(this.db)) {
        settleMarkFor(this.db, { assetId, ownerPk: ctx.fromPk, lpRho, shares: f.amount })
        if (this.db.prepare('SELECT 1 FROM lp_position_marks WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ?').get(assetId, ctx.fromPk, lpRho)) {
          markPosition(this.db, { assetId, ownerPk: ctx.toPk, lpRho: newLpRho })
        }
      }
      return this.#record(ctx, { subject: assetId, ref: lpRho, newRef: newLpRho, amount: f.amount, leafRho: `lp:${newLpRho}` })
    })
    return { transferId: ctx.id, kind: ctx.kind, assetId, shares: f.amount, ownerPk: ctx.toPk, lpRho: newLpRho, receipts }
  }

  /** The royalty a character transfer pays at full rate, for the UI (the waiver is decided at submit). */
  nftTransferQuote(characterId) {
    const chars = this.book.characters
    if (!chars?.schema) throw new this.E(404, 'backed characters are not enabled on this book')
    const ch = chars.character(characterId)
    if (!ch) throw new this.E(404, 'no such character')
    const c = chars.collection(ch.collectionId)
    const price = chars.lastPriceFor(ch.characterId)
    return {
      characterId: ch.characterId,
      lastPriceAtomic: price,
      royaltyBps: c.royaltyBps,
      royaltyAtomic: (price * c.royaltyBps) / 10_000n,
      waivedWhen: 'both keys are under the same account with protections on',
      limits: { ...NFT_TRANSFER_LIMITS },
    }
  }

  async #transferNft(ctx) {
    const chars = this.book.characters
    if (!chars?.schema) throw new this.E(404, 'backed characters are not enabled on this book')
    const characterId = hex(ctx.f.subject)
    const ch = chars.character(characterId)
    if (!ch) throw new this.E(404, 'no such character')
    // A transfer is not a sale, but nothing proves two keys share an owner
    // without revealing the master. So the royalty on the last sale price is
    // paid unless both keys are under the same protected account, and every
    // character transfer is rate-limited (docs/balances.md section 5).
    const recent = this.db.prepare("SELECT 1 FROM bal_transfers WHERE kind = 'nft' AND subject = ? AND height > ?").get(characterId, ctx.height - NFT_TRANSFER_LIMITS.windowBlocks)
    if (recent) throw new this.E(429, `this character moved in the last ${NFT_TRANSFER_LIMITS.windowBlocks} blocks; it can move again later`)
    const byKey = this.db.prepare("SELECT COUNT(*) AS n FROM bal_transfers WHERE kind = 'nft' AND from_pk = ? AND height > ?").get(ctx.fromPk, ctx.height - NFT_TRANSFER_LIMITS.windowBlocks).n
    if (byKey >= NFT_TRANSFER_LIMITS.perKey) throw new this.E(429, `this key moved ${byKey} characters in the last ${NFT_TRANSFER_LIMITS.windowBlocks} blocks, the most allowed`)
    const quote = this.nftTransferQuote(characterId)
    const royalty = ctx.sameAccount && !ctx.f.toOther ? 0n : quote.royaltyAtomic
    if (royalty > 0n && !ctx.payerPk) {
      throw new this.E(409, `this transfer pays a royalty of ${royalty} atomic (${quote.royaltyBps} bps of the last price ${quote.lastPriceAtomic}); name a paying balance and have it cosign`)
    }
    const run = async () => {
      if (royalty > 0n) {
        await this.#refreshFinality(ctx.payerPk)
        if (this.#voided(ctx.payerPk)) throw new this.E(409, 'a deposit credited to the paying balance is no longer on chain as recorded')
      }
      const receipts = transaction(this.db, () => {
        if (royalty > 0n) {
          const available = this.#available(ctx.payerPk)
          if (royalty > available) throw new this.E(409, `the paying balance can spend ${available} atomic now; the royalty is ${royalty}`)
          this.#move(ctx.payerPk, -royalty, 'royalty', ctx.id)
        }
        chars.transferBetweenKeys({ characterId, fromPk: ctx.fromPk, toPk: ctx.toPk, royaltyAtomic: royalty })
        return this.#record(ctx, { subject: characterId, royalty, leafRho: `char:${characterId}`, funding: ch.orderId ?? '' })
      })
      return { transferId: ctx.id, kind: ctx.kind, characterId, ownerPk: ctx.toPk, royaltyAtomic: royalty, royaltyWaived: royalty === 0n && quote.royaltyAtomic > 0n, receipts }
    }
    return ctx.payerPk ? withLock(`balance:${ctx.payerPk}`, run) : run()
  }

  // ---------------------------------------------------------------- reads

  /**
   * One balance, by its public key. Like /api/notes?owner=, public to whoever
   * holds the key's public half. Never names another key: transfers show only
   * their own id.
   */
  async view(pk) {
    pk = String(pk ?? '').toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk)) throw new this.E(400, 'pk must be a 64-hex public key')
    try {
      await this.#refreshFinality(pk)
    } catch {
      // a wallet hiccup only makes the finality figures stale
    }
    const deposits = this.db.prepare('SELECT id, address_index, subaddress, refund_to, created_at FROM bal_deposits WHERE balance_pk = ? ORDER BY created_at').all(pk)
    // Live depth of every transfer at this balance's deposit addresses, for
    // the "waiting for confirmations (x/10)" and "ready in ~N min" displays.
    // Display only: every gate reads the wallet again itself.
    const live = new Map()
    try {
      for (const d of deposits.slice(-20)) live.set(d.id, await this.book.wallet.incomingFor(d.address_index))
    } catch {
      // a wallet hiccup only leaves the progress figures out
    }
    const depthOf = (depositId, txid) => {
      const t = (live.get(depositId) ?? []).find((x) => x.txid === txid)
      return t ? Number(t.confirmations ?? 0) : null
    }
    const pending = []
    for (const d of deposits) {
      for (const t of live.get(d.id) ?? []) {
        if (this.db.prepare('SELECT 1 FROM bal_credits WHERE deposit_id = ? AND txid = ?').get(d.id, t.txid)) continue
        pending.push({ depositId: d.id, txid: t.txid, amountAtomic: big(t.amount), confirmations: t.pending ? 0 : Number(t.confirmations ?? 0), inPool: Boolean(t.pending) })
      }
    }
    return {
      balancePk: pk,
      balanceAtomic: this.#balance(pk),
      withdrawableAtomic: this.#voided(pk) ? 0n : this.#available(pk),
      awaitingFinalityAtomic: this.#unfinal(pk),
      underReview: this.#voided(pk),
      confirmations: { credit: this.book.depositConfirmations, withdraw: this.book.exitFinality },
      deposits: deposits.map((d) => ({
        depositId: d.id,
        payTo: d.subaddress,
        createdAt: d.created_at,
        credits: this.db
          .prepare('SELECT txid, amount_atomic, credited_atomic, refunded_atomic, residue_atomic, final, voided, created_at FROM bal_credits WHERE deposit_id = ? ORDER BY created_at')
          .all(d.id)
          .map((c) => ({ txid: c.txid, amountAtomic: big(c.amount_atomic), creditedAtomic: big(c.credited_atomic), refundedAtomic: big(c.refunded_atomic), residueAtomic: big(c.residue_atomic), final: c.final === 1, voided: c.voided === 1, confirmations: depthOf(d.id, c.txid), at: c.created_at })),
      })),
      // Seen at a deposit address, not yet credited (below the fill depth).
      pending,
      withdrawals: this.db
        .prepare('SELECT id, amount_atomic, fee_atomic, payout_atomic, status, reason, txid, created_at FROM bal_withdrawals WHERE balance_pk = ? ORDER BY created_at DESC LIMIT 100')
        .all(pk)
        .map((w) => ({ withdrawalId: w.id, amountAtomic: big(w.amount_atomic), exitFeeAtomic: big(w.fee_atomic), withdrawalFeeAtomic: big(this.book.withdrawals.receipt('balance', w.id)?.withdrawalFeeAtomic), payoutAtomic: big(w.payout_atomic), status: w.status, reason: w.reason, txid: w.txid, at: w.created_at })),
      history: this.db
        .prepare('SELECT delta, kind, ref, created_at FROM bal_ledger WHERE balance_pk = ? ORDER BY id DESC LIMIT 200')
        .all(pk)
        .map((r) => ({ kind: r.kind, deltaAtomic: big(r.delta), ref: r.ref, at: r.created_at })),
    }
  }

  receiptsOf(pk) {
    return this.db.prepare('SELECT body FROM bal_receipts WHERE owner_pk = ? ORDER BY created_at DESC LIMIT 200').all(String(pk).toLowerCase()).map((r) => JSON.parse(r.body))
  }

  policy() {
    return {
      enabled: true,
      transfersToOthers: this.transfersToOthers,
      confirmations: { credit: this.book.depositConfirmations, withdraw: this.book.exitFinality },
      minBuyAtomic: MIN_BUY_ATOMIC,
      maxOrderAtomic: this.book.safety.maxOrderAtomic > 0n ? this.book.safety.maxOrderAtomic : null,
      exitFeeAtomic: this.book.exitFeeQuote().atomic,
      withdrawalBps: this.book.withdrawals.bps,
      maxOpBlocks: BALANCE_OP_MAX_BLOCKS,
      nftTransferLimits: { ...NFT_TRANSFER_LIMITS },
      opcodes: { deposit: OPCODE.BALANCE_DEPOSIT, buy: OPCODE.BALANCE_BUY, sell: OPCODE.BALANCE_SELL, withdraw: OPCODE.BALANCE_WITHDRAW, transfer: OPCODE.TRANSFER, launch: OPCODE.BALANCE_LAUNCH },
      networkByte: NETWORK_BYTE,
    }
  }

  // ---------------------------------------------------------------- recovery

  /**
   * The payout address a recovery manifest lists for a leaf this module owns,
   * or null when it is not one of ours: a balance leaf (the account's default
   * payout address, else the last withdrawal address, else the newest
   * deposit's refund address), or a note, position or character that arrived
   * by transfer with a recoveryTo. Returns { key, address } in the key form
   * index.js uses for that leaf.
   */
  manifestAddress(note) {
    const rho = String(note.rho)
    if (note.assetId === BALANCE_ASSET && rho === balanceRho(note.ownerPk)) {
      const pk = note.ownerPk
      let address = this.book.protections?.defaultPayoutAddress(pk) ?? ''
      if (!address) address = this.db.prepare("SELECT payout_to FROM bal_withdrawals WHERE balance_pk = ? AND status = 'paid' ORDER BY created_at DESC LIMIT 1").get(pk)?.payout_to ?? ''
      if (!address) address = this.db.prepare('SELECT refund_to FROM bal_deposits WHERE balance_pk = ? ORDER BY created_at DESC LIMIT 1').get(pk)?.refund_to ?? ''
      return { key: `${pk}:${rho}`, address }
    }
    const moved = this.db.prepare('SELECT recovery_to, funding FROM bal_moved WHERE owner_pk = ? AND leaf_rho = ?').get(note.ownerPk, rho)
    if (!moved) return null
    // A character that changed hands again by a sale since (new order) is
    // paid where that sale's order says, not where an older transfer did.
    if (rho.startsWith('char:') && this.book.characters?.character(rho.slice(5))?.orderId !== moved.funding) return null
    const key = rho.startsWith('lp:') ? `${note.ownerPk}:${rho.slice(3)}` : `${note.ownerPk}:${rho}`
    return { key, address: moved.recovery_to }
  }

  // ---------------------------------------------------------------- http

  /**
   * Every /api/balance* route. `io` carries the request readers from
   * server/index.js: readOpBytes(), auth ({ secondFactor }), accountLink.
   */
  async route(p, method, url, io) {
    if (p === '/api/balance/policy' && method === 'GET') return this.policy()
    if (p === '/api/balance' && method === 'GET') return this.view(url.searchParams.get('pk'))
    if (p === '/api/balance/receipts' && method === 'GET') return this.receiptsOf(url.searchParams.get('pk') ?? '')
    if (p === '/api/balance/transfer/quote' && method === 'GET') return this.nftTransferQuote(String(url.searchParams.get('character') ?? '').toLowerCase())
    if (method === 'POST') {
      if (p === '/api/balance/deposit') return this.submitDeposit(await io.readOpBytes())
      if (p === '/api/balance/buy') return this.submitBuy(await io.readOpBytes(), { ...io.auth, accountLink: io.accountLink })
      if (p === '/api/balance/sell') return this.submitSell(await io.readOpBytes(), io.auth)
      if (p === '/api/balance/withdraw') return this.submitWithdraw(await io.readOpBytes(), io.auth)
      if (p === '/api/balance/transfer') return this.submitTransfer(await io.readOpBytes(), io.auth)
      if (p === '/api/balance/launch') return this.submitLaunch(await io.readOpBytes(), { ...io.auth, accountLink: io.accountLink })
    }
    throw new this.E(404, 'no such balance route')
  }
}
