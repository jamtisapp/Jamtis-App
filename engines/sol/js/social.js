/* Profiles and leaderboards. Real sources only.
 *
 *   balances  -> Solana RPC through /api/rpc (getTokenAccountsByOwner, getBalance)
 *   trades    -> GeckoTerminal public pool trades (tx_from_address = the wallet)
 *   prices    -> DexScreener, via market() in js/data.js
 *
 * Nothing here is sampled, extrapolated or invented. If a source fails the caller
 * gets an error string and renders an honest state instead of a number.
 */

import { WXMR } from './data.js';

export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
/* GeckoTerminal through this site's own /api/gt proxy: same origin, so no CORS
 * failure, a short cache on the server, and the free-tier 429 is handled in one
 * place instead of in every page that wants a trade tape. */
export const GT = '/api/gt/pools';

/* ---------- addresses ---------- */

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const isAddress = (v) => typeof v === 'string' && B58.test(v);

export const shortAddress = (a) =>
  !a ? '' : a.length <= 12 ? a : a.slice(0, 4) + '…' + a.slice(-4);

export const accountUrl = (a) => 'https://solscan.io/account/' + a;
export const txUrl = (h) => 'https://solscan.io/tx/' + h;
export const coinUrl = (m) => 'coin.html?mint=' + encodeURIComponent(m);

/* ---------- Solana RPC ---------- */

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* The public Solana node behind /api/rpc sheds load. Measured on 2026-10-08:
   a burst of 20 getTokenAccountsByOwner reads returned 10 answers and 10 x 502,
   and the endpoint accepted reads again about 15 seconds later. Reads here are
   therefore sequential, and a 429 or 5xx is a wait-then-retry rather than a
   balance the page reports as zero.

   The cooldown is module-wide on purpose. Without it, eighteen balances each
   burning their own retry budget stall the page for minutes; with it, one
   recovery is enough for the rest of the page. */
/* Measured on this build, 2026-10-08, against the local /api/rpc proxy:

     a burst of 20 getTokenAccountsByOwner reads returned 10 answers and 10 x 502,
     and reads were accepted again roughly 15 s later. Separately, the proxy's own
     per-IP limiter answers 429 past its budget, and retrying that only extends the
     block: the limit is per minute, not per call.

   So the two failures are treated differently. A 502 or 5xx is the upstream node
   shedding load and is worth a paced retry. A 429 is the budget for this minute
   being spent, so the read gives up immediately and the page reports the coin as
   unread rather than hammering a closed door. */
let cooldownUntil = 0;

const waitForCooldown = async () => {
  const left = cooldownUntil - Date.now();
  if (left > 0) await sleep(left);
};

export class RpcThrottled extends Error {
  constructor() {
    super('This site’s read budget for this minute is spent. Try again shortly.');
    this.name = 'RpcThrottled';
  }
}

export async function rpc(method, params, { attempts = 3 } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    await waitForCooldown();
    try {
      const res = await fetch('/api/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 1, method, params }),
        signal: AbortSignal.timeout(20000),
      });
      if (res.status === 429) throw new RpcThrottled();
      if (res.status >= 500) throw new Error('upstream busy ' + res.status);
      if (!res.ok) throw new Error('Solana RPC returned ' + res.status);
      const json = await res.json();
      if (json.error) throw new Error(json.error.message || 'RPC error');
      return json.result;
    } catch (err) {
      last = err;
      /* A spent budget is not a blip, and a network-level failure will not fix
         itself in under a second either. */
      if (err instanceof RpcThrottled) break;
      if (!/upstream busy|fetch failed|network|timeout/i.test(String(err?.message || err))) break;
      if (i < attempts - 1) {
        cooldownUntil = Date.now() + 1200 * Math.pow(2, i);
        await waitForCooldown();
      }
    }
  }
  throw last;
}

/** One SPL token account -> a human amount. Zero when the field is unreadable. */
function amountOf(account) {
  const ta = account?.account?.data?.parsed?.info?.tokenAmount;
  if (!ta) return 0;
  const n = Number(ta.amount) / Math.pow(10, Number(ta.decimals) || 0);
  return Number.isFinite(n) ? n : 0;
}

/** Balance of one mint, filtered server-side so a spam-heavy wallet cannot
 *  pull thousands of unrelated accounts into the browser. */
export async function tokenBalance(owner, mint) {
  const r = await rpc('getTokenAccountsByOwner', [owner, { mint }, { encoding: 'jsonParsed' }]);
  return (r?.value || []).reduce((sum, a) => sum + amountOf(a), 0);
}

export async function solBalance(owner) {
  const r = await rpc('getBalance', [owner]);
  return (Number(r?.value) || 0) / 1e9;
}

/* ---------- holdings ----------
 * One RPC call per wXMR-quoted coin plus one for wXMR itself. These reads go one
 * at a time: the public node behind /api/rpc answers a burst with 502s, and a
 * coin missing its balance is a hole in the page. Only coins market() returned
 * can be priced, so anything else the wallet holds is out of scope by design. */

export async function portfolio(owner, coins, { gap = 140, onProgress } = {}) {
  const targets = [
    { mint: WXMR.mint, symbol: 'wXMR', name: 'Wrapped XMR', coin: null },
    ...coins.map((c) => ({ mint: c.mint, symbol: c.symbol, name: c.name, coin: c })),
  ];
  const held = [];
  const failed = [];
  let throttled = false;

  for (const [i, t] of targets.entries()) {
    try {
      const amount = await tokenBalance(owner, t.mint);
      if (amount > 0) {
        const price = t.coin ? Number(t.coin.price) : 0;
        held.push({
          ...t,
          amount,
          price,
          value: Number.isFinite(price) && price > 0 ? amount * price : null,
        });
      }
    } catch (err) {
      /* Once the per-minute read budget is gone, every remaining read fails the
         same way. Stopping here reports the truth about what was not checked;
         carrying on would burn the next minute's budget too. */
      if (err instanceof RpcThrottled) { throttled = true; break; }
      failed.push({ ...t, error: String(err?.message || err) });
    }
    if (i < targets.length - 1) await sleep(gap);
    onProgress?.(i + 1, targets.length);
  }

  held.sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || b.amount - a.amount);
  return { held, checked: targets.length, failed, throttled, unattempted: throttled ? targets.length - held.length - failed.length : 0 };
}

/* ---------- trades ---------- */

/** Raw GeckoTerminal rows for one pool, tagged with the coin that pool quotes.
 *  Read through /api/gt, which caches for 45 s, so a reload does not spend the
 *  free-tier budget again. A 429 or 5xx is a paced retry, not a lost pool. */
export async function poolTrades(pair, coin, { attempts = 4 } = {}) {
  let json;
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${GT}/${pair}/trades`, { signal: AbortSignal.timeout(20000) });
      if (res.status === 429 || res.status >= 500) throw new Error('trade feed busy ' + res.status);
      if (!res.ok) throw new Error('trade feed returned ' + res.status);
      json = await res.json();
      break;
    } catch (err) {
      last = err;
      if (i < attempts - 1) await sleep(700 * (i + 1));
    }
  }
  if (!json) throw last;
  const rows = [];
  for (const row of json.data || []) {
    const a = row.attributes;
    const usd = Number(a.volume_in_usd);
    if (!Number.isFinite(usd) || usd <= 0) continue;
    const buying = a.kind === 'buy';
    rows.push({
      side: buying ? 'buy' : 'sell',
      usd,
      at: new Date(a.block_timestamp),
      tx: a.tx_hash,
      wallet: a.tx_from_address,
      pair,
      mint: coin.mint,
      symbol: coin.symbol,
      name: coin.name,
      image: coin.image,
      venue: coin.venue,
      // Quantity of the coin, which is what an average-cost calculation needs.
      coinQty: buying ? Number(a.to_token_amount) : Number(a.from_token_amount),
    });
  }
  return rows;
}

/** Describes exactly how much of the chain a scan managed to see. Every surface
 *  that shows a partial answer prints this, because a partial answer that does not
 *  announce itself is a lie. */
function windowOf(allTrades, found, answered, poolsTotal, failed) {
  let from = null;
  let to = null;
  for (const t of allTrades) {
    if (!from || t.at < from) from = t.at;
    if (!to || t.at > to) to = t.at;
  }
  /* A pool that answers with zero trades is not the same as a pool that failed,
     and both are not the same as a pool with trades in it. The page prints all
     three, because "8 pools read" reads like coverage when it is not. */
  const withTrades = new Set(allTrades.map((t) => t.pair));
  const empty = (answered || []).filter((a) => !withTrades.has(a.pair));
  return {
    from,
    to,
    tradesRead: allTrades.length,
    rowsFound: found,
    poolsAnswered: (answered || []).length,
    poolsWithTrades: withTrades.size,
    poolsEmpty: empty.map((a) => a.symbol),
    poolsTotal,
    failed: failed || [],
  };
}

/** Trades by one wallet across the wXMR pools that actually have recent trades. */
export async function scanActivity(owner, pools) {
  const settled = await Promise.allSettled(pools.map((p) => poolTrades(p.pair, p)));
  const all = [];
  const mine = [];
  const failed = [];
  const answered = [];

  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      answered.push({ pair: pools[i].pair, symbol: pools[i].symbol });
      for (const t of r.value) {
        all.push(t);
        if (t.wallet === owner) mine.push(t);
      }
    } else {
      failed.push({ pair: pools[i].pair, symbol: pools[i].symbol, error: String(r.reason?.message || r.reason) });
    }
  });

  mine.sort((a, b) => b.at - a.at);
  return { rows: mine, window: windowOf(all, mine.length, answered, pools.length, failed) };
}

/** Trades by every wallet we can see, for the leaderboards. */
export async function scanTraders(pools) {
  const settled = await Promise.allSettled(pools.map((p) => poolTrades(p.pair, p)));
  const all = [];
  const failed = [];
  const answered = [];

  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      answered.push({ pair: pools[i].pair, symbol: pools[i].symbol });
      for (const t of r.value) all.push(t);
    } else {
      failed.push({ pair: pools[i].pair, symbol: pools[i].symbol, error: String(r.reason?.message || r.reason) });
    }
  });

  all.sort((a, b) => a.at - b.at);
  return { trades: all, window: windowOf(all, 0, answered, pools.length, failed) };
}

/* ---------- picking which pools to read ----------
 * Measured 2026-10-08 against DexScreener's wXMR pairs: GeckoTerminal returned
 * 300 trades for the raydium pools and 0 for the pumpfun bonding-curve and
 * pumpswap pools, even where DexScreener reported six-figure 24h volume. Ranking
 * by volume alone therefore spent the whole read budget on pools that answer
 * with nothing. Pools that already have a liquidity figure and are not a
 * bonding curve go first; the page still prints exactly which pools answered. */
export function pickPools(coins, limit = 8) {
  const indexable = (c) => c.venue !== 'pumpfun' && (c.liq || 0) > 0;
  const ranked = coins.slice().sort((a, b) => b.vol24 - a.vol24);
  return [...ranked.filter(indexable), ...ranked.filter((c) => !indexable(c))].slice(0, limit);
}

/* ---------- per-wallet aggregation ---------- */

function blankRow(wallet) {
  return {
    wallet,
    volume: 0,
    trades: 0,
    coins: new Set(),
    perCoin: new Map(),
    buys: 0,
    sells: 0,
    first: null,
    last: null,
  };
}

function coinSlot(row, t) {
  let slot = row.perCoin.get(t.mint);
  if (!slot) {
    slot = { mint: t.mint, symbol: t.symbol, name: t.name, volume: 0, trades: 0 };
    row.perCoin.set(t.mint, slot);
  }
  return slot;
}

/**
 * Cost-basis PnL over the trades we can see, per wallet.
 *
 * Honest limits, all of which the UI states:
 *   - a position that started before the window has no visible purchase price,
 *     so its proceeds are counted without a matching cost and flagged
 *   - coins with no live DexScreener price get no unrealised term, not a guess
 *   - every trade here is a public transaction, so nothing about it is private
 */
export function pnlByWallet(trades, priceOf) {
  const rows = new Map();
  const state = new Map(); // wallet -> Map(mint -> {qty, cost, realised, unbased, priced})

  const slotFor = (wallet, mint) => {
    let m = state.get(wallet);
    if (!m) { m = new Map(); state.set(wallet, m); }
    let s = m.get(mint);
    if (!s) { s = { qty: 0, cost: 0, realised: 0, unbased: 0 }; m.set(mint, s); }
    return s;
  };

  for (const t of trades) {
    if (!t.wallet) continue;
    let row = rows.get(t.wallet);
    if (!row) { row = blankRow(t.wallet); rows.set(t.wallet, row); }

    row.volume += t.usd;
    row.trades++;
    row.coins.add(t.mint);
    row[t.side === 'buy' ? 'buys' : 'sells']++;
    if (!row.first || t.at < row.first) row.first = t.at;
    if (!row.last || t.at > row.last) row.last = t.at;

    const cs = coinSlot(row, t);
    cs.volume += t.usd;
    cs.trades++;

    const qty = Number.isFinite(t.coinQty) ? t.coinQty : 0;
    const s = slotFor(t.wallet, t.mint);
    if (t.side === 'buy') {
      s.qty += qty;
      s.cost += t.usd;
    } else {
      if (s.qty <= 1e-12) {
        // Sold something we never saw this wallet buy. Proceeds are real, the
        // matching purchase is not in the window, so the basis is unknown.
        s.realised += t.usd;
        s.unbased += t.usd;
        s.qty = 0;
        s.cost = 0;
      } else {
        const closed = Math.min(qty > 0 ? qty : s.qty, s.qty);
        const avg = s.cost / s.qty;
        s.realised += t.usd - avg * closed;
        s.cost -= avg * closed;
        s.qty -= closed;
        if (s.qty <= 1e-12) { s.qty = 0; s.cost = 0; }
      }
    }
  }

  for (const [wallet, row] of rows) {
    let realised = 0;
    let unrealised = 0;
    let unpriced = 0;
    let unbased = 0;
    let openCoins = 0;
    for (const [mint, s] of state.get(wallet) || []) {
      realised += s.realised;
      unbased += s.unbased;
      const price = priceOf(mint);
      if (s.qty > 1e-12) {
        openCoins++;
        if (Number.isFinite(price) && price > 0) unrealised += s.qty * price - s.cost;
        else unpriced += s.qty;
      }
    }
    row.realised = realised;
    row.unrealised = unrealised;
    row.unpriced = unpriced;
    row.unbased = unbased;
    row.openCoins = openCoins;
    row.pnl = realised + unrealised;
    row.coins = row.coins.size;
    row.top = [...row.perCoin.values()].sort((a, b) => b.volume - a.volume)[0] || null;
    row.top = row.top && row.top.volume > 0 ? row.top : null;
  }

  return rows;
}

/* ---------- formatting ---------- */

const dtShort = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

export const whenText = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? dtShort.format(d) : '—');

export function agoText(at) {
  if (!at) return '—';
  const s = Math.max(0, Math.floor((Date.now() - at.getTime()) / 1000));
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
}

/** Token counts run from 1 to billions, so a fixed precision is unreadable. */
export function amountText(n) {
  const v = Number(n) || 0;
  if (v === 0) return '0';
  const a = Math.abs(v);
  if (a >= 1e12) return (v / 1e12).toFixed(2) + 'T';
  if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return (v / 1e3).toFixed(2) + 'K';
  if (a >= 1) return v.toFixed(2);
  if (a >= 0.01) return v.toFixed(4);
  // Never e-notation: people read 0.00004 fine and cannot read 4.00e-5.
  return v.toFixed(Math.min(12, -Math.floor(Math.log10(a)) + 3));
}

export function usd(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n === 0) return '$0.00';
  /* minimumFractionDigits can never exceed maximumFractionDigits, so a big
     figure drops the cents instead of asking Intl for an impossible format. */
  const max = Math.abs(n) >= 1000 ? 0 : 2;
  return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: max,
    maximumFractionDigits: max,
  });
}
