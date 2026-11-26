/* Coin page data: one pool, its tape, and its holders.
 *
 * Everything here comes from a named public source over the network:
 *   DexScreener     pair stats, buys/sells, market cap, liquidity, age
 *   GeckoTerminal   the pool's trade tape, one row per on-chain trade
 *   Solana RPC      token supply and the largest token accounts
 *
 * A request that fails returns an error string. The page renders an honest
 * state from it. No caller ever receives a made-up number.
 */

import { WXMR } from "./data.js";
import { t, number } from "./i18n.js";
import { PAD_TOKEN } from "../shared/fees.js";

/* GeckoTerminal is read through this project's own proxy at /api/gt, which
 * caches for 45s. Same payload, same origin, and no CORS failure when the
 * upstream rate-limits a burst of page loads. */
const GT = "/api/gt/pools";
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/* ------------------------------------------------------------------ pair stats */

/** DexScreener, one pair. Buys and sells are reported separately because
 *  a single "transactions" number hides which side the flow came from. */
export async function pairStats(pair) {
  if (!pair) return { pair: null, error: "No pair address for this coin." };
  try {
    const res = await fetch("https://api.dexscreener.com/latest/dex/pairs/solana/" + pair, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error("DexScreener returned " + res.status);
    const json = await res.json();
    const p = (json.pairs || []).find((x) => x.pairAddress === pair) || (json.pairs || [])[0];
    if (!p) return { pair: null, error: "DexScreener has no record of this pair." };
    // The pad token: DexScreener undercounts its pump.fun curve (291 vs 538 trades
    // measured 2026-10-10), so its volume and trade counts come from the same
    // /api/pad/stats the lobby and the Telegram bot read (GeckoTerminal, all pools).
    let pad = null;
    if (p.baseToken?.address === PAD_TOKEN.mint) {
      try {
        const r = await fetch("/api/pad/stats", { signal: AbortSignal.timeout(10000) });
        if (r.ok) pad = await r.json();
      } catch { /* keep DexScreener's figures */ }
    }
    if (pad?.volume) return {
      pair: p, base: p.baseToken || {}, quote: p.quoteToken || {},
      buys24: num(pad.trades24?.buys), sells24: num(pad.trades24?.sells),
      vol24: num(pad.volume.h24), vol1h: num(pad.volume.h1),
      liq: num(p.liquidity?.usd), liqBase: num(p.liquidity?.base), liqQuote: num(p.liquidity?.quote),
      mc: num(p.marketCap) || num(p.fdv), price: num(p.priceUsd),
      quoteUsd: num(p.priceNative) > 0 ? num(p.priceUsd) / num(p.priceNative) : 0,
      chg24: num(p.priceChange?.h24),
      created: p.pairCreatedAt ? new Date(p.pairCreatedAt) : null,
      info: p.info || null, volSource: "GeckoTerminal, all pools", burned: pad.burned, curve: pad.curve,
      error: null,
    };
    return {
      pair: p,
      base: p.baseToken || {},
      quote: p.quoteToken || {},
      buys24: num(p.txns?.h24?.buys),
      sells24: num(p.txns?.h24?.sells),
      vol24: num(p.volume?.h24),
      vol1h: num(p.volume?.h1),
      liq: num(p.liquidity?.usd),
      liqBase: num(p.liquidity?.base),
      liqQuote: num(p.liquidity?.quote),
      mc: num(p.marketCap) || num(p.fdv),
      price: num(p.priceUsd),
      // USD per one quote token (wXMR), from the same DexScreener read:
      // priceUsd is USD per coin, priceNative is wXMR per coin.
      quoteUsd: num(p.priceNative) > 0 ? num(p.priceUsd) / num(p.priceNative) : 0,
      chg24: num(p.priceChange?.h24),
      created: p.pairCreatedAt ? new Date(p.pairCreatedAt) : null,
      info: p.info || null,
      error: null,
    };
  } catch (err) {
    return { pair: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/* -------------------------------------------------------------------- the tape */

/** This pool's trades, newest first, as the pool recorded them.
 *
 *  Read through this project's /api/gt proxy. It serves the last 300 trades of a
 *  pool in one response and an empty page after that, so there is no paging to
 *  do: what comes back is the whole window this source will give, and the page
 *  says so rather than implying more history exists behind a button. It also
 *  serves no trades at all for Pump bonding-curve pools, which the page reports
 *  rather than papering over.
 *
 *  Both legs of a swap are reported: a buy spends wXMR and receives tokens, a
 *  sell does the reverse. `wxmr` and `token` are those amounts as recorded. */
export async function tapePage(pair, mint) {
  if (!pair) return { trades: [], error: "No pool address for this coin." };
  try {
    const res = await fetch(`${GT}/${pair}/trades`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error("The trade feed returned " + res.status);
    const json = await res.json();
    const out = [];
    for (const row of json.data || []) {
      const a = row.attributes || {};
      // Which way the swap went is read off the two token addresses, not off
      // GeckoTerminal's `kind`, which is written from the pool's point of view:
      // a row with kind "buy" can still be a trader selling the coin.
      const sold = a.from_token_address === mint;
      const bought = a.to_token_address === mint;
      if (!sold && !bought) continue;
      const tokenRaw = sold ? a.from_token_amount : a.to_token_amount;
      const wxmrRaw = sold ? a.to_token_amount : a.from_token_amount;
      const usd = num(a.volume_in_usd);
      const at = new Date(a.block_timestamp);
      if (Number.isNaN(at.getTime()) || usd <= 0) continue;
      out.push({
        side: bought ? "buy" : "sell",
        at,
        usd,
        token: num(tokenRaw),
        wxmr: num(wxmrRaw),
        // Price the pool itself quoted, from the two legs of this swap, rather
        // than trusting any single source's USD conversion. Checked 2026-10-08:
        // a wXMR pair's own legs imply $548.98 per wXMR, Jupiter reports $548.90
        // and CoinGecko reports $548.46 for native XMR. USD figures on this page
        // come from DexScreener.
        poolPrice: num(tokenRaw) > 0 ? num(wxmrRaw) / num(tokenRaw) : 0,
        wallet: a.tx_from_address || null,
        tx: a.tx_hash || null,
      });
    }
    out.sort((a, b) => b.at - a.at);
    return { trades: out, fetchedAt: new Date(), error: null };
  } catch (err) {
    return { trades: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/* ------------------------------------------------------------------- holders */

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function b58(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out || "1";
}

async function rpc(method, params) {
  const res = await fetch("/api/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, method, params }),
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(json?.error || "Solana RPC is unavailable (" + res.status + ").");
  if (json?.error) throw new Error("Solana RPC refused the request: " + json.error.message);
  return json?.result;
}

/**
 * Largest token accounts for a mint, plus the supply they are a share of.
 *
 * Labelling rule: an account is only labelled when the chain itself proves it.
 * A Pump bonding curve account is the pair address, and it owns the token account
 * the curve's inventory sits in; a pool's vault is owned by the pool. Every
 * label is checked against the chain before it is rendered, so an account we
 * cannot prove is simply shown unlabelled.
 */
export async function topHolders(mint, { pair, curved = false } = {}) {
  if (!mint) return { holders: [], error: "No mint for this coin." };
  let supply = null;
  let raw = null;
  try {
    const [s, l] = await Promise.all([rpc("getTokenSupply", [mint]), rpc("getTokenLargestAccounts", [mint])]);
    supply = s?.value || null;
    raw = l?.value || [];
  } catch (err) {
    // Solana's free public endpoints specifically refuse getTokenLargestAccounts
    // ("Too many requests for a specific RPC call"), and no public fallback serves it.
    // Say the actionable thing instead of leaking a raw RPC string.
    const why = String(err instanceof Error ? err.message : err);
    return {
      holders: [],
      error: /getTokenLargestAccounts|Too many requests for a specific RPC|502|Solana RPC refused/i.test(why)
        ? t("c.holdersRpc")
        : why,
    };
  }
  if (!supply?.amount) return { holders: [], error: t("c.noSupply") };

  const supplyRaw = Number(supply.amount);
  const labels = await provenLabels({ mint, pair, curved });
  const holders = (raw || [])
    .map((a) => {
      const share = supplyRaw ? (Number(a.amount) / supplyRaw) * 100 : 0;
      const label = labels.get(a.address);
      return {
        account: a.address,
        owner: a.owner || null,
        amount: Number(a.uiAmount ?? 0),
        raw: Number(a.amount),
        share,
        label: label || null,
      };
    })
    .sort((a, b) => b.raw - a.raw);

  return {
    holders,
    supplyRaw,
    decimals: supply.decimals ?? null,
    supplyUi: supply.uiAmount ?? null,
    error: null,
  };
}

/** Token accounts we can prove belong to the curve, the pool or the creator.
 *
 *  Nothing here is guessed from an address prefix. A Pump bonding curve account
 *  is the pair address DexScreener handed us and it owns the token account the
 *  curve's inventory sits in, so asking the chain which token accounts that
 *  address owns is proof rather than inference. The creator is the wallet named
 *  at offset 49 of the curve account, and is only used once that account reads. */
async function provenLabels({ mint, pair, curved = false }) {
  const out = new Map();
  if (pair) {
    for (const account of await ownedTokenAccounts(pair, mint)) {
      out.set(account, curved ? t("c.label.curve") : t("stage.pool"));
    }
  }
  if (!curved || !pair) return out;
  try {
    const info = await rpc("getAccountInfo", [pair, { encoding: "base64" }]);
    const value = info?.value;
    if (!value || value.owner !== PUMP_PROGRAM) return out;
    const bytes = Uint8Array.from(atob(value.data[0]), (c) => c.charCodeAt(0));
    if (bytes.length < 81) return out;
    const creator = b58(bytes.subarray(49, 81));
    const wallet = await rpc("getMultipleAccounts", [[creator], { encoding: "base64" }]);
    if (wallet?.value?.[0]?.owner !== SYSTEM_PROGRAM) return out;
    for (const account of await ownedTokenAccounts(creator, mint)) out.set(account, t("c.label.creator"));
  } catch {
    // Curve account unreadable. Nothing is labelled, which is the honest answer.
  }
  return out;
}

/** Token accounts this address owns for this exact mint. */
async function ownedTokenAccounts(owner, mint) {
  try {
    const res = await rpc("getTokenAccountsByOwner", [owner, { mint }, { encoding: "base64" }]);
    return (res?.value || []).map((t) => t.pubkey);
  } catch {
    return [];
  }
}

/* ----------------------------------------------------------------- formatting */

/** Token amounts span nine orders of magnitude on these coins, so the same
 *  formatter has to stay readable from 641 tokens to 400 million. */
export function amount(n) {
  const v = Number(n) || 0;
  if (v === 0) return "0";
  // Locale-aware: 1.2M, 120万, 1,2 млн. Exponent notation stays for dust amounts.
  if (v >= 1e3) return number(v, { notation: "compact", maximumFractionDigits: 2 });
  if (v >= 1) return number(v, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (v >= 0.0001) return number(v, { minimumFractionDigits: 6, maximumFractionDigits: 6 });
  return v.toExponential(2);
}

/** wXMR is quoted to eight decimals in the pools, so it needs its own scale. */
export function wxmr(n) {
  const v = Number(n) || 0;
  if (v === 0) return "0";
  if (v >= 1) return number(v, { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  if (v >= 0.0001) return number(v, { minimumFractionDigits: 8, maximumFractionDigits: 8 });
  return v.toExponential(2);
}

const trim = (n) => n.toFixed(2).replace(/\.?0+$/, "");

export function shortAddr(addr) {
  if (!addr) return "—";
  return addr.length > 18 ? addr.slice(0, 8) + "…" + addr.slice(-6) : addr;
}

export function pumpUrl(mint) {
  return "https://pump.fun/coin/" + mint;
}

export function solscanUrl(kind, value) {
  return "https://solscan.io/" + kind + "/" + encodeURIComponent(value);
}

export const WXMR_MINT = WXMR.mint;