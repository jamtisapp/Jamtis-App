// Intentional on-chain payouts only. Call record inside the transaction that
// debits the gross entitlement and creates the NET outbox debt. Never call this
// from the sender: refunds, change and operator transfers remain untaxed.
import { createHash } from 'node:crypto'
import { NETWORK } from './config.js'
import { withdrawalBreakdown, planReferralFee } from './referral-v2.js'
import { signBalanceReceipt } from './balances.js'

export class Withdrawals {
  constructor(book) {
    this.book = book
    this.db = book.db
    this.db.exec(`CREATE TABLE IF NOT EXISTS withdrawal_charges (
      kind TEXT NOT NULL, ref TEXT NOT NULL, owner_pk TEXT NOT NULL,
      amount_atomic TEXT NOT NULL, network_atomic TEXT NOT NULL,
      rate_bps TEXT NOT NULL, fee_atomic TEXT NOT NULL, payout_atomic TEXT NOT NULL,
      revenue_id INTEGER NOT NULL UNIQUE, receipt TEXT NOT NULL,
      voided INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      PRIMARY KEY(kind, ref)
    )`)
  }

  get bps() { return BigInt(this.book.referralV2Terms?.withdrawalBps ?? 0) }

  quote(amountAtomic, { networkFeeAtomic = this.book.exitFeeQuote().atomic, legacyNetworkCharged = true } = {}) {
    // Claims historically paid the whole entitlement. Preserve that contract
    // while OFF and during notice; new terms disclose both charges explicitly.
    const network = this.bps > 0n || legacyNetworkCharged ? networkFeeAtomic : 0n
    return withdrawalBreakdown({ amountAtomic, networkFeeAtomic: network, withdrawalBps: this.bps })
  }

  assertPayable(q, minimum = 0n) {
    if (!q.payable) throw Object.assign(new Error('withdrawal does not cover the platform and network fees'), { status: 409 })
    if (q.payoutAtomic < BigInt(minimum)) throw Object.assign(new Error(`the withdrawal would pay ${q.payoutAtomic}, below the ${minimum} floor set in the op`), { status: 409 })
    return q
  }

  assertMinimum(minimum) {
    if (this.bps > 0n && BigInt(minimum) <= 0n) throw Object.assign(new Error('a withdrawal or on-chain claim must sign a positive minimum net payout; request a withdrawal quote first'), { status: 400 })
  }

  record({ kind, ref, ownerPk, quote, height, opHex = '', address = '' }) {
    if (quote.withdrawalBps === 0n || quote.withdrawalFeeAtomic === 0n) return null
    if (!['balance', 'exit', 'dividend', 'creator', 'referral', 'character'].includes(kind)) throw new Error('not an intentional user payout')
    this.assertPayable(quote)
    // Recompute against ACTIVE signed terms; a caller cannot supply cheap fees.
    const actual = this.quote(quote.amountAtomic, { networkFeeAtomic: quote.networkFeeAtomic })
    for (const key of ['withdrawalBps', 'withdrawalFeeAtomic', 'payoutAtomic']) {
      if (actual[key] !== quote[key]) throw new Error('withdrawal quote differs from active signed terms')
    }
    const source = `withdrawal:${kind}:${ref}`
    const plan = planReferralFee({ feeAtomic: quote.withdrawalFeeAtomic, traderPk: ownerPk,
      referrerOf: pk => this.book.referrals.referrerOf(pk), terms: this.book.referralV2Terms })
    // Global asset namespace: never voided with a failed market, and claimable
    // without pretending a balance or character collection is a token market.
    const revenue = this.book.revenue.record({ source: 'withdrawal', assetId: '', trade: source,
      traderPk: ownerPk, height, feeAtomic: quote.withdrawalFeeAtomic, referralAtomic: plan.referralAtomic })
    for (const a of plan.allocations) this.book.referrals.credit({ ...a, referredPk: ownerPk,
      assetId: '', kind: 'trade', source, height, volumeAtomic: 0n,
      feeAtomic: quote.withdrawalFeeAtomic, revenueId: revenue.id })
    const receipt = signBalanceReceipt({ kind: 'withdrawal-fee', network: NETWORK, payoutKind: kind, ref, ownerPk,
      payoutTo: address, rulesVersion: String(this.book.rulesVersion), height: String(height),
      opHash: createHash('sha256').update(Buffer.from(opHex, 'hex')).digest('hex'),
      ...Object.fromEntries(Object.entries(quote).filter(([,v]) => typeof v === 'bigint').map(([k,v]) => [k,String(v)])),
      referralTier1Atomic: String(plan.allocations[0]?.amountAtomic ?? 0n),
      referralTier2Atomic: String(plan.allocations[1]?.amountAtomic ?? 0n),
      referralTier3Atomic: String(plan.allocations[2]?.amountAtomic ?? 0n),
    }, this.book.receipts.key)
    this.db.prepare(`INSERT INTO withdrawal_charges
      (kind,ref,owner_pk,amount_atomic,network_atomic,rate_bps,fee_atomic,payout_atomic,revenue_id,receipt,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(kind, String(ref), ownerPk, String(quote.amountAtomic),
      String(quote.networkFeeAtomic), String(quote.withdrawalBps), String(quote.withdrawalFeeAtomic),
      String(quote.payoutAtomic), revenue.id, JSON.stringify(receipt), Date.now())
    return receipt
  }

  receipt(kind, ref) {
    const row = this.db.prepare('SELECT receipt, voided FROM withdrawal_charges WHERE kind = ? AND ref = ?').get(kind, String(ref))
    return row && !row.voided ? JSON.parse(row.receipt) : null
  }

  // Only after an outbox cancellation proves no payment left. The source
  // entitlement is restored in this SAME transaction by the claim handler.
  reverse(kind, ref) {
    const row = this.db.prepare('SELECT revenue_id FROM withdrawal_charges WHERE kind = ? AND ref = ? AND voided = 0').get(kind, String(ref))
    if (!row) return
    if (this.book.outbox.get(kind, ref)?.status !== 'cancelled') throw new Error('withdrawal fees may only reverse after a proven cancellation')
    this.db.prepare('UPDATE referral_inflows SET voided = 1 WHERE revenue_id = ?').run(row.revenue_id)
    this.db.prepare('UPDATE platform_revenue SET voided = 1 WHERE id = ?').run(row.revenue_id)
    this.db.prepare('UPDATE withdrawal_charges SET voided = 1 WHERE kind = ? AND ref = ?').run(kind, String(ref))
  }
}
