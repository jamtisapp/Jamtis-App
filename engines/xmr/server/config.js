// Every economic constant lives here so nothing downstream invents one.
// Amounts are in atomic units (piconero). 1 XMR = 1e12 piconero.

const env = (name, fallback) => {
  const v = process.env[name]
  return v === undefined || v === '' ? fallback : v
}

export const ATOMIC_PER_XMR = 1_000_000_000_000n

/**
 * Networks map to the byte written into every signed op, so a stagenet op can
 * never be replayed on mainnet.
 *
 * `regtest` is a private chain started with `monerod --regtest`, where blocks
 * are generated on demand. It uses mainnet address formatting, which is why it
 * needs its own byte: without one, a regtest op would be a valid mainnet op.
 */
export const NETWORKS = { mainnet: 1, stagenet: 2, testnet: 3, regtest: 4 }

export const NETWORK = (() => {
  const n = env('XMRPAD_NETWORK', 'stagenet')
  if (!(n in NETWORKS)) {
    throw new Error(`XMRPAD_NETWORK must be one of ${Object.keys(NETWORKS).join(', ')}, got ${n}`)
  }
  return n
})()

export const NETWORK_BYTE = NETWORKS[NETWORK]

/** The address the book listens on. Loopback unless HOST says otherwise: the
 *  reverse proxy is the only way in (docs/deploy.md). */
export const LISTEN_HOST = env('HOST', '127.0.0.1')

export const PORT = Number(env('PORT', '5190'))

export const DB_PATH = env('XMRPAD_DB', 'data/xmrpad.db')

/**
 * monerod's JSON-RPC endpoint, used only to ask what a transaction currently
 * costs. monero-wallet-rpc has no fee estimate, so this is a separate address.
 * The default port follows the network, matching monerod's own convention.
 */
export const DAEMON_RPC = env(
  'XMRPAD_DAEMON_RPC',
  `http://127.0.0.1:${NETWORK === 'regtest' || NETWORK === 'testnet' ? 18181 : NETWORK === 'stagenet' ? 38081 : 18081}/json_rpc`,
)

/**
 * The average on-chain size of one of the book's payout transactions, in bytes,
 * measured across 97 real payouts during the hostile drill (1958 bytes, with
 * buys at 2049). Payout shape barely varies because every payout is the same
 * transaction: one destination, out of the book's wallet.
 *
 * Multiplied by the daemon's live fee-per-byte, this is what a payout costs
 * before we have observed any payouts to learn from.
 */
export const PAYOUT_TX_BYTES = Number(env('XMRPAD_PAYOUT_TX_BYTES', '2000'))

/** `sim` is a deterministic in-process fake wallet for development and tests.
 * `rpc` talks to a real monero-wallet-rpc. The mode is surfaced in /api/health
 * and rendered in the UI, because a simulated market must never look real. */
export const WALLET_MODE = (() => {
  const m = env('XMRPAD_WALLET', 'sim')
  if (m !== 'sim' && m !== 'rpc') {
    throw new Error(`XMRPAD_WALLET must be sim or rpc, got ${m}`)
  }
  return m
})()

export const WALLET_RPC = {
  url: env('XMRPAD_WALLET_RPC_URL', 'http://127.0.0.1:38083/json_rpc'),
  user: env('XMRPAD_WALLET_RPC_USER', ''),
  pass: env('XMRPAD_WALLET_RPC_PASS', ''),
}

/**
 * How many requests may be in flight to monero-wallet-rpc at once.
 *
 * Measured, not chosen: on a private chain the wallet begins resetting
 * connections at about 23 simultaneous ones, and --max-concurrency does not
 * change that (tested at 4 and at 32). Sixteen leaves headroom for the
 * background watcher while a burst of buyers is being served.
 */
export const WALLET_MAX_INFLIGHT = Number(env('XMRPAD_WALLET_MAX_INFLIGHT', '16'))

/**
 * Confirmations required before a deposit is allowed to fill an order.
 *
 * Ten, not three. In August 2025 Qubic reorganised Monero mainnet six blocks
 * deep, then nine blocks deep several times, stopping one block short of the
 * ten exchanges use. A deposit confirmed at three blocks could be filled,
 * exited and paid out of older funds, then reorganised away: the attacker keeps
 * both the deposit and the payout, and honest holders are short the difference.
 */
export const DEPOSIT_CONFIRMATIONS = Number(env('XMRPAD_CONFIRMATIONS', '10'))

/**
 * Confirmations the deposit behind a note must have before that note may be
 * SOLD. Filling is safe earlier because notes cannot leave the book; an exit
 * pays real Monero out, so it waits past the deepest reorg yet demonstrated
 * (nine blocks) with a margin. Read live from the wallet at exit time.
 */
export const EXIT_FINALITY_CONFIRMATIONS = Number(env('XMRPAD_EXIT_FINALITY', '15'))

/**
 * At most this many order refunds per market per chain height (red team H2).
 * An order with an impossible price limit is a guaranteed refund, so without a
 * cap anyone with free keys can make the book build one transaction per order,
 * without limit, fragmenting its wallet. Refunds over the cap are not lost:
 * the order waits and is refunded at a later height.
 */
export const REFUNDS_PER_MARKET_PER_HEIGHT = Number(env('XMRPAD_REFUNDS_PER_HEIGHT', '4'))

/**
 * How many unpaid market claims one client may hold at once (red team M5).
 * An unpaid claim costs nothing for 24 hours and holds its ticker, so without
 * a cap one client could squat any number of brand names for free. Counted
 * per rate-limiter pseudonym, in memory only.
 */
export const UNPAID_MARKETS_PER_CLIENT = Number(env('XMRPAD_UNPAID_MARKETS_PER_CLIENT', '3'))

/** The floor below which the book refuses to start on mainnet. */
export const MAINNET_MIN_CONFIRMATIONS = 10

/** The floor on exit finality below which the book refuses to start on
 *  mainnet: the deepest reorg yet seen (nine blocks) with a margin. */
export const MAINNET_MIN_EXIT_FINALITY = 15

/**
 * Refuse a configuration that reopens the reorg double-spend. A low
 * confirmation count set in an env file for a quick test is exactly how this
 * comes back on mainnet, so it is a startup error there, not a warning. There
 * is no override, the same way the XMRPAD_TEST_* overrides are refused there.
 */
export function validateConfirmations({ network, deposit, exitFinality }) {
  for (const [name, v] of [
    ['XMRPAD_CONFIRMATIONS', deposit],
    ['XMRPAD_EXIT_FINALITY', exitFinality],
  ]) {
    if (!Number.isInteger(v) || v < 1) throw new Error(`${name} must be a positive whole number, got ${v}`)
  }
  if (network === 'mainnet' && deposit < MAINNET_MIN_CONFIRMATIONS) {
    throw new Error(
      `refusing to start on mainnet with XMRPAD_CONFIRMATIONS=${deposit}: below ${MAINNET_MIN_CONFIRMATIONS}, a ` +
        'deposit can be reorganised away after it fills (mainnet saw 9-block reorgs in August 2025)',
    )
  }
  if (network === 'mainnet' && exitFinality < MAINNET_MIN_EXIT_FINALITY) {
    throw new Error(
      `refusing to start on mainnet with XMRPAD_EXIT_FINALITY=${exitFinality}: below ${MAINNET_MIN_EXIT_FINALITY}, ` +
        'a note could be sold for real Monero before the deposit behind it is past the deepest reorg yet seen',
    )
  }
  if (exitFinality < deposit) {
    throw new Error(
      `XMRPAD_EXIT_FINALITY (${exitFinality}) must be at least XMRPAD_CONFIRMATIONS (${deposit}): ` +
        'a note cannot be sellable before the deposit behind it has even filled',
    )
  }
}
validateConfirmations({
  network: NETWORK,
  deposit: DEPOSIT_CONFIRMATIONS,
  exitFinality: EXIT_FINALITY_CONFIRMATIONS,
})

/** How long an order's deposit address stays fillable, in blocks. */
export const ORDER_TTL_BLOCKS = Number(env('XMRPAD_ORDER_TTL_BLOCKS', '120'))

export const WATCH_INTERVAL_MS = Number(env('XMRPAD_WATCH_MS', '5000'))

/**
 * Destinations one payout transaction may carry. A Monero transaction holds at
 * most 16 outputs (BULLETPROOF_PLUS_MAX_OUTPUTS) and wallet2 keeps one of them
 * for change, filling at most BULLETPROOF_MAX_OUTPUTS-1 = 15 destinations per
 * transaction (wallet2.cpp create_transactions_2). monero-wallet-rpc `transfer`
 * refuses anything that would need a second transaction with "Transaction
 * would be too large. try /transfer_split." before relaying, so 15 is the hard
 * ceiling for one atomic send. See docs/payouts.md.
 */
export const MAX_TX_DESTINATIONS = 15

/**
 * Hot float output splitting (docs/payouts.md). Monero locks every received
 * output, change from our own sends included, for 10 blocks; a wallet holding
 * a few large outputs can make only that many payouts per ~20 minutes. The
 * tick keeps at least HOT_OUTPUTS_TARGET outputs of at least HOT_OUTPUT_ATOMIC
 * by splitting a large output with a self-transfer. 0 turns it off.
 */
export const HOT_OUTPUTS_TARGET = (() => {
  const n = Number(env('XMRPAD_HOT_OUTPUTS_TARGET', '24'))
  if (!Number.isInteger(n) || n < 0 || n > 240) {
    throw new Error(`XMRPAD_HOT_OUTPUTS_TARGET must be a whole number from 0 to 240, got ${process.env.XMRPAD_HOT_OUTPUTS_TARGET}`)
  }
  return n
})()

/** Size of each split output, atomic. Unset: the 90th percentile of recent
 *  payouts, never below HOT_OUTPUT_FLOOR_ATOMIC. */
export const HOT_OUTPUT_ATOMIC = (() => {
  const v = env('XMRPAD_HOT_OUTPUT_ATOMIC', '')
  if (v === '') return null
  if (!/^[0-9]+$/.test(v) || BigInt(v) <= 0n) throw new Error(`XMRPAD_HOT_OUTPUT_ATOMIC must be a positive whole number of atomic units, got ${v}`)
  return BigInt(v)
})()

export const HOT_OUTPUT_FLOOR_ATOMIC = BigInt(env('XMRPAD_HOT_OUTPUT_FLOOR_ATOMIC', '10000000000')) // 0.01 XMR

/**
 * Send payouts queued in the same tick as one multi-destination transaction
 * (at most BATCH_MAX destinations). Default on everywhere but mainnet, where
 * it must be switched on deliberately: see the privacy note in docs/payouts.md.
 */
export const BATCH_PAYOUTS = env('XMRPAD_BATCH_PAYOUTS', NETWORK === 'mainnet' ? 'off' : 'on') === 'on'

export const BATCH_MAX = (() => {
  const n = Number(env('XMRPAD_BATCH_MAX', String(MAX_TX_DESTINATIONS)))
  if (!Number.isInteger(n) || n < 1) throw new Error(`XMRPAD_BATCH_MAX must be a whole number of at least 1, got ${process.env.XMRPAD_BATCH_MAX}`)
  return Math.min(n, MAX_TX_DESTINATIONS)
})()

/** Display only. One unit of supply is sold as this many tokens in the UI.
 * All arithmetic everywhere else is in units. */
export const TOKENS_PER_UNIT = 1_000n

/**
 * Defaults are chosen so the minimum buy still buys whole units at the most
 * expensive point of the market's life. A curve whose top price exceeds the
 * minimum buy is a curve nobody can trade at the top, so `validateCurve`
 * rejects those rather than shipping a market that silently stops working.
 *
 * Every market graduates when its curve reserve reaches
 * GRADUATION_RESERVE_ATOMIC (10 XMR, owner decision 2026-10-15; it was 20 XMR
 * from 2026-10-14). The default price and slope are chosen so that happens at
 * exactly unit 200,000: first unit 0.00000050025 XMR, last curve unit
 * 0.000099499755 XMR, reserve at graduation 10.0000005 XMR. They are the
 * 20 XMR defaults (basePrice 1,000,500, slope 990) halved, so the curve has
 * the same shape and the same unit counts at half the price.
 *
 * The held-back supply is NOT a round number, and that is deliberate. At
 * graduation the reserve is divided across whatever supply was held back, and
 * that quotient becomes the pool's opening price. Chosen carelessly the price
 * leaps the instant a market graduates (the original 50,000 produced a 2.02x
 * jump). 100,503 held back is the smallest number that makes the reserve
 * divide out to at most the curve's own final price, so the seam is
 * invisible: `smoothSupplyFor()` derives it.
 *
 * `graduateAt` and `supply` here are what the defaults DERIVE at the shipped
 * 10 XMR; a new market's graduateAt is always derived (curve.js deriveCurve)
 * and its supply defaults to the smooth supply for that point.
 */
export const CURVE_DEFAULTS = {
  /** total units that will ever exist */
  supply: 300_503n,
  /** units sold on the curve before the market graduates to a pool */
  graduateAt: 200_000n,
  /** price of the first unit, in atomic units */
  basePrice: 500_250n,
  /** price added per unit already sold, in atomic units */
  slope: 495n,
}

/**
 * Fees.
 *
 * The buy fee was 3% purely because that is what shld.fun charges, which is not
 * a reason. Measured against marginal cost it was absurd: on a 1 XMR buy we took
 * 0.03 XMR while the network fee on the eventual exit is around 0.0001 — roughly
 * 300x cost.
 *
 * 1% is the number we can defend in one sentence a buyer would accept: we hold
 * your money, run the infrastructure, and pay the network fee when you leave or
 * when a launch refunds you. A non-custodial pad charges 1% and makes the user
 * pay their own gas; we are the safer product, not the cheaper one, so matching
 * that headline rate while absorbing network fees is the honest position.
 *
 * Creators may add their own fee on top, capped and disclosed. See docs/hooks.md.
 */
/**
 * Test-network overrides, so a faucet-funded stagenet run can use micro amounts.
 * Refused outright on mainnet: there, a lowered fee or floor is a misconfiguration
 * that costs real money, so the process does not start.
 */
const testOverride = (name, fallback) => {
  const raw = env(name, '')
  if (raw === '') return fallback
  if (NETWORK === 'mainnet') throw new Error(`${name} is a test-network override and is refused on mainnet`)
  if (!/^\d+$/.test(raw) || BigInt(raw) <= 0n) throw new Error(`${name} must be a positive integer of atomic units, got ${raw}`)
  return BigInt(raw)
}

/**
 * Every market graduates from its curve into a pool when its curve reserve
 * reaches this amount, whatever its supply or curve shape: 10 XMR (owner
 * decision 2026-10-15; 20 XMR before). A new market's graduateAt is derived
 * from it at creation: the first whole unit whose curve reserve reaches it,
 * so the reserve at graduation is this plus less than one unit's price. The
 * buy that crosses it fills up to that unit and the rest is returned as
 * change.
 *
 * It is a signed rules field (rules.js graduation.reserveAtomic), so on a
 * live book the change waits out the notice period like any rule change, and
 * the book creates markets with the ACTIVE rules' value. Markets already in a
 * database keep the graduation point they were stored with (markets.graduate_at).
 */
export const GRADUATION_RESERVE_ATOMIC = testOverride('XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC', 10n * ATOMIC_PER_XMR)

/**
 * What a book used before graduation was a signed rules field: the 20 XMR
 * constant, or the stagenet override when one is set. A book whose active
 * rules predate the field creates markets at this until the new field takes
 * effect after its notice.
 */
export const LEGACY_GRADUATION_RESERVE_ATOMIC = testOverride('XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC', 20n * ATOMIC_PER_XMR)

/**
 * Creator keys of the operator's own launches, comma separated hex ed25519
 * public keys. A market whose creator key is on this list may set its own
 * platform fee at creation, at or below the public one (for example 0%), but
 * only with that key's signature over the exact terms (rules.js
 * ownerTermsMessage), so a copied public key claims nothing. Like every
 * market's terms, they are locked once the market exists.
 */
export const OWNER_KEYS = (() => {
  const out = new Set()
  for (const part of String(env('XMRPAD_OWNER_KEYS', '')).split(',')) {
    const v = part.trim().toLowerCase()
    if (v === '') continue
    if (!/^[0-9a-f]{64}$/.test(v)) throw new Error(`XMRPAD_OWNER_KEYS must list 64-hex ed25519 public keys, got ${part.trim()}`)
    out.add(v)
  }
  return [...out].sort()
})()

export const FEES = {
  /**
   * One-time charge to open a market. Never backs the token. 0.01 XMR (owner
   * decision 2026-10-29, lowered from 0.05), waived for creator keys on the owner
   * allowlist (XMRPAD_OWNER_KEYS) and the signed waiver list; see Book.createMarket.
   */
  createAtomic: testOverride('XMRPAD_TEST_CREATE_FEE_ATOMIC', 10_000_000_000n), // 0.01 XMR
  /**
   * The platform fee, 1%, on EVERY trade of every token: curve buys and sells,
   * pool buys and sells, sealed clearings and the swap inside an LP zap
   * (owner decision 2026-10-14). The name is historical: it was once charged
   * on curve buys only. Before that decision a curve sell paid no platform
   * fee and a pool trade paid 0.30% platform plus a fixed 0.25% liquidity cut;
   * both are gone.
   *
   * This is the fee a market is CREATED with. Each market stores its own
   * platform fee at creation and is priced from that for ever (curve.js
   * platformBpsFor); the book sets this to the active signed rules' value, so
   * a rules change reaches only markets created after it takes effect.
   */
  buyBps: 100n,
  /**
   * Last-resort exit fee, used only when neither the fee meter nor the daemon
   * can say what a payout costs.
   *
   * A flat charge is wrong in principle: Monero's fee moves with block weight,
   * so a fixed number is a bet that fees never change. The drill collected the
   * receipt for that bet. At 0.0005 against a real payout cost of 0.00261 on
   * the private chain, 97 exits spent 0.227868 XMR to collect 0.048500, losing
   * 0.179368 XMR.
   *
   * It is deliberately NOT raised to that measured figure. Those numbers come
   * from a regtest chain, and a typical mainnet transfer costs a fraction of
   * what the private chain quoted, so hardcoding the measurement would
   * overcharge every real user. That failure is worse, because it is silent and
   * permanent instead of loud and temporary.
   *
   * Pricing is therefore three-tiered, best first:
   *   1. the fee meter's p90 of payouts actually observed on this chain
   *   2. the daemon's live fee-per-byte times a measured payout size
   *   3. this constant, which means both of the above were unavailable
   *
   * Reaching tier 3 is a fault worth alerting on, not a normal operating mode.
   */
  exitAtomic: 500_000_000n, // 0.0005 XMR
  /**
   * The least an exit is charged when tiers 1 and 2 price it. A sanity bound
   * against a lying daemon (red team H3a), not a price, so it must sit BELOW
   * what a real payout costs. It used to be exitAtomic itself, and on stagenet
   * (live estimate 20,000 atomic/byte x ~2000-byte payout = 0.00004 XMR,
   * measured 2026-10-14) every derived quote was clamped back up to the
   * constant: the meter recorded payouts and the price never moved.
   * 0.00002 XMR is half that payout; a daemon lying low can underprice an exit
   * by at most the difference, and only until MIN_OBSERVED_SAMPLES real
   * payouts take over.
   */
  exitFloorAtomic: 20_000_000n, // 0.00002 XMR
}

/**
 * The standard launch (owner decision 2026-10-14): 2% on every trade, the
 * platform's 1% plus a 1% creator part paid 100% to the creator's balance.
 * Applied when a market publishes a creator key and declares no fee schedule.
 * Without a creator key the creator part is 0 and only the platform 1% is
 * charged, because nobody could ever claim a creator fee.
 */
export const DEFAULT_CREATOR_BPS = 100n
export const DEFAULT_SPLITS = Object.freeze({ creator: 10_000n })

/**
 * XMR referral payouts (owner decision 2026-10-15). A key that signed a
 * REFERRAL_BIND naming a referrer pays, on every trade it signs, 25% of the
 * platform fee that trade was actually charged to that referrer, and 20% of
 * the create fee it actually paid when it launches a market. Both are taken
 * FROM THE PLATFORM'S CUT: the trader pays exactly what they would pay with no
 * referrer. With the 1% platform fee that is 0.25% of referred volume; with
 * the 0.01 XMR create fee, 0.002 XMR per referred launch. Signed rules fields
 * (rules.js fees.referralPlatformShareBps / fees.referralCreateShareBps), and
 * locked onto each market at its creation like its platform fee.
 */
export const REFERRAL_PLATFORM_SHARE_BPS = 2_500n
export const REFERRAL_CREATE_SHARE_BPS = 2_000n

// Owner clarification 2026-10-19 (tasks/fees-final-mvp.md): fractions of
// platform revenue, never of creator fees or deposits. These are the V2
// defaults, not an activation switch: enforcement must read active rules.
export const REFERRAL_V2_TERMS = Object.freeze({
  tiersBps: Object.freeze([2_450n, 700n, 350n]),
  maxTotalBps: 3_500n,
  withdrawalBps: 100n,
  depositBps: 0n,
})
export const REFERRALS_V2 = (() => {
  const raw = String(env('XMRPAD_REFERRALS_V2', 'off')).trim().toLowerCase()
  if (raw !== 'on' && raw !== 'off') throw new Error('XMRPAD_REFERRALS_V2 must be on or off')
  return raw === 'on'
})()

/**
 * The terminal fee (owner decision 2026-10-19, docs/fees.md): 1% of every
 * trade placed through the pro terminal, on top of the pad fee, in XMR, as
 * platform revenue. A service fee, not a market term: it sits OUTSIDE the 5%
 * market ceiling (MAX_TOTAL_BUY_BPS still bounds platform + creator + LP), is
 * not locked per market, and applies only to ops the user signed with venue
 * 'terminal'. A signed rules field (rules.js fees.terminalBps): a raise waits
 * out the notice, a cut applies at once. TERMINAL_FEE_MAX_BPS is a hard bound
 * the book refuses to exceed whatever a rules document says.
 */
export const TERMINAL_FEE_BPS = 100n
export const TERMINAL_FEE_MAX_BPS = 500n

/**
 * The most a buyer can ever be charged in total, including our floor and
 * whatever the creator adds. Without a ceiling, a creator launches a 30% tax
 * and the pad becomes the fee-extraction machine we set out not to be.
 *
 * Owner decision 2026-10-29 (was 6% from 2026-10-14): up to 5% total across
 * the board. The creator's part is this ceiling less the platform's 1%, so at
 * most 4%, and it is charged on every trade: curve buys and sells, sealed
 * clearings, and pool buys and sells. Every venue charges the same 1% +
 * creator part, so the most any trade costs is exactly this figure, never more.
 */
export const MAX_TOTAL_BUY_BPS = 500n // 5%

/** The most a creator may add on top of the platform floor (4%). */
export const MAX_CREATOR_BPS = MAX_TOTAL_BUY_BPS - FEES.buyBps

/**
 * The highest ceiling any market was ever created under: 6% (1% + up to 5%
 * creator), from 2026-10-14 until the 2026-10-29 cut to 5%. MAX_TOTAL_BUY_BPS
 * bounds what a NEW market may declare; this bounds what a market already
 * created is charged. A market keeps the creator part it locked at launch,
 * validated against the ceiling of its day, so lowering the ceiling for new
 * markets never moves an existing one (curve.js creatorBpsFor,
 * poolCreatorBpsFor). A schedule stored under the even older 10% ceiling is
 * still clamped to this one. Never raise it: it is a record, not a knob.
 */
export const LOCKED_MAX_TOTAL_BPS = 600n
export const LOCKED_MAX_CREATOR_BPS = LOCKED_MAX_TOTAL_BPS - FEES.buyBps

/**
 * The LP cut a NEW market or pair locks for its pool trades: 0. There is no
 * LP cut (owner decision 2026-10-16, which removed the 0.25% cut of
 * 2026-10-15): a pool trade pays the platform fee and the creator part,
 * nothing stays in the pool, liquidity providers earn no fee share, and pools
 * are seeded by the team. The creator part on a pool trade is therefore the
 * creator's own figure, up to 4%, under the same 5% ceiling as the curve.
 *
 * This is a constant on purpose, not a configuration or environment value:
 * nothing can turn a nonzero LP cut back on for new markets. It is signed in
 * the rules as fees.poolLpBps ('0') beside fees.poolCreatorMaxBps ('400').
 *
 * The per-market column (markets.lp_bps), the pair terms field (terms v2
 * lpBps) and the general fee path stay, only so that a market or pair a
 * stagenet book created on the 2026-10-15 build with a locked 25 bps keeps
 * paying exactly the terms it locked (curve.js lpBpsFor, poolCreatorBpsFor):
 * fees lock at creation and never move.
 */
// Since 2026-10-20 new markets lock a DYNAMIC LP fee instead (POOL_LP_FEE
// below, markets.lp_fee_json); this fixed cut stays 0 for them.
export const POOL_LP_BPS = 0n

/**
 * Coin-coin pools ("tribes", docs/pairs.md). Off by default: with the flag off
 * no pair table is created and every pair route and op is refused, so a book
 * behaves exactly as it did before pairs existed.
 *
 * On mainnet the proof of concept keeps them off. Turning the flag on there
 * refuses to start unless XMRPAD_PAIR_POOLS_MAINNET=i-understand is set too,
 * so it can never be switched on by a stray environment line.
 */
export const PAIR_POOLS_MAINNET_ACK = 'i-understand'
export function pairPoolsEnabled({ flag, network, ack }) {
  const raw = String(flag ?? 'off').trim().toLowerCase()
  if (raw !== 'on' && raw !== 'off' && raw !== '') {
    throw new Error(`XMRPAD_PAIR_POOLS must be on or off, got ${flag}`)
  }
  const on = raw === 'on'
  if (on && network === 'mainnet' && ack !== PAIR_POOLS_MAINNET_ACK) {
    throw new Error(
      `refusing to start on mainnet with XMRPAD_PAIR_POOLS=on: coin-coin pools are a proof of concept. ` +
        `Set XMRPAD_PAIR_POOLS_MAINNET=${PAIR_POOLS_MAINNET_ACK} as well if this is deliberate.`,
    )
  }
  return on
}
export const PAIR_POOLS = pairPoolsEnabled({
  flag: env('XMRPAD_PAIR_POOLS', 'off'),
  network: NETWORK,
  ack: env('XMRPAD_PAIR_POOLS_MAINNET', ''),
})

/**
 * The dynamic LP fee of a LIQUIDITY pool (a coin-coin pair; team decision 18
 * Oct, docs/liquidity-pool-fees.md). Launchpad pools (a coin against XMR) are
 * unchanged and have no LP fee: POOL_LP_BPS above. A pair opened once these
 * are in the active signed rules locks terms version 3: the base tier its
 * creator picked plus these values, for ever. Signed as rules `pairs.lpFee`.
 *
 *   fee            = baseFeeBps + variableFeeBps, kept in the pair's reserve
 *   variableFeeBps = min(variableCapBps, variableControl * v^2 / 1e8)
 *   v              = volatility in bps of |ln price| (server/lpfee.js)
 *
 * With variableControl 10000 the variable part is (price move in %)^2 bps:
 * a 1% move adds 1 bp, 5% adds 25, 10% adds 100, capped at 200.
 */
export const PAIR_LP_FEE = Object.freeze({
  baseTiersBps: Object.freeze([5n, 30n, 100n]),
  defaultBaseBps: 30n,
  variableControl: 10_000n,
  controlMax: 40_000n,
  variableCapBps: 200n,
  variableCapMaxBps: 300n,
  halfLifeBlocks: 30n, // about an hour of Monero blocks
  halfLifeMinBlocks: 5n,
  halfLifeMaxBlocks: 720n,
  filterBlocks: 1n, // every swap in one block shares the references
  filterMaxBlocks: 10n,
  maxVolatilityBps: 5_000n,
})

/**
 * The dynamic LP fee of a LAUNCHPAD pool (a coin against XMR, after it
 * graduates). Owner decision 20 Oct 2026, reversing the 16 Oct "no LP cut"
 * decision for NEW markets only (docs/liquidity-pool-fees.md, "Launchpad
 * pools"). The same model and the same defaults as a coin-coin pair (terms
 * v3, PAIR_LP_FEE): the creator picks the base tier at launch (5 / 30 / 100
 * bps, default 30), the variable part rises with recent price moves and
 * decays over blocks, and the fee stays in the pool's XMR reserve so every
 * LP share redeems for more. A market created once these are in the active
 * signed rules (rules `poolLpFee`) locks them in markets.lp_fee_json, for
 * ever. Markets created before keep what they locked (no LP fee, or the
 * legacy 25 bps of markets.lp_bps). Curve trades never pay it.
 */
export const POOL_LP_FEE = Object.freeze({ ...PAIR_LP_FEE })

/**
 * Whether this book signs the `poolLpFee` rules section (on by default). On a
 * running book the section arrives as a pending rules change and waits out
 * the notice, because it raises what a pool trade of a new market costs.
 * `off` keeps the rules document exactly what it was; the unit-test harness
 * runs with it off so every older test keeps pricing the terms it was written
 * against, and the launchpad LP fee tests switch it on per book.
 */
export const POOL_LP_FEE_ON = (() => {
  const raw = String(env('XMRPAD_POOL_LP_FEE', 'on')).trim().toLowerCase()
  if (raw !== 'on' && raw !== 'off') throw new Error(`XMRPAD_POOL_LP_FEE must be on or off, got ${raw}`)
  return raw === 'on'
})()

/** Anti-spam fee to create a pair: 0.05 XMR, paid to a subaddress like a market's create fee. */
export const PAIR_CREATE_FEE_ATOMIC = testOverride('XMRPAD_TEST_PAIR_FEE_ATOMIC', 50_000_000_000n)

/**
 * Backed characters (docs/backed-characters.md): collectibles with creator
 * royalties, collector rewards (a share of trading fees) and locked backing.
 * Off by default: with the flag off no character table is created, every
 * character route answers 404 and the signed rules are byte-for-byte what
 * they were. On mainnet the flag also needs
 * XMRPAD_BACKED_CHARACTERS_MAINNET=i-understand, like coin-coin pools, so a
 * stray environment line can never switch it on there.
 */
export const BACKED_CHARACTERS_MAINNET_ACK = 'i-understand'
export function backedCharactersEnabled({ flag, network, ack }) {
  const raw = String(flag ?? 'off').trim().toLowerCase()
  if (raw !== 'on' && raw !== 'off' && raw !== '') {
    throw new Error(`XMRPAD_BACKED_CHARACTERS must be on or off, got ${flag}`)
  }
  const on = raw === 'on'
  if (on && network === 'mainnet' && ack !== BACKED_CHARACTERS_MAINNET_ACK) {
    throw new Error(
      'refusing to start on mainnet with XMRPAD_BACKED_CHARACTERS=on: backed characters are team-only until the launch gate ' +
        `(docs/backed-characters.md). Set XMRPAD_BACKED_CHARACTERS_MAINNET=${BACKED_CHARACTERS_MAINNET_ACK} as well if this is deliberate.`,
    )
  }
  return on
}
export const BACKED_CHARACTERS = backedCharactersEnabled({
  flag: env('XMRPAD_BACKED_CHARACTERS', 'off'),
  network: NETWORK,
  ack: env('XMRPAD_BACKED_CHARACTERS_MAINNET', ''),
})

/**
 * Bounds every collection's locked terms must fit (docs/backed-characters.md,
 * docs/decisions-defaults.md). Signed in the rules as the `characters`
 * section; a collection reads the ACTIVE rules' values, so a loosening waits
 * out the notice. The resale ceiling is the same 5% as every token trade
 * (6% until 2026-10-29); each collection keeps the ceiling it locked
 * (terms.capBps), so the cut reaches new collections only.
 */
export const CHARACTER_LIMITS = Object.freeze({
  platformBps: 100n, // platform part of every mint and resale
  maxTotalBps: MAX_TOTAL_BUY_BPS, // platform + royalty + collector rewards on a resale
  maxRoyaltyBps: 500n,
  maxCollectorBps: 500n,
  maxBackingBps: 9_000n, // of the mint price; with the platform's 1% the creator keeps at least 9%
  maxSupply: 10_000n,
})
/** Lowest mint or listing price: 0.001 XMR, the buy floor. Test-overridable off mainnet. */
export const CHARACTER_MIN_PRICE_ATOMIC = testOverride('XMRPAD_TEST_CHAR_MIN_PRICE_ATOMIC', 1_000_000_000n)

/** Most swaps one route may make: XMR->A, A->B, B->C. */
export const MAX_ROUTE_SWAPS = 3

/**
 * The absolute floor on a buy, kept only as a lower bound sanity check.
 *
 * This constant is not the minimum a buyer actually sees. The drill measured
 * why: a round trip carries fixed costs that do not shrink with the buy — the
 * buyer's own network fee in, and the exit fee out — and at 0.001 XMR those
 * costs were 300x the minimum. A buyer at the old floor lost 67% of their
 * money to fees on the private chain and would have blamed the curve for it.
 *
 * The real minimum is derived, the same way the exit fee is: from what the
 * chain currently charges. See `minBuyQuote` in the book. On a cheap chain the
 * derived figure sinks toward this floor; on an expensive one it rises so that
 * fixed costs stay a bounded fraction of the buy. A constant cannot do that,
 * which is how the 300x gap happened.
 */
export const MIN_BUY_ATOMIC = testOverride('XMRPAD_TEST_MIN_BUY_ATOMIC', 1_000_000_000n) // 0.001 XMR

/**
 * The most of a buy that fixed round-trip costs are allowed to eat, used to
 * derive the real minimum: minimum = fixed costs / this fraction.
 *
 * At 500 bps a buyer at the very minimum loses at most 5% to network fees and
 * the exit fee combined. 5% is not kind, but it is the edge of defensible; the
 * drill showed 67% happening silently, and nobody chooses that knowingly.
 */
export const MIN_BUY_FIXED_COST_BPS = (() => {
  const v = testOverride('XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS', 500n)
  if (v > 10_000n) throw new Error('XMRPAD_TEST_MIN_BUY_FIXED_COST_BPS cannot exceed 10000')
  return v
})()

/**
 * How long an accepted creator-role handover waits, in public, before the
 * role actually moves (server/creator-transfer.js). 48 hours, so holders and
 * the old creator see it coming and the current creator can still cancel a
 * handover they did not mean. The override (seconds) is for stagenet drills
 * and, like every test override, refuses to start on mainnet.
 */
export const CREATOR_TRANSFER_DELAY_MS =
  Number(testOverride('XMRPAD_TEST_CREATOR_TRANSFER_DELAY_SECONDS', 48n * 3_600n)) * 1_000

/**
 * Whether a live market's symbol blocks new markets from taking it.
 *
 * This is a real tradeoff, not a free win, which is why it is a switch. With
 * it on, nobody can vamp a successful token by launching a same-ticker copy
 * to siphon its momentum. The price is a squatting market: a name costs one
 * creation fee to hold, so $MONEROCHAN can be claimed by whoever pays first.
 * Three things bound the squat: the claim dies with the market, an unpaid
 * claim expires after CREATE_FEE_TTL_MS, and the fee is charged per name, so
 * locking a namespace costs linearly. Lookalikes are blocked too, by the same
 * skeleton fold that drives disclosure, so M0NEROCHAN is not a way around it.
 */
export const SYMBOL_EXCLUSIVE = env('XMRPAD_SYMBOL_EXCLUSIVE', 'on') !== 'off'

/**
 * How long an unpaid market may hold its symbol before it stops counting.
 *
 * Without this, exclusivity has a zero-cost hole: create a market, never pay
 * the fee, and the ticker is blocked for free forever. A day is enough for
 * any honest creator to send one payment, and short enough that a name lost
 * to an abandoned creation comes back quickly.
 */
export const CREATE_FEE_TTL_MS = Number(env('XMRPAD_CREATE_FEE_TTL_MS', String(24 * 60 * 60 * 1000)))

/**
 * Rate limits per client address, sized for a Tor-shaped userbase where one
 * exit address is a crowd of honest users, not one person. burst is spent
 * instantly; perMinute is the sustained refill.
 *
 * expensive covers the two routes where a request spends the operator's
 * resources — every order creates a wallet subaddress and a database row.
 * 30/min sustains a busy Tor exit (the drill's 100-buyer storm arrives from
 * loopback, which is exempt) while capping a subaddress flood from one
 * address at ~43k rows a day, which the sweep and order TTL absorb.
 */
export const RATE_LIMITS = {
  'referral-alias': { burst: 8, perMinute: 4 },
  expensive: { burst: 15, perMinute: 30 },
  write: { burst: 30, perMinute: 60 },
  read: { burst: 120, perMinute: 600 },
}

/**
 * The multisig vault's deposit address. Empty means no vault: the whole
 * reserve stays in the operator's hot wallet, and health says so in exactly
 * those words. Set this only to an address of a wallet the operator CANNOT
 * spend alone — the entire point of the split is that this address's spending
 * keys are 2-of-3 with the guardians.
 */
export const VAULT_ADDRESS = env('XMRPAD_VAULT_ADDRESS', '')

/**
 * Optional: a wallet-rpc serving the operator's OWN key of the vault, used
 * only to READ the vault's balance so coverage can be checked against the
 * chain rather than inferred from our sweep records. The book never asks it
 * to sign anything, and cannot spend with it alone anyway: it is one key of
 * three.
 */
export const VAULT_RPC = env('XMRPAD_VAULT_RPC', '')

/**
 * Float policy: how much working money the hot wallet keeps.
 *
 * floatBps of live liabilities, floored by floatMinAtomic. Sweep to the vault
 * only above sweepAboveBps of target (chunky sweeps, not dust with fees);
 * flag a co-signed refill below refillBelowBps. At 1500 bps, an operator
 * compromise costs holders at most ~15% of liabilities plus the cushion —
 * against 100% today.
 */
export const CUSTODY = {
  floatBps: 1_500n,
  floatMinAtomic: 500_000_000_000n, // 0.5 XMR cushion
  sweepAboveBps: 15_000n, // sweep when float exceeds 150% of target
  refillBelowBps: 5_000n, // flag refill under 50% of target
}

/**
 * Honour x-forwarded-for. On by default (red team H4): the documented
 * deployment is behind a tunnel or reverse proxy. Only the LAST entry is used,
 * the one our own proxy appended; everything before it is client-forged.
 * Without it, every client shares the proxy's one address — and since that
 * address is loopback for a local tunnel, rate limiting would be OFF entirely.
 * /api/health states which mode is in force.
 */
export const TRUST_PROXY = env('XMRPAD_TRUST_PROXY', 'on') === 'on'

/**
 * Whether a bare loopback request (no forwarded header) skips rate limiting.
 *
 * Off by default (red team H4). Behind a local tunnel or a Tor hidden service
 * every client arrives on loopback, so an automatic exemption meant the
 * documented deployment had no rate limiting at all: 100 requests, 0 refused.
 * Turn it on only where loopback really is just the operator's own tools, such
 * as the private-chain drills.
 */
export const LOOPBACK_EXEMPT = env('XMRPAD_LOOPBACK_EXEMPT', 'off') === 'on'

/**
 * The average on-chain size of a buyer's deposit transaction, in bytes,
 * measured on chain during the drills (2049 and 2177 across two runs). Used
 * with the daemon's fee-per-byte to estimate the buyer's own cost in, which is
 * part of the fixed costs the minimum buy must dwarf.
 */
export const BUY_TX_BYTES = Number(env('XMRPAD_BUY_TX_BYTES', '2100'))

/**
 * A launch is three independent choices, not one product type. A creator picks
 * one from each axis, which is why "serious project, pool from day one,
 * escrowed, sealed-bid" and "memecoin, curve, instant, continuous" are both
 * expressible without either being a special case in the engine.
 */
export const MODES = {
  /** How price is formed. */
  venue: {
    curve: 'Price rises along a bonding curve, then graduates into a pool.',
    pool: 'Opens directly as a constant-product pool seeded by the creator.',
  },
  /** When a buyer's money becomes final. */
  settlement: {
    instant: 'A confirmed payment fills immediately and is final.',
    escrow:
      'Payments are held until the market reaches its goal. If the deadline passes first, every buyer is refunded. ' +
      "The goal counts every buy: each note uses a fresh key, so the book cannot tell the creator's own buys from anyone else's, " +
      'and a creator can buy their way past the goal with their own money. That money then backs the notes like any other.',
  },
  /** When orders clear. */
  fill: {
    continuous: 'Each payment fills on its own as it confirms.',
    sealed:
      'Payments accumulate inside a window and all clear at one price when it closes, so being early buys no advantage. ' +
      'Every bid must carry a price limit; a bid whose limit is below the clearing price is refunded, and refunds are ' +
      'paid a few per market per block, so a large exclusion can take several blocks to repay.',
  },
}

export const DEFAULT_MODES = { venue: 'curve', settlement: 'instant', fill: 'continuous' }

/**
 * An escrow goal must take at least this many minimum buys to reach (red team
 * M8). A goal one minimum buy clears made the escrow promise vacuous: the
 * first buyer through the door decided the launch.
 */
export const ESCROW_MIN_GOAL_BUYS = Number(env('XMRPAD_ESCROW_MIN_GOAL_BUYS', '5'))

/** Escrow defaults. Both are per-market overridable. */
export const ESCROW_DEFAULTS = {
  /** blocks a market has to reach its goal, ~2 min per block */
  deadlineBlocks: 5040, // about 7 days
  /** units that must sell for the launch to be considered successful */
  goalUnits: 100_000n,
}

/**
 * The on-ramp.
 *
 * Monero is delisted from most large exchanges, so the honest default
 * assumption is that a new buyer does not hold XMR and cannot easily get it.
 * The on-ramp lets a swap provider deliver XMR straight into the subaddress an
 * order already owns, which means the buy flow itself does not change: the
 * address is still the order, it is simply a swap paying it instead of a wallet.
 *
 * `sim` is the legacy deterministic in-process provider (/api/onramp/*).
 * `trocador` and `exolix` are real swap providers behind the one-tap SOL /
 * USDC swap routes (/api/swap/*, server/swap.js, docs/onramp.md); `mock` is
 * their deterministic stand-in for tests and development.
 * `off` removes the whole feature, including its routes.
 */
export const ONRAMP_MODES = Object.freeze(['trocador', 'exolix', 'mock', 'sim', 'off'])

/** Validate an XMRPAD_ONRAMP value for `network`. Simulated providers never run on mainnet. */
export function onrampMode(m, network = NETWORK) {
  if (!ONRAMP_MODES.includes(m)) throw new Error(`XMRPAD_ONRAMP must be one of ${ONRAMP_MODES.join('|')}, got ${m}`)
  if ((m === 'sim' || m === 'mock') && network === 'mainnet') {
    throw new Error(`XMRPAD_ONRAMP=${m} is refused on mainnet: the simulated on-ramp would offer buyers a fake swap`)
  }
  return m
}

export const ONRAMP = {
  // Mainnet defaults to off and refuses the simulated providers (docs/deploy.md).
  mode: onrampMode(env('XMRPAD_ONRAMP', NETWORK === 'mainnet' ? 'off' : 'sim')),
  /**
   * Blocks added to an order's TTL once a swap is attached, re-armed on every
   * poll while the swap is alive. A Bitcoin leg can take an hour before the
   * provider even starts exchanging, and the default 120-block order TTL is
   * about four hours, so without this an on-ramped order could expire while the
   * buyer's money was still in flight and arrive to a closed order.
   */
  extraTtlBlocks: Number(env('XMRPAD_ONRAMP_TTL_BLOCKS', '720')), // about 24 hours
  /**
   * A swap must be quoted to clear the minimum buy by this margin before we
   * will accept it. Swap rates float, so a quote that only just clears the
   * minimum is a quote that lands under it, and a payment under the minimum
   * cannot fill. An on-ramped buyer usually has no Monero address to be
   * refunded to, so that outcome is far worse for them than being told no.
   */
  minimumMarginBps: 2_500n, // 25%
  /** Refuse absurd v0 sizes rather than quietly routing them. */
  maxDeliveredAtomic: 1_000_000_000_000_000n, // 1000 XMR
}

/**
 * The "swap from SOL" box (docs/onramp.md, Phase 1): ChangeNOW's own exchange
 * widget in an iframe. There is no backend: the user swaps on ChangeNOW and
 * ChangeNOW sends the XMR straight to the user's own deposit address. The
 * only server-side setting is the affiliate id ChangeNOW credits, published
 * in /api/health because it is already visible in the iframe's URL. Unset,
 * the widget still works and earns nothing.
 */
export const SWAP_WIDGET = {
  provider: 'changenow',
  linkId: (() => {
    const v = env('XMRPAD_CHANGENOW_LINK_ID', '').trim()
    if (v && !/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw new Error('XMRPAD_CHANGENOW_LINK_ID must be the affiliate link id ChangeNOW gives you (letters and digits)')
    return v || null
  })(),
}

/**
 * The shortest sealed-bid window a creator may choose, in blocks (red team A8).
 *
 * A one-block window closes on every tick, so it batches almost nothing and
 * hands back most of the ordering advantage the mode exists to remove, while
 * still charging bidders the wait. Five blocks (about ten minutes) is the
 * smallest window that reliably gathers more than one confirmation round of
 * bids. Disclosed in the create response and in /api/health.
 */
export const SEALED_MIN_WINDOW_BLOCKS = 5

/** Sealed-bid defaults. */
export const SEALED_DEFAULTS = {
  /** blocks a bidding window stays open before it clears */
  windowBlocks: 30, // about 1 hour
  /** the floor a creator-chosen window may not go below; see above */
  minWindowBlocks: SEALED_MIN_WINDOW_BLOCKS,
  /**
   * A sealed bid must carry a price limit (maxPricePerUnit > 0); an order
   * without one is refused before any money moves. See Book.submitOrder.
   */
  priceLimitRequired: true,
}

export const BPS = 10_000n

// ---------------------------------------------------------------- hardening

/**
 * An optional second monerod. When set, every tick compares the two daemons'
 * tips and the block hash ten below the lower tip; if they disagree, or the
 * second cannot be read, money stops moving out (exits, refunds, payouts) until
 * they agree again. One daemon is one party's word about the chain; two
 * independent ones make an eclipsed or lying daemon visible. See server/safety.js.
 */
export const DAEMON_RPC_2 = env('XMRPAD_DAEMON_URL_2', '')

/** How far apart the two daemons' tips may be before they count as
 *  disagreeing. Two honest nodes routinely sit a block or two apart. */
export const DAEMON_TIP_TOLERANCE = Number(env('XMRPAD_DAEMON_TIP_TOLERANCE', '3'))

/**
 * 'test': a public test phase. Anyone may use the book, the signed rules carry
 * `phase.mode = test` and every page says rules and limits can change at any
 * time, so rule changes apply at once (server/rules.js noticeExempt). 'live':
 * the normal book, where every change that adds cost or risk waits out the
 * notice period. Leaving the test phase is immediate; entering it from live
 * waits like any risky change.
 */
/** Operator balance key that receives swept platform earnings (empty: no sweep). */
export const OWNER_BALANCE_PK = String(env('XMRPAD_OWNER_BALANCE_PK', '')).trim().toLowerCase()
if (OWNER_BALANCE_PK && !/^[0-9a-f]{64}$/.test(OWNER_BALANCE_PK)) throw new Error('XMRPAD_OWNER_BALANCE_PK must be a 64-hex balance public key')

export const PHASE = env('XMRPAD_PHASE', 'live')
if (!['live', 'test'].includes(PHASE)) throw new Error(`XMRPAD_PHASE must be 'live' or 'test', got ${PHASE}`)

const atomicCap = (name, fallback = '0') => {
  const raw = env(name, fallback)
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number of atomic units, got ${raw}`)
  return BigInt(raw)
}

/**
 * Per-order deposit cap, atomic units. 0 = no cap. A deposit above it fills up
 * to the cap and the excess is returned as change (or, for a deposit with no
 * refund address, recorded as an obligation). Liquidity deposits and sealed
 * bids above it are refunded whole, because a partial fill of either would
 * change what the depositor signed for.
 */
export const MAX_ORDER_ATOMIC = atomicCap('XMRPAD_MAX_ORDER_ATOMIC')

/**
 * Global cap on what the book may owe, atomic units. 0 = no cap. Once
 * liabilities reach it, new orders, liquidity deposits and market creation
 * are refused; exits, refunds and withdrawals keep working.
 */
export const MAX_BOOK_LIABILITIES_ATOMIC = atomicCap('XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC')

/**
 * Per-market cap on what one market holds (reserve plus escrow), atomic units.
 * 0 = no cap. Same shape as the two caps above: once a market holds the cap,
 * new orders and liquidity deposits into it are refused (503). A continuous
 * buy whose deposit arrives when the market is near the cap fills only up to
 * the headroom and the rest is returned as change, like the per-order cap; a
 * sealed bid or a liquidity deposit that would cross it is refunded whole,
 * because a partial fill would change what the depositor signed for. Exits,
 * withdrawals, refunds and claims are never refused by it.
 */
export const MAX_MARKET_LIABILITIES_ATOMIC = atomicCap('XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC')

/**
 * Team-only allowlist for a mainnet-like dry run: a JSON file
 * {"keys":[hex ed25519 pubkeys],"addresses":[monero addresses]}. Unset means
 * no restriction. Rules in server/allowlist.js.
 */
export const ALLOWLIST_FILE = env('XMRPAD_ALLOWLIST_FILE', '')

/**
 * Kill switch. `on` stops new orders, liquidity deposits and market creation
 * from boot; exits, refunds and withdrawals keep working. The operator action
 * `halt` does the same at runtime, and `resume` lifts only that runtime halt:
 * a halt set here in the environment needs a restart to lift, on purpose.
 */
export const HALT = env('XMRPAD_HALT', 'off') === 'on'

/**
 * Creator keys exempt from the create fee, comma separated hex ed25519 public
 * keys. Empty by default. A waived creator still has to prove the key is
 * theirs: createMarket asks for a signature by it (see server/rules.js
 * waiverMessage), or the normal fee is charged. The list is part of the
 * signed rules, and any change to it waits out the rules notice period.
 */
export function parseWaivers(raw) {
  const out = new Set()
  for (const part of String(raw ?? '').split(',')) {
    const v = part.trim().toLowerCase()
    if (v === '') continue
    if (!/^[0-9a-f]{64}$/.test(v)) {
      throw new Error(`XMRPAD_CREATE_FEE_WAIVERS must list 64-hex ed25519 public keys, got ${part.trim()}`)
    }
    out.add(v)
  }
  return [...out].sort()
}
export const CREATE_FEE_WAIVERS = parseWaivers(env('XMRPAD_CREATE_FEE_WAIVERS', ''))

/**
 * How long a rules change that raises what users pay or risk is announced
 * before it applies, in hours. Changes that only protect users apply at once.
 * See server/rules.js and docs/rules.md.
 */
export const RULES_NOTICE_DEFAULT_HOURS = 72
export const MAINNET_MIN_RULES_NOTICE_HOURS = 48

export function validateRulesNotice({ network, hours }) {
  if (!Number.isFinite(hours) || hours < 0) {
    throw new Error(`XMRPAD_RULES_NOTICE_HOURS must be a number of hours, zero or more, got ${hours}`)
  }
  if (network === 'mainnet' && hours < MAINNET_MIN_RULES_NOTICE_HOURS) {
    throw new Error(
      `refusing to start on mainnet with XMRPAD_RULES_NOTICE_HOURS=${hours}: below ${MAINNET_MIN_RULES_NOTICE_HOURS}, ` +
        'users would not get the promised notice before a fee, cap or custody change that costs them',
    )
  }
  return hours
}

export const RULES_NOTICE_HOURS = validateRulesNotice({
  network: NETWORK,
  hours: Number(env('XMRPAD_RULES_NOTICE_HOURS', String(RULES_NOTICE_DEFAULT_HOURS))),
})

/** Optional Telegram notice of a queued or effective rules change. Both must
 *  be set; a failed send is logged and never blocks anything. */
export const TELEGRAM = {
  botToken: env('XMRPAD_TELEGRAM_BOT_TOKEN', ''),
  chatId: env('XMRPAD_TELEGRAM_CHAT_ID', ''),
}

/**
 * Integrated addresses carry a payment ID. The book never needs one (the
 * subaddress is the order), and a payout to an exchange's integrated address
 * with the wrong ID is lost to the user. Refused unless switched on.
 */
export const ALLOW_INTEGRATED = env('XMRPAD_ALLOW_INTEGRATED', 'off') === 'on'
