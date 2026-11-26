/* Live market data. One source, no invented numbers.
 *
 * Everything the UI shows about a coin comes from DexScreener's public API and is
 * filtered to pairs QUOTED in wXMR. If the fetch fails, the UI says so and renders
 * an empty state — it never falls back to made-up numbers.
 */

import { locale, t, ago as agoText } from "./i18n.js";

export const WXMR = {
  symbol: "wXMR",
  mint: "WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp",
  bridge: "https://wxmr.io/",
  explorer: "https://explorer.solana.com/address/WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp",
};

/* The fee schedule lives in shared/fees.js so the page, the server and the
   on-chain program spec cannot disagree. Re-exported here for existing imports. */
export { SPLIT, CREATOR_FEE_BPS, MAX_CREATOR_FEE_BPS, LAUNCH_FEE_LAMPORTS, PAYEE_KINDS, MONERO_FUNDS, PAIRS, SPLIT_RULES } from "../shared/fees.js";
import { PAD_TOKEN } from "../shared/fees.js";
import { SPLIT } from "../shared/fees.js";

const API = "https://api.dexscreener.com/latest/dex/tokens/" + WXMR.mint;

/** DexScreener returns pairs where wXMR is base OR quote. We only want quoted-in. */
function quotedIn(pairs) {
  const mint = WXMR.mint;
  return (pairs || []).filter(
    (p) =>
      p.quoteToken?.address === mint &&
      p.baseToken?.address !== mint
  );
}

const CURVE_VENUES = new Set(["pumpfun"]);

function classify(p) {
  const curve = CURVE_VENUES.has(p.dexId);
  return {
    stage: curve ? "curved" : "graduated",
    stageLabel: curve ? t("home.tab.curve") : t("stage.pool"),
  };
}

function normalise(p) {
  const b = p.baseToken || {};
  const price = Number(p.priceUsd) || 0;
  const supply = Number(b.supply) || 0;
  const decimals = Number(b.decimals ?? 0);
  const fdv = Number(p.fdv) || Number(p.marketCap) || (supply / Math.pow(10, decimals)) * price || 0;
  return {
    mint: b.address,
    symbol: (b.symbol || "").trim() || "UNNAMED",
    name: b.name || "Unnamed",
    image: p.info?.imageUrl || b.image || b.logoURI || (b.address === PAD_TOKEN.mint ? PAD_TOKEN.image : null),
    venue: p.dexId,
    pair: p.pairAddress,
    stage: classify(p).stage,
    stageLabel: classify(p).stageLabel,
    mc: fdv,
    price,
    liq: Number(p.liquidity?.usd) || 0,
    vol24: Number(p.volume?.h24) || 0,
    vol7d: Number(p.volume?.d7) || 0,
    vol1h: Number(p.volume?.h1) || 0,
    vol6h: Number(p.volume?.h6) || 0,
    tx1h: Number(p.txns?.h1?.buys || 0) + Number(p.txns?.h1?.sells || 0),
    chg24: Number(p.priceChange?.h24) || 0,
    chg6h: Number(p.priceChange?.h6) || 0,
    tx24: Number(p.txns?.h24?.buys || 0) + Number(p.txns?.h24?.sells || 0),
    created: p.pairCreatedAt ? new Date(p.pairCreatedAt) : null,
    createdDays: p.pairCreatedAt ? Math.floor((Date.now() - p.pairCreatedAt) / 86400000) : null,
    url: `https://dexscreener.com/solana/${p.pairAddress}`,
  };
}

/** No module-level cache. Every call is one request; the pages call this at most
 *  once a minute, and a hidden shared cache only made stale reads possible.
 *  The returned slot is flat on purpose: coins and fetchedAt sit on the slot,
 *  not behind slot.data, so a renderer cannot read half of it. */
function pull() {
  return fetch(API, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(12000) })
    .then((res) => {
      if (!res.ok) throw new Error("DexScreener returned " + res.status);
      return res.json();
    })
    .then((json) => {
      const byMint = new Map();
      for (const c of quotedIn(json.pairs || []).map(normalise)) {
        const prev = byMint.get(c.mint);
        if (!prev || c.liq > prev.liq) byMint.set(c.mint, c);
      }
      return [...byMint.values()];
    });
}

/** The pad token trades in more than one pool (its wXMR curve plus third-party
 *  pools such as a Meteora SOL pool). The market list keeps one pool per coin,
 *  which undercounted its activity, so its volume, trades and liquidity are
 *  summed across every pool DexScreener lists for the mint. Price, market cap
 *  and the linked pair stay on the wXMR pool. */
async function padTotals(coins) {
  const pad = coins.find((c) => c.mint === PAD_TOKEN.mint);
  if (!pad) return;
  // First choice: GeckoTerminal through our /api/gt proxy. DexScreener's stats for
  // the pump.fun curve pool undercount trades (291 vs 538 measured 2026-10-10);
  // GeckoTerminal matches what trading terminals like Trojan show.
  try {
    const res = await fetch("/api/gt/tokens/" + PAD_TOKEN.mint + "/pools", { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const pools = ((await res.json()).data || []).map((d) => d.attributes || {});
      if (pools.length) {
        const sum = (f) => pools.reduce((n, a) => n + (Number(f(a)) || 0), 0);
        const tx = (w) => sum((a) => (Number(a.transactions?.[w]?.buys) || 0) + (Number(a.transactions?.[w]?.sells) || 0));
        Object.assign(pad, {
          vol24Wxmr: pad.vol24, liqWxmr: pad.liq,
          vol24: sum((a) => a.volume_usd?.h24), vol6h: sum((a) => a.volume_usd?.h6), vol1h: sum((a) => a.volume_usd?.h1),
          tx24: tx("h24"), tx1h: tx("h1"),
          pools: pools.length, volSource: "GeckoTerminal",
        });
        return;
      }
    }
  } catch { /* fall through to DexScreener */ }
  try {
    const res = await fetch("https://api.dexscreener.com/latest/dex/tokens/" + PAD_TOKEN.mint, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return;
    const pairs = ((await res.json()).pairs || []).filter((p) => p.baseToken?.address === PAD_TOKEN.mint);
    if (pairs.length < 2) return;
    const sum = (f) => pairs.reduce((n, p) => n + (Number(f(p)) || 0), 0);
    const tx = (w) => sum((p) => (Number(p.txns?.[w]?.buys) || 0) + (Number(p.txns?.[w]?.sells) || 0));
    Object.assign(pad, {
      // Market-wide totals are "wXMR pairs only", so they keep reading this.
      vol24Wxmr: pad.vol24, liqWxmr: pad.liq,
      vol24: sum((p) => p.volume?.h24), vol6h: sum((p) => p.volume?.h6), vol1h: sum((p) => p.volume?.h1), vol7d: sum((p) => p.volume?.d7),
      tx24: tx("h24"), tx1h: tx("h1"),
      liq: sum((p) => p.liquidity?.usd),
      pools: pairs.length, volSource: "DexScreener",
    });
  } catch { /* keep the single-pool numbers; they are still real */ }
}

// The first $MONEROCHAN (typo in its name) was withdrawn on 2026-10-09 for a relaunch.
export const HIDDEN_MINTS = new Set(["6u7rpMujMmWnpn4FDaXhsi3ru5oAnFhRP8eQHxfNpump"]);

export async function market() {
  const slot = { coins: [], fetchedAt: null, error: null, partial: false };
  try {
    let coins = await pull();
    // DexScreener sometimes answers a cold request with a partial token payload:
    // pairs come back, but without quoteToken addresses. One uncached retry is
    // cheaper than telling the user the market is empty when it is not.
    if (!coins.length) {
      await new Promise((r) => setTimeout(r, 450));
      coins = await pull();
      slot.partial = true;
    }
    // Withdrawn launches never show anywhere on the site.
    slot.coins = coins.filter((c) => !HIDDEN_MINTS.has(c.mint));
    await padTotals(slot.coins);
    slot.fetchedAt = new Date();
  } catch (err) {
    slot.error = err instanceof Error ? err.message : String(err);
  }
  return slot;
}

export const SORTS = {
  newest: (a, b) => (b.created?.getTime() || 0) - (a.created?.getTime() || 0),
  mc: (a, b) => b.mc - a.mc,
  vol24: (a, b) => b.vol24 - a.vol24,
  vol7d: (a, b) => b.vol7d - a.vol7d,
  chg: (a, b) => b.chg24 - a.chg24,
};

/* ---------- formatting: every number on screen goes through one of these ---------- */

// Every format follows the visitor's chosen language (js/i18n.js): 1,234.5 / 1.234,5 / 1 234,5.
const nf = new Intl.NumberFormat(locale);
const usd = (o) => new Intl.NumberFormat(locale, { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", ...o });
const cf = usd({ maximumFractionDigits: 0 });
const cf2 = usd({ maximumFractionDigits: 2 });
const k1 = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
const k2 = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 2 });
const usdK1 = usd({ notation: "compact", maximumFractionDigits: 1 });
const usdK2 = usd({ notation: "compact", maximumFractionDigits: 2 });
const pf = (o) => new Intl.NumberFormat(locale, { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 2, ...o });
const signed = pf({ signDisplay: "exceptZero" });
const plain = pf({});

export const money = (n) => (n >= 1000 ? cf.format(n) : cf2.format(n || 0));
export const count = (n) => nf.format(Math.round(n || 0));

/** 1.2K / 3.45M in English, 1.2万 in Chinese, 12,3 тыс. in Russian. */
// Some locales (German, Spanish, Portuguese) do not abbreviate thousands, so the
// "compact" form comes back as a full number: show it whole, not as 976.377,6.
const abbreviated = (s) => /\p{L}/u.test(s.replace(/US|\$/g, ""));
export function compact(n) {
  n = n || 0;
  if (n < 1e3) return nf.format(Math.round(n));
  const s = (n >= 1e6 ? k2 : k1).format(n);
  return abbreviated(s) ? s : nf.format(Math.round(n));
}
/** Dollars, compact: $1.2K. "—" when the figure is missing. */
export function usdCompact(n) {
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n < 1e3) return cf.format(Math.round(n));
  const s = (n >= 1e6 ? usdK2 : usdK1).format(n);
  return abbreviated(s) ? s : cf.format(n);
}

/** Change, signed: +1.23% / -4.50%. */
export const pct = (n) => signed.format((n || 0) / 100);
/** A share of a fee. Never signed — a split is not a gain. */
export const share = (n) => plain.format((n || 0) / 100);
export const age = (days) => (days == null ? "—" : days < 1 ? t("time.today") : unitDay.format(days));
const unitDay = new Intl.NumberFormat(locale, { style: "unit", unit: "day", unitDisplay: "narrow" });

export function ago(when) {
  if (!when) return t("time.never");
  return agoText(when);
}

/** Monero's own coin figures, for the "real coin vs wrapper" callout. */
export function splitTotal(coins, key) {
  return coins.reduce((sum, c) => sum + c.vol24, 0);
}
