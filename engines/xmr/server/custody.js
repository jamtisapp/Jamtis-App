/**
 * Two-tier custody: a hot float that keeps exits instant, and a multisig
 * vault that keeps the operator honest.
 *
 * The problem this solves is the last structural trust gap: the whole reserve
 * sat in one wallet only the operator could spend. The guardian manifests
 * could prove who was owed what, but proof without money is a eulogy — if the
 * operator vanished, the guardians could compute everyone's share of nothing.
 *
 * Pure multisig on everything would close the gap and kill the product: every
 * exit payout would wait on a co-signer, and "instant exit" is the promise
 * the whole book is built around. So the reserve is split:
 *
 *   HOT    the operator's wallet, as today. Deposits land here, exits are
 *          paid from here, and it holds only a FLOAT — a bounded working
 *          balance sized against liabilities.
 *   VAULT  a 2-of-3 multisig (operator + two guardians). Everything above
 *          the float is swept here. Sweeping needs no cooperation — it is an
 *          ordinary send to the vault's address — so the safe direction is
 *          always available unilaterally. Spending FROM the vault needs a
 *          second signature: refills are co-signed, and if the operator
 *          vanishes the two guardians together can execute the recovery
 *          manifest without them.
 *
 * What the split buys, in one sentence: the amount an operator can steal,
 * lose, or have seized collapses from "the reserve" to "the float", while
 * exits stay exactly as fast as they were.
 *
 * The policy is arithmetic, deliberately. Target float is a fraction of live
 * liabilities plus a fixed cushion; sweep when comfortably above target so
 * sweeps are chunky rather than constant; flag a refill when below the low
 * water mark. No clock, no schedule — liabilities are re-read every tick, so
 * the float tracks the book's actual exposure, not a guess made at setup.
 *
 * Everything here is disclosed. The vault address, the split, the target and
 * the last sweep appear in health and solvency, because a custody story that
 * cannot be checked from outside is indistinguishable from the old one.
 */

import { CUSTODY, VAULT_ADDRESS, VAULT_RPC } from './config.js'
import { parseJsonBig } from './jsonbig.js'

export function migrateCustody(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS custody_sweeps (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      direction    TEXT NOT NULL,
      atomic       TEXT NOT NULL,
      txid         TEXT NOT NULL DEFAULT '',
      float_before TEXT NOT NULL,
      target       TEXT NOT NULL,
      at           INTEGER NOT NULL
    );
  `)
}

export class Custody {
  constructor(db, { policy = CUSTODY, vaultAddress = VAULT_ADDRESS, vaultRpc = VAULT_RPC } = {}) {
    this.db = db
    this.policy = policy
    this.vaultAddress = vaultAddress
    this.vaultRpc = vaultRpc
    /** Last balance read from the vault itself, or null if never read. */
    this.observed = null
    this.observeError = null
    migrateCustody(db)
  }

  /**
   * Read the vault's balance from the chain, through the operator's own key.
   *
   * This exists because the sweep ledger cannot see the vault's outflows:
   * refills and recovery payments are co-signed outside the book, so a
   * balance inferred from our own records drifts the moment a guardian acts.
   * The chain does not drift.
   *
   * One caveat, stated rather than hidden: a multisig wallet learns that an
   * output was spent only after exchanging multisig info with the signers who
   * spent it. A payment made by the two guardians without the operator can
   * therefore leave this key's view OVERSTATED until the next co-signing
   * sync. Health labels the figure 'as seen by the operator key' for that
   * reason, and coverage uses it only as an upper bound.
   */
  async observeVault() {
    if (!this.vaultRpc) return null
    const call = async (method, params = {}) => {
      const r = await fetch(this.vaultRpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
        signal: AbortSignal.timeout(10_000),
      })
      // parseJsonBig, not r.json(): a vault balance above 2^53 atomic would
      // otherwise round before BigInt() sees it.
      const b = parseJsonBig(await r.text())
      if (b.error) throw new Error(`${method}: ${b.error.message}`)
      return b.result
    }
    try {
      await call('refresh')
      const b = await call('get_balance', { account_index: 0 })
      this.observed = { atomic: BigInt(b.balance), at: Date.now() }
      this.observeError = null
    } catch (err) {
      // Keep the previous reading, but say it is stale. A vault we cannot
      // read is a blind spot, not an empty vault.
      this.observeError = String(err.message ?? err)
    }
    return this.observed
  }

  /**
   * Can the book pay everything it owes out of hot + vault?
   * The number that matters. Negative means holders are not fully covered.
   */
  coverage({ hotBalanceAtomic, liabilitiesAtomic }) {
    if (hotBalanceAtomic === null || hotBalanceAtomic === undefined) return null
    if (this.enabled && this.observed === null) return null // vault unread: unknown, not zero
    const vault = this.enabled ? this.observed.atomic : 0n
    const held = BigInt(hotBalanceAtomic) + vault
    return { heldAtomic: held, surplusAtomic: held - BigInt(liabilitiesAtomic), covered: held >= BigInt(liabilitiesAtomic) }
  }

  get enabled() {
    return typeof this.vaultAddress === 'string' && this.vaultAddress.length > 0
  }

  /**
   * The float the hot wallet SHOULD hold, given what the book currently owes.
   *
   * A fraction of liabilities, floored by a fixed cushion. The fraction keeps
   * exposure proportional — a book owing 1000 XMR needs more working money
   * than one owing 10 — and the cushion keeps a tiny book from computing a
   * float too small to pay a single exit plus its network fee.
   */
  floatTargetAtomic(liabilitiesAtomic) {
    const proportional = (liabilitiesAtomic * this.policy.floatBps) / 10_000n
    return proportional > this.policy.floatMinAtomic ? proportional : this.policy.floatMinAtomic
  }

  /**
   * What, if anything, should move — pure arithmetic, no side effects.
   *
   * Sweeps fire only above the high water mark (target x sweepAboveBps), so
   * the float breathes instead of being trimmed to the target every tick:
   * each sweep is an on-chain transaction with a fee, and a policy that pays
   * a fee to move dust would spend the buyers' protection on tidiness.
   */
  decide({ hotBalanceAtomic, liabilitiesAtomic, mustHoldAtomic = 0n }) {
    // The float never drops below what is already owed and awaiting payout.
    const proportional = this.floatTargetAtomic(liabilitiesAtomic)
    const target = proportional > mustHoldAtomic ? proportional : BigInt(mustHoldAtomic)
    const high = (target * this.policy.sweepAboveBps) / 10_000n
    const low = (target * this.policy.refillBelowBps) / 10_000n

    if (!this.enabled) {
      return { action: 'none', target, note: 'no vault configured; the whole reserve is hot' }
    }
    if (hotBalanceAtomic > high) {
      return { action: 'sweep', target, atomic: hotBalanceAtomic - target }
    }
    if (hotBalanceAtomic < low) {
      // The book cannot do this alone, on purpose: a refill spends the vault,
      // and the vault requires a guardian's co-signature. Flagged, not done.
      return {
        action: 'refill-needed',
        target,
        atomic: target - hotBalanceAtomic,
        note: 'the float is under its low water mark; a co-signed refill from the vault is needed',
      }
    }
    return { action: 'none', target }
  }

  recordSweep({ atomic, txid, floatBefore, target }) {
    this.db
      .prepare(
        `INSERT INTO custody_sweeps (direction, atomic, txid, float_before, target, at)
         VALUES ('to-vault', ?, ?, ?, ?, ?)`,
      )
      .run(String(atomic), txid, String(floatBefore), String(target), Date.now())
  }

  /**
   * The vault balance as the sum of everything swept in, minus co-signed
   * outflows recorded by the refill tool. An inference from our own records,
   * NOT a wallet read — the honest label for it is `vaultExpectedAtomic`, and
   * verifying it against the chain is exactly the guardians' job: they hold
   * the vault's view, and the recovery drill checks this number against it.
   */
  vaultExpectedAtomic() {
    // Summed in BigInt: a SQL SUM read as a JS number throws above 2^53 atomic.
    return this.db
      .prepare('SELECT direction, atomic FROM custody_sweeps')
      .all()
      .reduce((sum, r) => (r.direction === 'to-vault' ? sum + BigInt(r.atomic) : sum - BigInt(r.atomic)), 0n)
  }

  /**
   * When the vault's key holders last exchanged multisig info, as the
   * operator attested with a signed `vault-sync` operator action
   * (tools/ops-action.mjs). A multisig wallet cannot see its own spends until
   * that exchange, so an old date means the vault's view, and any balance
   * read through it, is stale. This is the operator's word, signed and listed
   * at /api/ops/actions, not something the book can observe.
   */
  lastMultisigSync() {
    if (!this.enabled) return null
    let row
    try {
      row = this.db
        .prepare("SELECT applied_at FROM ops_actions WHERE action = 'vault-sync' ORDER BY applied_at DESC, rowid DESC LIMIT 1")
        .get()
    } catch {
      return null // no ops_actions table yet: nothing has been attested
    }
    return row ? { at: row.applied_at, attestedBy: 'the operator key, as a signed vault-sync action' } : null
  }

  status({ hotBalanceAtomic = null, liabilitiesAtomic = 0n } = {}) {
    const lastSweep = this.db
      .prepare('SELECT * FROM custody_sweeps ORDER BY id DESC LIMIT 1')
      .get()
    return {
      enabled: this.enabled,
      vaultAddress: this.enabled ? this.vaultAddress : null,
      model: this.enabled
        ? '2-of-3 multisig vault holds the bulk; the operator holds only a working float'
        : 'NO VAULT: the entire reserve is spendable by the operator alone',
      floatTargetAtomic: String(this.floatTargetAtomic(liabilitiesAtomic)),
      hotBalanceAtomic: hotBalanceAtomic === null ? null : String(hotBalanceAtomic),
      /** Total the book itself has swept in. Blind to co-signed outflows. */
      sweptInAtomic: String(this.vaultExpectedAtomic()),
      vaultExpectedAtomic: String(this.vaultExpectedAtomic()),
      vaultObserved: this.observed
        ? {
            atomic: String(this.observed.atomic),
            at: this.observed.at,
            seenBy: 'the operator key; can overstate until the next multisig sync',
            stale: this.observeError !== null,
          }
        : null,
      vaultObserveError: this.observeError,
      coverage: (() => {
        const c = this.coverage({ hotBalanceAtomic, liabilitiesAtomic })
        return c
          ? { heldAtomic: String(c.heldAtomic), surplusAtomic: String(c.surplusAtomic), covered: c.covered }
          : null
      })(),
      lastSweep: lastSweep
        ? { atomic: lastSweep.atomic, txid: lastSweep.txid, at: lastSweep.at }
        : null,
      lastMultisigSync: this.lastMultisigSync(),
    }
  }
}
