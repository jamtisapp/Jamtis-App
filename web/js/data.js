// Live market data from the Solana engine (engines/sol, served by tools/serve.mjs).
// /api/trenches?quote=wxmr|zec|wnear: pump coins paired with that token (DexScreener + Jupiter +
// pump curve accounts), see server/trenches.mjs. /api/ticker: XMR, SOL and pair-token USD prices.

export const POLL_MS = 12_000;
// Same threshold as shared/trenches.js CLOSE_BPS: a curve coin at 50%+ is "graduating".
const CLOSE_BPS = 5_000;
// Same key as the old explore page (js/lobby.js): an array of mints.
export const WATCH_KEY = 'monerochan.watchlist.v1';

// App market tab -> engine pair token. Mints match shared/chain.js.
export const MARKETS = Object.freeze({
  xmr: { quote: 'wxmr', label: 'wXMR', name: 'Monero', mint: 'WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp' },
  near: { quote: 'wnear', label: 'wNEAR', name: 'NEAR', mint: '3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG' },
  zec: { quote: 'zec', label: 'ZEC', name: 'Zcash', mint: 'A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS' },
});

export function loadWatch() {
  try { const v = JSON.parse(localStorage.getItem(WATCH_KEY) || '[]'); return new Set(Array.isArray(v) ? v.filter(x => typeof x === 'string') : []); } catch { return new Set(); }
}
export function saveWatch(set) {
  try { localStorage.setItem(WATCH_KEY, JSON.stringify([...set])); return true; } catch { return false; }
}

export async function getJson(url, ms = 15_000) {
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error(j?.error || 'HTTP ' + r.status);
  return j;
}

export function age(ms, now = Date.now()) {
  if (!ms) return '—';
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return Math.round(s) + 's';
  if (s < 3600) return Math.round(s / 60) + 'm';
  if (s < 86400) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}

export function toRow(c, quoteMint) {
  const bonded = c.progressBps == null ? null : Math.round(c.progressBps / 100);
  const list = c.stage === 'pool' ? 'live' : (c.progressBps ?? 0) >= CLOSE_BPS ? 'grad' : 'new';
  return {
    name: c.name || c.symbol, symbol: c.symbol, mint: c.mint, pair: c.pair, icon: c.icon,
    mcap: c.mcUsd, ch5: c.change5mPct, vol: c.vol24Usd, bonded, createdAt: c.createdAt,
    list, stage: c.stage, ours: c.ours === true, priceUsd: c.priceUsd, crash: c.crash?.label || null,
    quoteMint: c.quoteMint || quoteMint,
    ch1h: c.change1hPct ?? null, ch24: c.change24Pct ?? null, liq: c.liqUsd ?? null, holders: c.holders ?? null,
    buys24: c.buys24 ?? null, sells24: c.sells24 ?? null, url: /^https:\/\//.test(c.url || '') ? c.url : null, dex: c.dexId || null, dev: typeof c.dev === 'string' ? c.dev : null,
    pad: c.launchpad && typeof c.launchpad.key === 'string' ? { key: c.launchpad.key, label: String(c.launchpad.label || c.launchpad.key) } : null,
  };
}

// This release lists pump.fun launches only. Old multi-pad preferences are ignored.
export const DEFAULT_PADS = Object.freeze(['pump']);
export function loadPads() {
  return [...DEFAULT_PADS];
}

// /api/census: the full census for one pair, filtered by launchpad and paged by `cursor`.
// q = { pads: string[], list: 'new'|'grad'|'live'|'watch', limit, cursor, mints }
export async function fetchCensus(m, q) {
  const info = MARKETS[m];
  const p = new URLSearchParams({ quote: info.quote, pads: 'pump', limit: String(q.limit || 100) });
  if (q.list === 'watch') p.set('mints', (q.mints || []).slice(0, 200).join(',') || '11111111111111111111111111111111');
  else p.set('list', q.list);
  if (q.cursor) p.set('cursor', q.cursor);
  const j = await getJson('/api/census?' + p);
  if (!Array.isArray(j.coins)) throw new Error('Unexpected market data.');
  return {
    rows: j.coins.map((c) => toRow(c, info.mint)), quoteUsd: j.quoteUsd ?? j.wxmrUsd ?? null, stale: j.stale === true, at: j.generatedAt,
    total: j.total ?? j.coins.length, nextCursor: j.nextCursor || null, listCounts: j.listCounts || null, pads: Array.isArray(j.pads) ? j.pads : [], source: j.source, censusAt: j.censusAt || null,
  };
}

export async function fetchMarkets(m) {
  const info = MARKETS[m];
  const j = await getJson('/api/trenches?quote=' + info.quote);
  if (!Array.isArray(j.coins)) throw new Error('Unexpected market data.');
  return { rows: j.coins.map((c) => toRow(c, info.mint)), quoteUsd: j.quoteUsd ?? j.wxmrUsd ?? null, stale: j.stale === true, fixture: j.fixture === true, at: j.generatedAt };
}

export async function fetchTicker() {
  const j = await getJson('/api/ticker', 10_000);
  return { xmr: j.xmr?.usd ?? null, sol: j.sol?.usd ?? null, wxmr: j.wxmr?.usd ?? null, zec: j.zec?.usd ?? null, wnear: j.wnear?.usd ?? null };
}

// Candle timeframes the server's GeckoTerminal proxy allows (pools/<pair>/ohlcv/minute|hour|day + aggregate).
export const TIMEFRAMES = Object.freeze({
  '5m': { unit: 'minute', agg: 5, limit: 96 },
  '15m': { unit: 'minute', agg: 15, limit: 96 },
  '1h': { unit: 'hour', agg: 1, limit: 96 },
  '4h': { unit: 'hour', agg: 4, limit: 90 },
});
const candleCache = new Map(); // `${pair}|${mint}|${tf}` -> { at, p }
const CANDLE_TTL = 60_000;

// USD OHLCV candles for the coin side of the pool (token=<mint>), oldest first:
// [{ t (ms), o, h, l, c, v (USD) }]. Empty when GeckoTerminal has no data. Cached for a minute,
// because the server shares one GeckoTerminal rate limit across every visitor.
export function fetchCandles(pair, mint, tf = '15m') {
  if (!pair) return Promise.resolve([]);
  const f = TIMEFRAMES[tf] || TIMEFRAMES['15m'];
  const key = `${pair}|${mint || ''}|${tf}`;
  const hit = candleCache.get(key);
  if (hit && Date.now() - hit.at < CANDLE_TTL) return hit.p;
  const q = new URLSearchParams({ aggregate: String(f.agg), limit: String(f.limit), currency: 'usd' });
  if (mint) q.set('token', mint);
  const p = getJson(`/api/gt/pools/${encodeURIComponent(pair)}/ohlcv/${f.unit}?${q}`, 15_000).then((j) => {
    const list = j?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(list)) return [];
    return list.map((r) => ({ t: Number(r[0]) * 1000, o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), v: Number(r[5]) || 0 }))
      .filter((k) => [k.o, k.h, k.l, k.c].every(Number.isFinite) && k.h > 0)
      .sort((a, b) => a.t - b.t);
  });
  candleCache.set(key, { at: Date.now(), p });
  p.catch(() => candleCache.delete(key));
  return p;
}

// Closes only (kept for older callers).
export async function fetchCloses(pair, mint) {
  return (await fetchCandles(pair, mint, '15m')).map((k) => k.c);
}

// Poll the market that is open now. onData(m, data) / onError(m, error). `now()` refetches at once (market switch).
// `fetcher(m)` defaults to /api/trenches; Markets passes a /api/census reader.
export function pollMarkets(current, onData, onError, fetcher = fetchMarkets) {
  let timer = null, gen = 0;
  const tick = async () => {
    clearTimeout(timer);
    const mine = ++gen, m = current();
    try { const d = await fetcher(m); if (mine === gen) onData(m, d); } catch (e) { if (mine === gen) onError(m, e); }
    if (mine === gen) timer = setTimeout(tick, document.hidden ? POLL_MS * 3 : POLL_MS); // a newer tick owns the loop
  };
  tick();
  return { now: tick, stop: () => clearTimeout(timer) };
}
