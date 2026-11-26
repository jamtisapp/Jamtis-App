/* Builder tools: tax mode, quote tokens ("any pair"), rewards and the fee ceiling.
 *
 * Pure data and math, shared by the launch page, the keeper (server/keeper.mjs) and
 * the tests. No network, no keys. Every pump.fun number below was READ from mainnet
 * on 2026-10-30 (read-only; see monero-side/tasks/SOLANA-SIDE-PLAN.md §8). If pump
 * changes its fee config, these constants go stale: the launch path still simulates
 * the real transaction and refuses a stored fee other than the one asked for.
 *
 * What "tax mode" is, precisely: pump.fun's own per-coin creator fee
 * (create_v2 `creator_fee_bps`, Global.max_configurable_creator_fee_bps = 100). Pump's
 * program charges it on every buy and sell on the bonding curve and, after graduation,
 * on the coin's canonical PumpSwap pool, whichever app sends the trade. It is NOT a
 * Token-2022 transfer fee: wallet-to-wallet transfers and any other pool (Raydium,
 * Meteora, ...) someone opens for the coin pay nothing.
 */

import { MAX_CREATOR_FEE_BPS, DEFAULT_CREATOR_FEE_BPS } from './fees.js';

/** Venue fees measured 2026-10-30; creator ceiling re-read 2026-11-25. */
export const PUMP_FEES = Object.freeze({
  measuredAt: '2026-10-30',
  creatorCapMeasuredAt: '2026-11-25',
  maxConfigurableCreatorFeeBps: MAX_CREATOR_FEE_BPS,
  /** Existing coins can retain the previous 3% rate. Never use the launch cap for them. */
  legacyCreatorFeeCeilingBps: 300,
  /** Bonding curve protocol fee, every quote (pump-fees FeeConfig, single tier). */
  curveProtocolBps: 95,
  /** Creator fee pump applies when the coin's own rate is ignored (SOL and USDC quotes). */
  scheduleCreatorBps: 30,
  /** PumpSwap pool fees for an "exotic" quote (anything but SOL/USDC), plus the pool's own creator fee. */
  ammExotic: { lpBps: 20, protocolBps: 5 },
  /** PumpSwap first market-cap tier for SOL/USDC quotes (later tiers move bps between protocol and creator). */
  ammScheduleFirstTier: { lpBps: 2, protocolBps: 93, creatorBps: 30 },
});

/** Owner rule from the Monero side: everything a trader pays on one trade stays at or under 5%. */
export const TOTAL_FEE_CAP_BPS = 500;

/** The deployed mcp-vault. 2 only after the audited, multisig-approved upgrade (monerochanpad-v2). */
export const PROGRAM_VERSION = 1;

export const TAX_MODES = Object.freeze([
  { id: 'off', creatorFeeBps: DEFAULT_CREATOR_FEE_BPS },
  { id: 'fee50', creatorFeeBps: 50 },
]);

/** Launch policy only. Historical coin fees and payout math retain their rates. */
export function validateCreatorFee(feeBps, liveMax) {
  const cap = arguments.length < 2 ? MAX_CREATOR_FEE_BPS : Number(liveMax?.toString());
  if (!Number.isSafeInteger(cap) || cap < 0) throw new Error('Could not verify the current creator fee limit.');
  if (!Number.isInteger(feeBps) || feeBps < 1 || feeBps > Math.min(cap, MAX_CREATOR_FEE_BPS)) {
    throw new Error(`Creator fee must be above 0% and at most ${(Math.min(cap, MAX_CREATOR_FEE_BPS) / 100).toFixed(2)}%. Review the launch fee.`);
  }
  return feeBps;
}

export function taxMode(id) {
  const m = TAX_MODES.find((t) => t.id === id);
  if (!m) throw new Error('Unknown tax mode.');
  validateCreatorFee(m.creatorFeeBps);
  return m;
}

/*
 * Quote tokens. `admission` is how pump's create_v2 admits the mint (measured):
 *   sol          native SOL                       creator fee fixed by pump's schedule
 *   global       Global.whitelisted_quote_mints   (USDC only) creator fee fixed by schedule
 *   quoteControl QuoteControl list               coin's own creator fee, subject to the live cap
 *   pumpCoin     a pump coin's own curve (depth)  coin's own creator fee, subject to the live cap
 * `payout[v]` is whether fees can be collected AND split by vault program version v:
 *   simulated    collect + distribute succeeded in a mainnet simulation with real fees
 *   localnet     passes the program's localnet tests, never run against mainnet fees
 *   unproven     should work by reading the code, never simulated with accrued fees
 *   blocked      the program cannot move this fee (wrong token program, or lamports)
 */
export const QUOTES = Object.freeze([
  { id: 'wxmr', label: 'wXMR', mint: 'WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp', decimals: 12, tokenProgram: 'spl', admission: 'quoteControl', payout: { 1: 'simulated', 2: 'localnet' } },
  { id: 'moonero', label: '$MOONERO', mint: '5urtZSdyA4NreUvNatq4ZV14djo5ohuWNG415YxBpump', decimals: 6, tokenProgram: 'token2022', admission: 'pumpCoin', payout: { 1: 'blocked', 2: 'localnet' } },
  { id: 'usdc', label: 'USDC', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, tokenProgram: 'spl', admission: 'global', payout: { 1: 'unproven', 2: 'unproven' } },
  { id: 'sol', label: 'SOL', mint: 'So11111111111111111111111111111111111111112', decimals: 9, tokenProgram: 'spl', admission: 'sol', payout: { 1: 'blocked', 2: 'blocked' } },
  // Fee route C ("direct"): no splitter registration. Pump's creator is the launcher's own
  // wallet, so the whole creator fee goes straight to it. Splits arrive with splitter v2.
  { id: 'zec', label: 'ZEC', mint: 'A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS', decimals: 8, tokenProgram: 'spl', admission: 'quoteControl', payout: { 1: 'direct', 2: 'direct' } },
  { id: 'wnear', label: 'wNEAR', mint: '3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG', decimals: 9, tokenProgram: 'spl', admission: 'quoteControl', payout: { 1: 'direct', 2: 'direct' } },
]);

/** 'vault' = creator is the coin's splitter PDA (wXMR). 'direct' = creator is the launcher's wallet. */
export function feeRoute(id, { program = PROGRAM_VERSION } = {}) {
  return quote(id).payout[program] === 'direct' ? 'direct' : 'vault';
}

/** A direct-route coin's whole creator fee goes to the creator; nothing is split. */
export function directSplit(feeBps) {
  validateCreatorFee(feeBps);
  return { deployer: feeBps, liquidity: 0, buyback: 0, platform: 0, referrer: 0 };
}

export function quote(id) {
  const q = QUOTES.find((x) => x.id === id);
  if (!q) throw new Error('Unknown quote token.');
  return q;
}

/** Pump stores the coin's own creator fee only for these admissions; SOL/USDC get the schedule. */
export const creatorFeeConfigurable = (q) => q.admission === 'quoteControl' || q.admission === 'pumpCoin';

/** The payout states that let the site offer a launch. "localnet" counts only on the program it was tested on. */
const PAYOUT_OK = new Set(['simulated', 'localnet']);

/**
 * Can a coin be launched with this quote and tax mode on this program version?
 * Returns { ok, reason }. `reason` is a stable id the UI translates.
 */
export function quoteAvailability(id, { mode = 'off', program = PROGRAM_VERSION } = {}) {
  const q = quote(id);
  taxMode(mode);
  const payout = q.payout[program] || 'blocked';
  // SOL and USDC use Pump's schedule rather than the selected configurable rate.
  if (!creatorFeeConfigurable(q)) return { ok: false, reason: 'scheduleFee' };
  if (payout === 'direct') return { ok: true, reason: null };
  // The unshipped v2 economics require at least 200 bps; never show negative shares.
  if (program === 2 && taxMode(mode).creatorFeeBps < 200) return { ok: false, reason: 'payoutBlocked' };
  if (payout === 'blocked') return { ok: false, reason: program === 1 && q.tokenProgram === 'token2022' ? 'needsUpgrade' : 'payoutBlocked' };
  if (!PAYOUT_OK.has(payout)) return { ok: false, reason: 'payoutUnproven' };
  return { ok: true, reason: null };
}

/*
 * The vault split. Version 1 is the DEPLOYED program: it splits whatever it
 * collected 80/50/50/20 parts of 200, whatever the coin's fee was, liquidity takes
 * the rounding remainder (lib.rs split_amounts). A 3% coin launched on it therefore
 * splits 40% / 25% / 25% / 10% of 3% FOREVER: v2 reads a 72-byte v1 record as 200 bps.
 * Version 2 (monerochanpad-v2, not deployed) stores the fee per coin and keeps the
 * pad's buckets fixed at 120 bps of trade: deployer = fee - 120.
 */
export const V1_SPLIT = Object.freeze({ deployer: 80, liquidity: 50, buyback: 50, platform: 20 });
const V1_DENOMINATOR = 200n;
const V2_REFERRER_PCT = 30n;

/** Bucket shares in bps of trade value, for display. Sums to feeBps exactly. */
export function launchSplit(feeBps, { program = PROGRAM_VERSION, referrer = false } = {}) {
  // This is also used to display existing 2–3% coins. Launch validation is separate.
  if (!Number.isInteger(feeBps) || feeBps < 1 || feeBps > 300) throw new Error('Invalid recorded creator fee.');
  if (program === 1) {
    if (referrer) throw new Error('The deployed program has no referrer.');
    const of = (b) => (feeBps * b) / 200;
    return { deployer: of(80), liquidity: of(50), buyback: of(50), platform: of(20), referrer: 0 };
  }
  if (program !== 2 || feeBps < 200) throw new Error('Fee splitter v2 requires at least a 2.00% fee and is unavailable for new launches.');
  const ref = referrer ? Number((20n * V2_REFERRER_PCT) / 100n) : 0;
  return { deployer: feeBps - 120, liquidity: 50, buyback: 50, platform: 20 - ref, referrer: ref };
}

/** Same integer arithmetic as the program, so the keeper's dry-run predicts exact base units. */
export function splitAmounts(total, { program = PROGRAM_VERSION, feeBps = 200, referrer = false, split = V1_SPLIT } = {}) {
  const t = BigInt(total);
  if (t < 0n) throw new Error('Negative amount.');
  if (program === 1) {
    const part = (b) => (t * BigInt(b)) / V1_DENOMINATOR;
    const deployer = part(split.deployer), buyback = part(split.buyback), platform = part(split.platform);
    return { deployer, liquidity: t - deployer - buyback - platform, buyback, platform, referrer: 0n };
  }
  const fee = BigInt(feeBps);
  if (program !== 2 || fee < 200n) throw new Error('Unsupported v2 creator fee.');
  const refBps = referrer ? (BigInt(split.platform) * V2_REFERRER_PCT) / 100n : 0n;
  const part = (b) => (t * b) / fee;
  const deployer = part(fee - BigInt(split.liquidity + split.buyback + split.platform));
  const buyback = part(BigInt(split.buyback)), platform = part(BigInt(split.platform) - refBps), ref = part(refBps);
  return { deployer, liquidity: t - deployer - buyback - platform - ref, buyback, platform, referrer: ref };
}

/**
 * What a trader pays on one trade of the coin itself, in bps of trade value.
 * venue 'curve' = pump bonding curve, 'amm' = the canonical PumpSwap pool after graduation.
 * Does NOT include the hop(s) a SOL buyer pays to get the quote token first: see `routeHops`.
 */
export function tradeCost(id, feeBps, venue = 'curve') {
  const q = quote(id);
  const own = creatorFeeConfigurable(q);
  if (venue === 'curve') {
    const creatorBps = own ? feeBps : PUMP_FEES.scheduleCreatorBps;
    return { lpBps: 0, protocolBps: PUMP_FEES.curveProtocolBps, creatorBps, totalBps: PUMP_FEES.curveProtocolBps + creatorBps };
  }
  if (venue !== 'amm') throw new Error('Unknown venue.');
  if (own) {
    const { lpBps, protocolBps } = PUMP_FEES.ammExotic;
    return { lpBps, protocolBps, creatorBps: feeBps, totalBps: lpBps + protocolBps + feeBps };
  }
  const t = PUMP_FEES.ammScheduleFirstTier;
  return { lpBps: t.lpBps, protocolBps: t.protocolBps, creatorBps: t.creatorBps, totalBps: t.lpBps + t.protocolBps + t.creatorBps };
}

/**
 * Extra swaps a SOL holder makes to reach the quote token. Measured where we could:
 * $MOONERO's own PumpSwap pool (wXMR quote) carries a 2.00% creator fee + 0.25%.
 * The SOL -> wXMR hop is routed by Jupiter and was NOT measured (null).
 */
export function routeHops(id) {
  if (id === 'wxmr') return [{ hop: 'SOL->wXMR', bps: null }];
  if (id === 'moonero') return [{ hop: 'SOL->wXMR', bps: null }, { hop: 'wXMR->$MOONERO', bps: PUMP_FEES.ammExotic.lpBps + PUMP_FEES.ammExotic.protocolBps + 200 }];
  if (feeRoute(id) === 'direct') return [{ hop: 'SOL->' + quote(id).label, bps: null }];
  return [];
}

/** The one ceiling. Checks both venues, and the known hops, against the 5% cap. */
export function feeCeiling(id, mode = 'off') {
  const feeBps = taxMode(mode).creatorFeeBps;
  const curve = tradeCost(id, feeBps, 'curve'), amm = tradeCost(id, feeBps, 'amm');
  const hops = routeHops(id);
  const knownHopBps = hops.reduce((n, h) => n + (h.bps || 0), 0);
  const worst = Math.max(curve.totalBps, amm.totalBps);
  return {
    capBps: TOTAL_FEE_CAP_BPS, curve, amm, hops,
    withinCap: worst <= TOTAL_FEE_CAP_BPS,
    // With the routing hops a SOL buyer pays. Unmeasured hops count as 0, so this is a floor.
    withHopsFloorBps: worst + knownHopBps,
    withinCapWithHops: worst + knownHopBps <= TOTAL_FEE_CAP_BPS,
    unmeasuredHops: hops.some((h) => h.bps == null),
  };
}

/*
 * Where the deployer's share goes. Only `self` and `wallet` are enforced by the program
 * (it pays the recorded payee). `holders` here is creator-signed: the payee is the
 * creator's wallet and the keeper prepares holder payouts the creator reviews and signs.
 * The site never holds or moves the money. It is a public promise, not an on-chain rule.
 * The pad-wallet "holders" kind in shared/fees.js stays off: it would need a pad hot key.
 */
export const REWARD_TARGETS = Object.freeze([
  { id: 'self', enforced: true },
  { id: 'wallet', enforced: true },
  { id: 'holders-signed', enforced: false, holdersPct: [25, 50, 100] },
]);

/** Everything the launch page shows under "who gets what", in bps of trade value. */
export function rewardsPlan({ quoteId = 'wxmr', mode = 'off', target = 'self', holdersPct = 0, program = PROGRAM_VERSION } = {}) {
  const t = REWARD_TARGETS.find((r) => r.id === target);
  if (!t) throw new Error('Choose where your share goes.');
  if (target === 'holders-signed' && !t.holdersPct.includes(holdersPct)) throw new Error('Choose how much goes to holders.');
  const feeBps = taxMode(mode).creatorFeeBps;
  const s = feeRoute(quoteId, { program }) === 'direct' ? directSplit(feeBps) : launchSplit(feeBps, { program });
  const toHolders = target === 'holders-signed' ? Math.floor((s.deployer * holdersPct) / 100) : 0;
  return {
    feeBps, split: s, enforcedOnChain: t.enforced,
    creatorBps: s.deployer - toHolders, holdersBps: toHolders,
    ceiling: feeCeiling(quoteId, mode),
  };
}

/**
 * Pro-rata holder payouts from `pool` base units. Pure; the keeper feeds it a
 * snapshot. Excluded owners (pool vaults, the bonding curve, the creator, burn
 * addresses) never receive. Floors every share; the dust stays with the payer.
 * `maxRecipients` keeps the batch signable; the largest holders are kept first
 * and the cut is reported, never silent.
 */
export function holderPayouts({ holders, pool, exclude = [], minHolding = 1n, maxRecipients = 200 }) {
  const P = BigInt(pool);
  if (P < 0n) throw new Error('Negative pool.');
  const skip = new Set(exclude);
  const merged = new Map();
  for (const h of holders) {
    const a = BigInt(h.amount);
    if (a <= 0n || skip.has(h.owner)) continue;
    merged.set(h.owner, (merged.get(h.owner) || 0n) + a);
  }
  let rows = [...merged].map(([owner, amount]) => ({ owner, amount })).filter((r) => r.amount >= BigInt(minHolding));
  rows.sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : a.owner < b.owner ? -1 : 1));
  const cut = Math.max(0, rows.length - maxRecipients);
  rows = rows.slice(0, maxRecipients);
  const eligible = rows.reduce((n, r) => n + r.amount, 0n);
  if (eligible === 0n || P === 0n) return { payouts: [], paid: 0n, dust: P, eligibleSupply: eligible, cut };
  const payouts = rows.map((r) => ({ owner: r.owner, holding: r.amount, amount: (P * r.amount) / eligible })).filter((p) => p.amount > 0n);
  const paid = payouts.reduce((n, p) => n + p.amount, 0n);
  return { payouts, paid, dust: P - paid, eligibleSupply: eligible, cut };
}

/**
 * Dev buy. Never bundled into the launch transaction (it is already ~1,125 bytes of
 * the 1,232 limit) and never sent by the site: it is a second, separate swap the
 * creator reviews and signs. `devBuyNotice` is what the coin page shows.
 */
export function validateDevBuy(amount, decimals) {
  if (amount === '' || amount == null) return 0n;
  const s = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('Enter a dev buy amount, or leave it empty.');
  const [w, f = ''] = s.split('.');
  if (f.length > decimals) throw new Error('Too many decimals for this token.');
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
}

/*
 * Launch terms: the creator's public promises (holder share, planned dev buy), pinned
 * inside the coin's IPFS metadata JSON under "moonero". Not in the launch transaction:
 * a memo there was measured at 1,288 bytes with a real IPFS URI, over Solana's 1,232.
 * The metadata is immutable once pinned and linked from the mint's on-chain metadata.
 */
export function launchTerms({ mode = 'off', pledge = 0, devBuy = 0n, quote: q }) {
  taxMode(mode);
  const holdersPct = Number(pledge) || 0;
  if (holdersPct && !REWARD_TARGETS.find((r) => r.id === 'holders-signed').holdersPct.includes(holdersPct)) throw new Error('Choose how much goes to holders.');
  if (BigInt(devBuy) < 0n) throw new Error('Negative dev buy.');
  return { v: 1, tax: mode, holdersPct, holdersEnforcedOnChain: false, devBuy: BigInt(devBuy).toString(), quote: quote(q.id).id };
}

/** Server-side check of terms sent by a browser. Returns a clean copy or throws. */
export function parseLaunchTerms(t) {
  if (!t || typeof t !== 'object') throw new Error('Invalid launch terms.');
  if (!/^\d{1,30}$/.test(String(t.devBuy ?? '0'))) throw new Error('Invalid launch terms.');
  return launchTerms({ mode: t.tax, pledge: t.holdersPct, devBuy: BigInt(t.devBuy ?? '0'), quote: quote(t.quote) });
}

/** Share of supply held by the launch wallet, in basis points (floored). */
export function devHoldingBps(balance, supply) {
  const b = BigInt(balance), s = BigInt(supply);
  if (s <= 0n) return 0;
  return Number((b * 10000n) / s);
}
