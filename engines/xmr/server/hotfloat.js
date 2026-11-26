// Hot float output splitting. See docs/payouts.md.
//
// Monero locks every output a wallet receives, change from its own sends
// included, for 10 blocks (~20 minutes). A payout spends at least one
// unlocked output and returns its change locked, so a hot wallet holding a
// few large outputs can make only that many payouts per 10 blocks, and a burst
// of exits stalls behind "not enough unlocked money" while the balance is
// plainly there.
//
// The fix is to hold many outputs, not more money. On each tick, after
// payouts, this counts the unspent outputs at least one typical payout large;
// when that falls under the target it splits a large output into up to 15
// payout-sized outputs with a transfer to the book's own subaddress. The
// balance is unchanged except for the network fee.
//
// Rules:
//   - a self-transfer only: the destination is our own subaddress, so no
//     money owed ever leaves; only the fee does, and the job refuses to run
//     unless the book's surplus over everything it owes covers that fee
//   - never while money-out is paused (the tick skips it, and so does this)
//   - one outbox intent per split transaction (kind 'split'), so a crash is
//     settled from the wallet's history like any payout and never resent
//   - no new split while an earlier one is unresolved or not yet mined

import crypto from 'node:crypto'
import { MAX_TX_DESTINATIONS } from './config.js'
import { RETRYABLE_KINDS } from './outbox.js'

/** Most split transactions one tick sends. Each needs its own unlocked source. */
const MAX_SPLITS_PER_PASS = 4

/** Monero's lock on received outputs, in blocks (CRYPTONOTE_DEFAULT_TX_SPENDABLE_AGE). */
const UNLOCK_BLOCKS = 10

export class HotFloat {
  /**
   * @param db
   * @param wallet       needs outputs(), createSubaddress(), height()
   * @param outbox
   * @param target       outputs to keep (0 = off)
   * @param outputAtomic fixed split size, or null to derive from payouts
   * @param floorAtomic  never split smaller than this
   * @param pay          (intent) => result; the book's #payIntent, so the
   *                     outcome and its fee are applied like any send
   * @param feeAtomic    () => one payout's fee, from the fee meter
   * @param surplusAtomic async () => what the book holds above everything it
   *                     owes, or null when unknown
   * @param paused       () => why money may not go out, or null
   */
  constructor(db, { wallet, outbox, target, outputAtomic = null, floorAtomic, pay, feeAtomic, surplusAtomic, paused }) {
    this.db = db
    this.wallet = wallet
    this.outbox = outbox
    this.target = Number(target)
    this.outputAtomic = outputAtomic === null || outputAtomic === undefined ? null : BigInt(outputAtomic)
    this.floorAtomic = BigInt(floorAtomic)
    this.pay = pay
    this.feeAtomic = feeAtomic
    this.surplusAtomic = surplusAtomic
    this.paused = paused
    this.last = null
    db.exec(`
      CREATE TABLE IF NOT EXISTS hot_float_state (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
  }

  /** The book's own subaddress the split outputs land on, created once. */
  async subaddress() {
    const row = this.db.prepare("SELECT value FROM hot_float_state WHERE key = 'subaddress'").get()
    if (row) return JSON.parse(row.value)
    const s = await this.wallet.createSubaddress('xmrpad-hot-float')
    const value = { addressIndex: s.addressIndex, address: s.address }
    this.db
      .prepare("INSERT OR IGNORE INTO hot_float_state (key, value, updated_at) VALUES ('subaddress', ?, ?)")
      .run(JSON.stringify(value), Date.now())
    return JSON.parse(this.db.prepare("SELECT value FROM hot_float_state WHERE key = 'subaddress'").get().value)
  }

  /**
   * Split output size: the configured figure, else the 90th percentile of
   * the last 200 payouts, never below the floor. A payout spends one output
   * when one covers it, so sizing to p90 lets nine payouts in ten go out on a
   * single split output.
   */
  sizeAtomic() {
    if (this.outputAtomic !== null) return this.outputAtomic > this.floorAtomic ? this.outputAtomic : this.floorAtomic
    const amounts = this.db
      .prepare(
        `SELECT amount_atomic FROM payout_intents WHERE kind IN (${RETRYABLE_KINDS.map(() => '?').join(',')})
         ORDER BY created_at DESC LIMIT 200`,
      )
      .all(...RETRYABLE_KINDS)
      .map((r) => BigInt(r.amount_atomic))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const p90 = amounts.length ? amounts[Math.min(amounts.length - 1, Math.floor(amounts.length * 0.9))] : 0n
    return p90 > this.floorAtomic ? p90 : this.floorAtomic
  }

  /** The last pass's reading, for /api/health. */
  status() {
    return {
      enabled: this.target > 0,
      target: this.target,
      sizeAtomic: this.target > 0 ? this.sizeAtomic() : null,
      sizeSource: this.outputAtomic !== null ? 'configured' : 'p90 of recent payouts, floored',
      maxDestinationsPerTx: MAX_TX_DESTINATIONS,
      last: this.last,
    }
  }

  /** One pass. Returns what it did; never throws for an expected condition. */
  async maintain() {
    const out = await this.#maintain()
    this.last = { ...out, at: Date.now() }
    return out
  }

  async #maintain() {
    if (!(this.target > 0)) return { action: 'off' }
    const paused = this.paused()
    if (paused) return { action: 'paused', reason: paused }
    if (typeof this.wallet.outputs !== 'function') return { action: 'unsupported' }
    if (this.outbox.unresolved('split')) {
      return { action: 'split-unresolved', note: 'an earlier split needs to be settled before another is sent' }
    }
    const height = Number(await this.wallet.height())
    // Nothing to do last time and no new block since: outputs only unlock,
    // and splits only land, with a block, so skip the incoming_transfers read
    // (large on a busy wallet) on the many ticks inside one block. A payout
    // in between only lowers the count by one; the next block catches it.
    if (this.last?.action === 'none' && this.last.height === height) return { ...this.last, cached: true }
    let outputs = await this.wallet.outputs()
    if (!outputs) return { action: 'unsupported' }
    const hot = await this.subaddress()

    // An earlier split still in the pool: its outputs are not listed yet,
    // so counting now would split again for outputs already on their way.
    const lastSplit = this.db
      .prepare("SELECT txid, meta FROM payout_intents WHERE kind = 'split' AND status = 'sent' ORDER BY updated_at DESC, rowid DESC LIMIT 1")
      .get()
    if (lastSplit?.txid) {
      const sentHeight = Number(JSON.parse(lastSplit.meta || '{}').sentHeight ?? 0)
      const visible = outputs.some((o) => o.txid === lastSplit.txid)
      if (!visible && height < sentHeight + UNLOCK_BLOCKS) {
        return { action: 'split-pending', txid: lastSplit.txid, note: 'waiting for the last split to be mined' }
      }
    }

    const size = this.sizeAtomic()
    const count = (list) => list.filter((o) => o.amount >= size)
    const ready = count(outputs)
    const reading = {
      height,
      sizeAtomic: size,
      outputs: ready.length,
      unlocked: ready.filter((o) => o.unlocked).length,
      target: this.target,
    }
    // Locked outputs count: they are payout-sized and unlock within 10
    // blocks. Counting only unlocked ones would split again on every tick of
    // the lock that follows each split.
    if (ready.length >= this.target) return { action: 'none', ...reading }

    // Refill past the target, not to it, so the job does not send a one-
    // output split for every payout that brings the count one under.
    let want = this.target + Math.ceil(this.target / 2) - ready.length
    const fee = BigInt(this.feeAtomic() ?? 0n)
    // Several outputs cost more than one payout's fee; budget generously.
    const feeBudget = fee * 4n
    const surplus = await this.surplusAtomic()
    if (surplus === null || surplus === undefined) return { action: 'solvency-unknown', ...reading }
    const splits = []
    for (let pass = 0; pass < MAX_SPLITS_PER_PASS && want > 0; pass++) {
      if (BigInt(surplus) - feeBudget * BigInt(splits.length + 1) < 0n) {
        return { action: splits.length ? 'split' : 'no-surplus', ...reading, splits, note: 'the book has no surplus over what it owes to pay a split fee from' }
      }
      // The richest subaddress by unlocked balance, never the hot one: its
      // outputs are the payout-sized ones this job made.
      const bySub = new Map()
      for (const o of outputs) {
        if (!o.unlocked || o.addressIndex === hot.addressIndex) continue
        bySub.set(o.addressIndex, (bySub.get(o.addressIndex) ?? 0n) + o.amount)
      }
      const [from, available] = [...bySub].sort((a, b) => (a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : 0))[0] ?? [null, 0n]
      const fits = available > feeBudget ? (available - feeBudget) / size : 0n
      const k = Math.min(MAX_TX_DESTINATIONS, want, Number(fits > 1000n ? 1000n : fits))
      if (k < 2) {
        return { action: splits.length ? 'split' : 'no-source', ...reading, splits, note: 'no unlocked output large enough to split' }
      }
      const intent = {
        kind: 'split',
        ref: crypto.randomUUID(),
        address: hot.address,
        amountAtomic: size,
        meta: { split: { count: k, fromSubaddr: from }, sentHeight: height },
      }
      const result = await this.pay(intent)
      splits.push({ count: k, sizeAtomic: size, status: result.status, txid: result.txid ?? '', reason: result.reason ?? '' })
      if (result.status !== 'sent') {
        return { action: result.status === 'refused' ? 'split-refused' : 'split-uncertain', ...reading, splits }
      }
      want -= k
      outputs = (await this.wallet.outputs()) ?? []
    }
    return { action: 'split', ...reading, splits }
  }
}
