// The book: everything that changes state. HTTP is a thin shell over this, and
// the tests drive it directly.
//
// Honest framing, repeated here because it governs every decision below:
// these tokens do not exist on Monero. Monero moves the money; this file is the
// ledger. That makes the operator custodial, so the code's job is to make the
// ledger auditable (published reserve, published obligations, published spend
// markers) and to never quietly keep money that belongs to a user.

import crypto from 'node:crypto'
import {
  BUY_TX_BYTES,
  CREATE_FEE_TTL_MS,
  CURVE_DEFAULTS,
  DEFAULT_MODES,
  DEPOSIT_CONFIRMATIONS,
  ESCROW_DEFAULTS,
  ESCROW_MIN_GOAL_BUYS,
  EXIT_FINALITY_CONFIRMATIONS,
  REFUNDS_PER_MARKET_PER_HEIGHT,
  DEFAULT_CREATOR_BPS,
  DEFAULT_SPLITS,
  FEES,
  MIN_BUY_ATOMIC,
  MIN_BUY_FIXED_COST_BPS,
  MAX_TOTAL_BUY_BPS,
  MODES,
  NETWORK,
  NETWORK_BYTE,
  GRADUATION_RESERVE_ATOMIC,
  LEGACY_GRADUATION_RESERVE_ATOMIC,
  OWNER_KEYS,
  ORDER_TTL_BLOCKS,
  SEALED_DEFAULTS,
  SEALED_MIN_WINDOW_BLOCKS,
  SYMBOL_EXCLUSIVE,
  TERMINAL_FEE_MAX_BPS,
  TOKENS_PER_UNIT,
  BATCH_MAX,
  BATCH_PAYOUTS,
  HOT_OUTPUT_ATOMIC,
  HOT_OUTPUT_FLOOR_ATOMIC,
  HOT_OUTPUTS_TARGET,
  MAX_TX_DESTINATIONS,
  PAIR_POOLS,
  POOL_LP_BPS,
  POOL_LP_FEE_ON,
  REFERRALS_V2,
  pairPoolsEnabled,
  BACKED_CHARACTERS,
  backedCharactersEnabled,
  WALLET_MODE,
} from './config.js'
import { Protections, accountsEnabled } from './protections.js'
import { PairBook, ensurePairSchema, hasPairSchema } from './pairs.js'
import { CHAR_PAYOUT_KIND, CharacterBook, ensureCharacterSchema } from './characters.js'
import { AutoCompound, ensureAutocompoundSchema } from './autocompound.js'
import { BalanceBook, balancesEnabled, isBalanceFunding } from './balances.js'
import { now, toMarket, toNote, toOrder } from './db.js'
import {
  clearBatch,
  clearingFees,
  creatorBpsFor,
  curveReserveAt,
  deriveCurve,
  curveUnitsForBudget,
  marketFees,
  lpBpsFor,
  platformBpsFor,
  poolBuyFor,
  poolCreatorBpsFor,
  poolLpFeeNow,
  poolLpFeeTermsFor,
  marketCeilingBps,
  poolLpNextState,
  poolSellFor,
  poolTermsFor,
  quoteBuy,
  quoteSell,
  splitCreatorFee,
  splitsFor,
  spotPrice,
} from './curve.js'
import { CreatorFees } from './creator.js'
import { CreatorTransfers } from './creator-transfer.js'
import { ProjectLinks } from './project-links.js'
import { Referrals, referralBpsFor, referralCreateBpsFor, referralShare } from './referral.js'
import { planReferralFee, validateReferralTerms } from './referral-v2.js'
import { CLAIM_MAX_EXPIRY_BLOCKS } from './dividends.js'
import { LOCKED_OWNER, addTwoSided, addZap, initialShares, positionValue, removeShares } from './amm.js'
import { hex, lpSpendMarkerFor, markersEqual, opDigest, spendMarkerFor, verifyOp } from './ops.js'
import { assertPriceLimit } from './slippage.js'
import { CREATOR_TRANSFER_OPCODES, OPCODE, VENUE, decodeOp, unhex } from '../shared/ops-codec.js'
import { Revenue } from './revenue.js'
import { Withdrawals } from './withdrawals.js'
import { TerminalOrders } from './terminal-orders.js'
import { assertNoRemovedFeatureState } from './removed-features.js'
import { looksLikeMoneroAddress } from './wallet.js'
import { withLock } from './mutex.js'
import { blockingClaim, clashesFor, clashWarning, skeleton, usesReservedBrand } from './symbols.js'
import {
  feeSentence,
  identityHash,
  normaliseIdentity,
  validateFeeSchedule,
} from './identity.js'
import { Rewards } from './rewards.js'
import { Receipts } from './receipts.js'
import { Dividends } from './dividends.js'
import { FeeMeter, MIN_OBSERVED_SAMPLES } from './feemeter.js'
import { DaemonClient } from './daemon.js'
import { ReorgWatch } from './reorg.js'
import { OpsActions } from './opsactions.js'
import { Custody } from './custody.js'
import { LOCKED_REFUSAL, Outbox, PREFLIGHT_REFUSAL, transaction } from './outbox.js'
import { HotFloat } from './hotfloat.js'
import { Safety } from './safety.js'
import { Recovery } from './reconcile.js'
import { BOOT_CONFIG, Rules, ownerTermsMessage, rulesFrom, verifyOwnerTerms, verifyWaiver, waiverMessage } from './rules.js'
import { Allowlist } from './allowlist.js'
import {
  anyDynamicMarket,
  commitPoolLp,
  ensurePoolLpSchema,
  hasPoolLpSchema,
  lockPoolLpTerms,
  markPosition,
  poolLpState,
  poolLpTermsFromRules,
  positionFeesEarned,
  settleMarkFor,
} from './poollp.js'
import { depositProgress, nextSeen, summarizeSeen } from './deposit-progress.js'

const id = () => crypto.randomBytes(16).toString('hex')

/** Blocks past the fill depth before arrived money can count as surplus. */
const RECENT_INCOMING_MARGIN_BLOCKS = 5n

/**
 * Sum the first column of every row in JavaScript BigInt. `sql` selects the
 * stored TEXT amounts themselves, never SUM(CAST(... AS INTEGER)): node:sqlite
 * returns a JS number by default and throws ERR_OUT_OF_RANGE above 2^53 (about
 * 9007 XMR in atomic units), and SQLite's CAST silently saturates any value
 * above 2^63 to 9223372036854775807. Summing the text here is exact at any size.
 */
const bigSum = (db, sql, ...params) => {
  let total = 0n
  for (const row of db.prepare(sql).all(...params)) {
    const v = Object.values(row)[0]
    if (v !== null && v !== undefined && v !== '') total += BigInt(v)
  }
  return total
}

/** A launch's optional base LP fee tier (`fees.lpBaseFeeBps`), or null when it names none. */
const parseLpTier = (v) => {
  if (v === undefined || v === null || v === '') return null
  try {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'bigint') throw new Error('not a number')
    return BigInt(v)
  } catch {
    throw new HttpError(400, 'fees.lpBaseFeeBps must be a whole number of basis points')
  }
}

/** Identifier of the note a deposit's unused units come back as. */
export const lpChangeRho = (lpRhoHex) =>
  crypto.createHash('sha256').update('XPAD-LP-CHANGE-V1').update(Buffer.from(lpRhoHex, 'hex')).digest('hex')

export class Book {
  /**
   * `options.rules` takes a ready Rules instance, or `options.rulesOptions`
   * the arguments for one (config, now, notify); tests use both.
   */
  constructor(db, wallet, rewards = null, receipts = null, options = {}) {
    // A database holding a removed feature's tables (Gold Rush pots, prize
    // rights, fee allocations) is refused before anything reads or writes it.
    assertNoRemovedFeatureState(db, 'starting the book')
    this.db = db
    this.wallet = wallet
    // The rewards layer is optional and reacts to fills only. It can never
    // change a price, so a market behaves identically with or without them.
    this.rewards = rewards ?? new Rewards(db)
    // Receipts and the liability root are what a holder keeps when this server
    // is gone. Nothing in the trading path depends on them, so they can never
    // break a fill, but every fill issues one.
    this.receipts = receipts ?? new Receipts(db)
    // Holder dividends. Reacts to fills and to notes changing hands; it can
    // never alter a price, so a market behaves identically with or without it.
    this.dividends = new Dividends(db)
    // Creator fee balances: every non-'rewards' split of a creator's fee,
    // owed to the market's creator key from the moment it is collected.
    this.creatorFees = new CreatorFees(db)
    // Who holds the creator role, and the signed handovers that moved it.
    // Same clock as the inflow stamps, which is what splits a balance
    // between the old and new key at a handover.
    this.creatorTransfers = new CreatorTransfers(db, { now: () => this.creatorFees.now() })
    // A market's links after launch: signed by the creator role, append-only
    // public history (server/project-links.js). Same clock.
    this.projectLinks = new ProjectLinks(db, { now: () => this.creatorFees.now() })
    // XMR referral payouts: signed, permanent bindings and the referrer
    // balances carved out of the platform's cut (server/referral.js). The
    // points layer reads its referrers from the same signed bindings.
    this.referrals = new Referrals(db)
    this.rewards.referralSource = (pk) => this.referrals.referrerOf(pk)
    this.rewards.referralCount = (pk) => this.referrals.referredCount(pk)
    // Platform revenue by source (pad, terminal, create, withdrawal), one
    // row per platform fee charged (server/revenue.js): the hook the
    // multi-tier referrals read.
    this.revenue = new Revenue(db)
    this.withdrawals = new Withdrawals(this)
    // What a payout really costs, learned from payouts already made. The flat
    // exit fee was measured losing 0.0013 XMR on every sell at ordinary fee
    // levels, so the charge is now derived from observation rather than set
    // once and hoped over.
    // The constant is the fallback only. As the floor it overrode every
    // derived price on a chain cheaper than itself (see FEES.exitFloorAtomic).
    this.feeMeter = new FeeMeter(db, {
      floorAtomic: FEES.exitFloorAtomic,
      fallbackAtomic: FEES.exitAtomic,
      ceilingAtomic: FEES.exitAtomic * 40n,
    })
    // Before any payout exists to learn from, ask the network what one costs.
    // Without this a fresh book charges the fallback constant, which the drill
    // measured losing 0.179 XMR across 97 exits. Refreshed on the tick rather
    // than per exit, so a slow daemon cannot stall a payout.
    this.daemon = new DaemonClient()
    // Notices when the chain we filled orders on stops existing. Checked on
    // every tick; a divergence freezes affected markets before more money
    // moves. See server/reorg.js for why freezing, not reversing.
    this.reorgWatch = new ReorgWatch(db, this.daemon)
    // Signed operator actions: the escape hatch that was manual SQL until it
    // was needed once. Authenticated with the receipts key the world already
    // trusts, single-use, and audited at /api/ops/actions.
    this.opsActions = new OpsActions(db, this.receipts.key.publicKey)
    // Two-tier custody: hot float for instant exits, multisig vault for the
    // bulk. Without a configured vault it does nothing except say loudly in
    // health that the whole reserve is operator-spendable.
    this.custody = new Custody(db)
    // Every Monero payment goes through the outbox: one intent per business
    // reference, written in the same transaction as the debt, sent at most
    // once, and never resent when its outcome is unknown. See server/outbox.js.
    this.outbox = new Outbox(db, wallet)
    // Payouts queued in the same tick go out as one multi-destination
    // transaction (docs/payouts.md). Options override config for tests.
    this.batchPayouts = options.batchPayouts ?? BATCH_PAYOUTS
    this.batchMax = Math.max(1, Math.min(MAX_TX_DESTINATIONS, Number(options.batchMax ?? BATCH_MAX)))
    // Keeps the hot wallet split into many payout-sized outputs, so a burst
    // of payouts is not stalled by Monero's 10-block lock on change.
    this.hotFloat = new HotFloat(db, {
      wallet,
      outbox: this.outbox,
      target: options.hotFloat?.target ?? HOT_OUTPUTS_TARGET,
      outputAtomic: options.hotFloat?.outputAtomic ?? HOT_OUTPUT_ATOMIC,
      floorAtomic: options.hotFloat?.floorAtomic ?? HOT_OUTPUT_FLOOR_ATOMIC,
      pay: (intent) => this.#payIntent(intent),
      feeAtomic: () => this.feeMeter.quote().atomic,
      surplusAtomic: async () => {
        try {
          // Money that has only just arrived is not surplus, whether or not
          // the book has settled it yet: a pool seed can be spendable a tick
          // before its market goes live, and owes nothing in between. The
          // stagenet PoC rehearsal paid a split fee out of exactly that.
          const surplus = (await this.safety.liveSolvency(this)).surplusAtomic
          return surplus - (await this.#recentIncomingAtomic())
        } catch {
          return null
        }
      },
      paused: () => this.safety.moneyOutBlocked(),
    })
    // Book-wide rails: halt, deposit and liability caps, the solvency freeze
    // on new money, and the two-daemon quorum on money out. See server/safety.js.
    this.safety = new Safety(db)
    // The signed rules (server/rules.js). Enforcement reads the ACTIVE
    // version, never raw configuration: a change that raises what users pay
    // or risk is published as pending and the old values stay in force here
    // until its effectiveAt. Applied now and again whenever the active
    // version changes (checked on every tick).
    // Coin-coin pools (server/pairs.js): configured by XMRPAD_PAIR_POOLS, in
    // force only once the active signed rules carry pairs.mode = on. A test
    // book may pass pairPools; mainnet still needs the explicit acknowledgement.
    this.pairPools = Boolean(options.pairPools ?? PAIR_POOLS)
    if (this.pairPools) {
      pairPoolsEnabled({ flag: 'on', network: NETWORK, ack: process.env.XMRPAD_PAIR_POOLS_MAINNET ?? '' })
    }
    // A test book's own graduation reserve wins over the rules' (refused on
    // mainnet below). Set before the first #applyRules reads it.
    this.graduationOverride =
      options.graduationReserveAtomic === undefined || options.graduationReserveAtomic === null
        ? null
        : BigInt(options.graduationReserveAtomic)
    // Backed characters (server/characters.js): configured by
    // XMRPAD_BACKED_CHARACTERS, in force only once the active signed rules
    // carry characters.mode = on. Same shape as pairs, same mainnet gate.
    this.backedCharacters = Boolean(options.backedCharacters ?? BACKED_CHARACTERS)
    if (this.backedCharacters) {
      backedCharactersEnabled({ flag: 'on', network: NETWORK, ack: process.env.XMRPAD_BACKED_CHARACTERS_MAINNET ?? '' })
    }
    // The launchpad-pool dynamic LP fee (server/poollp.js): signed as rules
    // `poolLpFee` while on (config.js POOL_LP_FEE_ON), in force for a new
    // market only once the active rules carry it. A test book may pass it.
    this.poolLpFee = Boolean(options.poolLpFee ?? POOL_LP_FEE_ON)
    this.referralsV2 = Boolean(options.referralsV2 ?? REFERRALS_V2)
    const rulesOptions = { ...(options.rulesOptions ?? {}) }
    if ((options.pairPools || options.backedCharacters || options.poolLpFee !== undefined || options.referralsV2 !== undefined) && !rulesOptions.config) {
      rulesOptions.config = rulesFrom({
        ...BOOT_CONFIG,
        ...(options.pairPools ? { pairPools: true } : {}),
        ...(options.backedCharacters ? { backedCharacters: true } : {}),
        poolLpFee: this.poolLpFee,
        referralsV2: this.referralsV2,
      })
    }
    this.rules = options.rules ?? new Rules(db, { key: this.receipts.key, ...rulesOptions })
    this.rules.onChange((record) => this.#applyRules(record))
    this.rules.tick()
    this.#adoptLegacyExits()
    // Dividend money by the block it arrived at, so a claim can hold back
    // what came from deposits that are not yet final.
    db.exec(`
      CREATE TABLE IF NOT EXISTS dividend_inflows (
        asset_id      TEXT NOT NULL,
        height        INTEGER NOT NULL,
        amount_atomic TEXT NOT NULL,
        per_unit_before TEXT NOT NULL DEFAULT '0',
        created_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dividend_inflows_asset ON dividend_inflows(asset_id, height);
      -- Owner-terms and waiver signatures already used: one launch each.
      CREATE TABLE IF NOT EXISTS launch_authorizations (
        digest     TEXT PRIMARY KEY,
        kind       TEXT NOT NULL,
        creator_pk TEXT NOT NULL,
        asset_id   TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `)
    // Account protections (server/protections.js, docs/account-protections.md):
    // only on a book with XMRPAD_ACCOUNTS on. Off, this stays null and no
    // table, hook or hold exists. Tables before the ops log, like pairs.
    this.protections = null
    if (options.accounts ?? accountsEnabled()) {
      this.protections = new Protections(db, {
        network: NETWORK,
        allowSimulated: WALLET_MODE === 'sim',
        ...(options.protections ?? {}),
      })
      this.outbox.hold = (kind, ref) => this.protections.holdReason(kind, ref)
    }
    // Pair tables exist only on a book that has had pairs switched on, so a
    // book with the flag off is exactly what it was. Created before the ops
    // log is installed so it covers them.
    if (this.pairPools) ensurePairSchema(db)
    this.pairs = new PairBook(this, {
      HttpError,
      verifyOp: verifyOpOr400,
      moneroUri,
      routePlatformFee: (market, args) => this.#routePlatformFee(market, args),
      routeCreatorFee: (market, fee, height, source) => this.#routeCreatorFee(market, fee, height, source),
      syncDividendShare: (assetId, ownerPk) => this.#syncDividendShare(assetId, ownerPk),
      assertDepositFinal: (orderId) => this.#assertDepositFinal(orderId),
      refundOrder: (order, received, txid, reason, height) => this.#refundOrder(order, received, txid, reason, height),
      vetAddress: (address) => this.#vetAddress(address),
      payIntent: (intent) => this.#payIntent(intent),
      poolClosedReason: (market) => this.#poolClosedReason(market),
      assertMoneyIn: () => this.#assertMoneyIn(),
    })
    // Character tables likewise exist only on a book that has had backed
    // characters switched on, and before the ops log is installed.
    if (this.backedCharacters) ensureCharacterSchema(db)
    this.characters = new CharacterBook(this, {
      HttpError,
      verifyOp: verifyOpOr400,
      moneroUri,
      vetAddress: (address) => this.#vetAddress(address),
      payIntent: (intent) => this.#payIntent(intent),
      assertMoneyIn: () => this.#assertMoneyIn(),
    })
    // Auto-compound sliders (server/autocompound.js, docs/auto-compound.md):
    // only on a book with pair or character tables, before the ops log.
    // Launchpad-pool LP fee tables: on a book that signs the fee, or one whose
    // database already holds a market that locked it. Otherwise none exist.
    if (this.poolLpFee || this.rules.config?.poolLpFee || this.rules.active()?.rules?.poolLpFee || anyDynamicMarket(db)) ensurePoolLpSchema(db)
    this.autocompound = null
    if (this.pairs.schema || this.characters.schema || hasPoolLpSchema(db)) {
      ensureAutocompoundSchema(db)
      this.autocompound = new AutoCompound(
        this,
        {
          HttpError,
          verifyOp: verifyOpOr400,
          // Launchpad pool positions (kind 'pool'): the book's own paths.
          syncDividendShare: (assetId, ownerPk) => this.#syncDividendShare(assetId, ownerPk),
          poolClosedReason: (market) => this.#poolClosedReason(market),
        },
        options.autocompound ?? {},
      )
    }
    // In-app XMR balances and wallet-to-wallet transfers (server/balances.js,
    // docs/balances.md): only with XMRPAD_BALANCES on (and the mainnet
    // acknowledgement). Off, this stays null: no table, route or hook exists.
    this.balances = null
    if (options.balances ?? balancesEnabled()) {
      this.balances = new BalanceBook(this, {
        HttpError,
        verifyOp: verifyOpOr400,
        applyBuy: (args) => this.#applyBuy(args),
        routePlatformFee: (market, args) => this.#routePlatformFee(market, args),
        routeTerminalFee: (market, args) => this.#routeTerminalFee(market, args),
        routeCreatorFee: (market, fee, height, source) => this.#routeCreatorFee(market, fee, height, source),
        syncDividendShare: (assetId, ownerPk) => this.#syncDividendShare(assetId, ownerPk),
        assertDepositFinal: (orderId) => this.#assertDepositFinal(orderId),
        vetAddress: (address) => this.#vetAddress(address),
        payIntent: (intent) => this.#payIntent(intent),
        poolClosedReason: (market) => this.#poolClosedReason(market),
        activateMarket: (market, args) => this.#activateMarket(market, args),
        ...(options.balancesOptions ?? {}),
      })
    }
    this.terminalOrders = new TerminalOrders(this, {
      ...(options.terminalOrders === undefined ? {} : { enabled: options.terminalOrders }),
      ...(options.terminalOrdersOptions ?? {}),
    })
    // Last, once every table exists: the hash-chained ops log over all of
    // them, signed snapshots, and the reconciliation that freezes new money
    // on any mismatch. See server/reconcile.js.
    this.recovery = new Recovery(this)
    // Graduation reserve for new markets: the active signed rules'
    // (graduation.reserveAtomic, set in #applyRules), or a test book's own.
    // A mainnet book refuses any override, the same way config refuses the
    // XMRPAD_TEST_* overrides there.
    if (NETWORK === 'mainnet' && this.graduationOverride !== null && this.graduationOverride !== GRADUATION_RESERVE_ATOMIC) {
      throw new Error('the graduation reserve is fixed on mainnet and cannot be overridden')
    }
    // And the owner keys that may set their own platform fee.
    this.ownerKeys = new Set(options.ownerKeys ?? OWNER_KEYS)
    this.#lockLegacyFeeTerms()
    this.#lockLegacyReferralTerms()
  }

  /**
   * The referral twin of #lockLegacyFeeTerms: a market from before
   * markets.referral_bps gets the shares the ACTIVE rules carry now, once.
   * On a book upgraded with live markets the active rules predate the
   * referral fields (adding them waits out the notice), so those markets
   * lock 0 and pay no referral share, for ever: their terms never change
   * silently, not even to start paying someone.
   */
  #lockLegacyReferralTerms() {
    const legacy = this.db.prepare("SELECT asset_id FROM markets WHERE referral_bps = '' OR referral_create_bps = ''").all()
    if (legacy.length === 0) return
    const lock = this.db.prepare(
      `UPDATE markets SET referral_bps = CASE WHEN referral_bps = '' THEN ? ELSE referral_bps END,
         referral_create_bps = CASE WHEN referral_create_bps = '' THEN ? ELSE referral_create_bps END
       WHERE asset_id = ?`,
    )
    transaction(this.db, () => {
      for (const { asset_id: assetId } of legacy) {
        lock.run(String(this.referralPlatformShareBps ?? 0n), String(this.referralCreateShareBps ?? 0n), assetId)
      }
    })
  }

  /**
   * One-time migration: a market from before markets.platform_bps existed
   * gets the platform fee in force NOW (the active signed rules', already in
   * FEES.buyBps), which is exactly what it was being charged, so no quote
   * moves. Only rows with no stored fee are touched, so once written it is
   * never written again. Runs after the ops log is installed, so the write
   * is in the hash chain like any other.
   */
  #lockLegacyFeeTerms() {
    const legacy = this.db.prepare("SELECT asset_id FROM markets WHERE platform_bps = ''").all()
    if (legacy.length === 0) return
    const lock = this.db.prepare("UPDATE markets SET platform_bps = ? WHERE asset_id = ? AND platform_bps = ''")
    transaction(this.db, () => {
      for (const { asset_id: assetId } of legacy) lock.run(String(FEES.buyBps), assetId)
    })
  }

  /**
   * Exits from before the outbox existed that never finished paying. Each one
   * gets an intent in the state that matches what is known about it, so the
   * outbox settles it like any other and nothing is silently forgotten:
   *   payout_failed on a pre-flight refusal  -> refused  (safe to retry)
   *   payout_failed on anything else         -> uncertain (a human decides)
   *   paying, pending                        -> sending  (resolve() asks the wallet)
   */
  #adoptLegacyExits() {
    const rows = this.db
      .prepare(
        `SELECT * FROM exits WHERE status IN ('payout_failed', 'paying', 'pending')
           AND NOT EXISTS (SELECT 1 FROM payout_intents p WHERE p.kind = 'exit' AND p.ref = exits.id)`,
      )
      .all()
    if (rows.length === 0) return
    transaction(this.db, () => {
      for (const e of rows) {
        const status =
          e.status === 'payout_failed'
            ? PREFLIGHT_REFUSAL.test(e.reason)
              ? 'refused'
              : 'uncertain'
            : 'sending'
        this.outbox.enqueue({
          kind: 'exit',
          ref: e.id,
          address: e.payout_to,
          amountAtomic: BigInt(e.payout_atomic),
          status,
          reason: e.reason || `adopted from a legacy '${e.status}' exit`,
        })
        if (status === 'uncertain') {
          this.db.prepare("UPDATE exits SET status = 'payout_uncertain' WHERE id = ?").run(e.id)
        }
      }
    })
  }

  /**
   * Put a payout's outcome onto the business row it settles. One mapping for
   * the inline send, the retry loop and crash resolution alike, so the three
   * can never disagree about what "paid" means. Every update is guarded by the
   * row's current status, so applying the same outcome twice changes nothing.
   *
   * The fee meter learns from each real send exactly once: on a fresh send,
   * or when a send whose response was lost is confirmed from the wallet's
   * history (`recovered`; its fee was never recorded). A replay of an intent
   * already marked sent is neither.
   */
  #applyPayoutResult(kind, ref, result, intent = null) {
    const r = result ?? {}
    if (r.status === 'sent' && (r.fresh || r.recovered)) {
      this.feeMeter.record({ kind, feeAtomic: r.feeAtomic ?? 0n })
      this.protections?.onPayoutSent(kind, ref, r.txid)
    }
    const info = intent ?? this.outbox.intent(kind, ref)
    const amount = info ? info.amountAtomic : 0n
    const attempts = info?.attempts ?? 1
    const reason = String(r.reason ?? '')

    // Character payouts (server/characters.js). A refusal stays queued and
    // the tick retries it; the debt was recorded when the intent was.
    if (kind === CHAR_PAYOUT_KIND) {
      this.characters?.applyPayoutResult(ref, r)
      return
    }
    // In-app balance withdrawals and deposit refunds (server/balances.js).
    if (this.balances?.ownsPayoutKind(kind)) {
      this.balances.applyPayoutResult(kind, ref, r)
      return
    }

    if (kind === 'exit') {
      if (r.status === 'sent') {
        this.db
          .prepare(
            `UPDATE exits SET status = 'paid', txid = ?, reason = '', payout_attempts = ?
             WHERE id = ? AND status != 'paid'`,
          )
          .run(r.txid, attempts, ref)
      } else if (r.status === 'refused') {
        // Still owed and retried on every tick. Locked funds are the common
        // case under load (docs/payouts.md), so say so in words.
        const said = LOCKED_REFUSAL.test(reason)
          ? `queued: the hot wallet's funds are waiting out Monero's 10-block lock; retried automatically on every tick (${reason})`
          : `queued, retried automatically on every tick: ${reason}`
        this.db
          .prepare(
            `UPDATE exits SET status = 'payout_failed', reason = ?, payout_attempts = ?
             WHERE id = ? AND status != 'paid'`,
          )
          .run(said, attempts, ref)
      } else if (r.status === 'uncertain') {
        this.db
          .prepare(
            `UPDATE exits SET status = 'payout_uncertain', reason = ?, payout_attempts = ?
             WHERE id = ? AND status != 'paid'`,
          )
          .run(`outcome unknown, needs review, never resent automatically: ${reason}`, attempts, ref)
      }
      return
    }

    if (kind === 'refund' || kind === 'escrow-refund') {
      if (r.status === 'sent') {
        // BigInt addition here, not CAST(... AS INTEGER) in SQL, which
        // saturates silently above 2^63. Synchronous read-then-write: nothing
        // can interleave in between.
        const prior = this.db.prepare('SELECT refund_atomic FROM orders WHERE id = ?').get(ref)
        const total = BigInt(prior?.refund_atomic || '0') + BigInt(amount)
        this.db
          .prepare(
            `UPDATE orders SET status = 'refunded', refund_atomic = ?,
               txid = txid || '->' || ?
             WHERE id = ? AND status IN ('refunding', 'refund_uncertain')`,
          )
          .run(String(total), r.txid, ref)
      } else if (r.status === 'refused') {
        // Stays 'refunding'; the retry loop sends it again.
        this.db
          .prepare("UPDATE orders SET reason = ? WHERE id = ? AND status = 'refunding'")
          .run(`refund is queued and will be retried: ${reason}`, ref)
      } else if (r.status === 'uncertain') {
        this.db
          .prepare(
            `UPDATE orders SET status = 'refund_uncertain', reason = ?
             WHERE id = ? AND status = 'refunding'`,
          )
          .run(`refund outcome unknown, needs review, never resent automatically: ${reason}`, ref)
      }
      return
    }

    if (kind === 'change') {
      if (r.status === 'sent') {
        this.db.prepare("UPDATE orders SET reason = '' WHERE id = ? AND reason LIKE 'change of %'").run(ref)
      } else if (r.status === 'refused') {
        this.db
          .prepare('UPDATE orders SET reason = ? WHERE id = ?')
          .run(`change of ${amount} is queued and will be retried: ${reason}`, ref)
      } else if (r.status === 'uncertain') {
        this.db
          .prepare('UPDATE orders SET reason = ? WHERE id = ?')
          .run(`change of ${amount}: outcome unknown, needs review, never resent automatically`, ref)
      }
      return
    }

    if (kind === 'dividend') {
      if (r.status === 'sent') {
        this.db
          .prepare(
            "UPDATE dividend_payouts SET status = 'paid', txid = ?, reason = '' WHERE id = ? AND status = 'pending'",
          )
          .run(r.txid, ref)
      } else if (r.status === 'refused') {
        // Nothing was built, so nothing left: give the entitlement back and
        // withdraw the intent, so the holder can claim again.
        transaction(this.db, () => {
          if (this.outbox.cancel('dividend', ref, `refused by the wallet: ${reason}`)) {
            this.withdrawals.reverse('dividend', ref)
            this.dividends.unclaim(ref)
          }
        })
      } else if (r.status === 'uncertain') {
        // NOT unclaimed: if the money left, restoring the claim would let the
        // holder be paid twice. It stays pending for review.
        this.db
          .prepare("UPDATE dividend_payouts SET reason = ? WHERE id = ? AND status = 'pending'")
          .run(`outcome unknown, needs review: ${reason}`, ref)
      }
      return
    }

    if (kind === 'creator') {
      // The same three outcomes as a dividend claim, for the same reasons.
      if (r.status === 'sent') {
        this.creatorFees.markPaid(ref, r.txid)
      } else if (r.status === 'refused') {
        transaction(this.db, () => {
          if (this.outbox.cancel('creator', ref, `refused by the wallet: ${reason}`)) {
            this.withdrawals.reverse('creator', ref)
            this.creatorFees.reverse(ref, `refused by the wallet: ${reason}`)
          }
        })
      } else if (r.status === 'uncertain') {
        this.creatorFees.note(ref, `outcome unknown, needs review: ${reason}`)
      }
      return
    }

    if (kind === 'referral') {
      // The same three outcomes as a creator claim, for the same reasons.
      if (r.status === 'sent') {
        this.referrals.markPaid(ref, r.txid)
      } else if (r.status === 'refused') {
        transaction(this.db, () => {
          if (this.outbox.cancel('referral', ref, `refused by the wallet: ${reason}`)) {
            this.withdrawals.reverse('referral', ref)
            this.referrals.reverse(ref, `refused by the wallet: ${reason}`)
          }
        })
      } else if (r.status === 'uncertain') {
        this.referrals.note(ref, `outcome unknown, needs review: ${reason}`)
      }
      return
    }

    if (kind === 'sweep') {
      if (r.status === 'sent') {
        const meta = info?.meta ?? {}
        this.custody.recordSweep({
          atomic: amount,
          txid: r.txid,
          floatBefore: BigInt(meta.floatBefore ?? 0),
          target: BigInt(meta.target ?? 0),
        })
      } else if (r.status === 'refused') {
        this.outbox.cancel('sweep', ref, `refused by the wallet: ${reason}`)
      }
      // uncertain: left for review; settleCustody will not sweep again until
      // it is resolved.
      return
    }

    if (kind === 'split') {
      // A self-transfer: nothing is owed, so a refusal is simply withdrawn
      // and the next tick decides afresh. Its fee was recorded above under
      // kind 'split', which the exit price never reads (feemeter.js
      // PAYOUT_KINDS). Uncertain: left for review; no split runs until then.
      if (r.status === 'refused') this.outbox.cancel('split', ref, `refused by the wallet: ${reason}`)
    }
  }

  /** Pay an intent and apply the outcome to its business row. */
  async #payIntent(intent) {
    const result = await this.outbox.pay(intent)
    this.#applyPayoutResult(intent.kind, intent.ref, result)
    return result
  }

  /**
   * Settle what a crash or a lost wallet response left unknown, from the
   * wallet's own history. Runs at startup and at the top of every tick.
   */
  async resolvePayouts() {
    // A restored book first checks its unsent intents against the wallet too:
    // its log can end before a retry the lost book made (audit V-RS1).
    const changed = await this.outbox.resolve({ unsent: this.safety.freezes.has('restore') })
    for (const c of changed) this.#applyPayoutResult(c.kind, c.ref, c.result, c)
    return changed.map((c) => ({ kind: c.kind, ref: c.ref, status: c.result.status, txid: c.result.txid }))
  }

  /**
   * Everything the book owes, across all markets: the number the float is
   * sized against. Reserves back the notes, unpaid exits are debts already
   * incurred, dividend pots are held on behalf of holders.
   */
  liabilitiesAtomic() {
    // Summed as BigInt in JS (see bigSum): a SQL SUM threw above 2^53 atomic.
    const reserves = bigSum(this.db, 'SELECT reserve_atomic FROM markets')
    const unpaid = bigSum(this.db, "SELECT payout_atomic FROM exits WHERE status != 'paid'")
    let dividends = 0n
    for (const m of this.db.prepare('SELECT asset_id FROM markets').all()) {
      dividends += this.dividends.totalOwed(m.asset_id)
    }
    // Creator fee balances not yet claimed. Collected on the creator's behalf,
    // so they are owed, not revenue.
    const creators = this.creatorFees.totalOwedAtomic()
    // Referral balances not yet claimed: carved out of the platform's cut the
    // moment they are credited, so owed, not revenue (server/referral.js).
    const referrers = this.referrals.totalOwedAtomic()
    // Refunds, change and dividend, creator and referral claims that are owed
    // but not yet delivered. Exits are already counted above from their own
    // table; a claim has left its balance, so its undelivered payout is
    // counted here.
    const undelivered = this.outbox.owedAtomic(['refund', 'escrow-refund', 'change', 'dividend', 'creator', 'referral', CHAR_PAYOUT_KIND])
    // Backed characters: locked backing, creator and collector balances, sale
    // proceeds held for finality and residue (server/characters.js). 0 on a
    // book without them.
    const characters = this.characters?.liabilitiesAtomic() ?? 0n
    // In-app balances, plus their withdrawals and refunds owed but not yet
    // delivered (server/balances.js). 0 on a book without them.
    const balances = this.balances?.liabilitiesAtomic() ?? 0n
    return reserves + unpaid + dividends + creators + referrers + undelivered + characters + balances
  }

  /**
   * Send again every payout the wallet refused before building a transaction
   * (and any intent a crash left queued before its first attempt). This is
   * what replaced settlePayouts: the hostile drill once left 38 of 100 holders
   * with spent notes and no money because nothing retried a refusal.
   *
   * Only `queued` and `refused` intents are sent. An `uncertain` one is never
   * touched here: the money may already have left.
   */
  async retryPayouts() {
    const out = []
    const pending = this.outbox.retryable()
    if (!this.batchPayouts || this.batchMax < 2 || pending.length < 2 || typeof this.wallet.transferMany !== 'function') {
      for (const intent of pending) {
        const result = await this.#payIntent(intent)
        out.push({ kind: intent.kind, ref: intent.ref, status: result.status, txid: result.txid })
      }
      return out
    }
    // Batched: oldest first, at most batchMax destinations per transaction.
    // Every intent here was enqueued in the same database transaction that
    // debited its holder, which is what makes batching it safe.
    for (let i = 0; i < pending.length; i += this.batchMax) {
      const { results, stalled } = await this.#payChunk(pending.slice(i, i + this.batchMax))
      out.push(...results)
      // Out of spendable money for now: the rest stay queued for the next
      // tick rather than costing a refused wallet call each.
      if (stalled) break
    }
    return out
  }

  /**
   * Send `chunk` as one transaction. A refusal (nothing built) leaves every
   * intent retryable; for a refusal a smaller transaction might pass (locked
   * funds, too large) the chunk is halved and each half tried, down to single
   * sends, so one unpayable intent or a thin unlocked balance cannot hold the
   * rest back. Outcomes are applied to business rows only once final for
   * this pass, so a dividend refused inside a larger batch is not restored
   * to its holder while a smaller batch is about to pay it.
   *
   * `stalled`: the wallet lacks spendable money even for the smallest send
   * tried, so later chunks would only be refused too. The untried half of a
   * chunk is then left queued, untouched.
   */
  async #payChunk(chunk) {
    const short = (reason) => /not enough (unlocked )?money|\((-37|-17)\)/i.test(String(reason ?? ''))
    if (chunk.length === 1) {
      const result = await this.#payIntent(chunk[0])
      return {
        results: [{ kind: chunk[0].kind, ref: chunk[0].ref, status: result.status, txid: result.txid }],
        stalled: result.status === 'refused' && short(result.reason),
      }
    }
    const results = await this.outbox.payBatch(chunk)
    const refused = chunk.filter((i) => results.get(`${i.kind}:${i.ref}`)?.status === 'refused')
    if (refused.length > 0 && refused.length === chunk.length) {
      const half = Math.ceil(chunk.length / 2)
      const first = await this.#payChunk(chunk.slice(0, half))
      if (first.stalled) return first
      const second = await this.#payChunk(chunk.slice(half))
      return { results: [...first.results, ...second.results], stalled: second.stalled }
    }
    const out = []
    for (const i of chunk) {
      const r = results.get(`${i.kind}:${i.ref}`)
      if (!r || r.status === 'skipped') continue
      this.#applyPayoutResult(i.kind, i.ref, r)
      out.push({ kind: i.kind, ref: i.ref, status: r.status, txid: r.txid, batch: r.batch })
    }
    return { results: out, stalled: false }
  }

  /**
   * Money owed but not delivered, from the outbox. `retryable` settle on a
   * later tick; `needsReview` may have been sent and wait for a human.
   */
  unpaidPayouts() {
    return this.outbox.status()
  }

  /** Queue depth, time-to-paid, batching and the hot float, for /api/health. */
  /**
   * Incoming money still inside the settlement window: fewer confirmations
   * than a fill needs plus a margin of a few blocks, at any subaddress except
   * the hot float's own (split outputs are our money moving, not arriving).
   * Over-counting only makes the splitter wait; under-counting spends owed money.
   */
  async #recentIncomingAtomic() {
    const window = BigInt(this.depositConfirmations ?? DEPOSIT_CONFIRMATIONS) + RECENT_INCOMING_MARGIN_BLOCKS
    const hot = await this.hotFloat.subaddress().catch(() => null)
    const transfers = typeof this.wallet.incomingTransfers === 'function' ? await this.wallet.incomingTransfers() : []
    let total = 0n
    for (const t of transfers) {
      if (hot && t.addressIndex === hot.addressIndex) continue
      if (BigInt(t.confirmations ?? 0) < window) total += BigInt(t.amount)
    }
    return total
  }

  payoutMetrics() {
    return {
      ...this.outbox.metrics(),
      batching: { enabled: this.batchPayouts, maxDestinations: this.batchMax },
      hotFloat: this.hotFloat.status(),
    }
  }

  /**
   * One custody pass: sweep the float's excess to the vault, or flag that a
   * co-signed refill is needed. Runs on the tick, after settlement, so the
   * balance it reads already includes this pass's deposits and payouts.
   */
  async settleCustody() {
    if (!this.custody.enabled) return { action: 'none' }
    // Read the vault from the chain first, so health's coverage figure is
    // current even on ticks where nothing moves.
    await this.custody.observeVault()
    if (this.outbox.unresolved('sweep')) {
      // A sweep whose outcome is unknown. Sweeping again could move the same
      // money twice; waiting leaves it hot, which is the old status quo.
      return { action: 'sweep-unresolved', note: 'a previous sweep needs review before another is sent' }
    }
    const info = await this.wallet.info()
    const liabilities = this.liabilitiesAtomic()
    const decision = this.custody.decide({
      hotBalanceAtomic: info.unlockedAtomic,
      liabilitiesAtomic: liabilities,
      // Money already owed to holders whose payouts have not been delivered
      // must stay hot: sweeping it into the vault would turn a retryable debt
      // into one that needs a guardian's signature to settle.
      mustHoldAtomic: this.outbox.status().owedAtomic,
    })

    if (decision.action === 'sweep') {
      // The unilateral direction: an ordinary send to the vault's address,
      // through the outbox like every other send, with a fresh reference per
      // attempt. A book that took many small deposits holds many small
      // outputs, and one transaction can only spend so many: the first sweep
      // against a real chain failed with "Transaction would be too large" on
      // every tick. So on a refusal, halve and retry; later ticks move the rest.
      let amount = decision.atomic
      for (let attempt = 0; attempt < 16; attempt++) {
        const intent = {
          kind: 'sweep',
          ref: id(),
          address: this.custody.vaultAddress,
          amountAtomic: amount,
          meta: { floatBefore: String(info.unlockedAtomic), target: String(decision.target) },
        }
        const result = await this.#payIntent(intent)
        if (result.status === 'sent') {
          return {
            action: 'swept',
            atomic: amount,
            txid: result.txid,
            remainingAtomic: decision.atomic - amount,
          }
        }
        if (result.status === 'refused') {
          const tooLarge = /too large|transfer_split/i.test(result.reason)
          if (tooLarge && amount > decision.target / 10n) {
            amount /= 2n
            continue
          }
          console.error('[xmrpad] sweep to vault refused, will retry next tick:', result.reason)
          return { action: 'sweep-failed', error: result.reason, triedAtomic: amount }
        }
        console.error('[xmrpad] sweep to vault outcome unknown, needs review:', result.reason)
        return { action: 'sweep-uncertain', error: result.reason, triedAtomic: amount }
      }
      return { action: 'sweep-failed', error: 'no chunk small enough fit in one transaction' }
    }
    if (decision.action === 'refill-needed') {
      // Said on every tick it remains true. An operator who misses it in the
      // logs still sees it in health, and so does everyone else — a float
      // running dry is the holders' business, not a private embarrassment.
      console.error(
        `[xmrpad] float under low water: ${decision.atomic} atomic short of target; co-signed refill needed`,
      )
    }
    return decision
  }

  /**
   * Apply a signed operator action. The signature was verified and spent by
   * OpsActions.consume before this runs, so what remains is only the state
   * change — kept separate so consuming and applying cannot partially succeed
   * in a surprising order.
   */
  applyOpsAction({ action, assetId, reason }) {
    // Book-wide kill switch. Stops new orders, liquidity deposits and market
    // creation; exits, refunds and withdrawals keep working.
    if (action === 'halt' || action === 'resume') {
      const before = this.safety.halt()
      const after = this.safety.setHalt(action === 'halt', `by the operator: ${reason}`)
      return {
        halt: after,
        ...(action === 'resume' && after.halted
          ? { note: 'the operator halt is lifted, but XMRPAD_HALT=on in the environment still halts the book; restart without it' }
          : {}),
        previous: before,
      }
    }
    // The signed record itself is the effect: consume() stored it, and
    // custody reports the newest one as the last multisig sync.
    if (action === 'vault-sync') {
      if (!this.custody.enabled) {
        return { lastMultisigSync: null, note: 'no vault is configured, so no sync date is published' }
      }
      return { lastMultisigSync: this.custody.lastMultisigSync() }
    }
    // A collection id names a character collection (server/characters.js):
    // freeze, unfreeze, and the art moderation actions.
    if (this.characters?.schema) {
      const done = this.characters.applyOpsAction({ action, assetId, reason })
      if (done) return done
    }
    if (action === 'char-art-approve' || action === 'char-art-reject') throw new HttpError(404, 'no such collection')
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')

    if (action === 'freeze') {
      this.db
        .prepare('UPDATE markets SET frozen = 1, frozen_reason = ? WHERE asset_id = ?')
        .run(`by the operator: ${reason}`, assetId)
      return { assetId, frozen: true, reason }
    }
    if (action === 'unfreeze') {
      if (!market.frozen) {
        // Not an error worth failing on — the goal state already holds — but
        // said out loud, because an operator thawing a market that is not
        // frozen is usually an operator holding the wrong assetId.
        return { assetId, frozen: false, note: 'this market was not frozen' }
      }
      this.db
        .prepare("UPDATE markets SET frozen = 0, frozen_reason = '' WHERE asset_id = ?")
        .run(assetId)
      return { assetId, frozen: false, previousReason: market.frozenReason }
    }
    throw new HttpError(400, `unknown operator action: ${action}`)
  }

  /** Refuse new money in (orders, deposits, creation) when a book-wide rail
   *  says so: halt, chain doubt, known insolvency, or the liabilities cap. */
  #assertMoneyIn() {
    this.safety.assertMoneyIn({ liabilitiesAtomic: this.liabilitiesAtomic() })
  }

  /**
   * A destination the book may later pay: structure first, then the wallet's
   * own validate_address (nettype, integrated policy). Every op that names a
   * payout or refund address goes through here, at submission, so a bad one
   * is refused before any money arrives rather than stuck in the outbox.
   */
  async #vetAddress(address) {
    const shape = looksLikeMoneroAddress(address)
    if (!shape.ok) return shape
    if (typeof this.wallet.validateAddress !== 'function') return shape
    try {
      return await this.wallet.validateAddress(address)
    } catch (err) {
      throw new HttpError(503, 'the wallet could not check that address; try again shortly', String(err.message ?? err))
    }
  }

  /**
   * A reorg was detected: verify every market that filled at or above the
   * divergence, against the wallet's post-reorg view of the chain.
   *
   * Verification is per deposit: a filled order's subaddress must still show
   * at least what the order recorded, at full confirmation. Markets whose
   * deposits all held are left running — shallow reorgs that reshuffle blocks
   * without dropping transactions are normal and must not cry wolf. Markets
   * with any voided deposit stay frozen for a human, because the notes from
   * that fill are in a buyer's hands and no automatic response can be both
   * safe and fair from inside this process.
   */
  async #handleReorg(incident) {
    const balanceReview = this.balances?.beginReorgReview()
    // The wallet must see the NEW chain before any deposit is re-verified.
    // The on-chain attack test (tools/reorg-attack.mjs) caught this: the
    // reorg was detected, but the wallet had not refreshed yet, still showed
    // the vanished deposit, and the market was declared intact. If the wallet
    // cannot refresh, nothing is verified: every affected market stays frozen.
    let walletCurrent = true
    try {
      await this.wallet.refresh?.()
    } catch (err) {
      walletCurrent = false
      console.error('[xmrpad] wallet refresh after a reorg failed; affected markets stay frozen:', err.message)
    }
    // Checkpoints are taken once per tick, so the detected divergence can sit
    // above the real one. Look back by the finality depth as well.
    // Liquidity deposits and withdrawals move a pool without a trade, so they
    // count as touching the market as well.
    const since = incident.divergedAt - this.exitFinality
    const balanceHeld = await this.balances?.onReorg(balanceReview, walletCurrent)
    // Coin-coin swaps and pair deposits move units between coins without a
    // fill on the coin bought, so their heights count too.
    const pairSql = hasPairSchema(this.db)
      ? ` UNION SELECT asset_in FROM pair_events WHERE height >= ? UNION SELECT asset_out FROM pair_events WHERE height >= ?`
      : ''
    const affected = this.db
      .prepare(
        `SELECT asset_id FROM fills WHERE height >= ?
         UNION SELECT asset_id FROM lp_events WHERE height >= ?${pairSql}`,
      )
      .all(since, since, ...(pairSql ? [since, since] : []))
      .map((r) => r.asset_id)

    // Character collections (server/characters.js) are checked the same way:
    // freeze first, re-verify the deposits behind their fills, thaw if intact.
    const charFrozen = this.characters?.schema
      ? await this.characters.onReorg({ since, depth: incident.depth, walletCurrent })
      : []
    if (balanceHeld) charFrozen.push({ balance: true, collectionId: 'balances', voided: 'operator-review' })

    if (affected.length === 0) {
      const verdict = charFrozen.length ? 'deposits-voided' : 'no-fills-affected'
      this.reorgWatch.record(incident, verdict, charFrozen.map((f) => `${f.collectionId}:${f.voided}`).join(','))
      return { incident, verdict, frozen: charFrozen }
    }

    const frozen = [...charFrozen]
    for (const assetId of affected) {
      // Freeze FIRST, verify second: between detection and verification is
      // exactly the window an attacker who caused the reorg would use.
      this.db
        .prepare('UPDATE markets SET frozen = 1, frozen_reason = ? WHERE asset_id = ?')
        .run(
          `a chain reorganisation of depth ${incident.depth} touched this market's fills; deposits are being re-verified`,
          assetId,
        )

      const orders = this.db
        .prepare("SELECT * FROM orders WHERE asset_id = ? AND status = 'filled'")
        .all(assetId)
        .map(toOrder)

      let voided = 0
      for (const order of orders) {
        const transfers = await this.wallet.incomingFor(order.addressIndex)
        const confirmed = transfers
          .filter((t) => t.confirmations >= this.depositConfirmations)
          .reduce((sum, t) => sum + t.amount, 0n)
        if (confirmed < order.receivedAtomic) voided++
      }

      if (voided === 0 && walletCurrent) {
        this.db
          .prepare("UPDATE markets SET frozen = 0, frozen_reason = '' WHERE asset_id = ?")
          .run(assetId)
      } else if (!walletCurrent) {
        this.db
          .prepare('UPDATE markets SET frozen = 1, frozen_reason = ? WHERE asset_id = ?')
          .run(
            `a chain reorganisation of depth ${incident.depth} touched this market's fills and the wallet could not be refreshed to re-verify them; frozen pending operator review`,
            assetId,
          )
        frozen.push({ assetId, voided: 'unverified' })
      } else {
        this.db
          .prepare('UPDATE markets SET frozen = 1, frozen_reason = ? WHERE asset_id = ?')
          .run(
            `a chain reorganisation of depth ${incident.depth} voided ${voided} deposit(s) behind this market's fills; frozen pending operator review`,
            assetId,
          )
        frozen.push({ assetId, voided })
      }
    }

    const verdict = frozen.length === 0 ? 'verified-intact' : 'deposits-voided'
    this.reorgWatch.record(
      incident,
      verdict,
      frozen.map((f) => `${f.assetId}:${f.voided}`).join(','),
    )
    console.error(
      `[xmrpad] REORG depth ${incident.depth} at height ${incident.divergedAt}: ${verdict}` +
        (frozen.length ? ` — ${frozen.length} market(s) frozen` : ''),
    )
    return { incident, verdict, frozen }
  }

  /**
   * Refresh the live fee estimate. Safe to call often: the daemon client caches,
   * and a failure leaves the previous estimate in place.
   */
  async refreshFeeEstimate() {
    const estimate = await this.daemon.payoutFeeEstimateAtomic()
    if (estimate !== null) this.feeMeter.setEstimate(estimate)
    return estimate
  }

  /**
   * Keep the estimate fresh on its own timer, not only from the tick. The
   * watcher runs the on-ramp before the tick and skips a pass while one is
   * still running, so a failing or slow pass there left a live book with no
   * estimate at all. Starts with an immediate refresh.
   */
  startFeeRefresh(intervalMs = 30_000) {
    const run = () =>
      this.refreshFeeEstimate().catch((err) => {
        this.daemon.feeError = String(err?.message ?? err)
      })
    run()
    const timer = setInterval(run, intervalMs)
    timer.unref?.()
    return timer
  }

  /** The exit fee in force right now, and why. */
  exitFeeQuote() {
    return this.feeMeter.quote()
  }

  /** The exit fee for /api/health: the tier in force, why, and the daemon side. */
  exitFeeHealth() {
    const q = this.exitFeeQuote()
    const d = this.daemon.status()
    return {
      atomic: q.atomic,
      tier: q.tier,
      basis: q.basis,
      samples: q.samples,
      minObservedSamples: MIN_OBSERVED_SAMPLES,
      reason: q.reason,
      note: q.note,
      floorAtomic: this.feeMeter.floor,
      fallbackAtomic: this.feeMeter.fallback,
      daemon: {
        estimateAtomic: this.feeMeter.estimateAtomic,
        feePerByteAtomic: d.feePerByteAtomic,
        ageMs: d.ageMs,
        lastAttemptAt: d.lastFeeAttemptAt,
        error: d.feeError,
      },
    }
  }

  /**
   * The minimum buy in force right now, derived rather than constant.
   *
   * The drill measured what the constant cost people: fixed round-trip
   * charges of 0.0031 XMR against a 0.001 XMR minimum, so a buyer at the
   * minimum lost most of their money to fees and none of it to the curve.
   * They would have read that as theft, and on any fair accounting it was.
   *
   * The minimum is the smallest buy where fixed costs stay under
   * MIN_BUY_FIXED_COST_BPS of the total: minimum = fixed / fraction. Fixed
   * costs are the buyer's own network fee in (daemon fee-per-byte times a
   * measured deposit size) plus the exit fee in force. Both move with the
   * chain, so the minimum moves with them, sinking toward the floor on a
   * cheap chain and rising on an expensive one.
   *
   * Quoted at order creation and STORED on the order, because the derived
   * figure can move between quoting and settlement, and refunding a buyer
   * for honouring the number we gave them would be worse than either fault
   * this fixes.
   */
  minBuyQuote() {
    const exit = this.feeMeter.quote()
    const perByte = this.daemon.cached
    const buyFeeAtomic = perByte === null ? null : perByte * BigInt(BUY_TX_BYTES)

    if (buyFeeAtomic === null) {
      // No live estimate: fall back to the floor rather than guessing a fee
      // figure. The floor is at least honest about being a constant.
      return {
        atomic: MIN_BUY_ATOMIC,
        basis: 'floor',
        note: 'No live fee estimate, so the static floor is in force. Fixed costs may exceed the intended fraction of a buy this small.',
      }
    }

    const fixed = buyFeeAtomic + exit.atomic
    const derived = (fixed * 10_000n) / MIN_BUY_FIXED_COST_BPS
    const atomic = derived > MIN_BUY_ATOMIC ? derived : MIN_BUY_ATOMIC
    return {
      atomic,
      basis: derived > MIN_BUY_ATOMIC ? 'derived' : 'floor',
      fixedCostAtomic: fixed,
      buyFeeAtomic,
      exitFeeAtomic: exit.atomic,
      maxFixedCostBps: MIN_BUY_FIXED_COST_BPS,
      note: `The smallest buy where network fees in and the exit fee out stay under ${MIN_BUY_FIXED_COST_BPS} bps of the total.`,
    }
  }

  // ---------- reads ----------

  /**
   * The public board. Only markets whose creation fee was paid: an unpaid claim
   * costs nothing, and listing it put an unbounded number of free, brand-shaped
   * rows at the top of the front page (red team M5). A creator still reads
   * their own unpaid market by assetId, to pay it.
   */
  markets() {
    const rows = this.db
      .prepare("SELECT * FROM markets WHERE status NOT IN ('awaiting_fee', 'expired') ORDER BY created_at DESC")
      .all()
    return rows.map(toMarket).map((m) => this.decorate(this.withLpState(m)))
  }

  market(assetId, height = null) {
    const row = this.db.prepare('SELECT * FROM markets WHERE asset_id = ?').get(assetId)
    return row ? this.withLpState(toMarket(row), height) : null
  }

  /**
   * A market with the dynamic LP fee carries its fee state (read from the
   * book's own table) and the height its next pool trade is priced at: the
   * settlement height when a caller passes one, else the newest height the
   * book has seen, which is what a quote prices at. A market without the
   * fee is returned unchanged, field for field.
   */
  withLpState(market, height = null) {
    if (!market || !poolLpFeeTermsFor(market)) return market
    return {
      ...market,
      lpFeeState: poolLpState(this.db, market.assetId),
      lpFeeHeight: height !== null && height !== undefined ? BigInt(height) : this.lpHeightNow(),
    }
  }

  /** The newest chain height the book has seen (every tick and every settlement tell it). */
  lpHeightNow() {
    const sim = this.wallet?.blockHeight
    return BigInt(Math.max(Number(this.lpSeenHeight ?? 0), typeof sim === 'number' ? sim : 0))
  }

  seeHeight(height) {
    const h = Number(height)
    if (Number.isFinite(h) && h > Number(this.lpSeenHeight ?? 0)) this.lpSeenHeight = h
  }

  /**
   * Record a pool trade's dynamic LP fee, inside the caller's transaction
   * (server/poollp.js commitPoolLp). `totalShares` is the share count that
   * stood while the fee was paid. A no-op for every fill without the fee.
   */
  commitPoolLp(market, fill, { kind, ref = '', height, totalShares = null }) {
    if (!fill?.lpDynamic) return null
    const S = totalShares ?? (market.lpShares > 0n ? market.lpShares : 0n)
    return commitPoolLp(this.db, { assetId: market.assetId, fill, totalShares: S, kind, ref, height })
  }

  decorate(market) {
    const spot = spotPrice(market)
    const circulating = market.graduated
      ? market.supply - market.poolUnits
      : market.sold
    // Who else could be mistaken for this market. Disclosed on every read,
    // because a symbol is a display string and the assetId is the identity;
    // the four same-symbol markets on our own private chain are the proof
    // this cannot be left to the buyer to discover. See server/symbols.js.
    const clashes = clashesFor(this.db, market.symbol, { excludeAssetId: market.assetId })
    const fees = this.#feeDisclosure(market)
    return {
      ...market,
      // What a buyer actually pays on each venue, and the same in a sentence.
      fees,
      feeSentence: feeSentence(
        market.feeSchedule ?? { totalBuyBps: platformBpsFor(market), platformBps: platformBpsFor(market), splits: {} },
        fees,
      ),
      spotAtomic: spot,
      circulatingUnits: circulating,
      marketCapAtomic: spot * circulating,
      graduationProgressBps:
        market.graduateAt === 0n ? 0n : (market.sold * 10_000n) / market.graduateAt,
      symbolClashes: clashes,
      symbolWarning: clashWarning(market.symbol, clashes),
      // The links shown now (`identity.links` stays the launch commitment),
      // when they last changed and how often. History: /api/token/links.
      ...this.projectLinks.summary(market.assetId, market.identity),
      ...(market.status === 'awaiting_fee' ? { feePayment: this.feePayment(market) } : {}),
      // The launchpad-pool LP fee now (base + variable at the newest height)
      // and the most it can be, on a market that locked it.
      ...(poolLpFeeTermsFor(market) ? { lpFeeNow: poolLpFeeNow(market) } : {}),
    }
  }

  /** A market's link record: launch, current, every signed change. */
  linksView(assetId) {
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    return this.projectLinks.view(assetId, market.identity)
  }

  /**
   * Replace a market's links with a signed LINKS_UPDATE op from the key that
   * holds its creator role now. Moves no money, but is gated by account
   * protections like a spend (protections.js OP_CLASS): a stolen creator key
   * swapping the Telegram link is the attack this stops.
   */
  async submitLinksUpdate(opBytes, auth = {}) {
    const parsed = verifyOpOr400(opBytes)
    if (parsed.opcode !== OPCODE.LINKS_UPDATE) throw new HttpError(400, 'that is not a links update op')
    this.safety.allowlist.assertOp(parsed)
    const guard = await this.#guard(parsed, auth)
    const assetId = hex(parsed.fields.assetId)
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    const height = await this.wallet.height()
    try {
      return transaction(this.db, () => {
        this.protections?.assertSpend(guard)
        return this.projectLinks.apply({
          parsed,
          assetId,
          identity: market.identity,
          activeCreatorPk: this.activeCreatorPk(market),
          height,
          digest: hex(opDigest(parsed.raw, parsed.bodyLen)),
        })
      })
    } catch (err) {
      throw new HttpError(err.status ?? 400, String(err.message ?? err))
    }
  }

  /**
   * Put the active signed rules into force. Every value the rules publish is
   * read from here by the code that enforces it:
   *   platform fee      FEES.buyBps, the fee NEW markets are created with.
   *                     Existing markets never read it: each is priced
   *                     from the fee it locked at creation (platformBpsFor).
   *   create fee, waivers, fee ceiling, standard creator fee   createMarket
   *   exit fee tiers    the fee meter and the daemon's payout size
   *   confirmations     this.depositConfirmations / this.exitFinality
   *   caps              the safety rails
   *   custody           the custody policy and vault address
   *   allowlist         kept on with its last entries while 'off' is pending
   */
  #applyRules(record = this.rules.active()) {
    const r = record.rules
    // Gold Rush was removed: signed rules that still carry its sections came
    // from an older release and are never put into force with them ignored.
    if (r.gold !== undefined || r.goldHistory !== undefined) {
      throw new Error(`refusing rules version ${record.version}: it carries a Gold Rush section (gold/goldHistory), and Gold Rush was removed from this release`)
    }
    this.rulesVersion = record.version
    this.activeRules = r
    FEES.buyBps = BigInt(r.fees.platformBps)
    this.createFeeAtomic = BigInt(r.fees.createFeeAtomic)
    this.createFeeWaivers = new Set(r.fees.createFeeWaivers)
    this.maxTotalBps = BigInt(r.fees.maxTotalBps)
    this.creatorMaxBps = BigInt(r.fees.creatorMaxBps)
    this.defaultCreatorBps = BigInt(r.fees.defaultCreatorBps)
    // Referral shares new markets lock (server/referral.js). A rules version
    // from before referral payouts has no such fields: 0, nobody is paid.
    const share = (v) => {
      const n = BigInt(v ?? '0')
      return n < 0n ? 0n : n > 10_000n ? 10_000n : n
    }
    this.referralPlatformShareBps = share(r.fees.referralPlatformShareBps)
    this.referralCreateShareBps = share(r.fees.referralCreateShareBps)
    this.referralV2Terms = r.referralsV2?.mode === 'on' ? r.referralsV2 : null
    if (this.referralV2Terms) validateReferralTerms(this.referralV2Terms)
    if (this.referralV2Terms?.withdrawalBps !== undefined &&
      (BigInt(this.referralV2Terms.withdrawalBps) < 0n || BigInt(this.referralV2Terms.withdrawalBps) > 100n ||
      this.referralV2Terms.withdrawalMinimum !== 'network-fee' || this.referralV2Terms.withdrawalNetworkCharge !== 'separate')) {
      throw new Error('invalid signed withdrawal terms')
    }
    // The terminal fee, charged on top of the pad fee on ops signed with venue
    // 'terminal' (docs/fees.md). Not a market term: read at trade time from
    // the active rules. A rules version from before it has none: 0 until the
    // field has waited out its notice. Never above the hard bound.
    const terminal = BigInt(r.fees.terminalBps ?? '0')
    this.terminalBps = terminal < 0n ? 0n : terminal > TERMINAL_FEE_MAX_BPS ? TERMINAL_FEE_MAX_BPS : terminal
    // The LP cut new markets and pairs lock (markets.lp_bps, pair terms):
    // always the constant 0 (owner decision 2026-10-16), whatever an older
    // rules version says. A book that signed 25 under the 2026-10-15 build
    // publishes '0' through the ordinary rules diff on its next boot (a cut
    // lowered is protective, so in force at once); markets and pairs that
    // locked 25 keep it, read from their own row.
    this.poolLpBps = POOL_LP_BPS
    // The graduation reserve new markets derive their graduation point from.
    // A rules version from before the field: what the book used then.
    this.graduationReserveAtomic =
      this.graduationOverride ??
      (r.graduation?.reserveAtomic !== undefined ? BigInt(r.graduation.reserveAtomic) : LEGACY_GRADUATION_RESERVE_ATOMIC)
    this.depositConfirmations = Number(r.confirmations.fill)
    this.exitFinality = Number(r.confirmations.sell)
    this.feeMeter.floor = BigInt(r.exitFee.floorAtomic)
    this.feeMeter.fallback = BigInt(r.exitFee.fallbackAtomic)
    this.feeMeter.ceiling = BigInt(r.exitFee.ceilingAtomic)
    this.feeMeter.marginBps = BigInt(r.exitFee.marginBps)
    this.daemon.payoutTxBytes = Number(r.exitFee.payoutTxBytes)
    this.safety.maxOrderAtomic = BigInt(r.caps.maxOrderAtomic)
    this.safety.maxMarketAtomic = BigInt(r.caps.maxMarketLiabilitiesAtomic)
    this.safety.maxLiabilitiesAtomic = BigInt(r.caps.maxBookLiabilitiesAtomic)
    this.custody.vaultAddress = r.custody.vault === 'on' ? r.custody.vaultAddress : ''
    this.custody.policy = {
      floatBps: BigInt(r.custody.floatBps),
      floatMinAtomic: BigInt(r.custody.floatMinAtomic),
      sweepAboveBps: BigInt(r.custody.sweepAboveBps),
      refillBelowBps: BigInt(r.custody.refillBelowBps),
    }
    const list = this.safety.allowlist
    if (list.file) this.rules.saveAllowlist(list.keys, list.addresses)
    if (r.allowlist.mode === 'on' && !list.enabled) {
      this.safety.allowlist = Allowlist.pinned(this.rules.loadAllowlist())
    } else if (r.allowlist.mode === 'off' && list.pinnedByRules) {
      this.safety.allowlist = new Allowlist('')
    }
  }

  /** The terminal fee a trade signed with `venue` pays: the active rate for 'terminal', else 0. */
  terminalBpsFor(venue) {
    return venue === VENUE.TERMINAL ? (this.terminalBps ?? 0n) : 0n
  }

  /** Where an order was placed, read from the op the buyer signed (never from a column). */
  orderVenue(order) {
    if (!order?.id || (order.kind && order.kind !== 'buy')) return VENUE.PAD
    const opHex = this.db.prepare('SELECT op_hex FROM orders WHERE id = ?').get(order.id)?.op_hex
    if (!opHex) return VENUE.PAD
    try {
      const parsed = decodeOp(unhex(opHex))
      return parsed.opcode === OPCODE.ORDER ? (parsed.fields.venue ?? VENUE.PAD) : VENUE.PAD
    } catch {
      return VENUE.PAD
    }
  }

  /**
   * platformRevenueAtomic by source: { pad, terminal, create, withdrawal,
   * total }, each { feeAtomic, referralAtomic, keptAtomic } (server/revenue.js).
   */
  platformRevenue(assetId = null) {
    return this.revenue.bySource(assetId)
  }

  /** The active rules, for /api/health and the rules routes. */
  rulesStatus() {
    const active = this.rules.active()
    return {
      version: active?.version ?? null,
      hash: active?.hash ?? null,
      effectiveAt: active?.effectiveAt ?? null,
      pending: this.rules.pendingView(),
    }
  }

  /** Per-venue fees in force for a market, as charged (curve.js marketFees). */
  #feeDisclosure(market) {
    const lp = lpBpsFor(market)
    return {
      ...marketFees(market),
      // A pool launch never trades on the curve, so its sentence is the pool's.
      poolOnly: market.venueMode === 'pool',
      // This market's own ceiling: a market created under the old 6% one
      // keeps it, so the panel never shows it charging above its ceiling.
      maxTotalBps: marketCeilingBps(market, this.maxTotalBps ?? MAX_TOTAL_BUY_BPS),
      lpNote: poolLpFeeTermsFor(market)
        ? `On pool trades (after graduation) an LP fee stays in the pool's reserve for its liquidity providers, the team's seed liquidity included: a base ${Number(poolLpFeeTermsFor(market).baseFeeBps) / 100}% chosen at launch, plus a variable part that rises with recent price moves and decays over blocks, never above ${Number(marketFees(market).pool.maxLpFeeBps) / 100}% in total and never past the ${Number(marketCeilingBps(market)) / 100}% ceiling. Curve trades never pay it. Locked at creation and can never change for this market.`
        : lp > 0n
          ? `This market was created with an LP cut locked at creation: on pool trades ${Number(lp) / 100}% stays in the pool's reserve for its liquidity providers (the locked opening depth included). Curve trades never pay it. Markets created now have no LP cut.`
          : 'No part of any fee stays in the pool: liquidity providers earn no fee share; pools are seeded by the team. This is locked at creation and can never change for this market.',
      creatorPk: this.activeCreatorPk(market),
      rewardsDiscount: 'A rewards-tier discount applies to the platform part of a curve buy only; the creator fee is never discounted.',
      // Locked at creation like the platform fee. Taken from the platform
      // part, never added to what a trader pays.
      referralShareBps: referralBpsFor(market),
      referralCreateShareBps: referralCreateBpsFor(market),
      referralNote:
        'A trader whose key is bound to a referrer pays exactly the same; the referrer is paid this share of the platform part out of the platform\'s own cut.',
      lockedNote:
        'These fees were fixed when this market was created and can never change for it, not even by the operator. ' +
        'A change to the platform fee in the published rules applies only to markets created after it takes effect.',
    }
  }

  fills(assetId, limit = 100, offset = 0) {
    return this.db
      .prepare('SELECT * FROM fills WHERE asset_id = ? ORDER BY id DESC LIMIT ? OFFSET ?')
      .all(assetId, limit, offset)
      .map((r) => ({
        kind: r.kind,
        venue: r.venue,
        units: BigInt(r.units),
        atomic: BigInt(r.atomic),
        pricePerUnit: BigInt(r.price_per_unit),
        height: r.height,
        at: r.created_at,
      }))
  }

  spendMarkers() {
    return this.db
      .prepare('SELECT marker, asset_id, created_at FROM spend_markers ORDER BY created_at')
      .all()
  }

  notesOf(ownerPk) {
    return this.db
      .prepare('SELECT * FROM notes WHERE owner_pk = ? ORDER BY created_at')
      .all(ownerPk)
      .map(toNote)
  }

  /**
   * What the book owes if every holder exited right now, against what it holds.
   * Published so the custody claim is checkable rather than asserted.
   */
  solvency(assetId) {
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    // Units resting in coin-coin pools are claims on this reserve too: their
    // providers can withdraw them as notes and sell them here.
    const pairUnits = this.pairs?.unitsInPairs(assetId) ?? 0n
    const units = bigSum(this.db, 'SELECT units FROM notes WHERE asset_id = ? AND spent = 0', assetId) + pairUnits
    let exitValue = 0n
    if (units > 0n) {
      try {
        exitValue = quoteSell(market, units).grossAtomic
      } catch {
        exitValue = 0n
      }
    }
    // Two separate pots, deliberately not netted against each other.
    //
    //   reserve  backs the notes people still hold. If a simultaneous exit by
    //            every holder exceeds it, the book is insolvent. That is the
    //            number that matters and it must be zero.
    //   wallet   additionally holds money already taken off the reserve but not
    //            yet delivered: failed payouts and change too small to send.
    //            Netting that into the reserve would hide a real debt.
    const unpaidPayouts = bigSum(this.db, "SELECT payout_atomic FROM exits WHERE asset_id = ? AND status != 'paid'", assetId)
    // While an escrow launch is undecided its notes are backed by the escrow
    // pot, not the reserve (still 0): on success the pot becomes the reserve,
    // on failure it pays the refunds. Comparing with the reserve alone
    // reported every such market insolvent (audit V-ESC3).
    const undecidedEscrow = market.settlementMode === 'escrow' && !market.outcome
    const backing = market.reserveAtomic + (undecidedEscrow ? market.escrowAtomic : 0n)
    const shortfall = exitValue > backing ? exitValue - backing : 0n
    const creatorOwed = this.creatorFees.owedAtomic(assetId)
    // Referral shares carved out of this market's platform fees and not yet
    // claimed. operatorFeesAtomic is what the platform kept AFTER them.
    const referralOwed = this.referrals.owedForAsset(assetId)
    return {
      assetId,
      reserveAtomic: market.reserveAtomic,
      outstandingUnits: units,
      ...(pairUnits > 0n ? { pairPoolUnits: pairUnits } : {}),
      collectiveExitAtomic: exitValue,
      shortfallAtomic: shortfall,
      solvent: shortfall === 0n,
      // Escrowed money is owed back in full if the launch fails, so it is
      // reported as its own pot and never counted as reserve.
      escrowHeldAtomic: market.escrowAtomic,
      escrowOutcome: market.outcome || (market.settlementMode === 'escrow' ? 'undecided' : 'n/a'),
      // Dividends are a liability from the moment a fee is routed into them.
      // Omitting them here would let the reserve look healthy while holders
      // are owed money nobody has counted — and a guardian recovery would pay
      // out token positions and never know.
      dividendsOwedAtomic: this.dividends.totalOwed(assetId),
      // The creator's unclaimed fee balance, a liability for the same reason.
      creatorOwedAtomic: creatorOwed,
      referralOwedAtomic: referralOwed,
      undeliveredPayoutsAtomic: unpaidPayouts,
      unreturnedChangeAtomic: market.residueAtomic,
      offBookOwedAtomic: unpaidPayouts + market.residueAtomic,
      operatorFeesAtomic: market.feesAtomic,
      walletShouldHoldAtLeastAtomic:
        market.reserveAtomic +
        market.escrowAtomic +
        unpaidPayouts +
        market.residueAtomic +
        market.feesAtomic +
        this.dividends.totalOwed(assetId) +
        creatorOwed +
        referralOwed,
    }
  }

  /**
   * A market's creator earnings, for the creator and for anyone checking: the
   * balance owed, how much of it is claimable now, and the claims made.
   */
  async creatorEarnings(assetId) {
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    const height = await this.wallet.height()
    const owed = this.creatorFees.owedAtomic(assetId)
    const entitlements = this.creatorEntitlements(market, height)
    const held = entitlements.reduce((t, e) => t + e.heldBackAtomic, 0n)
    return {
      assetId,
      creatorPk: this.activeCreatorPk(market),
      originalCreatorPk: market.identity?.creator?.pubkey ?? '',
      creatorBps: creatorBpsFor(market),
      // What a pool trade pays the creator: clamped so the pool stays within the market's ceiling.
      poolCreatorBps: poolCreatorBpsFor(market),
      splits: market.feeSchedule?.splits ?? {},
      earnedAtomic: this.creatorFees.earnedAtomic(assetId),
      claimedAtomic: this.creatorFees.claimedAtomic(assetId),
      owedAtomic: owed,
      heldBackAtomic: held,
      claimableNowAtomic: entitlements.reduce((t, e) => t + e.claimableNowAtomic, 0n),
      // One row per key that has held the creator role: what it earned while
      // it held it, and what it may still claim. A former creator keeps what
      // was credited before its handover took effect.
      entitlements: entitlements.map(({ windows, ...e }) => e),
      claimFloorAtomic: this.exitFeeQuote().atomic,
      height,
      payouts: this.creatorFees.payouts(assetId),
      note:
        'The creator split of the creator fee accrues here, owed to the creator key; the holder-rewards split does not. ' +
        'The split was fixed at launch and cannot be changed. ' +
        `Money from deposits with fewer than ${this.exitFinality} confirmations is held until they are final. ` +
        'If the creator role has been handed over, earnings credited before the handover took effect stay with the previous key.',
    }
  }

  /** The key that holds a market's creator role now (creator-transfer.js); '' if it published none. */
  activeCreatorPk(market) {
    const published = market?.identity?.creator?.pubkey ?? ''
    // A market still being created has no id and no handovers yet.
    if (!published || !market.assetId) return published
    return this.creatorTransfers.activeCreator(market.assetId, published)
  }

  /**
   * Every key that has held a market's creator role, active first, with what
   * each is owed and may claim now. Sums to the market's creator liability.
   */
  creatorEntitlements(market, height) {
    const published = market?.identity?.creator?.pubkey ?? ''
    if (!published) return []
    const epochs = this.creatorTransfers.epochs(market.assetId, published)
    const active = epochs.at(-1).pk
    return this.creatorFees
      .entitlements(market.assetId, epochs)
      .map((e) => {
        const held = this.#creatorHeldBack(market, height, e.owedAtomic, e.windows)
        return { ...e, ownerPk: e.pk, role: e.pk === active ? 'active' : 'former', heldBackAtomic: held, claimableNowAtomic: e.owedAtomic - held }
      })
      .sort((a, b) => (a.role === b.role ? 0 : a.role === 'active' ? -1 : 1))
  }

  /**
   * How much of a creator balance may not be paid yet: inflows whose source
   * deposits are not final, and everything while an escrow launch is
   * undecided (a failed launch refunds the fee with the rest). With `windows`,
   * only the inflows of one key's epochs.
   */
  #creatorHeldBack(market, height, owed, windows = null) {
    if (market.settlementMode === 'escrow' && market.outcome !== 'succeeded') return owed
    const finalGap = this.exitFinality - this.depositConfirmations
    const unfinal = windows
      ? this.creatorFees.earnedInAtomic(market.assetId, windows, height - finalGap)
      : this.creatorFees.unfinalAtomic(market.assetId, height - finalGap)
    return unfinal > owed ? owed : unfinal
  }

  /** The creator role's handover state and full history, for anyone. */
  async creatorTransferView(assetId) {
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    return this.creatorTransfers.view(assetId, market.identity?.creator?.pubkey ?? '', await this.wallet.height())
  }

  /**
   * Offer, accept or cancel a creator-role handover (creator-transfer.js).
   * Moves no money, so it is not gated on money-out; the role only changes
   * who a later claim pays.
   */
  async submitCreatorTransfer(opBytes, auth = {}) {
    const parsed = verifyOpOr400(opBytes)
    if (!CREATOR_TRANSFER_OPCODES.includes(parsed.opcode)) throw new HttpError(400, 'that is not a creator transfer op')
    this.safety.allowlist.assertOp(parsed)
    const guard = await this.#guard(parsed, auth)
    const assetId = hex(parsed.fields.assetId)
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    const height = await this.wallet.height()
    try {
      return transaction(this.db, () => {
        this.protections?.assertSpend(guard)
        return this.creatorTransfers.apply({
          parsed,
          assetId,
          publishedPk: market.identity?.creator?.pubkey ?? '',
          height,
          digest: hex(opDigest(parsed.raw, parsed.bodyLen)),
        })
      })
    } catch (err) {
      throw new HttpError(err.status ?? 400, String(err.message ?? err))
    }
  }

  /**
   * The platform fee a new market is created with. Everyone gets the active
   * rules' fee. A creator key on the owner list (XMRPAD_OWNER_KEYS) may ask
   * for its own with `fees.platformBps`, at or below the public fee, never
   * above; createMarket then requires that key's signature over the terms.
   * Asking for the public fee is the same as not asking.
   */
  #ownerPlatformBps(fees, creatorPk) {
    if (!fees || fees.platformBps === undefined || fees.platformBps === null || fees.platformBps === '') return FEES.buyBps
    let asked
    try {
      asked = BigInt(fees.platformBps)
    } catch {
      throw new HttpError(400, 'fees.platformBps must be a whole number of basis points')
    }
    if (asked === FEES.buyBps) return asked
    if (!creatorPk || !this.ownerKeys.has(creatorPk)) {
      throw new HttpError(400, `the platform fee is ${FEES.buyBps} bps for every market; only an owner launch may set its own`)
    }
    if (asked < 0n || asked > FEES.buyBps) {
      throw new HttpError(400, `an owner launch may set a platform fee from 0 to ${FEES.buyBps} bps, not ${asked}`)
    }
    return asked
  }

  // ---------- market creation ----------

  async createMarket({
    name,
    symbol,
    curve = {},
    modes = {},
    escrow = {},
    sealed = {},
    seedAtomic,
    identity = {},
    fees = null,
    hooks = null,
    feeWaiverSig = '',
    ownerTermsSig = '',
  }) {
    this.#assertMoneyIn()
    this.safety.allowlist.assertCreator(identity)
    // A name is plain text, held to the same rule identity.js applies to every
    // other creator-written field (red team M9). It was length-checked only, so
    // an object became "[object Object]" and control characters, bidi overrides
    // and markup were stored and served verbatim. No live sink renders it as
    // HTML today; this keeps it that way if one ever appears.
    if (typeof name !== 'string') throw new HttpError(400, 'a market name must be text')
    if (typeof symbol !== 'string') throw new HttpError(400, 'a symbol must be text')
    const cleanName = name.trim()
    const cleanSymbol = symbol.trim().toUpperCase()
    if (cleanName.length < 1 || cleanName.length > 40) {
      throw new HttpError(400, 'a market name is 1 to 40 characters')
    }
    if (/[\u0000-\u001f\u007f-\u009f]/.test(cleanName)) {
      throw new HttpError(400, 'a market name cannot contain control characters')
    }
    if (/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(cleanName)) {
      throw new HttpError(400, 'a market name cannot contain invisible or text-direction characters')
    }
    if (/[<>]/.test(cleanName)) {
      throw new HttpError(400, 'a market name cannot contain < or >')
    }
    if (!/^[A-Z0-9]{2,10}$/.test(cleanSymbol)) {
      throw new HttpError(400, 'a symbol is 2 to 10 characters, letters and digits only')
    }
    // The platform's own brand is launched by the platform only: a name or
    // symbol using it (lookalikes included) needs an owner creator key.
    if (usesReservedBrand(cleanName) || usesReservedBrand(cleanSymbol)) {
      const pk = String(identity?.creator?.pubkey ?? '').toLowerCase()
      if (!this.ownerKeys.has(pk)) throw new HttpError(403, 'that name is reserved for an official coin')
    }
    if (SYMBOL_EXCLUSIVE) {
      // A live market owns its symbol, so a successful token cannot be vamped
      // by a same-ticker copy. Lookalikes count: M0NEROCHAN is MONEROCHAN
      // wearing a mask, not a new name. The refusal names the holder, because
      // "taken" without "by whom" would force the creator to go hunting for
      // the very market they are being protected from colliding with.
      const holder = blockingClaim(this.db, cleanSymbol, { ttlMs: CREATE_FEE_TTL_MS })
      if (holder) {
        throw new HttpError(
          409,
          `the symbol ${cleanSymbol} is held by a live market` +
            (holder.symbol !== cleanSymbol ? ` under the lookalike ${holder.symbol}` : '') +
            ` (assetId ${holder.assetId}). A symbol frees up when its market ends` +
            (holder.status === 'awaiting_fee'
              ? ', or when this unpaid claim expires'
              : '') +
            '.',
        )
      }
    }
    let params
    try {
      // graduateAt is derived from the graduation reserve, never chosen; the
      // supply defaults to the seamless one for that point (curve.js deriveCurve).
      const c = normaliseCurve(curve)
      params = deriveCurve(
        {
          basePrice: c.basePrice ?? CURVE_DEFAULTS.basePrice,
          slope: c.slope ?? CURVE_DEFAULTS.slope,
          supply: c.supply,
          graduateAt: c.graduateAt,
        },
        this.graduationReserveAtomic,
      )
    } catch (err) {
      throw new HttpError(400, String(err.message ?? err))
    }

    const chosen = validateModes(modes)

    // A pool launch has no curve to accumulate a reserve, so the creator has to
    // put one in up front. Without it the market would open with nothing to
    // trade against.
    let seed = 0n
    if (chosen.venue === 'pool') {
      try {
        seed = BigInt(seedAtomic ?? 0)
      } catch {
        throw new HttpError(400, 'the seed amount must be a whole number of atomic units')
      }
      const suggested = curveReserveAt({
        basePrice: params.basePrice,
        slope: params.slope,
        sold: params.graduateAt,
      })
      if (seed < MIN_BUY_ATOMIC * 100n) {
        throw new HttpError(
          400,
          `a pool launch needs a real seed: at least ${MIN_BUY_ATOMIC * 100n} atomic units, and ${suggested} would match what a curve launch of this size would raise`,
        )
      }
    } else if (seedAtomic !== undefined && BigInt(seedAtomic) > 0n) {
      throw new HttpError(400, 'only a pool launch takes a seed; a curve builds its reserve from buys')
    }

    const escrowConfig = { goalUnits: ESCROW_DEFAULTS.goalUnits, deadlineBlocks: ESCROW_DEFAULTS.deadlineBlocks }
    if (chosen.settlement === 'escrow') {
      if (escrow.goalUnits !== undefined) escrowConfig.goalUnits = positive(escrow.goalUnits, 'goalUnits')
      if (escrow.deadlineBlocks !== undefined) {
        escrowConfig.deadlineBlocks = Number(positive(escrow.deadlineBlocks, 'deadlineBlocks'))
      }
      const ceiling = chosen.venue === 'pool' ? params.supply : params.graduateAt
      if (escrowConfig.goalUnits > ceiling) {
        throw new HttpError(
          400,
          `the goal of ${escrowConfig.goalUnits} units is more than this market can ever sell (${ceiling})`,
        )
      }
      // A goal one minimum buy can clear is no goal (red team M8): the first
      // buyer, or the creator with one fresh key, would decide the launch.
      const perMinBuy = curveUnitsForBudget({
        basePrice: params.basePrice,
        slope: params.slope,
        sold: 0n,
        budget: this.minBuyQuote().atomic,
        available: params.graduateAt,
      })
      const floorUnits = perMinBuy * BigInt(ESCROW_MIN_GOAL_BUYS)
      if (escrowConfig.goalUnits < floorUnits) {
        throw new HttpError(
          400,
          `an escrow goal of ${escrowConfig.goalUnits} units is reached by fewer than ${ESCROW_MIN_GOAL_BUYS} minimum buys ` +
            `(one minimum buy gets ${perMinBuy} units at launch); set a goal of at least ${floorUnits}`,
        )
      }
    }

    const windowBlocks =
      chosen.fill === 'sealed'
        ? Number(
            sealed.windowBlocks === undefined
              ? SEALED_DEFAULTS.windowBlocks
              : positive(sealed.windowBlocks, 'windowBlocks'),
          )
        : 0
    // Red team A8: a window shorter than the floor closes on nearly every
    // tick and batches almost nothing, so the mode would promise a protection
    // it does not deliver. Refused before any fee is asked for.
    if (chosen.fill === 'sealed' && windowBlocks < SEALED_MIN_WINDOW_BLOCKS) {
      throw new HttpError(
        400,
        `a sealed-bid window of ${windowBlocks} block(s) is too short to batch anything; ` +
          `the minimum is ${SEALED_MIN_WINDOW_BLOCKS} blocks (about ${SEALED_MIN_WINDOW_BLOCKS * 2} minutes)`,
      )
    }

    // Identity, the fee schedule and the hook declaration are validated and
    // hashed together BEFORE any money is taken. The hash lands in every
    // receipt this market ever issues, so changing any of it afterwards no
    // longer matches the receipts already handed out. A later change becomes
    // visible rather than silent, which is the entire point.
    let normalisedIdentity
    let feeSchedule
    let metadataHash
    let askedLpTier = null
    let lpTerms = null
    try {
      normalisedIdentity = normaliseIdentity(identity)
      // Only art this server holds is drawn (an off-site URL would make every
      // visitor's browser call that host), so a /media/ name must exist here.
      for (const kind of ['logo', 'banner']) {
        const u = normalisedIdentity[kind]?.url
        if (u?.startsWith('/media/') && !this.media?.readContent(u.slice('/media/'.length))) {
          throw new HttpError(400, `the ${kind} picture is not stored on this server; upload it again`)
        }
      }
      // No schedule declared: the standard launch, 1% platform + 1% creator
      // paid to the creator's balance, when there is a creator key to claim
      // it; the platform's 1% alone when there is not.
      const declared = fees && (fees.totalBuyBps !== undefined || Object.keys(fees.splits ?? {}).length > 0)
      // The platform fee this market is created with and locked to for ever:
      // the active rules' (FEES.buyBps), or an owner launch's own, lower one.
      const platform = this.#ownerPlatformBps(fees, normalisedIdentity.creator.pubkey)
      // Ceiling, creator maximum and the standard creator fee are the ACTIVE
      // signed rules' (server/rules.js), so a raise waits out its notice.
      const standard = normalisedIdentity.creator.pubkey
        ? { totalBuyBps: platform + this.defaultCreatorBps, splits: { ...DEFAULT_SPLITS } }
        : { totalBuyBps: platform, splits: {} }
      const ceiling = platform + this.creatorMaxBps < this.maxTotalBps ? platform + this.creatorMaxBps : this.maxTotalBps
      feeSchedule = validateFeeSchedule(
        declared ? { totalBuyBps: fees.totalBuyBps ?? platform, splits: fees.splits ?? {} } : standard,
        { platformBps: platform, maxTotalBps: ceiling },
      )
      // The base LP fee tier of this market's launchpad pool, if the creator
      // named one (`fees.lpBaseFeeBps`: one of the rules' tiers). Optional: a
      // request without it is read exactly as before and takes the default.
      askedLpTier = parseLpTier(fees?.lpBaseFeeBps)
      if (askedLpTier !== null && !this.activeRules?.poolLpFee) {
        const pending = this.rules.pending?.()
        const at = pending?.rules?.poolLpFee ? ` They take effect at ${new Date(pending.effectiveAt).toISOString()}.` : ''
        throw new HttpError(409, `the LP fee of launchpad pools is not in force under the signed rules yet, so a launch cannot pick a base LP fee tier.${at}`)
      }
      // Custom terms are signed by the owner creator key over exactly what
      // will be stored, so a copied public key, or a signature for other
      // terms or another market, claims nothing.
      if (platform !== FEES.buyBps) {
        const ok = verifyOwnerTerms({
          pubkey: normalisedIdentity.creator.pubkey,
          signature: ownerTermsSig,
          networkByte: NETWORK_BYTE,
          symbol: cleanSymbol,
          name: cleanName,
          platformBps: feeSchedule.platformBps,
          totalBuyBps: feeSchedule.totalBuyBps,
          splits: feeSchedule.splits,
          lpBaseFeeBps: askedLpTier,
        })
        if (!ok) {
          throw new HttpError(
            400,
            'custom platform terms need ownerTermsSig: a signature by identity.creator.pubkey over these exact terms (rules.js ownerTermsMessage)',
          )
        }
      }
      // A creator fee is paid to the creator's key and to nobody else. With no
      // key published there is no one who could ever claim it, so the money
      // would sit in the book for ever: refused before any fee is asked for.
      if (feeSchedule.creatorBps > 0n && !normalisedIdentity.creator.pubkey) {
        throw new HttpError(
          400,
          'a creator fee needs identity.creator.pubkey (64 hex characters, an ed25519 public key): ' +
            'it is the only key that can claim the fee, and without it the money could never be paid out',
        )
      }
      // The launchpad-pool LP fee this market locks for ever, from the ACTIVE
      // signed rules (server/poollp.js): null while they do not carry
      // `poolLpFee`, and then the market has no LP fee, exactly as before.
      // The pool creator part is clamped here, once, to fit the 5% ceiling,
      // which the terms lock (capBps) for the life of the market.
      const lpRuleTerms = poolLpTermsFromRules(this.activeRules, askedLpTier)
      lpTerms = lpRuleTerms
        ? lockPoolLpTerms({
            platformBps: feeSchedule.platformBps,
            creatorBps: creatorBpsFor({ feeSchedule, identity: normalisedIdentity }),
            terms: lpRuleTerms,
          })
        : null
      metadataHash = identityHash(
        normalisedIdentity,
        {
          totalBuyBps: String(feeSchedule.totalBuyBps),
          platformBps: String(feeSchedule.platformBps),
          splits: Object.fromEntries(
            Object.entries(feeSchedule.splits).map(([k, v]) => [k, String(v)]),
          ),
          // Committed beside the schedule, only on a market that locks it: a
          // market without an LP fee hashes exactly the bytes it always did.
          ...(lpTerms ? { lpFee: lpTerms } : {}),
        },
        hooks,
      )
    } catch (err) {
      throw new HttpError(err.status ?? 400, String(err.message ?? err))
    }

    // The create fee, or none for a creator key on the signed waiver list. The
    // key is public, so listing it in identity proves nothing: the creator
    // signs waiverMessage with it. Without a signature the normal fee applies;
    // a signature that does not verify is refused rather than charged.
    // Owner-allowlist keys are waived too (owner decision: 0.01 XMR create fee,
    // waived for the owner allowlist), with the same proof of holding the key:
    // a waiver signature, or the owner-terms signature verified above.
    let createFee = this.createFeeAtomic
    let feeWaived = false
    const creatorPk = normalisedIdentity.creator.pubkey
    const ownerTermsVerified = Boolean(creatorPk && this.ownerKeys.has(creatorPk) && feeSchedule.platformBps !== FEES.buyBps)
    if (ownerTermsVerified && !feeWaiverSig) {
      createFee = 0n
      feeWaived = true
    }
    if (feeWaiverSig) {
      if (!creatorPk || !(this.createFeeWaivers.has(creatorPk) || this.ownerKeys.has(creatorPk))) {
        throw new HttpError(400, 'a fee waiver was offered, but this creator key is not on the waiver list in the published rules')
      }
      if (!verifyWaiver({ pubkey: creatorPk, signature: feeWaiverSig, networkByte: NETWORK_BYTE, symbol: cleanSymbol, name: cleanName })) {
        throw new HttpError(400, 'the fee waiver signature does not verify against identity.creator.pubkey')
      }
      createFee = 0n
      feeWaived = true
    }

    // Each authorisation launches one market (audit V-SIG1/V-SIG2). Its
    // message names only network, symbol, name and terms, so without this a
    // copy of the request relaunches the same market, under the owner's terms
    // or for free, as soon as the symbol is free again. Keyed on the signed
    // message, not the signature bytes. Checked here, recorded with the row.
    const authorisations = []
    if (feeSchedule.platformBps !== FEES.buyBps) {
      authorisations.push([
        'owner-terms',
        ownerTermsMessage({
          networkByte: NETWORK_BYTE,
          symbol: cleanSymbol,
          name: cleanName,
          platformBps: feeSchedule.platformBps,
          totalBuyBps: feeSchedule.totalBuyBps,
          splits: feeSchedule.splits,
          lpBaseFeeBps: askedLpTier,
        }),
      ])
    }
    if (feeWaived) authorisations.push(['waiver', waiverMessage({ networkByte: NETWORK_BYTE, symbol: cleanSymbol, name: cleanName })])
    const authDigests = authorisations.map(([kind, msg]) => [
      kind,
      crypto.createHash('sha256').update(kind).update(creatorPk ?? '').update(msg).digest('hex'),
    ])
    const usedAuth = () => authDigests.find(([, d]) => this.db.prepare('SELECT 1 FROM launch_authorizations WHERE digest = ?').get(d))
    const refuseUsed = (kind) => {
      throw new HttpError(
        409,
        `this ${kind === 'waiver' ? 'create-fee waiver' : 'owner-terms'} signature has already launched a market; ` +
          'each one launches a single market, so a new launch needs its own (change the name or symbol)',
      )
    }
    if (usedAuth()) refuseUsed(usedAuth()[0])

    const assetId = hex(crypto.randomBytes(32))
    const sub = await this.wallet.createSubaddress(`create-fee-${cleanSymbol}`)

    // Synchronous from here to the market row: a concurrent copy that passed
    // the check above meets the primary key.
    if (usedAuth()) refuseUsed(usedAuth()[0])
    for (const [kind, digest] of authDigests) {
      this.db
        .prepare('INSERT INTO launch_authorizations (digest, kind, creator_pk, asset_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(digest, kind, creatorPk ?? '', assetId, now())
    }

    this.db
      .prepare(
        `INSERT INTO markets (asset_id, name, symbol, symbol_skeleton, network, supply, graduate_at, base_price,
           slope, sold, reserve_atomic, pool_units, graduated, fees_atomic, status,
           fee_required, fee_paid, fee_address, fee_addr_index, residue_atomic,
           venue_mode, settlement_mode, fill_mode, seed_atomic, goal_units, window_blocks,
           created_at, platform_bps, referral_bps, referral_create_bps, lp_bps)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '0', '0', '0', 0, '0', 'awaiting_fee', ?, '0', ?, ?, '0',
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        assetId,
        cleanName,
        cleanSymbol,
        skeleton(cleanSymbol),
        NETWORK_BYTE,
        String(params.supply),
        String(params.graduateAt),
        String(params.basePrice),
        String(params.slope),
        String(createFee),
        sub.address,
        sub.addressIndex,
        chosen.venue,
        chosen.settlement,
        chosen.fill,
        String(seed),
        String(chosen.settlement === 'escrow' ? escrowConfig.goalUnits : 0n),
        windowBlocks,
        now(),
        // Locked here and never updated: every trade of this market is
        // priced from it (curve.js platformBpsFor).
        String(feeSchedule.platformBps),
        // The referral shares in force now, locked beside it (referral.js).
        String(this.referralPlatformShareBps),
        String(this.referralCreateShareBps),
        // The LP cut on this market's pool trades, locked the same way
        // (curve.js lpBpsFor). The curve never charges it.
        String(this.poolLpBps ?? 0n),
      )
    this.db
      .prepare(
        `UPDATE markets SET deadline_blocks = ?, identity_json = ?, fee_schedule_json = ?,
           hooks_json = ?, metadata_hash = ? WHERE asset_id = ?`,
      )
      .run(
        chosen.settlement === 'escrow' ? escrowConfig.deadlineBlocks : 0,
        JSON.stringify(normalisedIdentity),
        JSON.stringify({
          totalBuyBps: String(feeSchedule.totalBuyBps),
          platformBps: String(feeSchedule.platformBps),
          creatorBps: String(feeSchedule.creatorBps),
          splits: Object.fromEntries(
            Object.entries(feeSchedule.splits).map(([k, v]) => [k, String(v)]),
          ),
        }),
        hooks ? JSON.stringify(hooks) : '',
        metadataHash,
        assetId,
      )
    // Locked beside the other fee terms and never updated (curve.js
    // poolLpFeeTermsFor). Written only for a market that locks it, so the row
    // of every other market is exactly what it was.
    if (lpTerms) {
      ensurePoolLpSchema(this.db)
      this.db.prepare('UPDATE markets SET lp_fee_json = ? WHERE asset_id = ?').run(JSON.stringify(lpTerms), assetId)
    }

    const dueNow = createFee + seed
    const createdFees = this.#feeDisclosure({
      feeSchedule,
      platformBps: feeSchedule.platformBps,
      lpBps: this.poolLpBps ?? 0n,
      ...(lpTerms ? { lpFee: lpTerms } : {}),
      venueMode: chosen.venue,
      identity: normalisedIdentity,
      referralBps: this.referralPlatformShareBps,
      referralCreateBps: this.referralCreateShareBps,
    })
    return {
      assetId,
      name: cleanName,
      symbol: cleanSymbol,
      status: 'awaiting_fee',
      // Told to the creator too. An innocent creator learns their ticker is
      // taken while their fee is still unpaid; an impersonator learns they
      // will be disclosed on every read of their market.
      symbolClashes: clashesFor(this.db, cleanSymbol, { excludeAssetId: assetId }),
      symbolWarning: clashWarning(
        cleanSymbol,
        clashesFor(this.db, cleanSymbol, { excludeAssetId: assetId }),
      ),
      modes: chosen,
      explains: {
        venue: MODES.venue[chosen.venue],
        settlement: MODES.settlement[chosen.settlement],
        fill: MODES.fill[chosen.fill],
      },
      feeAtomic: createFee,
      feeWaived,
      // Who is paid a share of this create fee, out of the platform's cut,
      // once it is paid: the referrer the creator key is bound to, if any.
      referral: (() => {
        const referrerPk = this.referrals.referrerOf(creatorPk) ?? ''
        return {
          referrerPk,
          createShareBps: this.referralCreateShareBps,
          createShareAtomic: referrerPk ? referralShare(createFee, this.referralCreateShareBps) : 0n,
          platformShareBps: this.referralPlatformShareBps,
        }
      })(),
      rulesVersion: this.rulesVersion,
      seedAtomic: seed,
      dueAtomic: dueNow,
      escrow: chosen.settlement === 'escrow' ? escrowConfig : null,
      windowBlocks,
      // The sealed-bid rules a creator is agreeing to, stated before payment
      // (red team A8): the window floor, and that every bid must carry a limit.
      sealed:
        chosen.fill === 'sealed'
          ? {
              windowBlocks,
              minWindowBlocks: SEALED_MIN_WINDOW_BLOCKS,
              priceLimitRequired: true,
              refundsPerMarketPerHeight: REFUNDS_PER_MARKET_PER_HEIGHT,
            }
          : null,
      payTo: sub.address,
      uri: moneroUri(sub.address, dueNow),
      curve: params,
      identity: normalisedIdentity,
      metadataHash,
      feeSchedule: {
        totalBuyBps: feeSchedule.totalBuyBps,
        platformBps: feeSchedule.platformBps,
        creatorBps: feeSchedule.creatorBps,
        splits: feeSchedule.splits,
      },
      // What each venue actually charges, from the same function the engine
      // charges with, so the disclosure cannot drift from the charge.
      fees: createdFees,
      // The sentence a buyer must see before paying, not a tooltip.
      feeSentence: feeSentence(
        {
          totalBuyBps: feeSchedule.totalBuyBps,
          platformBps: feeSchedule.platformBps,
          splits: feeSchedule.splits,
        },
        createdFees,
      ),
      feeAddrIndex: sub.addressIndex,
      escrowDeadlineBlocks: chosen.settlement === 'escrow' ? escrowConfig.deadlineBlocks : 0,
    }
  }

  // ---------- buying ----------

  /** Step 1 of a buy: a signed intent in, a dedicated subaddress out. */
  async submitOrder(opBytes) {
    const parsed = verifyOpOr400(opBytes)
    if (parsed.opcode !== OPCODE.ORDER) throw new HttpError(400, 'that is not an order op')
    this.safety.allowlist.assertOp(parsed)
    const f = parsed.fields
    const assetId = hex(f.assetId)
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    if (market.status !== 'active') {
      throw new HttpError(409, `this market is ${market.status.replace('_', ' ')} and cannot be bought yet`)
    }
    if (market.frozen) {
      throw new HttpError(409, `this market is frozen: ${market.frozenReason}`)
    }
    this.#assertMoneyIn()
    this.safety.assertMarketRoom(market)
    // Red team A8: in a sealed window, maxPricePerUnit = 0 used to mean "no
    // limit", so a bidder could opt out of price protection without knowing
    // it, and one large bid could set the price everyone else paid.
    //
    // Requiring a limit was chosen over the server applying a default one.
    // A default would have to be derived from the public spot price, so every
    // bidder who took it would share one limit that anyone can compute. A
    // whale could bid just enough to clear one tick above it and exclude all
    // of them at once, turning the refund path into a targeted cost primitive
    // (the other half of A8). Limits each bidder picks are sealed and differ,
    // so there is no single line to aim at. A missing limit is refused here,
    // before a subaddress exists or any money moves, so nobody loses anything
    // by being told. Continuous markets keep 0 = no limit, because there the
    // buyer fills alone at the price they were quoted.
    if (market.fillMode === 'sealed' && BigInt(f.maxPricePerUnit ?? 0n) === 0n) {
      throw new HttpError(
        400,
        'a sealed-bid order must carry a price limit: set the most you will pay per unit (maxPricePerUnit). ' +
          'The whole window clears at one price, and a bid without a limit would accept any price a larger bid pushes it to.',
      )
    }
    // A sealed window clears every bid at one price; the terminal fee has no
    // place in that clearing, so terminal bids are refused before any money
    // moves (docs/fees.md, "Terminal fee").
    if (market.fillMode === 'sealed' && f.venue === VENUE.TERMINAL) {
      throw new HttpError(409, 'this market clears sealed bids at the window close, which the terminal does not place; bid on the project page instead')
    }

    const buyerPk = hex(f.buyerPk)
    const rho = hex(f.rho)
    const clash = this.db
      .prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?')
      .get(buyerPk, rho)
    if (clash) throw new HttpError(409, 'that note identifier is already used; generate a new one')
    const openOrder = this.db
      .prepare("SELECT 1 FROM orders WHERE buyer_pk = ? AND rho = ? AND status != 'expired'")
      .get(buyerPk, rho)
    if (openOrder) throw new HttpError(409, 'an order already exists for that note identifier')

    if (f.refundTo) {
      const check = await this.#vetAddress(f.refundTo)
      if (!check.ok) throw new HttpError(400, `refund address rejected: ${check.reason}`)
    } else if (market.settlementMode === 'escrow') {
      // The whole promise of an escrow launch is money back if it fails. That
      // is impossible without somewhere to send it, so the order is refused
      // rather than accepted on a promise we could not keep.
      throw new HttpError(
        400,
        'this launch refunds every buyer if it misses its goal, so an order must carry a refund address',
      )
    }

    const height = await this.wallet.height()
    const sub = await this.wallet.createSubaddress(`order-${market.symbol}`)
    const orderId = id()
    // The minimum this buyer is quoted, frozen onto the order. The derived
    // minimum moves with the chain, and a buyer who sends the amount we told
    // them must never be refunded because it moved after we said it.
    const minBuy = this.minBuyQuote()
    // The checks above ran before two awaits, so by now they mean nothing: a
    // concurrent request with the same note identifier could have been written
    // in the gap. The INSERT is the only authority, because the unique index
    // behind it cannot be raced.
    try {
      this.db
        .prepare(
          `INSERT INTO orders (id, asset_id, buyer_pk, rho, max_price, refund_to, account_index,
             address_index, subaddress, status, created_height, expires_height, op_hex, min_atomic, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_payment', ?, ?, ?, ?, ?)`,
        )
        .run(
          orderId,
          assetId,
          buyerPk,
          rho,
          String(f.maxPricePerUnit),
          f.refundTo,
          sub.accountIndex,
          sub.addressIndex,
          sub.address,
          height,
          height + ORDER_TTL_BLOCKS,
          hex(parsed.raw),
          String(minBuy.atomic),
          now(),
        )
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err.message ?? err))) {
        throw new HttpError(409, 'an order already exists for that note identifier')
      }
      throw err
    }

    return {
      orderId,
      assetId,
      payTo: sub.address,
      minAtomic: minBuy.atomic,
      minBasis: minBuy.basis,
      confirmationsRequired: this.depositConfirmations,
      // The fill happens at confirmationsRequired; selling waits longer, until
      // the deposit is past any reorg yet seen on Monero.
      sellableAfterConfirmations: this.exitFinality,
      expiresHeight: height + ORDER_TTL_BLOCKS,
      currentHeight: height,
      uriTemplate: moneroUri(sub.address, null),
      note: 'The address is the order. Send any amount above the minimum from a Monero wallet; no payment ID and no memo are used.',
      // Repeated here, at the moment money is about to move, even though the
      // token read already carried it: this is the last point where a buyer
      // who picked the wrong MOON can still notice for free.
      symbolWarning: clashWarning(
        market.symbol,
        clashesFor(this.db, market.symbol, { excludeAssetId: market.assetId }),
      ),
    }
  }

  orderStatus(orderId) {
    const row = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId)
    if (!row) throw new HttpError(404, 'no such order')
    const order = toOrder(row)
    return {
      ...order,
      confirmationsRequired: this.depositConfirmations,
      sellableAt: this.exitFinality,
      progress: depositProgress({
        status: order.status,
        kind: order.kind,
        seenAtomic: order.seenAtomic,
        mempool: order.mempool,
        dropped: order.seenDropped,
        confirmations: order.confirmations,
        required: this.depositConfirmations,
        sellableAt: this.exitFinality,
        minAtomic: order.minAtomic > 0n ? order.minAtomic : MIN_BUY_ATOMIC,
        hasRefundAddress: Boolean(order.refundTo),
        reason: order.reason,
      }),
    }
  }

  /**
   * Step 2 of a buy, driven by the watcher: look for money, fill what arrived.
   * Returns the orders it touched so callers can log or test them.
   */
  async settleOrders() {
    // Also reconsider an expired order whose on-ramp swap delivered.
    //
    // A cross-chain swap can outlive an order even with the extended TTL the
    // on-ramp arms, and the XMR still lands on that order's subaddress. Dropping
    // it because a block height passed would be taking money and giving nothing,
    // so a late arrival is filled at the price at the time it arrives. Nothing
    // was promised about that price, and the alternative is a debt to a buyer
    // who, by construction, gave us no Monero address to pay it to.
    const open = this.db
      .prepare(
        `SELECT * FROM orders WHERE status = 'awaiting_payment'
            OR (status = 'expired' AND id IN (
                  SELECT order_id FROM onramp_swaps WHERE status = 'delivered'))`,
      )
      .all()
      .map(toOrder)
    const height = await this.wallet.height()
    const touched = []
    for (const order of open) {
      try {
        touched.push(await this.#settleOne(order, height))
      } catch (err) {
        this.db
          .prepare('UPDATE orders SET reason = ? WHERE id = ?')
          .run(String(err.message ?? err), order.id)
        touched.push({ orderId: order.id, status: 'error', reason: String(err.message ?? err) })
      }
    }
    touched.push(...(await this.#reconcileLateArrivals(height)))
    await this.#trackFilledConfirmations()
    return touched.filter(Boolean)
  }

  /**
   * A fill happens at DEPOSIT_CONFIRMATIONS, but the note is only sellable at
   * EXIT_FINALITY_CONFIRMATIONS. Keep orders.confirmations moving between the
   * two so the UI can show progress toward "sellable". The value is the
   * weakest transfer behind the order, matching #assertDepositFinal, and stops
   * being tracked once it reaches finality. Display only: the sell path still
   * reads the wallet itself and never trusts this column.
   */
  async #trackFilledConfirmations() {
    const rows = this.db
      .prepare(
        `SELECT * FROM orders WHERE status = 'filled' AND confirmations < ?
           ORDER BY filled_at DESC LIMIT 200`,
      )
      .all(this.exitFinality)
      .map(toOrder)
    const update = this.db.prepare('UPDATE orders SET confirmations = ? WHERE id = ?')
    for (const order of rows) {
      try {
        // Only the payments the fill recorded: a later arrival (in the
        // mempool, or shallow) on the same address must not pull the
        // displayed depth of the filled deposit back down.
        const recorded = new Set((order.txid ?? '').split(',').flatMap((part) => part.split('->')).filter(Boolean))
        const all = await this.wallet.incomingFor(order.addressIndex)
        const own = all.filter((t) => recorded.has(t.txid))
        const transfers = own.length ? own : all
        const confs = transfers.length ? Math.min(...transfers.map((t) => Number(t.confirmations) || 0)) : 0
        const capped = Math.min(confs, this.exitFinality)
        if (capped !== Number(order.confirmations ?? 0)) update.run(capped, order.id)
      } catch {
        // Display-only bookkeeping: a wallet hiccup must not break settlement.
      }
    }
  }

  /**
   * Money that arrives at a TERMINAL order's subaddress (an order already
   * filled, refunded, or refund-blocked). Before this pass it was recorded
   * nowhere: the wallet had the XMR while the ledger claimed only the settled
   * amount, so the difference was silently kept (attack suite V-LPD1). Each
   * late arrival is added to the order's record, then refunded net of the live
   * exit fee when that is economical, otherwise listed as an obligation in the
   * market's residue. The order NEVER re-fills from late money.
   */
  async #reconcileLateArrivals(height) {
    const terminal = this.db
      .prepare(
        `SELECT * FROM orders WHERE status IN ('filled', 'refunded', 'refund_blocked')
           AND refund_to != ''`,
      )
      .all()
      .map(toOrder)
    if (terminal.length === 0) return []
    const out = []
    const exitFee = this.exitFeeQuote().atomic
    for (const order of terminal) {
      const transfers = (await this.wallet.incomingFor(order.addressIndex))
        .filter((t) => t.confirmations >= this.depositConfirmations)
      // orders.txid packs incoming txids comma-separated, and markRefunded
      // appends the OUTGOING refund txid as 'incoming->outgoing'. Splitting
      // only on ',' hid the incoming id inside that arrow form and made an
      // already-refunded payment look like a fresh late arrival — the double
      // pay the legacy outbox tests guard. Both separators are structural.
      const seen = new Set(
        (order.txid ?? '').split(',').flatMap((part) => part.split('->')).filter(Boolean),
      )
      const late = transfers.filter((t) => !seen.has(t.txid))
      const lateSum = late.reduce((sum, t) => sum + t.amount, 0n)
      if (lateSum <= 0n) continue
      const txidList = `${order.txid ?? ''},${late.map((t) => t.txid).join(',')}`
      const payable = lateSum - exitFee
      out.push(
        transaction(this.db, () => {
          // Re-read inside the transaction: a settle pass cannot refund money
          // that a sibling worker already accounted for.
          const now = this.db.prepare('SELECT received_atomic, txid FROM orders WHERE id = ?').get(order.id)
          if ((now.txid ?? '') !== (order.txid ?? '')) return { orderId: order.id, status: 'skipped', reason: 'moved on' }
          if (payable > 0n && order.refundTo) {
            this.outbox.enqueue({
              kind: 'refund',
              ref: `${order.id}:late:${late[late.length - 1].txid}`,
              address: order.refundTo,
              amountAtomic: payable,
            })
            // refund_atomic carries the late money too (gross: the network fee
            // left the wallet with it). Without this, a later decision that
            // refunds `received - refund` (a failed escrow) paid the late money
            // back a SECOND time (attack suite V-COMBO1: 3.1 XMR in, 5.099 out).
            this.db
              .prepare(
                `UPDATE orders SET received_atomic = ?, txid = ?, reason = ?,
                   refund_atomic = CAST((CAST(refund_atomic AS INTEGER) + ?) AS TEXT) WHERE id = ?`,
              )
              .run(
                String(BigInt(now.received_atomic) + lateSum),
                txidList,
                `${lateSum} atomic units arrived after the order closed; refunded net of the network fee`,
                String(lateSum),
                order.id,
              )
            return { orderId: order.id, status: 'late_refund_queued', refundAtomic: payable }
          }
          // Too small to send: the money stays as a listed obligation in the
          // market's residue. refund_atomic is NOT raised — nothing was paid —
          // so a later refund of `received - refund` discharges it instead of
          // the book keeping it.
          this.db
            .prepare(`UPDATE orders SET received_atomic = ?, txid = ?, reason = ? WHERE id = ?`)
            .run(
              String(BigInt(now.received_atomic) + lateSum),
              txidList,
              `${lateSum} atomic units arrived after the order closed and is listed as an obligation`,
              order.id,
            )
          this.db
            .prepare(
              `UPDATE markets SET residue_atomic = CAST((CAST(residue_atomic AS INTEGER) + ?) AS TEXT)
                 WHERE asset_id = ?`,
            )
            .run(String(lateSum), order.assetId)
          return { orderId: order.id, status: 'late_recorded', residueAtomic: lateSum }
        }),
      )
    }
    return out.filter(Boolean)
  }

  /**
   * Store what the wallet shows on an order's subaddress, mempool included,
   * so the payer sees it at once (seen_* columns, and confirmations while the
   * order is still waiting). Display only: no balance, note, cap or liability
   * reads these, and only rows that changed are written.
   */
  #recordSeen(order, transfers) {
    const summary = summarizeSeen(transfers)
    const next = nextSeen(
      { seenAtomic: order.seenAtomic ?? 0n, seenAt: order.seenAt ?? 0, droppedAt: order.seenDroppedAt ?? 0 },
      summary,
      now(),
    )
    const waiting = order.status === 'awaiting_payment'
    const confs = waiting ? summary.confirmations : Number(order.confirmations ?? 0)
    const same =
      next.seenAtomic === (order.seenAtomic ?? 0n) &&
      next.seenAt === (order.seenAt ?? 0) &&
      next.mempool === Boolean(order.mempool) &&
      next.droppedAt === (order.seenDroppedAt ?? 0) &&
      confs === Number(order.confirmations ?? 0)
    if (!same) {
      this.db
        .prepare(
          `UPDATE orders SET seen_atomic = ?, seen_at = ?, seen_mempool = ?, seen_dropped_at = ?,
             confirmations = CASE WHEN status = 'awaiting_payment' THEN ? ELSE confirmations END
           WHERE id = ?`,
        )
        .run(String(next.seenAtomic), next.seenAt, next.mempool ? 1 : 0, next.droppedAt, confs, order.id)
    }
    return next
  }

  async #settleOne(order, height) {
    const transfers = await this.wallet.incomingFor(order.addressIndex)
    const confirmed = transfers.filter((t) => t.confirmations >= this.depositConfirmations)
    const received = confirmed.reduce((sum, t) => sum + t.amount, 0n)
    const pending = transfers.reduce((sum, t) => sum + t.amount, 0n)
    const seen = this.#recordSeen(order, transfers)

    if (received === 0n) {
      // An already-expired order pulled back in for a delivered swap that has
      // not landed yet. Leave it exactly as it is rather than re-expiring it
      // every sweep.
      if (order.status === 'expired') return null
      // Nothing usable yet. Expire only when nothing at all has shown up.
      if (pending === 0n && height > order.expiresHeight) {
        this.db
          .prepare("UPDATE orders SET status = 'expired', reason = ? WHERE id = ?")
          .run('no payment arrived before the order expired', order.id)
        return { orderId: order.id, status: 'expired' }
      }
      // Seen (mempool or under DEPOSIT_CONFIRMATIONS) is display only:
      // #recordSeen stored it in the seen_* columns. received_atomic is not
      // touched until the money is settled, so a payment that is dropped or
      // double-spent from the mempool never stood in the ledger at all.
      if (pending > 0n) {
        return { orderId: order.id, status: 'confirming', seenAtomic: seen.seenAtomic, mempool: seen.mempool }
      }
      return null
    }

    const market = this.market(order.assetId)
    const txid = confirmed.map((t) => t.txid).join(',')

    // In a sealed-bid market a confirmed payment is a locked bid, not a fill.
    // It waits for the window to close and clears at the same price as
    // everybody else's, so arriving first is worth nothing.
    // Enforce the minimum this buyer was actually quoted, not today's quote.
    // Orders from before the column existed carry 0 and fall back to the floor.
    const orderMin = order.minAtomic > 0n ? order.minAtomic : MIN_BUY_ATOMIC

    // A liquidity deposit rides the order machinery for its money (subaddress,
    // confirmations, refunds, reorg checks) but is never a bid: it does not
    // move the price unless it is XMR-only, and those are refused in sealed
    // markets at submission.
    if (order.kind === 'lp_add') return this.#settleLpAdd(order, received, txid, height, orderMin)
    // A route order (server/pairs.js) runs every hop at once, or refunds.
    if (order.kind === 'route') return this.pairs.settleRoute(order, received, txid, height, orderMin)

    // Where the buyer placed it, from the op they signed: a terminal order pays
    // the terminal fee on top of the pad fee (docs/fees.md).
    const venue = this.orderVenue(order)

    if (market && market.fillMode === 'sealed' && market.status === 'active') {
      if (venue === VENUE.TERMINAL) {
        return this.#refundOrder(order, received, txid, 'a sealed-bid market does not take terminal orders', height)
      }
      if (received < orderMin) {
        return this.#refundOrder(order, received, txid, 'payment is below the minimum buy', height)
      }
      // A sealed bid clears at the window's price, so filling only part of it
      // would change what the bidder signed for: above the cap it is refunded whole.
      if (this.safety.overCap(received)) {
        return this.#refundOrder(order, received, txid, `payment is above the per-order cap of ${this.safety.maxOrderAtomic} atomic`, height)
      }
      // Same rule for the per-market cap: bids already locked count against
      // it, and a bid that would cross it is refunded whole.
      const room = this.safety.marketHeadroom(market)
      if (room !== null) {
        const locked = bigSum(this.db, "SELECT received_atomic FROM orders WHERE asset_id = ? AND status = 'bid_locked'", market.assetId)
        if (received + locked > room) {
          return this.#refundOrder(order, received, txid, `this bid would take the market past its cap of ${this.safety.maxMarketAtomic} atomic`, height)
        }
      }
      const held = this.safety.holdFills()
      if (held) return { orderId: order.id, status: 'confirming', receivedAtomic: received, halted: true, reason: held }
      this.db
        .prepare(
          "UPDATE orders SET status = 'bid_locked', received_atomic = ?, txid = ?, reason = ? WHERE id = ?",
        )
        .run(
          String(received),
          txid,
          `bid locked; it clears with every other bid when the window closes at height ${market.windowCloses}`,
          order.id,
        )
      return {
        orderId: order.id,
        status: 'bid_locked',
        receivedAtomic: received,
        clearsAtHeight: market.windowCloses,
      }
    }

    if (received < orderMin) {
      return this.#refundOrder(order, received, txid, 'payment is below the minimum buy', height)
    }
    if (market && market.frozen) {
      // Not refunded: during a reorg incident the wallet's own view is the
      // thing in doubt, and refunding against an uncertain ledger could move
      // money twice. The deposit sits until the freeze is resolved; the order
      // remains claimable or refundable by whoever resolves it.
      return { orderId: order.id, status: 'confirming', receivedAtomic: received, frozen: true }
    }
    if (!market || market.status !== 'active') {
      return this.#refundOrder(order, received, txid, 'the market stopped accepting buys', height)
    }
    // Book halted after this order was placed: the deposit waits, unfilled,
    // until the operator resumes. Nothing is lost and nothing new is owed.
    const held = this.safety.holdFills()
    if (held) return { orderId: order.id, status: 'confirming', receivedAtomic: received, halted: true, reason: held }

    // Pricing and applying a fill is the same read-decide-write shape as an
    // exit, against the same numbers, so it takes the same per-market lock.
    // Everything above this point is chain reading, which does not need it.
    const applied = await withLock(`asset:${order.assetId}`, async () => {
      // Priced at the settlement height: a dynamic LP fee is a function of it.
      const current = this.market(order.assetId, height)
      if (!current || current.status !== 'active') return { refund: 'the market stopped accepting buys' }

      // Near XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC only the headroom buys, and
      // the rest goes back as change exactly like the per-order cap. A budget
      // never adds more than itself to the reserve, so the cap holds.
      let budget = this.safety.capDeposit(received)
      const room = this.safety.marketHeadroom(current)
      if (room !== null) {
        if (room < orderMin) return { refund: `the market has reached its cap of ${this.safety.maxMarketAtomic} atomic` }
        if (budget > room) budget = room
      }

      let quote
      try {
        // Above XMRPAD_MAX_ORDER_ATOMIC only the cap buys; #applyBuy returns
        // received - spent as change, so the excess goes back with it.
        // The buyer's rewards tier discounts the platform's part of a curve
        // buy; the creator fee is charged in full whatever the tier.
        // The terminal fee (0 for a pad order) is on top, inside the budget:
        // spentAtomic is the total, so the price limit below includes it.
        quote = {
          ...quoteBuy(current, budget, {
            platformDiscountPct: this.rewards.discountPctFor(order.buyerPk),
            terminalBps: this.terminalBpsFor(venue),
          }),
          orderVenue: venue,
        }
      } catch (err) {
        return { refund: String(err.message ?? err) }
      }

      const execPrice = quote.spentAtomic / quote.unitsOut
      if (order.maxPrice > 0n && execPrice > order.maxPrice) {
        return {
          refund: `price moved to ${execPrice} per unit, above the ${order.maxPrice} limit set in the order`,
        }
      }

      // The whole fill, and the change it owes, commit together or not at all.
      const change = transaction(this.db, () =>
        this.#applyBuy({ market: current, order, quote, height, txid, received }),
      )
      return { quote, change }
    })

    if (applied.refund) return this.#refundOrder(order, received, txid, applied.refund, height)
    if (applied.change) await this.#payIntent(applied.change)
    return {
      orderId: order.id,
      status: 'filled',
      unitsOut: applied.quote.unitsOut,
      spentAtomic: applied.quote.spentAtomic,
      venue: applied.quote.venue,
    }
  }

  #applyBuy({ market, order, quote, height, txid, received }) {
    const refundable = received - quote.spentAtomic
    const padSpent = quote.padSpentAtomic ?? quote.spentAtomic
    let refundPaid = 0n
    let residue = 0n
    // Returning dust costs more in network fees than it is worth, so it is
    // recorded as an unpaid obligation instead of silently absorbed.
    if (refundable > 0n) {
      if (order.refundTo && refundable > this.exitFeeQuote().atomic) refundPaid = refundable
      else residue = refundable
    }

    const nextSold = market.graduated ? market.sold : market.sold + quote.unitsOut
    const nextPoolUnits = market.graduated
      ? quote.nextReserveUnits
      : nextSold >= market.graduateAt
        ? market.supply - market.graduateAt
        : 0n
    const graduated = market.graduated || nextSold >= market.graduateAt

    // Under escrow the money is held apart from the reserve until the launch
    // succeeds. Keeping the two pots separate is what makes a full refund
    // possible later without unwinding a reserve people have traded against.
    const escrowed = market.settlementMode === 'escrow' && market.outcome === ''
    const reserveDelta = quote.nextReserveAtomic - market.reserveAtomic
    // The platform part, split between what the platform keeps and the
    // buyer's referrer, if any. The buyer's cost is the quote either way.
    const referral = this.#routePlatformFee(market, {
      traderPk: order.buyerPk,
      feeAtomic: quote.platformFeeAtomic,
      volumeAtomic: quote.padSpentAtomic ?? quote.spentAtomic,
      height,
      source: 'buy',
    })
    // The terminal fee of a terminal order: platform revenue like the
    // platform part, with the same referral share, recorded as its own source.
    const terminal = this.#routeTerminalFee(market, { traderPk: order.buyerPk, quote, height, source: 'buy' })

    this.db
      .prepare(
        `UPDATE markets SET sold = ?, reserve_atomic = ?, escrow_atomic = ?, pool_units = ?,
           graduated = ?, fees_atomic = ?, residue_atomic = ? WHERE asset_id = ?`,
      )
      .run(
        String(nextSold),
        String(escrowed ? market.reserveAtomic : quote.nextReserveAtomic),
        String(escrowed ? market.escrowAtomic + reserveDelta : market.escrowAtomic),
        String(nextPoolUnits),
        graduated ? 1 : 0,
        String(market.feesAtomic + referral.keptAtomic + terminal.keptAtomic),
        String(market.residueAtomic + residue),
        market.assetId,
      )
    // A pool buy of a market with the dynamic LP fee: its next volatility
    // state and the fee growth per LP share, in this same transaction.
    if (quote.venue === 'pool') this.commitPoolLp(market, quote, { kind: quote.clearingPriceAtomic ? 'sealed' : order.kind === 'balance' ? 'balance-buy' : 'buy', ref: order.id, height })

    this.db
      .prepare(
        `INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(id(), market.assetId, order.buyerPk, order.rho, String(quote.unitsOut), order.id, now())

    // The creator's part, charged on top of the platform's: 'rewards' to
    // holder rewards, everything else to the creator's balance. The
    // platform's own cut is revenue and already sits in fees_atomic.
    //
    // Routed BEFORE the buyer's new units are counted: holder rewards from a
    // trade belong to the holders as they stood before it. The other order
    // paid a buyer part of the rewards its own buy generated (stagenet run 3:
    // the later buyer received 0.000140363 of the 0.000283017 its buy paid).
    const parts = this.#routeCreatorFee(market, quote.creatorPartsAtomic ?? quote.creatorFeeAtomic ?? 0n, height, 'buy')

    // Holder-rewards accounting follows ownership, so it is updated from the
    // notes table rather than from this fill alone: a buyer may hold several
    // notes, and their entitlement tracks the total.
    this.#syncDividendShare(market.assetId, order.buyerPk)

    this.db
      .prepare(
        `INSERT INTO fills (asset_id, kind, venue, units, atomic, price_per_unit, height, created_at)
         VALUES (?, 'buy', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        market.assetId,
        quote.venue,
        String(quote.unitsOut),
        // The market's own price: the pad spend. A terminal fee is a service
        // charge on top and must not move the tape or the candles.
        String(padSpent),
        String(padSpent / quote.unitsOut),
        height,
        now(),
      )

    this.rewards.onBuy({
      ownerPk: order.buyerPk,
      assetId: market.assetId,
      spentAtomic: quote.spentAtomic,
    })

    // The buyer's copy of what they own, signed by us and tied to the Monero
    // transaction that paid for it. Issued inside the fill so a position can
    // never exist without one. A failure here must not void a paid-for fill,
    // so it is recorded rather than thrown.
    try {
      this.receipts.issue({
        market,
        order: { ...order, txid },
        units: quote.unitsOut,
        pricePerUnitAtomic: padSpent / quote.unitsOut,
        paidAtomic: received,
        height,
        // What the token claimed to be, and what its fees were, at the moment
        // this buyer paid. Without it the receipt proves the amount but not
        // the thing it was an amount OF.
        metadataHash: market.metadataHash ?? '',
        // And what this trade actually paid, part by part, signed.
        fees: {
          platformBps: quote.platformBps ?? platformBpsFor(market),
          creatorBps: quote.creatorBps ?? creatorBpsFor(market),
          splits: splitsFor(market),
          platformFeeAtomic: quote.platformFeeAtomic ?? 0n,
          creatorFeeAtomic: quote.creatorFeeAtomic ?? 0n,
          // The LP cut this trade left in the pool (0 on the curve).
          lpBps: quote.lpBps ?? 0n,
          lpFeeAtomic: quote.lpFeeAtomic ?? 0n,
          // A dynamic LP fee's two parts (receipt v7); absent on every other trade.
          ...(quote.lpDynamic ? { lpDynamic: true, baseFeeBps: quote.baseFeeBps, variableFeeBps: quote.variableFeeBps, maxFeeBps: quote.maxFeeBps } : {}),
          parts,
          referral,
          // Where it was placed and the terminal fee it paid on top (v6).
          orderVenue: quote.orderVenue ?? VENUE.PAD,
          terminalBps: quote.terminalBps ?? 0n,
          terminalFeeAtomic: terminal.feeAtomic,
          terminalReferral: terminal,
        },
        // The signed rules version this fill executed under.
        rulesVersion: this.rulesVersion,
      })
    } catch (err) {
      console.error(`[xmrpad] receipt for order ${order.id} could not be issued:`, err.message)
    }

    this.db
      .prepare(
        `UPDATE orders SET status = 'filled', received_atomic = ?, txid = ?, units_filled = ?,
           spent_atomic = ?, refund_atomic = ?, filled_at = ?, reason = ? WHERE id = ?`,
      )
      .run(
        String(received),
        txid,
        String(quote.unitsOut),
        String(quote.spentAtomic),
        String(refundPaid),
        now(),
        residue > 0n
          ? `${residue} atomic units could not be returned economically and is listed as an obligation`
          : '',
        order.id,
      )

    // The change owed back is queued in the outbox as part of the fill, so a
    // crash between the fill and the send cannot lose it. It used to be a
    // fire-and-forget transfer whose failure only edited a reason string.
    // The caller sends it once the fill's transaction has committed.
    if (refundPaid > 0n) {
      return this.outbox.enqueue({
        kind: 'change',
        ref: order.id,
        address: order.refundTo,
        amountAtomic: refundPaid,
      })
    }
    return null
  }

  /** Keep a holder's dividend share equal to the units they actually hold. */
  #syncDividendShare(assetId, ownerPk) {
    const units = bigSum(this.db, 'SELECT units FROM notes WHERE asset_id = ? AND owner_pk = ? AND spent = 0', assetId, ownerPk)
    this.dividends.setUnits({ assetId, ownerPk, units })
  }

  /**
   * Route a collected creator fee according to the market's declared splits.
   *
   * The creator fee is charged on top of the platform's (it used to be carved
   * out of the platform's 1%, and only 'rewards' was ever routed: every other
   * split stayed in operator revenue and the creator was never paid). Now the
   * 'rewards' split is owed to holders (holder rewards) the instant it is
   * collected and 'creator' accrues to the creator's balance, claimable with
   * CREATOR_CLAIM. There is no other destination (no pool split, no
   * buyback); any other stored name was already folded into 'creator' by
   * splitCreatorFee. Rounding crumbs follow splitCreatorFee, never to
   * platform fees. Returns the parts. Must run inside the fill's transaction.
   */
  /**
   * Split a platform fee actually charged into what the platform keeps and
   * the referrer's share (server/referral.js): the market's locked share of
   * the fee, floored, credited to the referrer `traderPk` is bound to. The
   * rounding crumbs stay with the platform, so kept + referrer is exactly
   * the fee. The trader's cost is not touched: this only decides who the
   * platform part belongs to. `kind` 'create' uses the create-fee share.
   * Must run inside the trade's transaction.
   */
  #routePlatformFee(market, { traderPk, feeAtomic, volumeAtomic = 0n, height = 0, kind = 'trade', source = '', revenueSource = 'pad' }) {
    const fee = BigInt(feeAtomic ?? 0n)
    if (kind !== 'create' && this.referralV2Terms) {
      const plan = planReferralFee({ feeAtomic: fee, traderPk, referrerOf: key => this.referrals.referrerOf(key), terms: this.referralV2Terms })
      const revenue = this.revenue.record({ source: revenueSource, assetId: market.assetId, trade: source, traderPk: traderPk ?? '', height, feeAtomic: fee, referralAtomic: plan.referralAtomic })
      for (const a of plan.allocations) this.referrals.credit({ ...a, referredPk: traderPk, assetId: market.assetId, kind, source, height, volumeAtomic, feeAtomic: fee, revenueId: revenue?.id ?? null })
      return { v2: true, bps: this.referralV2Terms.tiersBps.reduce((sum,v) => sum + BigInt(v),0n),
        referrerPk: plan.allocations[0]?.referrerPk ?? '', referrerAtomic: plan.referralAtomic, keptAtomic: plan.keptAtomic,
        tierAtomic: [1,2,3].map(tier => plan.allocations.find(a => a.tier === tier)?.amountAtomic ?? 0n) }
    }
    const bps = kind === 'create' ? referralCreateBpsFor(market) : referralBpsFor(market)
    const referrerPk = traderPk ? this.referrals.referrerOf(traderPk) : null
    const amount = referrerPk ? referralShare(fee, bps) : 0n
    // Platform revenue by source, in the same transaction (server/revenue.js).
    const revenue = this.revenue.record({
      source: kind === 'create' ? 'create' : revenueSource,
      assetId: market.assetId,
      trade: source,
      traderPk: traderPk ?? '',
      height,
      feeAtomic: fee,
      referralAtomic: amount,
    })
    if (amount > 0n) {
      this.referrals.credit({
        referrerPk,
        referredPk: traderPk,
        assetId: market.assetId,
        kind,
        source,
        height,
        volumeAtomic,
        feeAtomic: fee,
        shareBps: bps,
        amountAtomic: amount,
      })
    }
    return { bps, referrerPk: referrerPk ?? '', referrerAtomic: amount, keptAtomic: fee - amount }
  }

  /**
   * Route a quote's terminal fee (0 on a pad trade): platform revenue with
   * the market's referral share, exactly like the platform part, recorded as
   * source 'terminal'. Its volume is not counted again (the platform part's
   * credit already counts the trade). Returns { feeAtomic, keptAtomic,
   * referrerAtomic, ... }. Must run inside the trade's transaction.
   */
  #routeTerminalFee(market, { traderPk, quote, height = 0, source = '' }) {
    const fee = BigInt(quote?.terminalFeeAtomic ?? 0n)
    if (fee <= 0n) return { feeAtomic: 0n, keptAtomic: 0n, referrerAtomic: 0n, referrerPk: '', bps: 0n }
    const r = this.#routePlatformFee(market, { traderPk, feeAtomic: fee, volumeAtomic: 0n, height, source: `terminal-${source}`, revenueSource: 'terminal' })
    return { ...r, feeAtomic: fee }
  }

  #routeCreatorFee(market, fee, height = 0, source = '') {
    // `fee` is the parts a quote already split (curve.js splitCreatorFee), so
    // the routed amounts are exactly the quoted ones; a bare total is split
    // here the same way.
    const parts =
      typeof fee === 'object' && fee !== null
        ? { creator: BigInt(fee.creator ?? 0n), rewards: BigInt(fee.rewards ?? 0n) }
        : splitCreatorFee(BigInt(fee ?? 0n), splitsFor(market))
    const toRewards = parts.rewards
    if (toRewards > 0n) {
      const perUnitBefore = this.dividends.pot(market.assetId).magnifiedPerUnit
      this.dividends.distribute({ assetId: market.assetId, amountAtomic: toRewards })
      // Remember when it arrived and where the per-unit accumulator stood: a
      // claim may not pay out money whose source deposit is not yet final (see
      // submitClaim).
      this.db
        .prepare(
          `INSERT INTO dividend_inflows (asset_id, height, amount_atomic, per_unit_before, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(market.assetId, height, String(toRewards), String(perUnitBefore), now())
    }
    const toCreator = parts.creator
    if (toCreator > 0n) {
      this.creatorFees.credit({ assetId: market.assetId, height, amountAtomic: toCreator, source })
    }
    return parts
  }

  /**
   * Refund an order's deposit. The order moves to 'refunding' and the refund
   * is queued in ONE transaction before any money moves, so no settlement pass
   * (they select only awaiting_payment, bid_locked or filled) can pick it up a
   * second time, and a crash leaves an intent the outbox will settle. Before
   * this, the status changed only after the send, and a crash or a lost wallet
   * response in between refunded the same deposit again on the next tick.
   */
  async #refundOrder(order, received, txid, reason, height = null) {
    const marked = transaction(this.db, () => {
      // At most REFUNDS_PER_MARKET_PER_HEIGHT per market per block (red team
      // H2): a guaranteed-refund order is otherwise a free, unbounded way to
      // make the book build transactions. Over the cap the order simply waits
      // for a later height; it stays awaiting_payment and nothing is lost.
      if (height !== null && order.refundTo) {
        const done = this.db
          .prepare('SELECT COUNT(*) AS n FROM orders WHERE asset_id = ? AND refund_height = ?')
          .get(order.assetId, height).n
        if (done >= REFUNDS_PER_MARKET_PER_HEIGHT) {
          this.db
            .prepare('UPDATE orders SET reason = ? WHERE id = ?')
            .run(
              `${reason}; refund queued: this market already refunded ${done} order(s) at height ${height}, so it waits for the next block`,
              order.id,
            )
          return { result: { orderId: order.id, status: 'refund_deferred', reason } }
        }
      }
      const m = this.#markRefund(order, received, txid, reason)
      if (m.intent && height !== null) {
        this.db.prepare('UPDATE orders SET refund_height = ? WHERE id = ?').run(height, order.id)
      }
      return m
    })
    if (!marked.intent) return marked.result
    const result = await this.#payIntent(marked.intent)
    const status = { sent: 'refunded', refused: 'refunding', uncertain: 'refund_uncertain' }[result.status] ?? 'refunding'
    return { orderId: order.id, status, refundAtomic: marked.intent.amountAtomic, reason }
  }

  /**
   * The synchronous half of a refund: decide, mark and enqueue. Must run inside
   * a transaction. Returns { result } when no payment is due, or { intent }.
   */
  #markRefund(order, received, txid, reason) {
    if (!order.refundTo) {
      this.db
        .prepare(
          `UPDATE orders SET status = 'refund_blocked', received_atomic = ?, txid = ?, reason = ?
           WHERE id = ?`,
        )
        .run(String(received), txid, `${reason}; no refund address was given in the order`, order.id)
      return { result: { orderId: order.id, status: 'refund_blocked', reason } }
    }
    // The live exit fee, not the 0.0005 constant (red team H1): the book pays
    // the real network fee for this send, so the constant kept the difference
    // from the buyer on one side and subsidised the chain on the other.
    const payable = received - this.exitFeeQuote().atomic
    if (payable <= 0n) {
      this.db
        .prepare(
          `UPDATE orders SET status = 'refund_blocked', received_atomic = ?, txid = ?, reason = ?
           WHERE id = ?`,
        )
        .run(String(received), txid, `${reason}; the amount is too small to refund on chain`, order.id)
      return { result: { orderId: order.id, status: 'refund_blocked', reason } }
    }
    // Guarded by the status the caller read, so an order already moved on by
    // anyone else is never refunded on stale information.
    const moved = this.db
      .prepare(
        `UPDATE orders SET status = 'refunding', received_atomic = ?, txid = ?, refund_atomic = '0',
           reason = ? WHERE id = ? AND status = ?`,
      )
      .run(String(received), txid, reason, order.id, order.status)
    if (moved.changes !== 1) {
      return { result: { orderId: order.id, status: 'skipped', reason: 'the order changed before its refund' } }
    }
    const intent = this.outbox.enqueue({
      kind: 'refund',
      ref: order.id,
      address: order.refundTo,
      amountAtomic: payable,
    })
    return { intent }
  }

  // ---------- selling ----------

  /**
   * Selling is the one path where two requests can destroy money.
   *
   * Every exit reads the market, awaits the chain height, and then writes back
   * a reserve computed from what it read. Run ten at once and all ten read the
   * same reserve, all ten pay out against it, and the last write wins: the
   * drill measured ten exits paying out 1.7x the reserve while the ledger
   * recorded a single exit's worth. The lock makes the read, the decision and
   * the write one indivisible step per market. Different markets never wait on
   * each other.
   */
  async submitExit(opBytes, auth = {}) {
    const parsed = verifyOpOr400(opBytes)
    if (parsed.opcode !== OPCODE.EXIT) throw new HttpError(400, 'that is not an exit op')
    this.safety.allowlist.assertOp(parsed)
    const guard = await this.#guard(parsed, auth)
    return withLock(`asset:${hex(parsed.fields.assetId)}`, () => this.#submitExitLocked(parsed, guard))
  }

  /**
   * Account protections on an op that moves value the book holds for its key
   * (server/protections.js). Null with XMRPAD_ACCOUNTS off. `auth.secondFactor`
   * is the proof from the x-xmrpad-second-factor header, bound to the op's
   * digest; it never touches the op bytes, so signatures and receipts are
   * exactly what they were.
   */
  async #guard(parsed, auth) {
    return this.protections ? this.protections.guardOp(parsed, auth?.secondFactor ?? null) : null
  }

  async #submitExitLocked(parsed, guard = null) {
    const f = parsed.fields
    const assetId = hex(f.assetId)
    const ownerPk = hex(f.ownerPk)
    const rho = hex(f.rho)
    // Two configured daemons disagreeing about the chain: no money leaves.
    this.safety.assertMoneyOut()

    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    if (market.frozen) {
      // The one guard that must hold above all others: an exit pays real
      // Monero out of a reserve that a reorg may have hollowed. Notes keep;
      // they can exit after a human confirms the reserve is real.
      throw new HttpError(409, `this market is frozen: ${market.frozenReason}`)
    }
    if (market.settlementMode === 'escrow' && market.outcome === '') {
      throw new HttpError(
        409,
        `this launch is still in escrow: holdings cannot be sold until it reaches its goal of ${market.goalUnits} units or its deadline passes and everyone is refunded`,
      )
    }
    if (market.outcome === 'failed') {
      throw new HttpError(409, 'this launch failed and every buyer was refunded, so there is nothing to sell')
    }

    const noteRow = this.db
      .prepare('SELECT * FROM notes WHERE owner_pk = ? AND rho = ? AND asset_id = ?')
      .get(ownerPk, rho, assetId)
    if (!noteRow) throw new HttpError(404, 'no note of yours matches that identifier')
    const note = toNote(noteRow)
    if (note.spent) throw new HttpError(409, 'that note is already spent')
    if (note.units !== f.value) {
      throw new HttpError(400, `the op claims a note of ${f.value} units; the book holds ${note.units}`)
    }
    if (f.unitsToSell !== note.units) {
      throw new HttpError(
        400,
        'this version sells a whole note at a time. Each buy creates its own note, so sell the notes you want to exit.',
      )
    }

    const expected = spendMarkerFor(unhex(rho), unhex(ownerPk))
    if (!markersEqual(expected, f.spendMarker)) {
      throw new HttpError(400, 'the spend marker is not the one this note derives')
    }
    const markerHex = hex(expected)
    if (this.db.prepare('SELECT 1 FROM spend_markers WHERE marker = ?').get(markerHex)) {
      throw new HttpError(409, 'that note is already spent')
    }

    // The reorg double-spend guard. Read the deposit's confirmations LIVE from
    // the wallet, never from the stored order: the attack is precisely that
    // the stored view stops being true.
    await this.#assertDepositFinal(noteRow.order_id)

    const height = await this.wallet.height()
    if (f.notAfterHeight > 0n && BigInt(height) > f.notAfterHeight) {
      throw new HttpError(409, `this exit expired at height ${f.notAfterHeight}; the chain is at ${height}`)
    }

    const payout = await this.#vetAddress(f.payoutTo)
    if (!payout.ok) throw new HttpError(400, `payout address rejected: ${payout.reason}`)

    // Re-read after the await. The lock keeps other exits out, but a buy
    // settling in the watcher moves the same numbers, and pricing an exit off a
    // market that has since changed is the bug this whole section exists to
    // prevent.
    const fresh = this.market(assetId, height)
    if (!fresh) throw new HttpError(404, 'no such market')
    // The live exit fee, not quoteSell's constant default. This argument was
    // missing from the day the fee meter shipped: the meter learned, health
    // reported, and every real exit still charged the 0.0005 constant — the
    // hostile drill's own numbers showed 97 exits taking exactly 97 x 0.0005
    // while each payout cost ~0.0018 in network fees.
    // A terminal sell (venue signed into the op) pays the terminal fee on the
    // gross on top of the pad fee; payoutAtomic is net of it, so the signed
    // floor below includes it.
    const venue = f.venue ?? VENUE.PAD
    const quote = quoteSell(fresh, note.units, this.exitFeeQuote().atomic, { terminalBps: this.terminalBpsFor(venue), withdrawalBps: this.withdrawals.bps })
    if (!quote.payable) {
      throw new HttpError(409, 'the proceeds do not cover the exit fee, so this exit would pay nothing')
    }
    if (f.minProceeds > 0n && quote.payoutAtomic < f.minProceeds) {
      throw new HttpError(
        409,
        `the exit would pay ${quote.payoutAtomic}, below the ${f.minProceeds} floor set in the op`,
      )
    }
    if (quote.grossAtomic > fresh.reserveAtomic) {
      throw new HttpError(500, 'the reserve cannot cover this exit; it has been recorded, not paid')
    }

    // Every write the exit makes, and the payout it owes, commit as ONE
    // transaction. Before this they were five separate writes and then a send:
    // a crash in between left an exit 'pending' forever, its note spent and its
    // holder unpaid, never retried and never counted. Now either nothing of the
    // exit exists, or all of it does including a queued payout the outbox will
    // settle.
    const exitId = id()
    transaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO exits (id, asset_id, owner_pk, units, gross_atomic, fee_atomic, payout_atomic,
             payout_to, status, op_hex, created_at, payout_attempts)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0)`,
        )
        .run(
          exitId,
          assetId,
          ownerPk,
          String(note.units),
          String(quote.grossAtomic),
          String(quote.exitFeeAtomic),
          String(quote.payoutAtomic),
          f.payoutTo,
          hex(parsed.raw),
          now(),
        )

      const spent = this.db.prepare('UPDATE notes SET spent = 1 WHERE id = ? AND spent = 0').run(note.id)
      if (spent.changes !== 1) throw new HttpError(409, 'that note is already spent')
      // Selling stops future accrual. Entitlement already earned survives, which
      // is what the correction in the dividend ledger is for.
      this.#syncDividendShare(assetId, ownerPk)
      this.db
        .prepare('INSERT INTO spend_markers (marker, asset_id, created_at) VALUES (?, ?, ?)')
        .run(markerHex, assetId, now())

      const nextSold = fresh.graduated ? fresh.sold : fresh.sold - note.units
      const nextPoolUnits = fresh.graduated ? quote.nextReserveUnits : 0n
      // The seller's referrer, if any, takes its share of the platform part;
      // the exit fee is the network's and is never shared.
      const referral = this.#routePlatformFee(fresh, {
        traderPk: ownerPk,
        feeAtomic: quote.platformFeeAtomic,
        volumeAtomic: quote.grossAtomic,
        height,
        source: 'sell',
      })
      const terminal = this.#routeTerminalFee(fresh, { traderPk: ownerPk, quote, height, source: 'sell' })
      this.db
        .prepare(
          `UPDATE markets SET sold = ?, reserve_atomic = ?, pool_units = ?, fees_atomic = ?
           WHERE asset_id = ?`,
        )
        .run(
          String(nextSold),
          String(quote.nextReserveAtomic),
          String(nextPoolUnits),
          String(fresh.feesAtomic + referral.keptAtomic + terminal.keptAtomic + quote.exitFeeAtomic),
          assetId,
        )
      if (quote.venue === 'pool') this.commitPoolLp(fresh, quote, { kind: 'sell', ref: exitId, height })
      // Every sell, curve or pool, pays the creator part (curve sells paid
      // nothing before 2026-10-14). The seller's units are already out of the
      // holder-rewards ledger above, so a seller earns nothing from its own
      // sell.
      this.#routeCreatorFee(fresh, quote.creatorPartsAtomic ?? quote.creatorFeeAtomic ?? 0n, height, 'sell')

      this.db
        .prepare(
          `INSERT INTO fills (asset_id, kind, venue, units, atomic, price_per_unit, height, created_at)
           VALUES (?, 'sell', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          assetId,
          quote.venue,
          String(note.units),
          String(quote.grossAtomic),
          String(quote.grossAtomic / note.units),
          height,
          now(),
        )

      this.protections?.commitPayout(guard, { kind: 'exit', ref: exitId, address: f.payoutTo, amountAtomic: quote.payoutAtomic })
      this.withdrawals.record({ kind: 'exit', ref: exitId, ownerPk, quote: this.withdrawals.quote(quote.netAtomic, { networkFeeAtomic: quote.exitFeeAtomic }), height, opHex: hex(parsed.raw), address: f.payoutTo })
      this.outbox.enqueue({
        kind: 'exit',
        ref: exitId,
        address: f.payoutTo,
        amountAtomic: quote.payoutAtomic,
      })
    })

    const result = await this.#payIntent({
      kind: 'exit',
      ref: exitId,
      address: f.payoutTo,
      amountAtomic: quote.payoutAtomic,
    })
    const row = this.db.prepare('SELECT status, txid, reason FROM exits WHERE id = ?').get(exitId)

    return {
      exitId,
      status: row.status,
      reason: row.reason,
      units: note.units,
      grossAtomic: quote.grossAtomic,
      exitFeeAtomic: quote.exitFeeAtomic,
      payoutAtomic: quote.payoutAtomic,
      payoutTo: f.payoutTo,
      txid: result.status === 'sent' ? result.txid : '',
      venue: quote.venue,
      orderVenue: venue,
      terminalBps: quote.terminalBps,
      terminalFeeAtomic: quote.terminalFeeAtomic,
      withdrawalFeeAtomic: quote.withdrawalFeeAtomic ?? 0n,
      withdrawalReceipt: this.withdrawals.receipt('exit', exitId),
    }
  }

  /**
   * A note may be sold only once the deposit that minted it is final: at least
   * EXIT_FINALITY_CONFIRMATIONS deep, read from the wallet now.
   *
   * Every way a note is minted (a continuous fill, a sealed-window clearing, an
   * escrow fill, an on-ramped late fill) goes through #applyBuy with an order,
   * so the order's own subaddress is always where its deposit is.
   *
   * The deposit counts as the strongest transfers on that subaddress that add
   * up to what the order recorded as received; the weakest of those sets how
   * deep it is. If the subaddress no longer holds what the fill recorded, the
   * deposit was reorganised away or never real, and the note is not sellable at
   * all until a human has looked.
   */
  async #assertDepositFinal(orderId) {
    // A note bought from an in-app balance names its balance buy, not an
    // order: final once every deposit that was not final when it was bought
    // is (server/balances.js). Without balances on, no such id is accepted.
    if (isBalanceFunding(orderId)) {
      if (!this.balances) throw new HttpError(409, 'the deposit behind this note cannot be found, so it cannot be sold until an operator reviews it')
      return this.balances.assertFundingFinal(orderId)
    }
    const row = orderId ? this.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) : null
    if (!row) {
      throw new HttpError(409, 'the deposit behind this note cannot be found, so it cannot be sold until an operator reviews it')
    }
    const order = toOrder(row)
    const transfers = (await this.wallet.incomingFor(order.addressIndex))
      .slice()
      .sort((a, b) => b.confirmations - a.confirmations)
    let covered = 0n
    let weakest = null
    for (const t of transfers) {
      if (covered >= order.receivedAtomic) break
      covered += t.amount
      weakest = t.confirmations
    }
    if (order.receivedAtomic <= 0n || covered < order.receivedAtomic) {
      throw new HttpError(
        409,
        'the deposit that paid for this note is no longer on chain as the book recorded it (a chain ' +
          'reorganisation can do this), so the note cannot be sold until an operator reviews it',
      )
    }
    if (weakest >= this.exitFinality) return
    const blocks = this.exitFinality - weakest
    throw new HttpError(
      409,
      `this note becomes sellable once the deposit that paid for it has ${this.exitFinality} ` +
        `confirmations; it has ${weakest}, so about ${blocks} more block${blocks === 1 ? '' : 's'} ` +
        `(roughly ${blocks * 2} minutes). The wait protects every holder from a deposit being reorganised away after it is paid out.`,
    )
  }

  // ---------- liquidity (server/amm.js) ----------
  //
  // A market's pool after graduation is a Uniswap v2 style constant-product
  // pool. Swaps were always here (curve.js); this section adds providers.
  //
  //   add     LP_ADD op -> subaddress -> deposit confirms -> shares
  //           two-sided: a whole note plus XMR at the pool ratio
  //           XMR only:  part of the XMR is swapped first ("zap")
  //   remove  LP_REMOVE op -> XMR paid out like an exit, units become a note
  //           (or are sold into the pool too, with zapOut)
  //
  // The depth the pool opened with is locked for ever (LOCKED_OWNER), so a
  // provider can only ever withdraw what providers put in, and the holders'
  // exits always have the opening depth to sell against.

  /**
   * The pool's share ledger, with the opening depth minted to the locked owner
   * the first time anything needs it. Must run inside a transaction when
   * `write` is set. Returns the share count to price against.
   */
  #lpShares(market, { write = false } = {}) {
    if (market.lpShares > 0n) return market.lpShares
    const s0 = initialShares({ reserveAtomic: market.reserveAtomic, poolUnits: market.poolUnits })
    if (write) {
      this.db.prepare("UPDATE markets SET lp_shares = ? WHERE asset_id = ? AND lp_shares = '0'").run(String(s0), market.assetId)
      this.db
        .prepare(
          `INSERT OR IGNORE INTO lp_positions (asset_id, owner_pk, lp_rho, shares, order_id, created_at, updated_at)
           VALUES (?, ?, '', ?, NULL, ?, ?)`,
        )
        .run(market.assetId, LOCKED_OWNER, String(s0), now(), now())
    }
    return s0
  }

  /** Why a market cannot take liquidity right now, or null. */
  #poolClosedReason(market) {
    if (!market) return 'no such market'
    if (market.status !== 'active') return `this market is ${market.status.replace('_', ' ')}`
    if (market.frozen) return `this market is frozen: ${market.frozenReason}`
    if (!market.graduated) {
      return 'this market is still on its bonding curve; its pool opens when it graduates'
    }
    if (market.settlementMode === 'escrow' && market.outcome !== 'succeeded') {
      return market.outcome === 'failed' ? 'this launch failed and was refunded' : 'this launch is still in escrow'
    }
    if (market.reserveAtomic === 0n || market.poolUnits === 0n) return 'the pool is empty'
    return null
  }

  /** Public read: the pool, its depth and its share ledger. */
  pool(assetId) {
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    const closed = this.#poolClosedReason(market)
    const open = market.graduated && market.reserveAtomic > 0n && market.poolUnits > 0n
    const total = open ? this.#lpShares(market) : 0n
    // Summed in JS: shares can pass 2^53, where a SQL SUM read as a JS number throws.
    const providerRows = this.db
      .prepare("SELECT shares FROM lp_positions WHERE asset_id = ? AND owner_pk != ? AND shares != '0'")
      .all(assetId, LOCKED_OWNER)
    const providers = { n: providerRows.length }
    const providerShares = providerRows.reduce((sum, r) => sum + BigInt(r.shares), 0n)
    return {
      assetId,
      open,
      acceptingLiquidity: closed === null,
      closedReason: closed,
      reserveAtomic: market.reserveAtomic,
      poolUnits: market.poolUnits,
      spotAtomic: open ? spotPrice(market) : 0n,
      totalShares: total,
      lockedShares: total - providerShares,
      providerShares,
      providers: Number(providers.n ?? 0),
      platformFeeBps: platformBpsFor(market),
      // The creator part a pool trade pays: the creator's own (curve.js
      // poolCreatorBpsFor; clamped only on a legacy market with an LP cut).
      creatorFeeBps: poolCreatorBpsFor(market),
      // No LP cut on markets created now (owner decision 2026-10-16). A
      // market created with one locked at 25 bps keeps it in this reserve.
      liquidityFeeBps: poolTermsFor(market).lpBps,
      swapFeeBps: platformBpsFor(market) + poolTermsFor(market).lpBps + poolCreatorBpsFor(market),
      // The LP fee now and the most it can be (a dynamic market's variable
      // part moves with recent trades), and every LP fee this pool has kept.
      ...(poolLpFeeTermsFor(market) ? { lpFee: poolLpFeeNow(market), lpFeesKeptAtomic: poolLpState(this.db, assetId).lpFeesAtomic } : {}),
      zapAllowed: market.fillMode !== 'sealed',
      note: poolLpFeeTermsFor(market)
        ? 'Swap fees: the platform fee goes to the operator, the creator part to the creator or holder rewards as chosen at launch, and the LP fee (a base rate chosen at launch plus a variable part that rises with recent price moves) stays in the pool: every share, the team\'s seed included, redeems for more. The depth the pool opened with is locked for ever and belongs to no one.'
        : lpBpsFor(market) > 0n
          ? `Swap fees: the platform fee goes to the operator, the creator part to the creator or holder rewards as chosen at launch, and ${Number(lpBpsFor(market)) / 100}% of every swap stays in the pool for its liquidity providers: this market locked that LP cut when it was created (markets created now have none). The depth the pool opened with is locked for ever and belongs to no one.`
          : 'Swap fees: the platform fee goes to the operator and the creator part to the creator or holder rewards, as chosen at launch. No fee stays in the pool: liquidity providers earn no fee share; pools are seeded by the team. The depth the pool opened with is locked for ever and belongs to no one.',
    }
  }

  /** Every position a key holds, valued at the current pool. */
  lpPositionsOf(ownerPk) {
    const rows = this.db
      .prepare("SELECT * FROM lp_positions WHERE owner_pk = ? AND shares != '0' ORDER BY created_at")
      .all(String(ownerPk))
    return rows.map((r) => {
      const market = this.market(r.asset_id)
      const shares = BigInt(r.shares)
      const value = market
        ? positionValue({
            reserveAtomic: market.reserveAtomic,
            poolUnits: market.poolUnits,
            totalShares: market.lpShares,
            shares,
          })
        : { atomic: 0n, units: 0n }
      return {
        assetId: r.asset_id,
        ownerPk: r.owner_pk,
        lpRho: r.lp_rho,
        shares,
        orderId: r.order_id,
        valueAtomic: value.atomic,
        valueUnits: value.units,
        shareOfPoolBps: market && market.lpShares > 0n ? (shares * 10_000n) / market.lpShares : 0n,
        // LP fees (XMR) attributed to this position so far, on a market with
        // the dynamic LP fee; already inside valueAtomic. Never a rate.
        ...(market && poolLpFeeTermsFor(market)
          ? (() => {
              const e = positionFeesEarned(this.db, { assetId: r.asset_id, ownerPk: r.owner_pk, lpRho: r.lp_rho, shares })
              return { lpFeesEarnedAtomic: e.atomic, lpFeesTracked: e.tracked }
            })()
          : {}),
      }
    })
  }

  /** Preview a deposit. `units` > 0 previews two-sided, otherwise XMR only. */
  quoteLpAdd(assetId, atomic, units = 0n) {
    const market = this.market(assetId)
    const closed = this.#poolClosedReason(market)
    if (closed) throw new HttpError(409, closed)
    const S = this.#lpShares(market)
    const args = { reserveAtomic: market.reserveAtomic, poolUnits: market.poolUnits, totalShares: S }
    let q
    try {
      q =
        BigInt(units) > 0n
          ? addTwoSided({ ...args, atomicIn: atomic, unitsIn: units })
          : addZap({ ...args, atomicIn: atomic, ...this.#zapTerms(market) })
    } catch (err) {
      throw new HttpError(400, String(err.message ?? err))
    }
    // XMR needed to pair a given number of units, for a form that starts from
    // the note.
    const atomicForUnits =
      BigInt(units) > 0n ? (BigInt(units) * market.reserveAtomic + market.poolUnits - 1n) / market.poolUnits : null
    return {
      mode: BigInt(units) > 0n ? 'two-sided' : 'zap',
      ...q,
      atomicForUnits,
      shareOfPoolBps: (q.shares * 10_000n) / q.nextTotalShares,
      exitFeeAtomic: this.exitFeeQuote().atomic,
    }
  }

  /** Preview a withdrawal at the current pool. */
  quoteLpRemove(assetId, shares, zapOut = false) {
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    if (market.lpShares === 0n) throw new HttpError(409, 'this pool has no providers yet')
    let r
    try {
      r = this.#removeMath(market, BigInt(shares), zapOut)
    } catch (err) {
      throw new HttpError(400, String(err.message ?? err))
    }
    const exitFee = this.exitFeeQuote().atomic
    const q = this.withdrawals.quote(r.totalAtomic, { networkFeeAtomic: exitFee })
    return { ...r, exitFeeAtomic: exitFee, ...q }
  }

  /**
   * What a zap's swap is priced with: the market's base terms, and on a market
   * with the dynamic LP fee a swap function that adds the variable part for
   * each candidate size (curve.js poolBuyFor), so a zap pays exactly what a
   * pool buy of its swap would.
   */
  #zapTerms(market) {
    const terms = poolTermsFor(market)
    if (!poolLpFeeTermsFor(market)) return terms
    return { ...terms, swapFill: (s, at = {}) => poolBuyFor(market, s, at) }
  }

  #removeMath(market, shares, zapOut) {
    const out = removeShares({
      reserveAtomic: market.reserveAtomic,
      poolUnits: market.poolUnits,
      totalShares: market.lpShares,
      shares,
    })
    let sell = null
    let nextReserve = out.nextReserveAtomic
    let nextUnits = out.nextPoolUnits
    if (zapOut && out.unitsOut > 0n) {
      // An ordinary pool sell of the withdrawn units, at every fee the market
      // locked (its dynamic LP fee included), against the pool as the
      // withdrawal left it.
      sell = poolSellFor(market, out.unitsOut, { reserveAtomic: nextReserve, reserveUnits: nextUnits })
      nextReserve = sell.nextReserveAtomic
      nextUnits = sell.nextReserveUnits
    }
    return {
      shares,
      zapOut,
      atomicOut: out.atomicOut,
      unitsOut: out.unitsOut,
      sell,
      totalAtomic: out.atomicOut + (sell ? sell.netAtomic : 0n),
      unitsToNote: zapOut ? 0n : out.unitsOut,
      platformFeeAtomic: sell ? sell.platformFeeAtomic : 0n,
      creatorFeeAtomic: sell ? sell.creatorFeeAtomic : 0n,
      creatorPartsAtomic: sell ? sell.creatorPartsAtomic : { creator: 0n, rewards: 0n, pool: 0n },
      ...(sell?.lpDynamic ? { lpDynamic: true, lpFeeAtomic: sell.lpFeeAtomic, baseFeeBps: sell.baseFeeBps, variableFeeBps: sell.variableFeeBps, maxFeeBps: sell.maxFeeBps } : {}),
      nextReserveAtomic: nextReserve,
      nextPoolUnits: nextUnits,
      nextTotalShares: out.nextTotalShares,
    }
  }

  /**
   * A deposit must be worth receiving. Two Monero network fees come out of it
   * — one to send the XMR in, one to send the excess back — and a position
   * whose whole XMR side is smaller than those two can never be withdrawn
   * economically. Measured on a private chain, a 13.7 bps round-trip loss is
   * normal; what this refuses is the dust at the other end.
   */
  #minLpAtomic() {
    return this.exitFeeQuote().atomic * 2n
  }

  /**
   * Step 1 of a deposit: verify the op and the note it spends, then hand out a
   * subaddress. Nothing is spent yet; the note is checked again when the XMR
   * confirms, and a note sold in the meantime turns the deposit into a refund.
   */
  async submitLpAdd(opBytes, auth = {}) {
    const parsed = verifyOpOr400(opBytes)
    if (parsed.opcode !== OPCODE.LP_ADD) throw new HttpError(400, 'that is not a liquidity deposit op')
    this.safety.allowlist.assertOp(parsed)
    // Spends a note when it carries one (classifyOp): freeze and second factor.
    await this.#guard(parsed, auth)
    const f = parsed.fields
    const assetId = hex(f.assetId)
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    const closed = this.#poolClosedReason(market)
    if (closed) throw new HttpError(409, closed)
    this.#assertMoneyIn()
    this.safety.assertMarketRoom(market)

    const ownerPk = hex(f.ownerPk)
    const lpRho = hex(f.lpRho)
    const twoSided = f.noteValue > 0n
    if (!twoSided && market.fillMode === 'sealed') {
      throw new HttpError(
        409,
        'this market clears trades in sealed windows, so an XMR-only deposit (which has to swap) is refused; deposit a note with its XMR instead',
      )
    }
    if (
      this.db.prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?').get(ownerPk, lpRho) ||
      this.db.prepare('SELECT 1 FROM lp_positions WHERE owner_pk = ? AND lp_rho = ?').get(ownerPk, lpRho)
    ) {
      throw new HttpError(409, 'that position identifier is already used; generate a new one')
    }

    if (f.refundTo) {
      const check = await this.#vetAddress(f.refundTo)
      if (!check.ok) throw new HttpError(400, `refund address rejected: ${check.reason}`)
    }

    let noteRho = ''
    if (twoSided) {
      noteRho = hex(f.noteRho)
      const row = this.db
        .prepare('SELECT * FROM notes WHERE owner_pk = ? AND rho = ? AND asset_id = ?')
        .get(ownerPk, noteRho, assetId)
      if (!row) throw new HttpError(404, 'no note of yours matches that identifier')
      const note = toNote(row)
      if (note.spent) throw new HttpError(409, 'that note is already spent')
      if (note.units !== f.noteValue) {
        throw new HttpError(400, `the op claims a note of ${f.noteValue} units; the book holds ${note.units}`)
      }
      const expected = spendMarkerFor(unhex(noteRho), unhex(ownerPk))
      if (!markersEqual(expected, f.spendMarker)) {
        throw new HttpError(400, 'the spend marker is not the one this note derives')
      }
      // Units from a deposit that could still be reorganised away must not
      // become pool depth other people trade against.
      await this.#assertDepositFinal(row.order_id)
    }

    const height = await this.wallet.height()
    if (BigInt(height) > f.notAfterHeight) {
      throw new HttpError(409, `this deposit op expired at height ${f.notAfterHeight}; the chain is at ${height}`)
    }
    const minLp = this.#minLpAtomic()
    if (minLp > this.minBuyQuote().atomic && !twoSided) {
      // Zap deposits have no note, so this is the only place the floor is
      // visible before a subaddress is created. Two-sided deposits are judged
      // at settlement on the note's actual value.
      throw new HttpError(
        400,
        `an XMR-only deposit has to pay a network fee to arrive and another to return what the pool ratio does not need, so it must be worth more than ${minLp} atomic units at today's fees`,
      )
    }
    const sub = await this.wallet.createSubaddress(`lp-${market.symbol}`)
    const orderId = id()
    const minBuy = this.minBuyQuote()
    try {
      this.db
        .prepare(
          `INSERT INTO orders (id, asset_id, buyer_pk, rho, max_price, refund_to, account_index,
             address_index, subaddress, status, created_height, expires_height, op_hex, min_atomic, created_at,
             kind, lp_note_rho, lp_note_units, lp_min_shares)
           VALUES (?, ?, ?, ?, '0', ?, ?, ?, ?, 'awaiting_payment', ?, ?, ?, ?, ?, 'lp_add', ?, ?, ?)`,
        )
        .run(
          orderId,
          assetId,
          ownerPk,
          lpRho,
          f.refundTo,
          sub.accountIndex,
          sub.addressIndex,
          sub.address,
          height,
          height + ORDER_TTL_BLOCKS,
          hex(parsed.raw),
          String(minBuy.atomic),
          now(),
          noteRho,
          String(f.noteValue),
          String(f.minShares),
        )
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err.message ?? err))) {
        throw new HttpError(409, 'a deposit already exists for that position identifier')
      }
      throw err
    }

    const S = this.#lpShares(market)
    const pairAtomic = twoSided
      ? (f.noteValue * market.reserveAtomic + market.poolUnits - 1n) / market.poolUnits
      : null
    return {
      orderId,
      assetId,
      kind: 'lp_add',
      mode: twoSided ? 'two-sided' : 'zap',
      payTo: sub.address,
      minAtomic: minBuy.atomic,
      // For a two-sided deposit, the XMR that pairs the note at today's ratio.
      // Send more and the excess comes back; send less and part of the note
      // comes back as a new note.
      pairAtomic,
      totalSharesNow: S,
      confirmationsRequired: this.depositConfirmations,
      withdrawableAfterConfirmations: this.exitFinality,
      expiresHeight: height + ORDER_TTL_BLOCKS,
      currentHeight: height,
      uriTemplate: moneroUri(sub.address, pairAtomic),
      note: twoSided
        ? 'Send the XMR side to this address. Shares are minted at the pool ratio when it confirms; anything either side did not need is returned.'
        : 'Send XMR to this address. Part of it buys units through the pool, the rest is added beside them.',
    }
  }

  async #settleLpAdd(order, received, txid, height, orderMin) {
    if (received < orderMin) {
      return this.#refundOrder(order, received, txid, 'payment is below the minimum deposit', height)
    }
    // A liquidity deposit mints shares against the whole amount, so it is not
    // split at the cap: above XMRPAD_MAX_ORDER_ATOMIC it is refunded whole.
    if (this.safety.overCap(received)) {
      return this.#refundOrder(order, received, txid, `deposit is above the per-order cap of ${this.safety.maxOrderAtomic} atomic`, height)
    }
    const peek = this.market(order.assetId)
    if (peek && peek.frozen) {
      return { orderId: order.id, status: 'confirming', receivedAtomic: received, frozen: true }
    }
    const held = this.safety.holdFills()
    if (held) return { orderId: order.id, status: 'confirming', receivedAtomic: received, halted: true, reason: held }
    const minLp = this.#minLpAtomic()

    const applied = await withLock(`asset:${order.assetId}`, async () => {
      const market = this.market(order.assetId, height)
      const closed = this.#poolClosedReason(market)
      if (closed) return { refund: closed }

      let note = null
      if (order.lpNoteUnits > 0n) {
        const row = this.db
          .prepare('SELECT * FROM notes WHERE owner_pk = ? AND rho = ? AND asset_id = ?')
          .get(order.buyerPk, order.lpNoteRho, order.assetId)
        note = row ? toNote(row) : null
        if (!note || note.spent || note.units !== order.lpNoteUnits) {
          return { refund: 'the note named in this deposit was spent or changed before the XMR arrived' }
        }
      }

      const S = this.#lpShares(market)
      const args = { reserveAtomic: market.reserveAtomic, poolUnits: market.poolUnits, totalShares: S }
      let q
      try {
        q = note
          ? addTwoSided({ ...args, atomicIn: received, unitsIn: note.units })
          : addZap({ ...args, atomicIn: received, ...this.#zapTerms(market) })
      } catch (err) {
        return { refund: String(err.message ?? err) }
      }
      if (order.lpMinShares > 0n && q.shares < order.lpMinShares) {
        return {
          refund: `the pool moved: this deposit would mint ${q.shares} shares, below the ${order.lpMinShares} floor set in the op`,
        }
      }
      const worth =
        order.lpNoteUnits > 0n ? (q.usedUnits * market.reserveAtomic) / market.poolUnits : q.usedAtomic
      if (worth < minLp) {
        return {
          refund: `the position this deposit would mint is worth ${worth} atomic units of XMR, which does not cover the network fee to withdraw it again (${minLp})`,
        }
      }
      // Shares are minted against the whole deposit, so like the per-order
      // cap, one that would take the market past its cap is refunded whole.
      const room = this.safety.marketHeadroom(market)
      if (room !== null && q.nextReserveAtomic - market.reserveAtomic > room) {
        return { refund: `this deposit would take the market past its cap of ${this.safety.maxMarketAtomic} atomic` }
      }

      const change = transaction(this.db, () => this.#applyLpAdd({ market, order, note, q, height, txid, received }))
      return { q, change }
    })

    if (applied.refund) return this.#refundOrder(order, received, txid, applied.refund, height)
    if (applied.change) await this.#payIntent(applied.change)
    return {
      orderId: order.id,
      status: 'filled',
      kind: 'lp_add',
      shares: applied.q.shares,
      usedAtomic: applied.q.usedAtomic,
      usedUnits: applied.q.usedUnits,
    }
  }

  #applyLpAdd({ market, order, note, q, height, txid, received }) {
    this.#lpShares(market, { write: true })

    if (note) {
      const spent = this.db.prepare('UPDATE notes SET spent = 1 WHERE id = ? AND spent = 0').run(note.id)
      if (spent.changes !== 1) throw new Error('the note was spent while the deposit settled')
      const marker = hex(spendMarkerFor(unhex(note.rho), unhex(order.buyerPk)))
      this.db
        .prepare('INSERT OR IGNORE INTO spend_markers (marker, asset_id, created_at) VALUES (?, ?, ?)')
        .run(marker, market.assetId, now())
    }

    // Whatever XMR the shares did not need. Returned on chain when it is worth
    // more than the send costs, otherwise listed as an obligation.
    const exitFee = this.exitFeeQuote().atomic
    let refundIntent = null
    let residue = 0n
    let refundPaid = 0n
    let refundFee = 0n
    if (q.refundAtomic > 0n) {
      if (order.refundTo && q.refundAtomic > exitFee) {
        refundPaid = q.refundAtomic - exitFee
        refundFee = exitFee
      } else residue = q.refundAtomic
    }

    // A zap's swap is a pool buy by the depositor's key, so its platform part
    // is shared with that key's referrer like any other trade.
    const referral = this.#routePlatformFee(market, {
      traderPk: order.buyerPk,
      feeAtomic: q.platformFeeAtomic ?? 0n,
      volumeAtomic: q.swap?.spentAtomic ?? 0n,
      height,
      source: 'zap',
    })
    this.db
      .prepare(
        `UPDATE markets SET reserve_atomic = ?, pool_units = ?, lp_shares = ?, fees_atomic = ?, residue_atomic = ?
         WHERE asset_id = ?`,
      )
      .run(
        String(q.nextReserveAtomic),
        String(q.nextPoolUnits),
        String(q.nextTotalShares),
        String(market.feesAtomic + referral.keptAtomic + refundFee),
        String(market.residueAtomic + residue),
        market.assetId,
      )
    // The zap's swap paid the dynamic LP fee to the shares that stood before
    // this deposit; the new shares are minted after it and earn none of it.
    if (q.lpDynamic) this.commitPoolLp(market, q, { kind: 'zap-in', ref: order.id, height, totalShares: q.nextTotalShares - q.shares })

    if (q.swap) {
      // The zap's swap is an ordinary pool buy: it moved the price, so the tape
      // and the charts must show it.
      this.db
        .prepare(
          `INSERT INTO fills (asset_id, kind, venue, units, atomic, price_per_unit, height, created_at)
           VALUES (?, 'buy', 'pool', ?, ?, ?, ?, ?)`,
        )
        .run(
          market.assetId,
          String(q.swap.unitsOut),
          String(q.swap.spentAtomic),
          String(q.swap.spentAtomic / q.swap.unitsOut),
          height,
          now(),
        )
      this.#routeCreatorFee(market, q.creatorPartsAtomic ?? q.creatorFeeAtomic ?? 0n, height, 'zap')
    }

    this.db
      .prepare(
        `INSERT INTO lp_positions (asset_id, owner_pk, lp_rho, shares, order_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(market.assetId, order.buyerPk, order.rho, String(q.shares), order.id, now(), now())
    // Fee-growth mark: this position is attributed only LP fees from trades after now.
    if (poolLpFeeTermsFor(market) && hasPoolLpSchema(this.db)) markPosition(this.db, { assetId: market.assetId, ownerPk: order.buyerPk, lpRho: order.rho })

    // Units the shares did not need come back as a note the same key can
    // spend. Its identifier is derived, so the browser can find it without
    // being told: sha256("XPAD-LP-CHANGE-V1" || lpRho).
    if (q.changeUnits > 0n) {
      this.db
        .prepare(
          `INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(id(), market.assetId, order.buyerPk, lpChangeRho(order.rho), String(q.changeUnits), order.id, now())
    }
    if (note || q.changeUnits > 0n) this.#syncDividendShare(market.assetId, order.buyerPk)

    const lpEvent = this.db
      .prepare(
        `INSERT INTO lp_events (asset_id, kind, owner_pk, shares, atomic, units, height, created_at)
         VALUES (?, 'add', ?, ?, ?, ?, ?, ?)`,
      )
      .run(market.assetId, order.buyerPk, String(q.shares), String(q.usedAtomic), String(q.usedUnits), height, now())

    this.db
      .prepare(
        `UPDATE orders SET status = 'filled', received_atomic = ?, txid = ?, units_filled = ?,
           spent_atomic = ?, refund_atomic = ?, lp_shares = ?, filled_at = ?, reason = ? WHERE id = ?`,
      )
      .run(
        String(received),
        txid,
        String(q.usedUnits),
        String(received - q.refundAtomic),
        String(refundPaid),
        String(q.shares),
        now(),
        residue > 0n ? `${residue} atomic units could not be returned economically and is listed as an obligation` : '',
        order.id,
      )

    if (refundPaid > 0n) {
      refundIntent = this.outbox.enqueue({
        kind: 'change',
        ref: order.id,
        address: order.refundTo,
        amountAtomic: refundPaid,
      })
    }
    return refundIntent
  }

  /**
   * A position's proof of inclusion in the published liability root, the way a
   * note has one. The Solana answer to "who can withdraw this pool position"
   * is an NFT minted to the provider's key; there is no token here, so the
   * claim is a signed leaf under a root published long before a recovery, and
   * the holder's key is what moves it.
   */
  lpProof(assetId, ownerPk, lpRho) {
    const proof = this.receipts.proofFor(ownerPk, `lp:${lpRho}`)
    if (!proof) return null
    if (proof.note.assetId !== assetId) return null
    const position = this.db
      .prepare('SELECT shares FROM lp_positions WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ?')
      .get(assetId, ownerPk, lpRho)
    return {
      assetId,
      ownerPk,
      lpRho,
      shares: position ? BigInt(position.shares) : 0n,
      units: BigInt(proof.note.units),
      leaf: proof.leaf,
      proof: proof.path,
      root: proof.root,
      leafCount: proof.leafCount,
      withdrawals: this.db
        .prepare('SELECT COUNT(*) AS n FROM lp_removals WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ?')
        .get(assetId, ownerPk, lpRho).n,
      note: 'The units figure is what this position is owed at a recovery. Verify it against a liability root published before the recovery began; a root that agrees only with itself proves nothing.',
    }
  }

  /** Withdraw shares. Paid like an exit, under the same per-market lock. */
  async submitLpRemove(opBytes, auth = {}) {
    const parsed = verifyOpOr400(opBytes)
    if (parsed.opcode !== OPCODE.LP_REMOVE) throw new HttpError(400, 'that is not a withdrawal op')
    this.safety.allowlist.assertOp(parsed)
    const guard = await this.#guard(parsed, auth)
    return withLock(`asset:${hex(parsed.fields.assetId)}`, () => this.#submitLpRemoveLocked(parsed, guard))
  }

  async #submitLpRemoveLocked(parsed, guard = null) {
    const f = parsed.fields
    const assetId = hex(f.assetId)
    const ownerPk = hex(f.ownerPk)
    const lpRho = hex(f.lpRho)
    const newRho = hex(f.newRho)

    this.safety.assertMoneyOut()
    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    if (market.frozen) throw new HttpError(409, `this market is frozen: ${market.frozenReason}`)

    const position = this.db
      .prepare('SELECT * FROM lp_positions WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ?')
      .get(assetId, ownerPk, lpRho)
    if (!position) throw new HttpError(404, 'no liquidity position of yours matches that identifier')
    const held = BigInt(position.shares)
    if (f.shares > held) throw new HttpError(409, `the position holds ${held} shares; the op withdraws ${f.shares}`)

    if (
      this.db.prepare('SELECT 1 FROM lp_removals WHERE owner_pk = ? AND new_rho = ?').get(ownerPk, newRho) ||
      this.db.prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?').get(ownerPk, newRho) ||
      this.db.prepare('SELECT 1 FROM lp_positions WHERE owner_pk = ? AND lp_rho = ?').get(ownerPk, newRho)
    ) {
      throw new HttpError(409, 'that withdrawal was already made, or its new note identifier is in use')
    }

    const payout = await this.#vetAddress(f.payoutTo)
    if (!payout.ok) throw new HttpError(400, `payout address rejected: ${payout.reason}`)

    // Derived, never chosen: the book recomputes it, so nobody can dodge the
    // double-spend set by inventing a marker for a position.
    const markerHex = hex(lpSpendMarkerFor(unhex(lpRho), unhex(ownerPk)))
    if (this.db.prepare('SELECT 1 FROM spend_markers WHERE marker = ?').get(markerHex)) {
      throw new HttpError(409, 'that position has already been withdrawn')
    }

    // The XMR behind the position must be past any reorg seen on Monero
    // before any of it is paid out, the same rule as a note's exit.
    await this.#assertDepositFinal(position.order_id)

    const height = await this.wallet.height()
    if (BigInt(height) > f.notAfterHeight) {
      throw new HttpError(409, `this withdrawal expired at height ${f.notAfterHeight}; the chain is at ${height}`)
    }

    const fresh = this.market(assetId, height)
    if (fresh.frozen) throw new HttpError(409, `this market is frozen: ${fresh.frozenReason}`)
    let r
    try {
      r = this.#removeMath(fresh, f.shares, f.zapOut)
    } catch (err) {
      throw new HttpError(400, String(err.message ?? err))
    }
    const exitFee = this.exitFeeQuote().atomic
    const withdrawal = this.withdrawals.quote(r.totalAtomic, { networkFeeAtomic: exitFee })
    const payoutAtomic = withdrawal.payoutAtomic
    if (payoutAtomic <= 0n) {
      throw new HttpError(409, 'the XMR side does not cover the network fee to send it; withdraw more shares or use zap-out')
    }
    if (f.minAtomic > 0n && payoutAtomic < f.minAtomic) {
      throw new HttpError(409, `the withdrawal would pay ${payoutAtomic}, below the ${f.minAtomic} floor set in the op`)
    }
    if (!f.zapOut && f.minUnits > 0n && r.unitsOut < f.minUnits) {
      throw new HttpError(409, `the withdrawal would return ${r.unitsOut} units, below the ${f.minUnits} floor set in the op`)
    }

    const exitId = id()
    const removalId = id()
    transaction(this.db, () => {
      const left = held - f.shares
      const moved = this.db
        .prepare(
          `UPDATE lp_positions SET shares = ?, updated_at = ?
           WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ? AND shares = ?`,
        )
        .run(String(left), now(), assetId, ownerPk, lpRho, String(held))
      if (moved.changes !== 1) throw new HttpError(409, 'the position changed; try again')
      // LP fees attributed to the withdrawn shares stay counted as earned.
      if (hasPoolLpSchema(this.db)) settleMarkFor(this.db, { assetId, ownerPk, lpRho, shares: f.shares })

      // A zap-out sells into the pool under the provider's key.
      const referral = this.#routePlatformFee(fresh, {
        traderPk: ownerPk,
        feeAtomic: r.platformFeeAtomic ?? 0n,
        volumeAtomic: r.sell?.grossAtomic ?? 0n,
        height,
        source: 'zap-out',
      })
      this.db
        .prepare(
          `UPDATE markets SET reserve_atomic = ?, pool_units = ?, lp_shares = ?, fees_atomic = ? WHERE asset_id = ?`,
        )
        .run(
          String(r.nextReserveAtomic),
          String(r.nextPoolUnits),
          String(r.nextTotalShares),
          String(fresh.feesAtomic + referral.keptAtomic + exitFee),
          assetId,
        )
      // The zap-out's sell paid the dynamic LP fee to the shares left after the withdrawal.
      if (r.sell?.lpDynamic) this.commitPoolLp(fresh, r.sell, { kind: 'zap-out', ref: removalId, height, totalShares: r.nextTotalShares })
      // A zap-out sells into the pool, so it pays the creator fee like a sell.
      this.#routeCreatorFee(fresh, r.creatorPartsAtomic ?? r.creatorFeeAtomic ?? 0n, height, 'zap-out')

      if (r.unitsToNote > 0n) {
        this.db
          .prepare(
            `INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
          )
          .run(id(), assetId, ownerPk, newRho, String(r.unitsToNote), position.order_id, now())
        this.#syncDividendShare(assetId, ownerPk)
      }
      if (r.sell) {
        this.db
          .prepare(
            `INSERT INTO fills (asset_id, kind, venue, units, atomic, price_per_unit, height, created_at)
             VALUES (?, 'sell', 'pool', ?, ?, ?, ?, ?)`,
          )
          .run(assetId, String(r.unitsOut), String(r.sell.grossAtomic), String(r.sell.grossAtomic / r.unitsOut), height, now())
      }

      this.db
        .prepare(
          `INSERT INTO exits (id, asset_id, owner_pk, units, gross_atomic, fee_atomic, payout_atomic,
             payout_to, status, op_hex, created_at, payout_attempts, kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0, 'lp_remove')`,
        )
        .run(
          exitId,
          assetId,
          ownerPk,
          String(r.sell ? r.unitsOut : 0n),
          String(r.totalAtomic),
          String(exitFee),
          String(payoutAtomic),
          f.payoutTo,
          hex(parsed.raw),
          now(),
        )
      this.db
        .prepare(
          `INSERT INTO lp_removals (id, asset_id, owner_pk, lp_rho, new_rho, shares, atomic_out, units_out, zap_out,
             exit_id, height, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          removalId,
          assetId,
          ownerPk,
          lpRho,
          newRho,
          String(f.shares),
          String(r.atomicOut),
          String(r.unitsOut),
          f.zapOut ? 1 : 0,
          exitId,
          height,
          now(),
        )
      this.db
        .prepare(
          `INSERT INTO lp_events (asset_id, kind, owner_pk, shares, atomic, units, height, created_at)
           VALUES (?, 'remove', ?, ?, ?, ?, ?, ?)`,
        )
        .run(assetId, ownerPk, String(f.shares), String(r.atomicOut), String(r.unitsOut), height, now())
      // Withdrawal is a spend of the position, recorded in the same public
      // marker set as a note's so one audit covers both.
      this.db
        .prepare('INSERT OR IGNORE INTO spend_markers (marker, asset_id, created_at) VALUES (?, ?, ?)')
        .run(markerHex, assetId, now())
      this.protections?.commitPayout(guard, { kind: 'exit', ref: exitId, address: f.payoutTo, amountAtomic: payoutAtomic })
      this.withdrawals.record({ kind: 'exit', ref: exitId, ownerPk, quote: withdrawal, height, opHex: hex(parsed.raw), address: f.payoutTo })
      this.outbox.enqueue({ kind: 'exit', ref: exitId, address: f.payoutTo, amountAtomic: payoutAtomic })
    })

    const result = await this.#payIntent({ kind: 'exit', ref: exitId, address: f.payoutTo, amountAtomic: payoutAtomic })
    const row = this.db.prepare('SELECT status, txid, reason FROM exits WHERE id = ?').get(exitId)
    return {
      removalId,
      exitId,
      status: row.status,
      reason: row.reason,
      shares: f.shares,
      sharesLeft: held - f.shares,
      atomicOut: r.atomicOut,
      unitsOut: r.unitsOut,
      zapOut: f.zapOut,
      noteUnits: r.unitsToNote,
      newRho: r.unitsToNote > 0n ? newRho : '',
      exitFeeAtomic: exitFee,
      payoutAtomic,
      withdrawalFeeAtomic: withdrawal.withdrawalFeeAtomic,
      withdrawalReceipt: this.withdrawals.receipt('exit', exitId),
      payoutTo: f.payoutTo,
      txid: result.status === 'sent' ? result.txid : '',
    }
  }

  // ---------- dividends ----------

  /**
   * Settle a signed dividend claim.
   *
   * Deliberately pull rather than push. Pushing costs a Monero network fee per
   * holder, which for a small holder is worth more than the dividend itself —
   * distributing it would destroy the value it was meant to deliver. A claim
   * lets each holder decide when their accrual is worth a transaction.
   */
  async submitClaim(opBytes, auth = {}) {
    const parsed = verifyOpOr400(opBytes)
    if (parsed.opcode !== OPCODE.CLAIM) throw new HttpError(400, 'that is not a claim op')
    this.withdrawals.assertMinimum(parsed.fields.minProceeds)
    this.safety.allowlist.assertOp(parsed)
    const guard = await this.#guard(parsed, auth)
    const f = parsed.fields
    const assetId = hex(f.assetId)
    const ownerPk = hex(f.ownerPk)

    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    // Holder rewards on an escrow launch are a cut of fees that a failed launch
    // refunds to the buyers, so none of it is paid until the launch succeeds
    // (V-DIVESC1; creator fees are held the same way).
    if (market.settlementMode === 'escrow' && market.outcome !== 'succeeded') {
      throw new HttpError(
        409,
        market.outcome === 'failed'
          ? 'this launch failed and every buyer was refunded, so it has no rewards to claim'
          : 'this launch is still in escrow; holder rewards can be claimed once it succeeds',
      )
    }
    this.safety.assertMoneyOut()

    const height = await this.wallet.height()
    if (f.notAfterHeight > 0n && BigInt(height) > f.notAfterHeight) {
      throw new HttpError(409, `this claim expired at height ${f.notAfterHeight}; the chain is at ${height}`)
    }

    const payout = await this.#vetAddress(f.payoutTo)
    if (!payout.ok) throw new HttpError(400, `payout address rejected: ${payout.reason}`)

    // The floor defaults to the live exit fee, because a claim worth less than
    // the network fee to send it is a loss dressed as a payment. The live
    // quote, not the fallback constant, which can be 12x what a payout costs.
    const floor = f.minProceeds > 0n ? f.minProceeds : this.exitFeeQuote().atomic

    // The reorg hold, for dividends. Dividend money is a cut of buy fees, and a
    // buy's deposit is only final after EXIT_FINALITY_CONFIRMATIONS. Without
    // this, an attacker holding an old (final) note could make a large deposit,
    // claim their share of its fee at once, and reorganise the deposit away,
    // keeping the dividend for money they never paid.
    //
    // So this holder's accrual from inflows not yet final is held back. The
    // bound is strict: the per-unit growth since the first unfinal inflow,
    // times every unit this holder held at ANY point since then (unspent notes
    // plus notes exited since), plus one for rounding. A holder who sold after
    // the inflow is still bounded, because their exited units are counted.
    // What is held stays claimable once the deposits behind it are final.
    const finalGap = this.exitFinality - this.depositConfirmations
    const firstUnfinal = this.db
      .prepare(
        `SELECT per_unit_before, created_at FROM dividend_inflows
         WHERE asset_id = ? AND height > ? ORDER BY rowid ASC LIMIT 1`,
      )
      .get(assetId, height - finalGap)
    let heldBack = 0n
    if (firstUnfinal) {
      const unspent = bigSum(
        this.db,
        'SELECT units FROM notes WHERE asset_id = ? AND owner_pk = ? AND spent = 0',
        assetId,
        ownerPk,
      )
      const exitedSince = bigSum(
        this.db,
        'SELECT units FROM exits WHERE asset_id = ? AND owner_pk = ? AND created_at >= ?',
        assetId,
        ownerPk,
        firstUnfinal.created_at,
      )
      heldBack = this.dividends.accrualBound({
        assetId,
        perUnitSince: BigInt(firstUnfinal.per_unit_before),
        units: BigInt(unspent ?? 0) + BigInt(exitedSince ?? 0),
      })
    }
    const claimableNow = this.dividends.claimable(assetId, ownerPk)
    const releasable = claimableNow > heldBack ? claimableNow - heldBack : 0n
    if (claimableNow > 0n && releasable < floor) {
      throw new HttpError(
        409,
        `up to ${heldBack} atomic units of your holder rewards come from trades whose deposits are not yet final ` +
          `(${this.exitFinality} confirmations) and are held until then, which leaves ${releasable} ` +
          `claimable now, under the ${floor} floor. Try again in up to ${finalGap} blocks.`,
      )
    }

    // The dividend solvency guard, finally reachable (red team M1): it existed
    // in dividends.js but no caller ever passed what is held, so it never ran.
    // What backs this pot is everything the book holds (hot wallet plus an
    // observed vault) less everything else it owes. If that is less than the
    // pot owes, the pot is not backed and no claim is paid from it.
    const info = await this.wallet.info()
    const liabilities = this.liabilitiesAtomic()
    const cover = this.custody.coverage({
      hotBalanceAtomic: info.balanceAtomic ?? info.unlockedAtomic,
      liabilitiesAtomic: liabilities,
    })
    const potOwed = this.dividends.totalOwed(assetId)
    // An unread vault makes the total unknown; refuse rather than guess.
    const heldForPot = cover === null ? -1n : cover.heldAtomic - (liabilities - potOwed)

    // The claim and its queued payout commit together, so a crash can neither
    // debit a holder with no payment owed nor owe a payment with no debit.
    let claim
    try {
      claim = transaction(this.db, () => {
        // Single use and short-lived (red team M3): the nonce is recorded in
        // the same transaction as the claim, so a claim that does not commit
        // does not burn it, and the expiry is mandatory and bounded.
        this.dividends.admitClaim({
          assetId,
          ownerPk,
          nonce: hex(f.nonce),
          notAfterHeight: f.notAfterHeight,
          height,
        })
        const c = this.dividends.claim({
          assetId,
          ownerPk,
          address: f.payoutTo,
          minAtomic: floor,
          maxAtomic: releasable,
          heldAtomic: heldForPot < 0n ? 0n : heldForPot,
        })
        const withdrawal = this.withdrawals.assertPayable(this.withdrawals.quote(c.amount, { legacyNetworkCharged: false }), f.minProceeds)
        const withdrawalReceipt = this.withdrawals.record({ kind: 'dividend', ref: c.id, ownerPk, quote: withdrawal, height, opHex: hex(parsed.raw), address: f.payoutTo })
        this.protections?.commitPayout(guard, { kind: 'dividend', ref: c.id, address: f.payoutTo, amountAtomic: withdrawal.payoutAtomic })
        this.outbox.enqueue({ kind: 'dividend', ref: c.id, address: f.payoutTo, amountAtomic: withdrawal.payoutAtomic })
        return { ...c, amount: withdrawal.payoutAtomic, grossAtomic: c.amount, withdrawalReceipt }
      })
    } catch (err) {
      throw new HttpError(err.status ?? 400, String(err.message ?? err))
    }

    const result = await this.#payIntent({
      kind: 'dividend',
      ref: claim.id,
      address: f.payoutTo,
      amountAtomic: claim.amount,
    })
    if (result.status === 'sent') {
      return {
        claimId: claim.id,
        status: 'paid',
        amountAtomic: claim.amount,
        grossAtomic: claim.grossAtomic,
        withdrawalReceipt: claim.withdrawalReceipt,
        payoutTo: f.payoutTo,
        txid: result.txid,
      }
    }
    if (result.status === 'refused') {
      // Provably nothing left, so the same signed op may be resubmitted.
      this.dividends.releaseClaimNonce({ ownerPk, nonce: hex(f.nonce) })
      // The wallet refused before building anything, so nothing left: the
      // entitlement was given back by #applyPayoutResult and can be claimed
      // again. Only this case restores a claim.
      throw new HttpError(503, `the payout could not be sent and your claim was restored: ${result.reason}`)
    }
    // Anything else may have paid. Restoring the claim here is exactly how a
    // lost wallet response used to pay a holder twice, so it is NOT restored:
    // the payment is looked up in the wallet on every tick, and a human
    // settles it if it never appears.
    throw new HttpError(
      502,
      `the outcome of this payout is unknown (claim ${claim.id}). It is under review and will be ` +
        'confirmed from the wallet or settled by an operator. Do not resubmit this claim.',
    )
  }

  /**
   * A creator takes their fee balance. The same rules as a dividend claim
   * (submitClaim): a signed CREATOR_CLAIM op with a single-use nonce and a
   * mandatory, bounded expiry; a minimum below which nothing is sent; money
   * from deposits that are not yet final held back; the claim, its debit and
   * its queued payout committed together; paid through the outbox.
   *
   * Only a key that holds or has held the creator role can claim: the key the
   * market published as identity.creator.pubkey at creation, or one the role
   * was handed to (creator-transfer.js), each for the earnings credited while
   * it held the role. The op names its own signer, so a valid signature by any
   * other key is refused here, before anything is recorded.
   */
  async submitCreatorClaim(opBytes, auth = {}) {
    const parsed = verifyOpOr400(opBytes)
    if (parsed.opcode !== OPCODE.CREATOR_CLAIM) throw new HttpError(400, 'that is not a creator claim op')
    this.withdrawals.assertMinimum(parsed.fields.minProceeds)
    this.safety.allowlist.assertOp(parsed)
    const guard = await this.#guard(parsed, auth)
    const f = parsed.fields
    const assetId = hex(f.assetId)
    const creatorPk = hex(f.ownerPk)

    const market = this.market(assetId)
    if (!market) throw new HttpError(404, 'no such market')
    const published = market.identity?.creator?.pubkey ?? ''
    if (!published) {
      throw new HttpError(409, 'this market published no creator key, so it has no creator earnings to claim')
    }
    // The key that holds the creator role, or one that held it and keeps what
    // was credited before its handover (creator-transfer.js). A key a
    // handover is still waiting to give the role to has no epoch yet.
    if (!this.creatorTransfers.epochs(assetId, published).some((e) => e.pk === creatorPk)) {
      throw new HttpError(
        403,
        'this claim is not signed by the creator key: neither the key this market published at launch nor one its creator role ' +
          'has been handed to (a key a handover is still waiting to give the role to cannot claim until the handover takes effect)',
      )
    }
    this.safety.assertMoneyOut()
    if (market.frozen) throw new HttpError(409, `this market is frozen: ${market.frozenReason}`)

    const height = await this.wallet.height()
    if (f.notAfterHeight > 0n && BigInt(height) > f.notAfterHeight) {
      throw new HttpError(409, `this claim expired at height ${f.notAfterHeight}; the chain is at ${height}`)
    }

    const payout = await this.#vetAddress(f.payoutTo)
    if (!payout.ok) throw new HttpError(400, `payout address rejected: ${payout.reason}`)

    // A claim worth less than the network fee to send it is a loss dressed
    // as a payment. Measured against the live exit fee, not the fallback.
    const floor = f.minProceeds > 0n ? f.minProceeds : this.exitFeeQuote().atomic

    // The balance must be backed: what the book holds, less everything else
    // it owes, must cover what this creator is owed. An unread vault makes the
    // total unknown, so the claim is refused rather than guessed.
    const info = await this.wallet.info()
    const liabilities = this.liabilitiesAtomic()
    const cover = this.custody.coverage({
      hotBalanceAtomic: info.balanceAtomic ?? info.unlockedAtomic,
      liabilitiesAtomic: liabilities,
    })

    let claim
    try {
      claim = transaction(this.db, () => {
        // Nonce recorded in the same transaction, so a claim that does not
        // commit does not burn it. Shares the dividend claim's nonce ledger:
        // a nonce is single-use per key, whichever kind of claim spent it.
        this.dividends.admitClaim({
          assetId,
          ownerPk: creatorPk,
          nonce: hex(f.nonce),
          notAfterHeight: f.notAfterHeight,
          height,
        })
        // Read inside the transaction: a concurrent claim has already debited.
        const fresh = this.market(assetId)
        // Only this key's share: what was credited while it held the role,
        // less what it has claimed. Another key's balance is never paid here.
        const mine = this.creatorEntitlements(fresh, height).find((e) => e.pk === creatorPk)
        const owed = mine?.owedAtomic ?? 0n
        const coverAtomic = cover === null ? 0n : cover.heldAtomic - (liabilities - owed)
        const c = this.creatorFees.claim({
          assetId,
          creatorPk,
          address: f.payoutTo,
          minAtomic: floor,
          heldBackAtomic: mine?.heldBackAtomic ?? 0n,
          coverAtomic: coverAtomic < 0n ? 0n : coverAtomic,
          owedAtomic: owed,
        })
        const withdrawal = this.withdrawals.assertPayable(this.withdrawals.quote(c.amount, { legacyNetworkCharged: false }), f.minProceeds)
        const withdrawalReceipt = this.withdrawals.record({ kind: 'creator', ref: c.id, ownerPk: creatorPk, quote: withdrawal, height, opHex: hex(parsed.raw), address: f.payoutTo })
        this.protections?.commitPayout(guard, { kind: 'creator', ref: c.id, address: f.payoutTo, amountAtomic: withdrawal.payoutAtomic })
        this.outbox.enqueue({ kind: 'creator', ref: c.id, address: f.payoutTo, amountAtomic: withdrawal.payoutAtomic })
        return { ...c, amount: withdrawal.payoutAtomic, grossAtomic: c.amount, withdrawalReceipt }
      })
    } catch (err) {
      throw new HttpError(err.status ?? 400, String(err.message ?? err))
    }

    const result = await this.#payIntent({
      kind: 'creator',
      ref: claim.id,
      address: f.payoutTo,
      amountAtomic: claim.amount,
    })
    if (result.status === 'sent') {
      return {
        claimId: claim.id,
        status: 'paid',
        amountAtomic: claim.amount,
        heldBackAtomic: claim.heldBackAtomic,
        grossAtomic: claim.grossAtomic,
        withdrawalReceipt: claim.withdrawalReceipt,
        payoutTo: f.payoutTo,
        txid: result.txid,
      }
    }
    if (result.status === 'refused') {
      // Nothing left the wallet: the balance was restored by
      // #applyPayoutResult, and the same signed op may be sent again.
      this.dividends.releaseClaimNonce({ ownerPk: creatorPk, nonce: hex(f.nonce) })
      throw new HttpError(503, `the payout could not be sent and your balance was restored: ${result.reason}`)
    }
    throw new HttpError(
      502,
      `the outcome of this payout is unknown (claim ${claim.id}). It is under review and will be ` +
        'confirmed from the wallet or settled by an operator. Do not resubmit this claim.',
    )
  }

  // ---------- XMR referral payouts ----------

  /**
   * Has this key been used on the book: any order (an LP deposit is an order
   * too), any note, exit or liquidity position, or any market it launched as
   * identity.creator.pubkey. A referral binding is refused once it has.
   */
  keyHasTraded(pk) {
    const q = (sql) => this.db.prepare(sql).get(pk)
    return Boolean(
      q('SELECT 1 FROM orders WHERE buyer_pk = ? LIMIT 1') ||
        q('SELECT 1 FROM notes WHERE owner_pk = ? LIMIT 1') ||
        q('SELECT 1 FROM exits WHERE owner_pk = ? LIMIT 1') ||
        q('SELECT 1 FROM lp_positions WHERE owner_pk = ? LIMIT 1') ||
        (hasPairSchema(this.db) && q('SELECT 1 FROM pair_positions WHERE owner_pk = ? LIMIT 1')) ||
        q("SELECT 1 FROM markets WHERE json_extract(identity_json, '$.creator.pubkey') = ? LIMIT 1"),
    )
  }

  /**
   * Bind a key to its referrer: a REFERRAL_BIND op signed by the referred key
   * itself. Once, before the key's first trade, never changed, never to
   * itself. Moves no money, so it is not gated on money-out.
   */
  async submitReferralBind(opBytes) {
    const parsed = verifyOpOr400(opBytes)
    if (parsed.opcode !== OPCODE.REFERRAL_BIND) throw new HttpError(400, 'that is not a referral binding op')
    this.safety.allowlist.assertOp(parsed)
    const f = parsed.fields
    const referredPk = hex(f.referredPk)
    const referrerPk = hex(f.referrerPk)
    const height = await this.wallet.height()
    if (BigInt(height) > f.notAfterHeight) {
      throw new HttpError(409, `this referral binding expired at height ${f.notAfterHeight}; the chain is at ${height}`)
    }
    if (f.notAfterHeight - BigInt(height) > BigInt(CLAIM_MAX_EXPIRY_BLOCKS)) {
      throw new HttpError(400, `a referral binding may expire at most ${CLAIM_MAX_EXPIRY_BLOCKS} blocks ahead`)
    }
    try {
      return transaction(this.db, () =>
        this.referrals.bind({
          referredPk,
          referrerPk,
          nonce: hex(f.nonce),
          notAfterHeight: f.notAfterHeight,
          height,
          digest: hex(opDigest(parsed.raw, parsed.bodyLen)),
          opHex: hex(parsed.raw),
          // Read in the same transaction as the insert, so no first trade
          // can land in between.
          hasTraded: this.keyHasTraded(referredPk),
        }),
      )
    } catch (err) {
      throw new HttpError(err.status ?? 400, String(err.message ?? err))
    }
  }

  /** Per market, which referral inflows may not be paid yet (see Referrals.heldByAsset). */
  #referralHolds(referrerPk, height) {
    const blocked = new Set()
    for (const m of this.db.prepare("SELECT asset_id, settlement_mode, outcome, frozen FROM markets").all()) {
      // Held while an escrow is UNDECIDED. A failed one voided its trade
      // shares already; what is left there is the create-fee share, and the
      // create fee is never refunded, so holding it would strand a real
      // balance as a liability for ever (audit V-RF7).
      const undecided = m.settlement_mode === 'escrow' && m.outcome !== 'succeeded' && m.outcome !== 'failed'
      if (undecided || m.frozen === 1) blocked.add(m.asset_id)
    }
    const finalGap = this.exitFinality - this.depositConfirmations
    return this.referrals.heldByAsset(referrerPk, height - finalGap, blocked)
  }

  /** A referrer's dashboard: its code, who it referred, what it earned and may claim. */
  async referralDashboard(referrerPk) {
    const pk = String(referrerPk ?? '').trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk)) throw new HttpError(400, 'referrer must be a 64-hex ed25519 public key')
    const height = await this.wallet.height()
    const { owed, held } = this.#referralHolds(pk, height)
    const owedAtomic = [...owed.values()].reduce((t, v) => t + v, 0n)
    const heldAtomic = [...held.values()].reduce((t, v) => t + v, 0n)
    const stats = this.referrals.stats(pk)
    return {
      referrerPk: pk,
      code: this.rewards.aliases.aliasFor(pk) ?? this.rewards.codeFor(pk),
      generatedCode: this.rewards.codeFor(pk),
      customAlias: this.rewards.aliases.aliasFor(pk),
      referredKeys: this.referrals.referredCount(pk),
      ...stats,
      earnedAtomic: this.referrals.earnedAtomic(pk),
      claimedAtomic: this.referrals.claimedAtomic(pk),
      owedAtomic,
      heldBackAtomic: heldAtomic,
      claimableAtomic: owedAtomic - heldAtomic,
      withdrawalQuote: this.withdrawals.quote(owedAtomic - heldAtomic, { legacyNetworkCharged: false }),
      claimFloorAtomic: this.exitFeeQuote().atomic,
      platformShareBps: this.referralPlatformShareBps,
      createShareBps: this.referralCreateShareBps,
      height,
      ...(this.referralV2Terms ? { version: 2, tiers: this.referrals.tierStats(pk).map((t,i) => ({ ...t, shareBps: BigInt(this.referralV2Terms.tiersBps[i]) })) } : {}),
      payouts: this.referrals.payouts(pk).map(p => ({ ...p, withdrawalReceipt: this.withdrawals.receipt('referral', p.id) })),
      note: this.referralV2Terms ? 'You earn a share of the fees your network pays when they trade and withdraw: L1 24.5%, L2 7%, L3 3.5% of platform fees. Creator trading fees and deposits are never shared. Intentional on-chain claims pay the withdrawal fee and a separate network charge. Each key binds once; own accounts may form a chain, but cycles and rebinding are refused. Create-fee referrals remain separate. Unfinal and undecided-escrow earnings remain held.' :
        `A key bound to you pays you ${this.referralPlatformShareBps / 100n}% of the platform fee on every trade it signs and ` +
        `${this.referralCreateShareBps / 100n}% of the create fee it pays, out of the platform's cut; it pays nothing extra. ` +
        'Each market keeps the shares in force when it was created. A binding is per key: a wallet that uses a new key per order binds each one. ' +
        `Money from deposits with fewer than ${this.exitFinality} confirmations, and from escrow launches not yet decided, is held until then.`,
    }
  }

  /**
   * A referrer takes its XMR balance across every market: a signed
   * REFERRAL_CLAIM, the creator claim's rules (single-use nonce, bounded
   * expiry, the live exit-fee floor, unfinal money held back, backed or
   * refused, debit and outbox intent in one transaction).
   */
  async submitReferralClaim(opBytes, auth = {}) {
    const parsed = verifyOpOr400(opBytes)
    if (parsed.opcode !== OPCODE.REFERRAL_CLAIM) throw new HttpError(400, 'that is not a referral claim op')
    this.withdrawals.assertMinimum(parsed.fields.minProceeds)
    this.safety.allowlist.assertOp(parsed)
    const guard = await this.#guard(parsed, auth)
    const f = parsed.fields
    const referrerPk = hex(f.ownerPk)
    this.safety.assertMoneyOut()

    const height = await this.wallet.height()
    if (BigInt(height) > f.notAfterHeight) {
      throw new HttpError(409, `this claim expired at height ${f.notAfterHeight}; the chain is at ${height}`)
    }
    const payout = await this.#vetAddress(f.payoutTo)
    if (!payout.ok) throw new HttpError(400, `payout address rejected: ${payout.reason}`)
    const floor = f.minProceeds > 0n ? f.minProceeds : this.exitFeeQuote().atomic

    const info = await this.wallet.info()
    const liabilities = this.liabilitiesAtomic()
    const cover = this.custody.coverage({
      hotBalanceAtomic: info.balanceAtomic ?? info.unlockedAtomic,
      liabilitiesAtomic: liabilities,
    })

    let claim
    try {
      claim = transaction(this.db, () => {
        // The shared claim-nonce ledger, under its own pseudo-asset.
        this.dividends.admitClaim({
          assetId: 'referral',
          ownerPk: referrerPk,
          nonce: hex(f.nonce),
          notAfterHeight: f.notAfterHeight,
          height,
        })
        const { owed, held } = this.#referralHolds(referrerPk, height)
        const total = [...owed.values()].reduce((t, v) => t + v, 0n)
        const coverAtomic = cover === null ? 0n : cover.heldAtomic - (liabilities - total)
        const c = this.referrals.claim({
          referrerPk,
          address: f.payoutTo,
          minAtomic: floor,
          owedByAsset: owed,
          heldByAsset: held,
          coverAtomic: coverAtomic < 0n ? 0n : coverAtomic,
        })
        const withdrawal = this.withdrawals.assertPayable(this.withdrawals.quote(c.amount, { legacyNetworkCharged: false }), f.minProceeds)
        const withdrawalReceipt = this.withdrawals.record({ kind: 'referral', ref: c.id, ownerPk: referrerPk, quote: withdrawal, height, opHex: hex(parsed.raw), address: f.payoutTo })
        this.protections?.commitPayout(guard, { kind: 'referral', ref: c.id, address: f.payoutTo, amountAtomic: withdrawal.payoutAtomic })
        this.outbox.enqueue({ kind: 'referral', ref: c.id, address: f.payoutTo, amountAtomic: withdrawal.payoutAtomic })
        return { ...c, amount: withdrawal.payoutAtomic, grossAtomic: c.amount, withdrawalReceipt }
      })
    } catch (err) {
      throw new HttpError(err.status ?? 400, String(err.message ?? err))
    }

    const result = await this.#payIntent({ kind: 'referral', ref: claim.id, address: f.payoutTo, amountAtomic: claim.amount })
    if (result.status === 'sent') {
      return {
        claimId: claim.id,
        status: 'paid',
        amountAtomic: claim.amount,
        heldBackAtomic: claim.heldBackAtomic,
        grossAtomic: claim.grossAtomic,
        withdrawalReceipt: claim.withdrawalReceipt,
        payoutTo: f.payoutTo,
        txid: result.txid,
      }
    }
    if (result.status === 'refused') {
      this.dividends.releaseClaimNonce({ ownerPk: referrerPk, nonce: hex(f.nonce) })
      throw new HttpError(503, `the payout could not be sent and your balance was restored: ${result.reason}`)
    }
    throw new HttpError(
      502,
      `the outcome of this payout is unknown (claim ${claim.id}). It is under review and will be ` +
        'confirmed from the wallet or settled by an operator. Do not resubmit this claim.',
    )
  }

  // ---------- create-fee watcher ----------

  /** The create-fee twin of #recordSeen: display only, never fee_paid. */
  #recordFeeSeen(assetId, transfers) {
    const row = this.db
      .prepare('SELECT fee_seen_atomic, fee_seen_at, fee_seen_mempool, fee_seen_dropped_at, fee_confirmations FROM markets WHERE asset_id = ?')
      .get(assetId)
    if (!row) return
    const prev = {
      seenAtomic: BigInt(row.fee_seen_atomic ?? '0'),
      seenAt: row.fee_seen_at ?? 0,
      droppedAt: row.fee_seen_dropped_at ?? 0,
    }
    const summary = summarizeSeen(transfers)
    const next = nextSeen(prev, summary, now())
    if (
      next.seenAtomic === prev.seenAtomic &&
      next.seenAt === prev.seenAt &&
      next.mempool === (row.fee_seen_mempool === 1) &&
      next.droppedAt === prev.droppedAt &&
      summary.confirmations === row.fee_confirmations
    ) {
      return
    }
    this.db
      .prepare(
        `UPDATE markets SET fee_seen_atomic = ?, fee_seen_at = ?, fee_seen_mempool = ?,
           fee_seen_dropped_at = ?, fee_confirmations = ? WHERE asset_id = ?`,
      )
      .run(String(next.seenAtomic), next.seenAt, next.mempool ? 1 : 0, next.droppedAt, summary.confirmations, assetId)
  }

  /** What GET /api/token shows about a create fee still being waited for. */
  feePayment(market) {
    if (market.status !== 'awaiting_fee') return undefined
    const row = this.db
      .prepare('SELECT fee_seen_atomic, fee_seen_at, fee_seen_mempool, fee_seen_dropped_at, fee_confirmations FROM markets WHERE asset_id = ?')
      .get(market.assetId)
    if (!row) return undefined
    const seenAtomic = BigInt(row.fee_seen_atomic ?? '0')
    const mempool = row.fee_seen_mempool === 1
    const confirmations = row.fee_confirmations ?? 0
    const dueAtomic = market.feeRequired + market.seedAtomic
    return {
      dueAtomic,
      seenAtomic,
      seenAt: row.fee_seen_at ?? 0,
      mempool,
      seenDropped: (row.fee_seen_dropped_at ?? 0) > 0,
      confirmations,
      confirmationsRequired: this.depositConfirmations,
      progress: depositProgress({
        status: 'awaiting_fee',
        kind: 'create_fee',
        seenAtomic,
        mempool,
        dropped: (row.fee_seen_dropped_at ?? 0) > 0,
        confirmations,
        required: this.depositConfirmations,
        sellableAt: this.exitFinality,
        minAtomic: dueAtomic,
      }),
    }
  }

  async settleCreateFees() {
    const pending = this.db
      .prepare("SELECT * FROM markets WHERE status = 'awaiting_fee'")
      .all()
      .map(toMarket)
    const out = []
    const height = pending.length ? await this.wallet.height() : 0
    for (const market of pending) {
      const transfers = await this.wallet.incomingFor(market.feeAddrIndex)
      const paid = transfers
        .filter((t) => t.confirmations >= this.depositConfirmations)
        .reduce((sum, t) => sum + t.amount, 0n)
      const due = market.feeRequired + market.seedAtomic
      if (paid < due) {
        this.#recordFeeSeen(market.assetId, transfers)
        // Still unpaid. Expire the claim once it outlives the TTL, so an
        // abandoned creation cannot hold a symbol forever — without this,
        // exclusivity has a zero-cost hole: create, never pay, block the
        // ticker for free. The expiry runs AFTER the chain was checked for
        // payment, never before: a creator who paid while the book was down
        // must be settled by this same pass, not expired over money that was
        // already on chain. Partial payments do not extend the clock, but an
        // expired market's address still belongs to it, so a late or partial
        // payer is visible in the record rather than silently absorbed.
        if (now() - market.createdAt >= CREATE_FEE_TTL_MS) {
          this.db
            .prepare(
              `UPDATE markets SET status = 'expired',
                 outcome = 'creation fee not paid within the allowed time'
               WHERE asset_id = ? AND status = 'awaiting_fee'`,
            )
            .run(market.assetId)
          out.push({ assetId: market.assetId, status: 'expired' })
        }
        continue
      }

      // The settled payments only: a mempool or shallow transfer on the same
      // address is not part of what activated the market.
      const txids = transfers.filter((t) => t.confirmations >= this.depositConfirmations).map((t) => t.txid).join(',')
      const activated = this.#activateMarket(market, { paid, txids, height })
      if (activated) out.push(activated)
    }
    return out
  }

  /**
   * Move a market out of awaiting_fee once `paid` (>= fee + seed) is in hand:
   * from its fee address (settleCreateFees) or from an in-app balance
   * (server/balances.js submitLaunch, inside that op's transaction).
   * Synchronous; returns null when the market was no longer waiting.
   */
  #activateMarket(market, { paid, txids, height }) {
    // A pool launch opens with the creator's seed as its reserve and the whole
    // supply in the pool. A curve launch starts empty and builds a reserve.
    const seedIntoPool = market.seedAtomic
    const poolUnits = market.venueMode === 'pool' ? market.supply : 0n
    const graduated = market.venueMode === 'pool' ? 1 : 0
    const feeKept = paid - seedIntoPool

    const done = transaction(this.db, () => {
      // Activated once: the referral share below is credited only by the
      // pass that moves the market out of awaiting_fee.
      const still = this.db.prepare("SELECT 1 FROM markets WHERE asset_id = ? AND status = 'awaiting_fee'").get(market.assetId)
      if (!still) return false
      // The creator key's referrer, if any, is paid its share of the create
      // fee actually charged (fee_required: 0 for a waived or owner launch,
      // so 0 to the referrer), out of the platform's cut. An overpayment is
      // not a fee and is never shared.
      const referral = this.#routePlatformFee(market, {
        traderPk: market.identity?.creator?.pubkey ?? '',
        feeAtomic: market.feeRequired,
        volumeAtomic: 0n,
        height,
        kind: 'create',
        source: 'create',
      })
      this.db
        .prepare(
          `UPDATE markets SET status = 'active', fee_paid = ?, seed_paid = ?, fee_txid = ?,
             fees_atomic = ?, reserve_atomic = ?, pool_units = ?, graduated = ?,
             deadline_height = ?, window_closes = ? WHERE asset_id = ?`,
        )
        .run(
          // fee_paid records what ARRIVED, not what was due: an overpayment
          // is kept in fees_atomic, and the conservation envelope must be
          // able to account for it (attack suite V-CFR1).
          String(paid),
          String(seedIntoPool),
          txids,
          String(market.feesAtomic + feeKept - referral.referrerAtomic),
          String(seedIntoPool),
          String(poolUnits),
          graduated,
          market.settlementMode === 'escrow' ? height + market.deadlineBlocks : 0,
          market.fillMode === 'sealed' ? height + market.windowBlocks : 0,
          market.assetId,
        )
      return true
    })
    if (!done) return null
    return {
      assetId: market.assetId,
      status: 'active',
      feePaidAtomic: market.feeRequired,
      seedAtomic: seedIntoPool,
      venue: market.venueMode,
      deadlineHeight: market.settlementMode === 'escrow' ? height + market.deadlineBlocks : 0,
      windowCloses: market.fillMode === 'sealed' ? height + market.windowBlocks : 0,
    }
  }

  /**
   * Close any sealed-bid window whose block has arrived and clear every bid in
   * it at one price. Nothing here depends on the order bids arrived in, which
   * is the entire point.
   */
  async settleWindows() {
    // Bids excluded at an earlier close and deferred by the refund cap go
    // first, so they are paid in the order they were excluded and a new close
    // cannot keep pushing them back. Their results are not window results, so
    // they are not mixed into what this returns.
    await this.#settleQueuedRefunds()
    const due = this.db
      .prepare(
        "SELECT * FROM markets WHERE fill_mode = 'sealed' AND status = 'active' AND window_closes > 0",
      )
      .all()
      .map(toMarket)
    if (due.length === 0) return []
    const height = await this.wallet.height()
    const out = []

    for (const dueMarket of due) {
      // A dynamic LP fee prices the window at the height it clears at.
      const market = this.withLpState(dueMarket, height)
      if (height < market.windowCloses) continue
      const bids = this.db
        .prepare("SELECT * FROM orders WHERE asset_id = ? AND status = 'bid_locked'")
        .all(market.assetId)
        .map(toOrder)
      if (bids.length === 0) {
        // Nothing bid: roll the window forward rather than leaving it shut.
        this.db
          .prepare('UPDATE markets SET window_closes = ? WHERE asset_id = ?')
          .run(height + market.windowBlocks, market.assetId)
        out.push({ assetId: market.assetId, cleared: 0, note: 'no bids, window rolled forward' })
        continue
      }

      // Twice the exit fee in force, not once: a note worth barely more than
      // the fee today pays out almost nothing, and after any price move it is
      // worth less than the fee and trapped. The margin is what keeps "can be
      // sold" true for longer than one block.
      const result = clearBatch(
        market,
        bids.map((b) => ({
          id: b.id,
          atomic: b.receivedAtomic,
          maxPricePerUnit: b.maxPrice,
        })),
        { minFillValueAtomic: 2n * this.exitFeeQuote().atomic },
      )

      // The whole clearing is one transaction: every fill, every refund owed
      // to an excluded bid, and the window rolling forward. A crash part way
      // through used to leave some bids filled and the rest to be re-cleared
      // at a different price on the next tick. Payments go out after commit.
      const owed = transaction(this.db, () => {
        const intents = []
        for (const fill of result.fills) {
          const order = bids.find((b) => b.id === fill.id)
          const fresh = this.market(market.assetId, height)
          const change = this.#applyBuy({
            market: fresh,
            order,
            quote: this.#quoteFromClearing(fresh, fill, result.clearingPriceAtomic, result.poolLp ?? null),
            height,
            txid: order.txid,
            received: order.receivedAtomic,
          })
          if (change) intents.push(change)
          this.db
            .prepare('UPDATE orders SET clearing_price = ? WHERE id = ?')
            .run(String(result.clearingPriceAtomic), order.id)
        }
        // Red team A8: one large bid can push the clearing price over many
        // small bidders' limits, and every exclusion is a refund the book pays
        // to build. Exclusions therefore share the same per-market, per-height
        // cap as every other refund (H2). Over the cap a bid is never dropped:
        // it moves to 'refund_queued', keeps its received amount, and is
        // refunded by #settleQueuedRefunds on a later block.
        let capLeft = this.#refundCapLeft(market.assetId, height)
        for (const dropped of result.excluded) {
          const order = bids.find((b) => b.id === dropped.id)
          if (!order) continue
          if (order.refundTo && capLeft <= 0) {
            this.db
              .prepare(
                `UPDATE orders SET status = 'refund_queued', reason = ? WHERE id = ? AND status = 'bid_locked'`,
              )
              .run(
                `${dropped.reason}; refund queued: this market reached its limit of ${REFUNDS_PER_MARKET_PER_HEIGHT} refund(s) at height ${height}, so it is sent on a later block`,
                order.id,
              )
            continue
          }
          const marked = this.#markRefund(order, order.receivedAtomic, order.txid, dropped.reason)
          if (marked.intent) {
            this.db.prepare('UPDATE orders SET refund_height = ? WHERE id = ?').run(height, order.id)
            capLeft--
            intents.push(marked.intent)
          }
        }
        this.db
          .prepare('UPDATE markets SET window_closes = ? WHERE asset_id = ?')
          .run(height + market.windowBlocks, market.assetId)
        return intents
      })
      for (const intent of owed) await this.#payIntent(intent)

      out.push({
        assetId: market.assetId,
        clearingPriceAtomic: result.clearingPriceAtomic,
        filled: result.fills.length,
        excluded: result.excluded.length,
        totalUnits: result.totalUnits,
      })
    }
    return out
  }

  /**
   * Refund sealed bids that a window close excluded while the market's
   * refund cap for that height was already spent (red team A8). Each goes
   * through #refundOrder, which enforces the same cap, so a queue longer than
   * the cap drains over several blocks and no bid is ever dropped.
   */
  async #settleQueuedRefunds() {
    const queued = this.db
      .prepare("SELECT * FROM orders WHERE status = 'refund_queued' ORDER BY created_height ASC, rowid ASC")
      .all()
      .map(toOrder)
    if (queued.length === 0) return []
    const height = await this.wallet.height()
    const out = []
    for (const order of queued) {
      // The exclusion reason without the queue note, which #refundOrder
      // writes again if the cap still holds the bid back.
      const reason = String(order.reason ?? '').split('; refund queued:')[0]
      try {
        out.push(await this.#refundOrder(order, order.receivedAtomic, order.txid, reason, height))
      } catch (err) {
        this.db.prepare('UPDATE orders SET reason = ? WHERE id = ?').run(`${reason}; refund queued: ${String(err.message ?? err)}`, order.id)
        out.push({ orderId: order.id, status: 'error', reason: String(err.message ?? err) })
      }
    }
    return out
  }

  /** Refunds a market may still start at this height under the H2 cap. */
  #refundCapLeft(assetId, height) {
    const done = this.db
      .prepare('SELECT COUNT(*) AS n FROM orders WHERE asset_id = ? AND refund_height = ?')
      .get(assetId, height).n
    return REFUNDS_PER_MARKET_PER_HEIGHT - Number(done)
  }

  /** Shape a batch fill like a normal quote so one code path applies both. */
  #quoteFromClearing(market, fill, clearing, poolLp = null) {
    const cost = fill.spentAtomic
    // The same fees as a continuous buy on this venue, creator fee included.
    // This used to take the flat curve 1% on every venue and nothing for the
    // creator, whatever the market declared. On a market with the dynamic LP
    // fee every bid of the window pays the one LP rate the window's total set.
    const fees = clearingFees(market, cost, poolLp)
    const nextReserveAtomic = market.reserveAtomic + fees.intoReserveAtomic
    const nextReserveUnits = market.graduated ? market.poolUnits - fill.units : 0n
    const terms = poolLpFeeTermsFor(market)
    return {
      ...(fees.lpDynamic && terms
        ? {
            lpDynamic: true,
            baseFeeBps: fees.baseFeeBps,
            variableFeeBps: fees.variableFeeBps,
            maxLpFeeBps: fees.maxLpFeeBps,
            maxFeeBps: fees.maxFeeBps,
            lpFeeHeight: poolLp.lpFeeHeight,
            // Every fill shares the window's references; the last one written
            // leaves the accumulator where the whole window took the price.
            lpFeeNextState: poolLpNextState(terms, poolLp.lpFeeRefs, nextReserveAtomic, nextReserveUnits),
          }
        : {}),
      venue: fees.venue,
      unitsOut: fill.units,
      spentAtomic: cost,
      refundableAtomic: fill.refundableAtomic,
      platformBps: fees.platformBps,
      creatorBps: fees.creatorBps,
      platformFeeAtomic: fees.platformFeeAtomic,
      creatorFeeAtomic: fees.creatorFeeAtomic,
      creatorPartsAtomic: fees.creatorPartsAtomic,
      lpBps: fees.lpBps ?? 0n,
      lpFeeAtomic: fees.lpFeeAtomic ?? 0n,
      clearingPriceAtomic: clearing,
      nextReserveAtomic,
      nextReserveUnits,
    }
  }

  /**
   * Decide escrowed markets. Reaching the goal releases the held money into the
   * reserve and makes holdings real. Missing the deadline refunds every buyer
   * the full amount they sent, which is the promise the mode exists to keep.
   */
  async settleEscrow() {
    const open = this.db
      .prepare(
        "SELECT * FROM markets WHERE settlement_mode = 'escrow' AND status = 'active' AND outcome = ''",
      )
      .all()
      .map(toMarket)
    if (open.length === 0) return []
    const height = await this.wallet.height()
    const out = []

    for (const market of open) {
      if (market.sold >= market.goalUnits && market.goalUnits > 0n) {
        this.db
          .prepare(
            "UPDATE markets SET outcome = 'succeeded', reserve_atomic = ?, escrow_atomic = '0' WHERE asset_id = ?",
          )
          .run(String(market.reserveAtomic + market.escrowAtomic), market.assetId)
        out.push({
          assetId: market.assetId,
          outcome: 'succeeded',
          releasedAtomic: market.escrowAtomic,
          soldUnits: market.sold,
        })
        continue
      }

      if (market.deadlineHeight > 0 && height > market.deadlineHeight) {
        // Decide the failure, mark every refund, void the holdings and queue
        // every payment in ONE transaction; pay after. Before this, the market
        // was only marked failed after all refunds were sent, so a crash part
        // way through re-ran the whole pass and an order whose refund had left
        // but whose row was not yet updated was refunded again.
        const plan = transaction(this.db, () => {
          const marked = this.#markEscrowRefunds(market)
          // The escrow's contents now live as payout intents, so the column
          // must go to zero in the same transaction: leaving it set made the
          // book report money as still held after it was refunded (attack
          // suite V-ESC2), inflating liabilities and tripping the solvency
          // gate after any failed launch.
          this.db
            .prepare("UPDATE markets SET outcome = 'failed', status = 'refunded', escrow_atomic = '0' WHERE asset_id = ?")
            .run(market.assetId)
          return marked
        })
        const refunds = []
        for (const p of plan) {
          if (!p.intent) {
            refunds.push(p)
            continue
          }
          const result = await this.#payIntent(p.intent)
          refunds.push({
            orderId: p.orderId,
            amount: p.amount,
            paid: result.status === 'sent',
            status: result.status,
            txid: result.txid,
          })
        }
        out.push({
          assetId: market.assetId,
          outcome: 'failed',
          refunded: refunds.length,
          refundedAtomic: refunds.reduce((sum, r) => sum + r.amount, 0n),
          blocked: refunds.filter((r) => !r.paid).length,
        })
      }
    }
    return out
  }

  /**
   * Every filled buyer is owed back exactly what they sent, less the network
   * fee. Synchronous: runs inside settleEscrow's transaction, and only marks
   * orders 'refunding' and queues their payments.
   */
  #markEscrowRefunds(market) {
    const filled = this.db
      .prepare("SELECT * FROM orders WHERE asset_id = ? AND status = 'filled'")
      .all(market.assetId)
      .map(toOrder)
    const out = []

    const refundFee = this.exitFeeQuote().atomic
    for (const order of filled) {
      const owed = order.receivedAtomic - order.refundAtomic
      if (owed <= 0n) continue
      // The live exit fee, as for every other refund (red team H1).
      const payable = owed - refundFee
      if (!order.refundTo || payable <= 0n) {
        this.db
          .prepare("UPDATE orders SET status = 'refund_blocked', reason = ? WHERE id = ?")
          .run(
            order.refundTo
              ? 'the launch failed but the amount is too small to refund on chain'
              : 'the launch failed and no refund address was given in the order',
            order.id,
          )
        out.push({ orderId: order.id, amount: owed, paid: false })
        continue
      }
      this.db
        .prepare("UPDATE orders SET status = 'refunding', reason = ? WHERE id = ? AND status = 'filled'")
        .run('the launch did not reach its goal before the deadline, so the payment is being returned', order.id)
      const intent = this.outbox.enqueue({
        kind: 'escrow-refund',
        ref: order.id,
        address: order.refundTo,
        amountAtomic: payable,
      })
      out.push({ orderId: order.id, amount: payable, intent })
    }

    // Holdings in a failed launch are void: the money behind them goes back.
    this.db
      .prepare('UPDATE notes SET spent = 1 WHERE asset_id = ? AND spent = 0')
      .run(market.assetId)
    // So is every fee the launch accrued: each buyer is refunded what they
    // SENT, fee included, so the platform fee on these fills is money the
    // book no longer holds either. Leaving it in fees_atomic double-counted
    // it against solvency (attack suite V-ESC2).
    this.db.prepare("UPDATE markets SET fees_atomic = '0' WHERE asset_id = ?").run(market.assetId)
    // Same for the creator's fee: it was never claimable while the escrow was
    // undecided.
    this.creatorFees.voidAsset(market.assetId)
    // And every referrer's share of those platform fees: the fee went back,
    // so the share carved out of it is void too. Never claimable before,
    // because an undecided escrow's trade shares are held.
    this.referrals.voidAsset(market.assetId)
    // And its trade rows in the platform revenue ledger (pad and terminal).
    this.revenue.voidAsset(market.assetId)
    // And the holder-rewards share of it, for the same reason (V-DIVESC1).
    this.dividends.voidAsset(market.assetId)
    return out
  }

  /**
   * One tick at a time. The background watcher already guards itself, but
   * POST /api/tick is open to anybody, and two ticks running together would
   * settle the same order twice.
   */
  async tick() {
    return withLock('tick', () => this.#tickOnce())
  }

  async #tickOnce() {
    // A pending rules change takes effect here, on the first tick at or after
    // its effectiveAt, and never before.
    this.rules.tick()
    // Account protection changes whose delay has passed (part A's included).
    this.protections?.tick()
    // Keep the cold-start estimate current. Only matters until the first
    // payout is observed, but it is cheap and this is the natural place.
    await this.refreshFeeEstimate()

    // Reorg check runs BEFORE settlement, so a tick that lands right after a
    // reorg freezes the affected markets before this same pass would have
    // filled orders against a rewritten chain.
    const reorg = await this.reorgWatch.check()
    if (reorg) await this.#handleReorg(reorg)

    // Settle what a crash or a lost wallet response left unknown, from the
    // wallet's own history, before anything new is sent. Never resends.
    const resolved = await this.resolvePayouts()

    // Two-daemon quorum (XMRPAD_DAEMON_URL_2). When the daemons disagree, or
    // the second cannot be read, the chain itself is in doubt: no deposit is
    // credited and no payout, refund or sweep is sent this pass. Exits are
    // refused at submission by the same gate.
    await this.safety.quorum.check(this.daemon)
    const paused = this.safety.moneyOutBlocked()
    if (paused) {
      console.error(`[xmrpad] ${paused}`)
      await this.safety.checkSolvency(this)
      await this.recovery.onTick()
      return { fees: [], orders: [], windows: [], escrow: [], payouts: [], resolved, custody: { action: 'paused' }, root: null, paused }
    }

    // Quotes price the dynamic LP fee at the newest height seen; keep it fresh.
    if (hasPoolLpSchema(this.db)) this.seeHeight(await this.wallet.height())
    const fees = await this.settleCreateFees()
    const pairFees = this.pairs.schema ? await this.pairs.settleFees() : null
    const orders = await this.settleOrders()
    // Backed characters: create fees, mint and buy orders, held sale proceeds.
    const characters = this.characters.schema ? await this.characters.tick() : null
    // Auto-compound: one pass per block over positions whose owner set a slider.
    const autocompound = this.autocompound ? await this.autocompound.runCycle(await this.wallet.height()) : null
    // In-app balance deposits: credit what reached the fill depth.
    const balances = this.balances ? await this.balances.tick() : null
    const terminalOrders = this.terminalOrders.enabled ? await this.terminalOrders.runCycle() : null
    const windows = await this.settleWindows()
    const escrow = await this.settleEscrow()
    // Settle payout debts before custody, so money owed to a holder is paid
    // from this pass's balance rather than swept into the vault first.
    const payouts = await this.retryPayouts()
    // Then keep the hot float split into payout-sized outputs, so the next
    // burst is not stalled by Monero's 10-block lock (docs/payouts.md). A
    // self-transfer; after payouts so it never competes with money owed.
    let hotFloat
    try {
      hotFloat = await this.hotFloat.maintain()
    } catch (err) {
      hotFloat = { action: 'error', error: String(err.message ?? err) }
      console.error('[xmrpad] hot float split:', hotFloat.error)
    }
    // Custody last: the float it measures should include everything this
    // pass just took in and paid out.
    const custody = await this.settleCustody()

    // Republish what we owe whenever it changed, by whatever path: fills here,
    // but also exits, LP withdrawals and claims made through the API between
    // ticks. Comparing roots catches all of them (the stagenet run found the
    // old "did this tick fill anything" check publishing a stale root).
    let root = null
    try {
      root = this.receipts.publishRootIfChanged(await this.wallet.height())
    } catch (err) {
      console.error('[xmrpad] liability root could not be published:', err.message)
    }
    // Book-wide solvency, last, against the balance this pass left. A known
    // shortfall freezes new money in (see Safety.moneyInBlocked); exits stay open.
    const solvency = await this.safety.checkSolvency(this)
    if (solvency.solvent === false) console.error(`[xmrpad] ${solvency.warning}`)
    // Reconcile the books against the log and the wallet; any mismatch
    // freezes new money in, exits stay open. Snapshots ride along.
    await this.recovery.onTick()
    return { fees, ...(pairFees ? { pairFees } : {}), ...(characters ? { characters } : {}), ...(autocompound?.events?.length ? { autocompound } : {}), ...(balances ? { balances } : {}), ...(terminalOrders?.length ? { terminalOrders } : {}), orders, windows, escrow, payouts, resolved, hotFloat, custody, root }
  }
}

/** `detail` is for the server log only; the HTTP layer never sends it. */
export class HttpError extends Error {
  constructor(status, message, detail = '') {
    super(message)
    this.status = status
    if (detail) this.detail = detail
  }
}

function verifyOpOr400(bytes) {
  try {
    // Every buy, sell, swap and liquidity op must carry its price limit
    // (server/slippage.js): refused here, before any money is taken.
    return assertPriceLimit(verifyOp(bytes, NETWORK_BYTE))
  } catch (err) {
    throw new HttpError(400, String(err.message ?? err))
  }
}

/** Reject unknown or incoherent mode combinations before any money is taken. */
export function validateModes(modes = {}) {
  const chosen = { ...DEFAULT_MODES }
  for (const axis of ['venue', 'settlement', 'fill']) {
    if (modes[axis] === undefined || modes[axis] === '') continue
    const value = String(modes[axis])
    if (!(value in MODES[axis])) {
      throw new HttpError(
        400,
        `${value} is not a ${axis} mode; the options are ${Object.keys(MODES[axis]).join(' or ')}`,
      )
    }
    chosen[axis] = value
  }
  // A pool launch already has a reserve and a price, so an escrow goal measured
  // in units sold would be decided by trading noise rather than by the launch.
  if (chosen.venue === 'pool' && chosen.settlement === 'escrow') {
    throw new HttpError(
      400,
      'a pool launch is funded by its creator up front, so there is nothing to escrow; use a curve launch for escrow',
    )
  }
  return chosen
}

function positive(value, what) {
  let v
  try {
    v = BigInt(value)
  } catch {
    throw new HttpError(400, `${what} must be a whole number`)
  }
  if (v <= 0n) throw new HttpError(400, `${what} must be greater than zero`)
  return v
}

function normaliseCurve(curve) {
  const out = {}
  for (const key of ['supply', 'graduateAt', 'basePrice', 'slope']) {
    if (curve[key] === undefined || curve[key] === '') continue
    let v
    try {
      v = BigInt(curve[key])
    } catch {
      throw new HttpError(400, `${key} must be a whole number`)
    }
    if (v <= 0n) throw new HttpError(400, `${key} must be greater than zero`)
    out[key] = v
  }
  return out
}

/** A `monero:` URI carrying exactly one payment. No payment ID, no memo. */
export function moneroUri(address, amountAtomic) {
  if (!/^[0-9A-Za-z-]+$/.test(String(address))) {
    throw new Error('refusing to build a payment URI for an address with impossible characters')
  }
  if (amountAtomic === null || amountAtomic === undefined) return `monero:${address}`
  return `monero:${address}?tx_amount=${formatXmr(amountAtomic)}`
}

export function formatXmr(atomic) {
  const v = BigInt(atomic)
  const neg = v < 0n
  const abs = neg ? -v : v
  const whole = abs / 1_000_000_000_000n
  const frac = (abs % 1_000_000_000_000n).toString().padStart(12, '0').replace(/0+$/, '')
  return `${neg ? '-' : ''}${frac ? `${whole}.${frac}` : String(whole)}`
}

export { TOKENS_PER_UNIT }
