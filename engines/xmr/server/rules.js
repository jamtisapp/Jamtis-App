// The signed rules document, and the notice period on changes to it.
//
// Every number a user's money depends on (fees, the creator ceiling,
// confirmations, caps, the exit fee method, custody, the allowlist switch) is
// published as one document, signed with the operator key, numbered, and
// hash-linked to the version before it. Every past version stays public.
//
// The point is the notice period. A change that raises what a user pays or
// risks is published as PENDING with effectiveAt = now + notice (72h default,
// 48h minimum on mainnet), and the book keeps enforcing the old values until
// then: enforcement reads the ACTIVE document, never raw configuration. A
// change that only protects users applies at once. So a holder who dislikes a
// coming change always has the notice period to sell under the old rules.
//
// How a boot turns configuration into versions (reconcile):
//   config equals the latest document       nothing
//   config reverts a pending change          a 'cancel' version, effective now
//   every changed field protects users       an 'immediate' version, now
//   some changed field raises cost or risk   protective fields are split off
//                                            into an 'immediate-part' version
//                                            effective now, when the result is
//                                            internally consistent; then the
//                                            whole new config is published as
//                                            'pending', effective after notice.
//                                            If the split would be inconsistent
//                                            the whole change waits.
//
// Which version is active at time t: the highest version whose effectiveAt
// <= t and that was not superseded, where a version is superseded when a
// later version was published before it took effect. tools/verify-rules.mjs
// recomputes all of this offline from the public history.

import crypto from 'node:crypto'
import {
  ALLOWLIST_FILE,
  BACKED_CHARACTERS,
  CHARACTER_LIMITS,
  CHARACTER_MIN_PRICE_ATOMIC,
  CREATE_FEE_WAIVERS,
  CUSTODY,
  DEFAULT_CREATOR_BPS,
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
  FEES,
  GRADUATION_RESERVE_ATOMIC,
  MAINNET_MIN_RULES_NOTICE_HOURS,
  MAX_BOOK_LIABILITIES_ATOMIC,
  MAX_MARKET_LIABILITIES_ATOMIC,
  MAX_ORDER_ATOMIC,
  MAX_TOTAL_BUY_BPS,
  MAX_ROUTE_SWAPS,
  NETWORK,
  PAIR_CREATE_FEE_ATOMIC,
  PAIR_LP_FEE,
  PAIR_POOLS,
  PAYOUT_TX_BYTES,
  POOL_LP_BPS,
  POOL_LP_FEE,
  POOL_LP_FEE_ON,
  REFERRAL_CREATE_SHARE_BPS,
  REFERRAL_PLATFORM_SHARE_BPS,
  REFERRALS_V2,
  REFERRAL_V2_TERMS,
  RULES_NOTICE_HOURS,
  PHASE,
  TELEGRAM,
  TERMINAL_FEE_BPS,
  VAULT_ADDRESS,
} from './config.js'
import { publicKeyFromRaw } from './ops.js'
import { PRICE_LIMIT_REQUIRED } from './slippage.js'
import { hex, unhex } from '../shared/ops-codec.js'

export const RULES_DOMAIN = 'XPAD-RULES-V1'
export const RULES_SCHEMA = 1
export const WAIVER_DOMAIN = 'XPAD-CREATE-FEE-WAIVER-V1'
const HOUR_MS = 3_600_000

/** The exit fee method, in words, as signed. Changing the method is a change. */
export const EXIT_FEE_METHOD =
  'tiered: 1) p90 of payouts observed on this chain plus margin, 2) daemon fee-per-byte x payoutTxBytes plus margin, ' +
  '3) fallbackAtomic; clamped to [floorAtomic, ceilingAtomic]'

/**
 * The configuration as it stood when this module loaded. Captured here, before
 * the book can pin FEES to an older active value, so a pinned fee can never be
 * mistaken for the operator's configuration.
 */
export const BOOT_CONFIG = Object.freeze({
  network: NETWORK,
  platformBps: FEES.buyBps,
  maxTotalBps: MAX_TOTAL_BUY_BPS,
  defaultCreatorBps: DEFAULT_CREATOR_BPS,
  createFeeAtomic: FEES.createAtomic,
  createFeeWaivers: CREATE_FEE_WAIVERS,
  referralPlatformShareBps: REFERRAL_PLATFORM_SHARE_BPS,
  referralCreateShareBps: REFERRAL_CREATE_SHARE_BPS,
  terminalBps: TERMINAL_FEE_BPS,
  graduationReserveAtomic: GRADUATION_RESERVE_ATOMIC,
  exitFallbackAtomic: FEES.exitAtomic,
  exitFloorAtomic: FEES.exitFloorAtomic,
  exitCeilingAtomic: FEES.exitAtomic * 40n,
  exitMarginBps: 2_000n,
  payoutTxBytes: PAYOUT_TX_BYTES,
  fillConfirmations: DEPOSIT_CONFIRMATIONS,
  sellConfirmations: EXIT_FINALITY_CONFIRMATIONS,
  maxOrderAtomic: MAX_ORDER_ATOMIC,
  maxMarketLiabilitiesAtomic: MAX_MARKET_LIABILITIES_ATOMIC,
  maxBookLiabilitiesAtomic: MAX_BOOK_LIABILITIES_ATOMIC,
  vaultAddress: VAULT_ADDRESS,
  custody: { ...CUSTODY },
  allowlistEnabled: ALLOWLIST_FILE !== '',
  noticeHours: RULES_NOTICE_HOURS,
  phase: PHASE,
  pairPools: PAIR_POOLS,
  pairCreateFeeAtomic: PAIR_CREATE_FEE_ATOMIC,
  backedCharacters: BACKED_CHARACTERS,
  poolLpFee: POOL_LP_FEE_ON,
  referralsV2: REFERRALS_V2,
})

const s = (v) => String(v)

/** The rules document body for a configuration. Every value is a string (or a
 *  sorted list of strings), so two implementations cannot disagree. */
export function rulesFrom(c = BOOT_CONFIG) {
  const custody = c.custody ?? CUSTODY
  return {
    network: s(c.network),
    fees: {
      platformBps: s(c.platformBps),
      maxTotalBps: s(c.maxTotalBps),
      creatorMaxBps: s(BigInt(c.maxTotalBps) - BigInt(c.platformBps)),
      defaultCreatorBps: s(c.defaultCreatorBps),
      createFeeAtomic: s(c.createFeeAtomic),
      createFeeWaivers: [...new Set((c.createFeeWaivers ?? []).map((k) => s(k).toLowerCase()))].sort(),
      // Shares of the platform's own cut paid to a referrer (config.js).
      referralPlatformShareBps: s(c.referralPlatformShareBps ?? REFERRAL_PLATFORM_SHARE_BPS),
      referralCreateShareBps: s(c.referralCreateShareBps ?? REFERRAL_CREATE_SHARE_BPS),
      // The LP cut new LAUNCHPAD markets lock for their pool trades (pairs,
      // the liquidity pools, have their own dynamic fee: pairs.lpFee), and what
      // that leaves a creator on a pool trade under the ceiling. Always the
      // constant (config.js POOL_LP_BPS = 0, owner decision 2026-10-16), never
      // a configuration value: '0' and '500' at standard terms. Kept as
      // fields so books that signed the 2026-10-15 values (25 / 475) move to
      // these through the ordinary rules diff.
      poolLpBps: s(POOL_LP_BPS),
      poolCreatorMaxBps: s(BigInt(c.maxTotalBps) - BigInt(c.platformBps) - POOL_LP_BPS),
      // The terminal fee (config.js TERMINAL_FEE_BPS): charged on top of the
      // pad fee only on ops signed with venue 'terminal', outside maxTotalBps.
      // A book that signed before it existed adds it behind the notice.
      terminalBps: s(c.terminalBps ?? TERMINAL_FEE_BPS),
    },
    // The curve reserve at which every new market graduates into its pool
    // (config.js GRADUATION_RESERVE_ATOMIC). Each market stores the point it
    // derived at creation (markets.graduate_at), so a change reaches only
    // markets created after it takes effect.
    graduation: { reserveAtomic: s(c.graduationReserveAtomic ?? GRADUATION_RESERVE_ATOMIC) },
    exitFee: {
      method: EXIT_FEE_METHOD,
      fallbackAtomic: s(c.exitFallbackAtomic),
      floorAtomic: s(c.exitFloorAtomic),
      ceilingAtomic: s(c.exitCeilingAtomic),
      marginBps: s(c.exitMarginBps),
      payoutTxBytes: s(c.payoutTxBytes),
    },
    confirmations: { fill: s(c.fillConfirmations), sell: s(c.sellConfirmations) },
    caps: {
      maxOrderAtomic: s(c.maxOrderAtomic),
      maxMarketLiabilitiesAtomic: s(c.maxMarketLiabilitiesAtomic),
      maxBookLiabilitiesAtomic: s(c.maxBookLiabilitiesAtomic),
    },
    custody: {
      vault: c.vaultAddress ? 'on' : 'off',
      vaultAddress: s(c.vaultAddress ?? ''),
      floatBps: s(custody.floatBps),
      floatMinAtomic: s(custody.floatMinAtomic),
      sweepAboveBps: s(custody.sweepAboveBps),
      refillBelowBps: s(custody.refillBelowBps),
    },
    allowlist: { mode: c.allowlistEnabled ? 'on' : 'off' },
    notice: { hours: s(c.noticeHours) },
    // Present only during a public test phase (config.js PHASE), so a live
    // book signs exactly the document it signed before phases existed.
    ...(c.phase === 'test' ? { phase: { mode: 'test' } } : {}),
    // Every buy, sell, swap and liquidity op must carry a price limit
    // (server/slippage.js, docs/slippage.md). A constant, never configuration:
    // it cannot be switched off, on mainnet or anywhere.
    trading: { priceLimitRequired: PRICE_LIMIT_REQUIRED ? 'on' : 'off' },
    // Coin-coin pools (docs/pairs.md). Present only while the book has them
    // switched on, so a book without them signs exactly the document it
    // signed before they existed. Adding the section is a change that waits
    // out the notice period like any other risky change.
    ...(c.pairPools
      ? {
          pairs: {
            mode: 'on',
            createFeeAtomic: s(c.pairCreateFeeAtomic ?? PAIR_CREATE_FEE_ATOMIC),
            maxRouteSwaps: s(MAX_ROUTE_SWAPS),
            feeRule: 'sold-coin',
            // The dynamic LP fee new pairs lock (docs/liquidity-pool-fees.md):
            // the defaults a pair takes and the bounds its terms must fit. On
            // a running book these fields arrive as a pending change and wait
            // out the notice; until then new pairs lock version 1 (no LP fee).
            lpFee: {
              mode: 'dynamic',
              baseTiersBps: PAIR_LP_FEE.baseTiersBps.map(s),
              defaultBaseBps: s(PAIR_LP_FEE.defaultBaseBps),
              variableControl: s(PAIR_LP_FEE.variableControl),
              controlMax: s(PAIR_LP_FEE.controlMax),
              variableCapBps: s(PAIR_LP_FEE.variableCapBps),
              variableCapMaxBps: s(PAIR_LP_FEE.variableCapMaxBps),
              halfLifeBlocks: s(PAIR_LP_FEE.halfLifeBlocks),
              halfLifeMinBlocks: s(PAIR_LP_FEE.halfLifeMinBlocks),
              halfLifeMaxBlocks: s(PAIR_LP_FEE.halfLifeMaxBlocks),
              filterBlocks: s(PAIR_LP_FEE.filterBlocks),
              filterMaxBlocks: s(PAIR_LP_FEE.filterMaxBlocks),
              maxVolatilityBps: s(PAIR_LP_FEE.maxVolatilityBps),
            },
          },
        }
      : {}),
    // The dynamic LP fee NEW launchpad markets lock for their pool trades
    // (docs/liquidity-pool-fees.md, "Launchpad pools"; owner decision 20 Oct
    // 2026): the base tiers a creator may pick, the default, and the variable
    // part's terms and bounds, the same model as pairs.lpFee. Present only
    // while the book signs it (config.js POOL_LP_FEE_ON), so a book without it
    // signs exactly the document it signed before. Adding it is a cost
    // increase for traders: on a running book it waits out the notice, and
    // until then new markets lock no LP fee. Markets already created keep
    // the terms they locked.
    ...(c.referralsV2 ? { referralsV2: {
      mode: 'on', tiersBps: REFERRAL_V2_TERMS.tiersBps.map(s), maxTotalBps: s(REFERRAL_V2_TERMS.maxTotalBps),
      withdrawalBps: s(REFERRAL_V2_TERMS.withdrawalBps), withdrawalMinimum: 'network-fee', withdrawalNetworkCharge: 'separate',
    } } : {}),
    ...(c.poolLpFee
      ? {
          poolLpFee: {
            mode: 'dynamic',
            baseTiersBps: POOL_LP_FEE.baseTiersBps.map(s),
            defaultBaseBps: s(POOL_LP_FEE.defaultBaseBps),
            variableControl: s(POOL_LP_FEE.variableControl),
            controlMax: s(POOL_LP_FEE.controlMax),
            variableCapBps: s(POOL_LP_FEE.variableCapBps),
            variableCapMaxBps: s(POOL_LP_FEE.variableCapMaxBps),
            halfLifeBlocks: s(POOL_LP_FEE.halfLifeBlocks),
            halfLifeMinBlocks: s(POOL_LP_FEE.halfLifeMinBlocks),
            halfLifeMaxBlocks: s(POOL_LP_FEE.halfLifeMaxBlocks),
            filterBlocks: s(POOL_LP_FEE.filterBlocks),
            filterMaxBlocks: s(POOL_LP_FEE.filterMaxBlocks),
            maxVolatilityBps: s(POOL_LP_FEE.maxVolatilityBps),
          },
        }
      : {}),
    // Backed characters (docs/backed-characters.md). Present only while the
    // book has them switched on, exactly like pairs: a book without them
    // signs the document it always signed, and adding the section waits out
    // the notice period. New collections must fit these bounds; a collection
    // already open keeps the terms it locked.
    ...(c.backedCharacters
      ? {
          characters: {
            mode: 'on',
            platformBps: s(CHARACTER_LIMITS.platformBps),
            maxTotalBps: s(CHARACTER_LIMITS.maxTotalBps),
            maxRoyaltyBps: s(CHARACTER_LIMITS.maxRoyaltyBps),
            maxCollectorBps: s(CHARACTER_LIMITS.maxCollectorBps),
            maxBackingBps: s(CHARACTER_LIMITS.maxBackingBps),
            maxSupply: s(CHARACTER_LIMITS.maxSupply),
            minPriceAtomic: s(c.characterMinPriceAtomic ?? CHARACTER_MIN_PRICE_ATOMIC),
            backingKind: 'xmr-locked',
            transfers: 'none',
          },
        }
      : {}),
  }
}

/** [path, value] for every leaf, sorted by path. Lists are joined by commas. */
export function flattenRules(rules, prefix = '') {
  const out = []
  for (const [k, v] of Object.entries(rules ?? {})) {
    const path = prefix ? `${prefix}.${k}` : k
    if (Array.isArray(v)) out.push([path, v.map(String).join(',')])
    else if (v && typeof v === 'object') out.push(...flattenRules(v, path))
    else out.push([path, String(v)])
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

// ---------------------------------------------------------------- classify

/**
 * How each field is judged. Every field not listed here is treated as 'any':
 * an unknown change is assumed to raise risk, never the other way round.
 *
 *   higher-costs   a larger number costs users more
 *   lower-risks    a smaller number exposes users to more risk
 *   cap            '0' is no cap; removing or raising a cap loosens it
 *   on-protects    'on' protects users, turning it off does not
 *   any            every change waits (custody, waiver list, method, network)
 */
export const RULE_CLASSES = {
  network: 'any',
  'fees.platformBps': 'higher-costs',
  'fees.maxTotalBps': 'higher-costs',
  'fees.creatorMaxBps': 'higher-costs',
  'fees.defaultCreatorBps': 'higher-costs',
  'fees.createFeeAtomic': 'higher-costs',
  'fees.createFeeWaivers': 'any',
  // A referrer's share is taken from the platform's cut, so no direction of
  // change raises what a trader pays. It still moves who is paid what and is
  // announced, so every change waits out the notice like a risky one. Applies
  // only to markets created after it takes effect (markets.referral_bps).
  'fees.referralPlatformShareBps': 'any',
  'fees.referralCreateShareBps': 'any',
  'fees.poolLpBps': 'higher-costs',
  'fees.poolCreatorMaxBps': 'higher-costs',
  'fees.terminalBps': 'higher-costs',
  // Either direction changes when a new market's pool opens and what its
  // pool opens with, so every change waits out the notice.
  'graduation.reserveAtomic': 'any',
  'exitFee.method': 'any',
  'exitFee.fallbackAtomic': 'higher-costs',
  'exitFee.floorAtomic': 'higher-costs',
  'exitFee.ceilingAtomic': 'higher-costs',
  'exitFee.marginBps': 'higher-costs',
  'exitFee.payoutTxBytes': 'higher-costs',
  'confirmations.fill': 'lower-risks',
  'confirmations.sell': 'lower-risks',
  'caps.maxOrderAtomic': 'cap',
  'caps.maxMarketLiabilitiesAtomic': 'cap',
  'caps.maxBookLiabilitiesAtomic': 'cap',
  'custody.vault': 'any',
  'custody.vaultAddress': 'any',
  'custody.floatBps': 'any',
  'custody.floatMinAtomic': 'any',
  'custody.sweepAboveBps': 'any',
  'custody.refillBelowBps': 'any',
  'allowlist.mode': 'on-protects',
  'notice.hours': 'lower-risks',
  // Turning the price-limit requirement off exposes every trader to any
  // price: a risky change that waits out the notice.
  'trading.priceLimitRequired': 'on-protects',
  'pairs.mode': 'any',
  'pairs.createFeeAtomic': 'higher-costs',
  'pairs.maxRouteSwaps': 'any',
  'pairs.feeRule': 'any',
  // Dynamic LP fee of new pairs. A larger control, cap, half-life or
  // volatility cap charges traders more; the tier list, mode and filter move
  // what a pair may lock in either direction, so every change waits.
  'pairs.lpFee.mode': 'any',
  'pairs.lpFee.baseTiersBps': 'any',
  'pairs.lpFee.defaultBaseBps': 'higher-costs',
  'pairs.lpFee.variableControl': 'higher-costs',
  'pairs.lpFee.controlMax': 'higher-costs',
  'pairs.lpFee.variableCapBps': 'higher-costs',
  'pairs.lpFee.variableCapMaxBps': 'higher-costs',
  'pairs.lpFee.halfLifeBlocks': 'higher-costs',
  'pairs.lpFee.halfLifeMinBlocks': 'any',
  'pairs.lpFee.halfLifeMaxBlocks': 'higher-costs',
  'pairs.lpFee.filterBlocks': 'any',
  'pairs.lpFee.filterMaxBlocks': 'any',
  'pairs.lpFee.maxVolatilityBps': 'higher-costs',
  // Dynamic LP fee of new launchpad markets: judged exactly like pairs.lpFee.
  'poolLpFee.mode': 'any',
  'referralsV2.mode': 'any',
  'referralsV2.tiersBps': 'any',
  'referralsV2.maxTotalBps': 'any',
  'referralsV2.withdrawalBps': 'any',
  'referralsV2.withdrawalMinimum': 'any',
  'referralsV2.withdrawalNetworkCharge': 'any',
  'poolLpFee.baseTiersBps': 'any',
  'poolLpFee.defaultBaseBps': 'higher-costs',
  'poolLpFee.variableControl': 'higher-costs',
  'poolLpFee.controlMax': 'higher-costs',
  'poolLpFee.variableCapBps': 'higher-costs',
  'poolLpFee.variableCapMaxBps': 'higher-costs',
  'poolLpFee.halfLifeBlocks': 'higher-costs',
  'poolLpFee.halfLifeMinBlocks': 'any',
  'poolLpFee.halfLifeMaxBlocks': 'higher-costs',
  'poolLpFee.filterBlocks': 'any',
  'poolLpFee.filterMaxBlocks': 'any',
  'poolLpFee.maxVolatilityBps': 'higher-costs',
  'characters.mode': 'any',
  'characters.platformBps': 'higher-costs',
  'characters.maxTotalBps': 'higher-costs',
  'characters.maxRoyaltyBps': 'higher-costs',
  'characters.maxCollectorBps': 'higher-costs',
  // More of a mint locked as backing is less for the creator and none of it
  // can ever be withdrawn: either direction changes what a collector buys.
  'characters.maxBackingBps': 'any',
  'characters.maxSupply': 'any',
  'characters.minPriceAtomic': 'any',
  'characters.backingKind': 'any',
  'characters.transfers': 'any',
}

const num = (v) => {
  try {
    return { big: BigInt(v) }
  } catch {
    const n = Number(v)
    return Number.isFinite(n) ? { n } : null
  }
}
/** -1, 0, 1, or null when either side is not a number. */
const cmp = (a, b) => {
  const x = num(a)
  const y = num(b)
  if (!x || !y) return null
  if (x.big !== undefined && y.big !== undefined) return x.big < y.big ? -1 : x.big > y.big ? 1 : 0
  const fx = x.big !== undefined ? Number(x.big) : x.n
  const fy = y.big !== undefined ? Number(y.big) : y.n
  return fx < fy ? -1 : fx > fy ? 1 : 0
}

/** 'protect', 'risk', or null when nothing changed. */
export function classifyChange(path, from, to) {
  if (from === to) return null
  if (from === undefined || to === undefined) return 'risk'
  const kind = RULE_CLASSES[path] ?? 'any'
  const c = cmp(to, from)
  switch (kind) {
    case 'higher-costs':
      return c === null ? 'risk' : c > 0 ? 'risk' : 'protect'
    case 'lower-risks':
      return c === null ? 'risk' : c < 0 ? 'risk' : 'protect'
    case 'cap': {
      if (to === '0') return 'risk' // a cap removed
      if (from === '0') return 'protect' // a cap added
      return c === null ? 'risk' : c > 0 ? 'risk' : 'protect'
    }
    case 'on-protects':
      return to === 'on' ? 'protect' : 'risk'
    default:
      return 'risk'
  }
}

/** Every changed field between two rule bodies, classified. */
export function diffRules(from, to) {
  const a = new Map(flattenRules(from))
  const b = new Map(flattenRules(to))
  const paths = [...new Set([...a.keys(), ...b.keys()])].sort()
  const out = []
  for (const path of paths) {
    const cls = classifyChange(path, a.get(path), b.get(path))
    if (cls) out.push({ field: path, from: a.get(path) ?? null, to: b.get(path) ?? null, class: cls, label: describeField(path) })
  }
  return out
}

export const sameRules = (a, b) => diffRules(a, b).length === 0

/** A copy of `rules` with the given changes applied. */
export function applyChanges(rules, changes) {
  const copy = structuredClone(rules)
  for (const c of changes) {
    const parts = c.field.split('.')
    let node = copy
    for (const p of parts.slice(0, -1)) node = node[p] ??= {}
    const last = parts.at(-1)
    node[last] = Array.isArray(node[last]) ? (c.to ? String(c.to).split(',') : []) : c.to
  }
  return copy
}

/** A split document must still make sense on its own. */
export function consistentRules(rules) {
  const fill = Number(rules?.confirmations?.fill)
  const sell = Number(rules?.confirmations?.sell)
  return Number.isInteger(fill) && Number.isInteger(sell) && fill >= 1 && sell >= fill
}

const LABELS = {
  network: 'network',
  'fees.platformBps': 'platform fee (bps, every trade)',
  'fees.maxTotalBps': 'fee ceiling on every trade, platform plus creator (bps)',
  'fees.creatorMaxBps': 'most a creator may add on a curve trade (bps)',
  'fees.poolLpBps': 'LP cut new markets lock for pool trades (bps; 0: liquidity providers earn no fee share)',
  'fees.poolCreatorMaxBps': 'most a creator part charges on a pool trade (bps)',
  'fees.terminalBps': 'terminal fee on trades placed through the terminal, on top of the pad fee and outside the fee ceiling (bps)',
  'graduation.reserveAtomic': 'curve reserve at which a new market graduates into its pool (atomic)',
  'fees.defaultCreatorBps': 'standard launch creator fee (bps)',
  'fees.createFeeAtomic': 'create fee (atomic)',
  'fees.createFeeWaivers': 'creator keys exempt from the create fee',
  'fees.referralPlatformShareBps': "referrer's share of the platform fee (bps of the fee, from the platform's cut)",
  'fees.referralCreateShareBps': "referrer's share of a paid create fee (bps of the fee, from the platform's cut)",
  'exitFee.method': 'exit fee method',
  'exitFee.fallbackAtomic': 'exit fee fallback (atomic)',
  'exitFee.floorAtomic': 'exit fee floor (atomic)',
  'exitFee.ceilingAtomic': 'exit fee ceiling (atomic)',
  'exitFee.marginBps': 'exit fee margin (bps)',
  'exitFee.payoutTxBytes': 'payout size used to price exits (bytes)',
  'confirmations.fill': 'confirmations before a buy fills',
  'confirmations.sell': 'confirmations before a note can be sold',
  'caps.maxOrderAtomic': 'per-order cap (atomic, 0 = none)',
  'caps.maxMarketLiabilitiesAtomic': 'per-market cap (atomic, 0 = none)',
  'caps.maxBookLiabilitiesAtomic': 'book-wide cap (atomic, 0 = none)',
  'custody.vault': 'multisig vault',
  'custody.vaultAddress': 'vault address',
  'custody.floatBps': 'hot wallet float (bps of liabilities)',
  'custody.floatMinAtomic': 'hot wallet minimum float (atomic)',
  'custody.sweepAboveBps': 'sweep to vault above (bps of float target)',
  'custody.refillBelowBps': 'refill from vault below (bps of float target)',
  'allowlist.mode': 'team-only allowlist',
  'notice.hours': 'notice period for changes that cost users (hours)',
  'trading.priceLimitRequired': 'every buy, sell, swap and liquidity op must carry a price limit (on: an op without one is refused)',
  'pairs.mode': 'coin-coin pools (pairs of graduated coins, units only)',
  'pairs.createFeeAtomic': 'fee to create a coin-coin pool (atomic)',
  'pairs.maxRouteSwaps': 'most swaps in one route',
  'pairs.feeRule': 'who a coin-coin swap pays: the sold coin, at its own locked fees',
  'pairs.lpFee.mode': 'LP fee of new coin-coin pools (dynamic: a base fee plus a part that rises with recent price moves; kept in the pool)',
  'pairs.lpFee.baseTiersBps': 'base LP fees a pair creator may choose (bps)',
  'pairs.lpFee.defaultBaseBps': 'base LP fee when the creator does not choose (bps)',
  'pairs.lpFee.variableControl': 'variable LP fee control A: A x (volatility bps)^2 / 1e8 bps',
  'pairs.lpFee.controlMax': 'largest variable LP fee control a pair may lock',
  'pairs.lpFee.variableCapBps': 'variable LP fee cap new pairs lock (bps)',
  'pairs.lpFee.variableCapMaxBps': 'largest variable LP fee cap a pair may lock (bps)',
  'pairs.lpFee.halfLifeBlocks': 'volatility half-life new pairs lock (blocks)',
  'pairs.lpFee.halfLifeMinBlocks': 'shortest volatility half-life a pair may lock (blocks)',
  'pairs.lpFee.halfLifeMaxBlocks': 'longest volatility half-life a pair may lock (blocks)',
  'pairs.lpFee.filterBlocks': 'blocks in which swaps share one volatility reference',
  'pairs.lpFee.filterMaxBlocks': 'longest volatility filter period a pair may lock (blocks)',
  'pairs.lpFee.maxVolatilityBps': 'volatility cap (bps of log-price move)',
  'poolLpFee.mode': 'LP fee of new launchpad pools, a coin against XMR (dynamic: a base fee the creator picks plus a part that rises with recent price moves; kept in the pool for its liquidity providers; curve trades never pay it)',
  'referralsV2.mode': 'three-tier referrals from actual platform fees; existing links migrate after notice; creator fees and deposits are excluded',
  'referralsV2.tiersBps': 'L1, L2 and L3 shares of platform fees in basis points (24.5%, 7%, 3.5%)',
  'referralsV2.maxTotalBps': 'maximum combined referral share of platform fees in basis points (35%)',
  'referralsV2.withdrawalBps': 'intentional on-chain withdrawals: 1% of the gross withdrawal, after trading fees, including claims and character seller payouts (bps); internal credits and refunds excluded',
  'referralsV2.withdrawalMinimum': 'the platform withdrawal fee is at least the network fee',
  'referralsV2.withdrawalNetworkCharge': 'the network charge is separate, in addition to the platform withdrawal fee; signed minimum payouts apply to the net amount',
  'poolLpFee.baseTiersBps': 'base LP fees a launch creator may choose (bps)',
  'poolLpFee.defaultBaseBps': 'base LP fee of a launch whose creator does not choose (bps)',
  'poolLpFee.variableControl': 'variable LP fee control A of new launchpad pools: A x (volatility bps)^2 / 1e8 bps',
  'poolLpFee.controlMax': 'largest variable LP fee control a launchpad pool may lock',
  'poolLpFee.variableCapBps': 'variable LP fee cap new launchpad pools lock (bps)',
  'poolLpFee.variableCapMaxBps': 'largest variable LP fee cap a launchpad pool may lock (bps)',
  'poolLpFee.halfLifeBlocks': 'volatility half-life new launchpad pools lock (blocks)',
  'poolLpFee.halfLifeMinBlocks': 'shortest volatility half-life a launchpad pool may lock (blocks)',
  'poolLpFee.halfLifeMaxBlocks': 'longest volatility half-life a launchpad pool may lock (blocks)',
  'poolLpFee.filterBlocks': 'blocks in which launchpad pool trades share one volatility reference',
  'poolLpFee.filterMaxBlocks': 'longest volatility filter period a launchpad pool may lock (blocks)',
  'poolLpFee.maxVolatilityBps': 'launchpad pool volatility cap (bps of log-price move)',
  'characters.mode': 'backed characters (collectibles with creator royalties, collector rewards and locked backing)',
  'characters.platformBps': 'platform part of every character mint and resale (bps)',
  'characters.maxTotalBps': 'ceiling on a character resale: platform + creator royalty + collector rewards (bps)',
  'characters.maxRoyaltyBps': 'most a collection may set as creator royalty (bps)',
  'characters.maxCollectorBps': 'most a collection may set as collector rewards, a share of trading fees (bps)',
  'characters.maxBackingBps': 'most of a mint price a collection may lock as backing (bps)',
  'characters.maxSupply': 'most characters one collection may hold',
  'characters.minPriceAtomic': 'lowest mint or listing price (atomic)',
  'characters.backingKind': 'how backing is held (xmr-locked: a fixed XMR amount in the book that nobody can withdraw)',
  'characters.transfers': 'free transfers of characters (none: a character changes hands only by a sale that pays the royalty)',
}
export const describeField = (path) => LABELS[path] ?? path

// ---------------------------------------------------------------- signing

const lp = (v) => {
  const b = Buffer.from(String(v ?? ''), 'utf8')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(b.length)
  return Buffer.concat([len, b])
}

/** Canonical bytes a rules version is signed over: length-prefixed fields, the
 *  same scheme receipts, roots and manifests use. */
export function rulesPayload(r) {
  const fields = [
    RULES_DOMAIN,
    `schema=${r.schema}`,
    `network=${r.network}`,
    `version=${r.version}`,
    `kind=${r.kind}`,
    `publishedAt=${r.publishedAt}`,
    `effectiveAt=${r.effectiveAt}`,
    `prevHash=${r.prevHash ?? ''}`,
    `supersedes=${r.supersedes ?? 0}`,
    ...flattenRules(r.rules).map(([k, v]) => `rule:${k}=${v}`),
  ]
  return Buffer.concat(fields.map(lp))
}

export const rulesHash = (r) => crypto.createHash('sha256').update(rulesPayload(r)).digest('hex')

export function signRules(unsigned, key) {
  const payload = rulesPayload(unsigned)
  return {
    ...unsigned,
    hash: crypto.createHash('sha256').update(payload).digest('hex'),
    operatorPk: hex(key.publicKey),
    signature: crypto.sign(null, payload, key.privateKey).toString('hex'),
  }
}

/** Is `r` superseded: a later version published before r took effect. */
const supersededIn = (records, r) => records.some((o) => o.version > r.version && o.publishedAt < r.effectiveAt)

/** The version in force at time t, among `records`. */
export function activeAt(records, t) {
  let best = null
  for (const r of records) {
    if (r.effectiveAt > t || supersededIn(records, r)) continue
    if (!best || r.version > best.version) best = r
  }
  return best
}

/** The version waiting to take effect at time t, if any. */
export function pendingAt(records, t) {
  let best = null
  for (const r of records) {
    if (r.effectiveAt <= t || supersededIn(records, r)) continue
    if (!best || r.version > best.version) best = r
  }
  return best
}

/**
 * Check a published history without trusting the publisher: signatures, hash
 * links, versions 1..n, publishedAt non-decreasing, and that every change
 * which raised cost or risk was published with at least the notice the
 * active rules promised (and never under 48h on mainnet). `records` oldest
 * first. tools/verify-rules.mjs is a standalone copy of this.
 */
/**
 * Rules under which changes need no notice: a team-only rehearsal (allowlist
 * on, so no public user holds anything yet) or a declared public test phase
 * (phase.mode = test, shown on every page as "rules can change at any time").
 */
export const noticeExempt = (rules) => rules?.allowlist?.mode === 'on' || rules?.phase?.mode === 'test'

export function verifyRulesHistory(records, { operatorPk = null } = {}) {
  const problems = []
  const pk = operatorPk ?? records[0]?.operatorPk
  let prevHash = ''
  let prevPublished = -Infinity
  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    const where = `version ${r.version}`
    if (r.domain !== RULES_DOMAIN) problems.push(`${where}: not a rules document`)
    if (r.version !== i + 1) problems.push(`${where}: expected version ${i + 1}; versions must run 1, 2, 3 without gaps`)
    if ((r.prevHash ?? '') !== prevHash) problems.push(`${where}: prevHash does not name the version before it`)
    if (r.publishedAt < prevPublished) problems.push(`${where}: published before the version ahead of it`)
    if (r.effectiveAt < r.publishedAt) problems.push(`${where}: effective before it was published`)
    if (r.operatorPk !== pk) problems.push(`${where}: signed by a different key (${r.operatorPk})`)
    const expectedHash = rulesHash(r)
    if (r.hash !== expectedHash) problems.push(`${where}: hash does not match its contents`)
    let sigOk = false
    try {
      sigOk = crypto.verify(null, rulesPayload(r), publicKeyFromRaw(unhex(r.operatorPk)), Buffer.from(r.signature, 'hex'))
    } catch {
      sigOk = false
    }
    if (!sigOk) problems.push(`${where}: signature does not verify`)
    if (i > 0) {
      const before = records.slice(0, i)
      const base = activeAt(before, r.publishedAt)
      if (base) {
        const risky = diffRules(base.rules, r.rules).filter((c) => c.class === 'risk')
        if (risky.length && !noticeExempt(base.rules)) {
          const promised = Number(base.rules?.notice?.hours ?? 0)
          const floor = r.network === 'mainnet' ? Math.max(promised, MAINNET_MIN_RULES_NOTICE_HOURS) : promised
          if (r.effectiveAt - r.publishedAt < floor * HOUR_MS) {
            problems.push(
              `${where}: raises cost or risk (${risky.map((c) => c.field).join(', ')}) with less than ${floor}h notice`,
            )
          }
        }
      }
    }
    prevHash = r.hash
    prevPublished = r.publishedAt
  }
  return { ok: problems.length === 0, count: records.length, problems }
}

// ---------------------------------------------------------------- waiver

/** What a waived creator signs to claim a free market creation. */
export function waiverMessage({ networkByte, symbol, name }) {
  return Buffer.concat([WAIVER_DOMAIN, String(networkByte), String(symbol), String(name)].map(lp))
}

export function verifyWaiver({ pubkey, signature, networkByte, symbol, name }) {
  try {
    return crypto.verify(
      null,
      waiverMessage({ networkByte, symbol, name }),
      publicKeyFromRaw(unhex(pubkey)),
      Buffer.from(String(signature), 'hex'),
    )
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- owner terms

export const OWNER_TERMS_DOMAIN = 'XPAD-OWNER-TERMS-V1'

/**
 * What an owner-list creator key signs to launch with its own platform fee:
 * the market (network, symbol, name) and the exact terms (platform, total,
 * every split, sorted by name). A signature for one market or one set of
 * terms is useless for any other.
 */
export function ownerTermsMessage({ networkByte, symbol, name, platformBps, totalBuyBps, splits = {}, lpBaseFeeBps = null }) {
  const parts = Object.entries(splits ?? {})
    .map(([k, v]) => `${k}=${String(v)}`)
    .sort()
  // A launch that names its own launchpad-pool base LP fee tier signs it too,
  // as one more length-prefixed field under its own label. A launch that does
  // not name one (every launch signed before the tier existed) signs exactly
  // the bytes it always signed.
  const tier = lpBaseFeeBps === null || lpBaseFeeBps === undefined || lpBaseFeeBps === '' ? [] : [`lpBaseFeeBps=${String(lpBaseFeeBps)}`]
  return Buffer.concat(
    [OWNER_TERMS_DOMAIN, String(networkByte), String(symbol), String(name), String(platformBps), String(totalBuyBps), parts.join(','), ...tier].map(lp),
  )
}

export function verifyOwnerTerms({ pubkey, signature, ...terms }) {
  try {
    return crypto.verify(null, ownerTermsMessage(terms), publicKeyFromRaw(unhex(pubkey)), Buffer.from(String(signature), 'hex'))
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- telegram

/** A notifier that posts to one Telegram chat, or null when unconfigured. */
export function telegramNotifier({ botToken, chatId, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = TELEGRAM) {
  if (!botToken || !chatId) return null
  return async (text) => {
    const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`telegram answered ${res.status}`)
    return true
  }
}

const fmtChange = (c) => `${c.label}: ${c.from ?? '(none)'} -> ${c.to ?? '(none)'}`

// ---------------------------------------------------------------- the ledger

export function migrateRules(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rules_versions (
      version      INTEGER PRIMARY KEY,
      hash         TEXT NOT NULL UNIQUE,
      prev_hash    TEXT NOT NULL,
      effective_at INTEGER NOT NULL,
      published_at INTEGER NOT NULL,
      body         TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS rules_versions_no_update BEFORE UPDATE ON rules_versions
      BEGIN SELECT RAISE(ABORT, 'rules history is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS rules_versions_no_delete BEFORE DELETE ON rules_versions
      BEGIN SELECT RAISE(ABORT, 'rules history is append-only'); END;
    CREATE TABLE IF NOT EXISTS rules_notices (
      version  INTEGER NOT NULL,
      kind     TEXT NOT NULL,
      sent_at  INTEGER NOT NULL,
      PRIMARY KEY (version, kind)
    );
    CREATE TABLE IF NOT EXISTS rules_allowlist_snapshot (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      keys       TEXT NOT NULL,
      addresses  TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
}

export class Rules {
  /**
   * @param key      the operator signing key (receipts.js loadOperatorKey)
   * @param config   the rules body the configuration asks for (rulesFrom())
   * @param now      clock, ms
   * @param notify   async (text) => void, or null; never awaited by callers
   */
  constructor(db, { key, config = rulesFrom(BOOT_CONFIG), now = Date.now, notify = telegramNotifier() } = {}) {
    if (!key) throw new Error('Rules needs the operator key')
    this.db = db
    this.key = key
    this.config = config
    this.now = now
    this.notify = notify
    this.listeners = []
    this.appliedVersion = null
    /** The last notice sent, for tests and diagnostics. Never awaited. */
    this.lastNotice = null
    migrateRules(db)
    this.records = db
      .prepare('SELECT body FROM rules_versions ORDER BY version ASC')
      .all()
      .map((r) => JSON.parse(r.body))
    this.reconcile()
  }

  get operatorPk() {
    return hex(this.key.publicKey)
  }

  latest() {
    return this.records.at(-1) ?? null
  }

  active(t = this.now()) {
    return activeAt(this.records, t)
  }

  pending(t = this.now()) {
    return pendingAt(this.records, t)
  }

  version(n) {
    return this.records.find((r) => r.version === Number(n)) ?? null
  }

  history() {
    return this.records.slice()
  }

  #publish({ kind, rules, effectiveAt, supersedes = 0, t }) {
    const prev = this.latest()
    const base = this.active(t)
    const unsigned = {
      domain: RULES_DOMAIN,
      schema: RULES_SCHEMA,
      network: rules.network,
      version: (prev?.version ?? 0) + 1,
      kind,
      publishedAt: t,
      effectiveAt,
      prevHash: prev?.hash ?? '',
      supersedes,
      rules,
    }
    const signed = signRules(unsigned, this.key)
    // Not signed: recomputable by anyone from the version it changes.
    signed.changes = base ? diffRules(base.rules, rules) : []
    this.db
      .prepare(
        `INSERT INTO rules_versions (version, hash, prev_hash, effective_at, published_at, body)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(signed.version, signed.hash, signed.prevHash, signed.effectiveAt, signed.publishedAt, JSON.stringify(signed))
    this.records.push(signed)
    return signed
  }

  /** Turn the configuration into versions. Runs at boot; see the header. */
  reconcile(t = this.now()) {
    const config = this.config
    if (this.records.length === 0) {
      this.#publish({ kind: 'genesis', rules: config, effectiveAt: t, t })
      return { action: 'genesis' }
    }
    const active = this.active(t)
    const pending = this.pending(t)
    const target = pending ?? active ?? this.latest()
    if (sameRules(config, target.rules)) return { action: 'none' }
    if (!active) throw new Error('rules history has no active version')

    if (pending && sameRules(config, active.rules)) {
      const r = this.#publish({ kind: 'cancel', rules: active.rules, effectiveAt: t, supersedes: pending.version, t })
      this.#notifyOnce(pending.version, 'cancelled', () =>
        `jamtis: the pending rules change v${pending.version} was cancelled by v${r.version}. The current rules stay in force.`,
      )
      return { action: 'cancel', version: r.version }
    }

    const changes = diffRules(active.rules, config)
    const risky = changes.filter((c) => c.class === 'risk')
    // The notice period protects people holding something under the old
    // rules. A team-only book has none; a declared public test phase has told
    // everyone the rules can change at any time. Either applies changes at
    // once, including the one that leaves the test phase. On a live public
    // book every risky change waits out the notice.
    if (risky.length === 0 || noticeExempt(active.rules)) {
      const r = this.#publish({ kind: 'immediate', rules: config, effectiveAt: t, supersedes: pending?.version ?? 0, t })
      return { action: 'immediate', version: r.version }
    }

    let supersedes = pending?.version ?? 0
    let part = null
    const protective = changes.filter((c) => c.class === 'protect')
    if (protective.length) {
      const interim = applyChanges(active.rules, protective)
      if (consistentRules(interim)) {
        part = this.#publish({ kind: 'immediate-part', rules: interim, effectiveAt: t, supersedes, t })
        supersedes = 0
      }
    }
    // The notice is the longer of what the active rules promised and what the
    // new configuration says, so lowering the notice cannot shorten its own.
    const hours = Math.max(Number(active.rules.notice?.hours ?? 0), Number(config.notice?.hours ?? 0))
    const queued = this.#publish({ kind: 'pending', rules: config, effectiveAt: t + Math.round(hours * HOUR_MS), supersedes, t })
    this.#notifyOnce(queued.version, 'queued', () => this.#queuedText(queued))
    return { action: 'pending', version: queued.version, immediatePart: part?.version ?? null }
  }

  /** Call often (the book's tick). Fires listeners when the active version changes. */
  tick(t = this.now()) {
    const a = this.active(t)
    if (!a || a.version === this.appliedVersion) return null
    this.appliedVersion = a.version
    for (const fn of this.listeners) fn(a)
    if (a.kind === 'pending') {
      this.#notifyOnce(a.version, 'effective', () =>
        `jamtis: rules v${a.version} are now in effect. ${a.changes.map(fmtChange).join('; ')}`,
      )
    }
    return a
  }

  onChange(fn) {
    this.listeners.push(fn)
  }

  #queuedText(r) {
    const risky = r.changes.filter((c) => c.class === 'risk')
    return (
      `jamtis: rules change v${r.version} queued, effective ${new Date(r.effectiveAt).toISOString()} ` +
      `(${Math.round((r.effectiveAt - r.publishedAt) / HOUR_MS)}h notice). ` +
      `${risky.map(fmtChange).join('; ')}. Exits stay open under the current rules until then.`
    )
  }

  /** Send once per (version, kind), across restarts. Never blocks, never throws. */
  #notifyOnce(version, kind, text) {
    if (!this.notify) return
    const fresh = this.db
      .prepare('INSERT OR IGNORE INTO rules_notices (version, kind, sent_at) VALUES (?, ?, ?)')
      .run(version, kind, this.now()).changes
    if (!fresh) return
    this.lastNotice = Promise.resolve()
      .then(() => this.notify(text()))
      .catch((err) => console.error(`[xmrpad] rules notice (${kind} v${version}) not sent:`, err.message ?? err))
  }

  // -------------------------------------------------------- allowlist memory

  /** The last allowlist in force, kept privately so a pending 'allowlist off'
   *  can still be enforced with the old entries. Never published. */
  saveAllowlist(keys, addresses) {
    this.db
      .prepare(
        `INSERT INTO rules_allowlist_snapshot (id, keys, addresses, updated_at) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET keys = excluded.keys, addresses = excluded.addresses, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify([...keys]), JSON.stringify([...addresses]), this.now())
  }

  loadAllowlist() {
    const row = this.db.prepare('SELECT keys, addresses FROM rules_allowlist_snapshot WHERE id = 1').get()
    return row ? { keys: JSON.parse(row.keys), addresses: JSON.parse(row.addresses) } : { keys: [], addresses: [] }
  }

  // -------------------------------------------------------- public views

  pendingView(t = this.now()) {
    const p = this.pending(t)
    if (!p) return null
    const active = this.active(t)
    const changes = diffRules(active.rules, p.rules)
    return {
      version: p.version,
      effectiveAt: p.effectiveAt,
      publishedAt: p.publishedAt,
      secondsLeft: Math.max(0, Math.ceil((p.effectiveAt - t) / 1000)),
      activeVersion: active.version,
      changes,
      note:
        'These changes raise what users pay or risk, so they wait out the notice period. Until effectiveAt the book ' +
        'enforces the active rules, and exits stay open under them.',
    }
  }

  document(t = this.now(), live = {}) {
    return {
      domain: RULES_DOMAIN,
      schema: RULES_SCHEMA,
      operatorPk: this.operatorPk,
      network: this.config.network,
      active: this.active(t),
      pending: this.pendingView(t),
      history: this.history(),
      /** Unsigned, live: changes at runtime without a new version. */
      live,
      verify:
        'node tools/verify-rules.mjs <book url or saved rules.json> checks every signature, hash link, version number and notice period offline.',
    }
  }
}
