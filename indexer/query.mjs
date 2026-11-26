// Read-only helpers over indexer/data/census.sqlite for the server.
//   import { listCoins, getCoin, summary } from '../indexer/query.mjs';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { padOf } from './pad-rules.mjs';

const DEFAULT_DB = join(dirname(fileURLToPath(import.meta.url)), 'data', 'census.sqlite');
const SORTS = {
  mcap: 'mcap_usd DESC NULLS LAST',
  liquidity: 'liquidity_usd DESC NULLS LAST',
  volume: 'volume_24h_usd DESC NULLS LAST',
  newest: 'COALESCE(created_at, first_seen) DESC',
  oldest: 'COALESCE(created_at, first_seen) ASC',
};
export const QUOTES = ['wxmr', 'zec', 'wnear'];
export const VENUES = ['pump-curve', 'pumpswap', 'raydium', 'meteora', 'orca', 'other'];

let cached;
export function open(path = DEFAULT_DB) {
  if (!cached || cached.path !== path) cached = { path, db: new DatabaseSync(path, { readOnly: true }) };
  return cached.db;
}

/**
 * One row per pool/curve. Filters are optional.
 * @param {{quote?:string, venue?:string, sort?:keyof SORTS, page?:number, pageSize?:number, includeMajors?:boolean, search?:string, db?:string}} o
 * @returns {{rows:object[], total:number, page:number, pageSize:number}}
 */
export function listCoins({ quote, venue, sort = 'mcap', page = 1, pageSize = 50, includeMajors = false, search, db } = {}) {
  const where = [], params = [];
  if (quote) { if (!QUOTES.includes(quote)) throw new Error(`bad quote ${quote}`); where.push('quote = ?'); params.push(quote); }
  if (venue) { if (!VENUES.includes(venue)) throw new Error(`bad venue ${venue}`); where.push('venue = ?'); params.push(venue); }
  if (!includeMajors) where.push('counter_is_major = 0');
  if (search) { where.push('(symbol LIKE ? OR name LIKE ? OR mint = ?)'); params.push(`%${search}%`, `%${search}%`, search); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const order = SORTS[sort] || SORTS.mcap;
  pageSize = Math.max(1, Math.min(500, pageSize | 0)); page = Math.max(1, page | 0);
  const d = open(db);
  const total = d.prepare(`SELECT COUNT(*) n FROM coins ${w}`).get(...params).n;
  const rows = d.prepare(`SELECT * FROM coins ${w} ORDER BY ${order}, mint LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
  return { rows, total, page, pageSize };
}

/** Every pool/curve row for one coin mint. */
export function getCoin(mint, { db } = {}) {
  return open(db).prepare('SELECT * FROM coins WHERE mint = ? ORDER BY liquidity_usd DESC NULLS LAST').all(mint);
}

/* ---------- market index: one row per coin, with its launchpad (GET /api/census) ---------- */

const DEFAULT_PADS = join(dirname(DEFAULT_DB), 'pads.sqlite');
const CURVE_DEX = /launchlab|dbc|stonkfun/;
const LISTS = ['new', 'grad', 'live', 'all'];
const CLOSE_BPS = 5_000;
const ms = (v) => (v == null ? null : typeof v === 'number' ? v : Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** Whether both database files exist (the server falls back to /api/trenches when not). */
export function censusAvailable({ db = DEFAULT_DB } = {}) { return existsSync(db); }

function readPads(path) {
  if (!existsSync(path)) return { pads: new Map(), ll: new Map(), plat: new Map(), curve: new Map() };
  const d = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      pads: new Map(d.prepare('SELECT * FROM pads').all().map((r) => [r.mint, r])),
      ll: new Map(d.prepare('SELECT mint, platform FROM launchlab_pools').all().map((r) => [r.mint, r.platform])),
      plat: new Map(d.prepare('SELECT address, name FROM platforms').all().map((r) => [r.address, r.name])),
      curve: new Map(d.prepare('SELECT curve, progress_bps, complete FROM curve_state').all().map((r) => [r.curve, r])),
    };
  } finally { d.close(); }
}

/**
 * Every coin on one quote mint as the rows /api/trenches returns, plus `launchpad`.
 * Pure over its inputs so the tests drive it with plain arrays.
 * @param {{quote:string, quoteMint:string, coins:object[], curves:object[], pads?:Map, ll?:Map, plat?:Map, curve?:Map}} o
 */
export function buildIndex({ quote, quoteMint, coins, curves, pads = new Map(), ll = new Map(), plat = new Map(), curve = new Map() }) {
  const byMint = new Map();
  const slot = (mint) => { let e = byMint.get(mint); if (!e) byMint.set(mint, e = { rows: [], curve: null }); return e; };
  for (const r of coins) if (r.quote === quote && !r.counter_is_major) slot(r.mint).rows.push(r);
  for (const c of curves) if (c.quote === quote && c.mint) slot(c.mint).curve = c;
  const out = [];
  for (const [mint, e] of byMint) {
    const p = pads.get(mint) || {};
    const curveRows = e.rows.filter((r) => r.venue === 'pump-curve' || CURVE_DEX.test(r.dex_id || ''));
    const pools = e.rows.filter((r) => !curveRows.includes(r)).sort((a, b) => (b.liquidity_usd ?? -1) - (a.liquidity_usd ?? -1));
    const curveAddr = e.curve?.curve || e.rows.find((r) => r.venue === 'pump-curve')?.pool || null;
    const cs = curveAddr ? curve.get(curveAddr) : null;
    const complete = cs ? cs.complete === 1 : (e.curve?.complete === 1 || curveRows.some((r) => r.complete === 1));
    const stage = pools.length || complete ? 'pool' : 'curve';
    const best = pools[0] || curveRows[0] || null;
    const llPlatform = ll.get(mint);
    const pad = padOf({ mint, hasCurve: !!curveAddr, launchlabPool: !!llPlatform, launchlabPlatform: llPlatform ? plat.get(llPlatform) ?? null : null,
      jupLaunchpad: p.jup_launchpad, jupPartner: p.partner_config, jupPlatformName: p.partner_config ? plat.get(p.partner_config) ?? null : null,
      dexIds: e.rows.map((r) => r.dex_id).filter(Boolean) });
    const pick = (f) => { for (const r of [best, ...e.rows]) if (r && r[f] != null) return r[f]; return null; };
    const pair = best?.pool || curveAddr;
    out.push({
      mint, symbol: String(pick('symbol') ?? p.symbol ?? '').trim() || '?', name: pick('name') ?? p.name ?? '',
      icon: p.icon || null, pair, dexId: best?.dex_id || (curveAddr ? 'pumpfun' : null),
      url: pair ? `https://dexscreener.com/solana/${pair}` : null,
      stage, progressBps: stage === 'pool' ? 10_000 : cs?.progress_bps ?? null,
      quote, quoteMint,
      mcUsd: num(p.mcap_usd) ?? num(pick('mcap_usd')), priceUsd: num(p.price_usd) ?? num(pick('price_usd')),
      liqUsd: stage === 'curve' ? num(curveRows[0]?.liquidity_usd) ?? num(p.liquidity_usd) : num(best?.liquidity_usd) ?? num(p.liquidity_usd),
      vol24Usd: num(p.vol24) ?? num(pick('volume_24h_usd')),
      change5mPct: num(p.ch5), change1hPct: num(p.ch1h), change24Pct: num(p.ch24),
      holders: num(p.holders), buys24: num(p.buys24), sells24: num(p.sells24),
      dev: p.dev || e.curve?.creator || pick('creator') || null,
      createdAt: ms(p.created_at) ?? ms(pick('created_at')) ?? ms(pick('first_seen')),
      launchpad: { key: pad.key, label: pad.label, source: pad.source, confidence: pad.confidence },
      ours: false,
    });
  }
  return out;
}

const listOf = (c) => (c.stage === 'pool' ? 'live' : (c.progressBps ?? 0) >= CLOSE_BPS ? 'grad' : 'new');
const SORT_KEYS = {
  newest: (c) => c.createdAt ?? 0, mcap: (c) => c.mcUsd ?? -1, vol: (c) => c.vol24Usd ?? -1, liq: (c) => c.liqUsd ?? -1, progress: (c) => c.progressBps ?? -1,
};
const LIST_SORT = { new: 'newest', grad: 'progress', live: 'vol', all: 'mcap' };

/** Does coin c belong to the selected pads? `jamtis` matches our own launches, which are pump.fun coins too. */
export function padMatch(c, pads) {
  if (!pads || !pads.length) return true;
  return pads.includes(c.launchpad.key) || (c.ours && pads.includes('jamtis'));
}

/** Pad counts for a list of coins: [{key,label,count}], biggest first, with jamtis when any coin is ours. */
export function padCounts(coins) {
  const m = new Map();
  for (const c of coins) {
    const e = m.get(c.launchpad.key) || { key: c.launchpad.key, label: c.launchpad.label, count: 0 }; e.count++; m.set(c.launchpad.key, e);
  }
  const ours = coins.filter((c) => c.ours).length;
  if (ours) m.set('jamtis', { key: 'jamtis', label: 'jamtis', count: ours, within: 'pump' });
  return [...m.values()].sort((a, b) => (a.key === 'pump' ? -1 : b.key === 'pump' ? 1 : 0) || b.count - a.count || a.label.localeCompare(b.label));
}

/**
 * Filter, sort and page a built index.
 * @param {object[]} all coins from buildIndex (with `ours` set)
 * @param {{pads?:string[], list?:string, sort?:string, limit?:number, cursor?:string|null, mints?:string[]|null, search?:string}} o
 */
export function pageIndex(all, { pads = [], list = 'new', sort, limit = 100, cursor = null, mints = null, search } = {}) {
  if (!LISTS.includes(list)) throw Object.assign(new Error('Unknown list. Use one of: ' + LISTS.join(', ') + '.'), { status: 400 });
  if (sort && !SORT_KEYS[sort]) throw Object.assign(new Error('Unknown sort. Use one of: ' + Object.keys(SORT_KEYS).join(', ') + '.'), { status: 400 });
  limit = Math.max(1, Math.min(500, Number(limit) | 0 || 100));
  const offset = cursor ? parseInt(String(cursor), 36) : 0;
  if (!Number.isInteger(offset) || offset < 0) throw Object.assign(new Error('Bad cursor.'), { status: 400 });
  const want = mints ? new Set(mints) : null;
  const s = search ? String(search).toLowerCase() : null;
  const inPads = all.filter((c) => padMatch(c, pads) && (!s || c.symbol.toLowerCase().includes(s) || c.name.toLowerCase().includes(s) || c.mint === search));
  const listCounts = { new: 0, grad: 0, live: 0 };
  for (const c of inPads) listCounts[listOf(c)]++;
  const rows = want ? all.filter((c) => want.has(c.mint)) : list === 'all' ? inPads : inPads.filter((c) => listOf(c) === list);
  const key = SORT_KEYS[sort || LIST_SORT[list]];
  rows.sort((a, b) => key(b) - key(a) || (a.mint < b.mint ? -1 : 1));
  const page = rows.slice(offset, offset + limit);
  return { coins: page, total: rows.length, listCounts, nextCursor: offset + limit < rows.length ? (offset + limit).toString(36) : null };
}

const idxCache = new Map();
/** buildIndex over the files on disk, cached for `ttlMs` per quote. */
export function loadIndex(quote, quoteMint, { db = DEFAULT_DB, padsDb = DEFAULT_PADS, ttlMs = 30_000, now = Date.now() } = {}) {
  const hit = idxCache.get(quote);
  if (hit && hit.db === db && now - hit.at < ttlMs) return hit.value;
  const d = new DatabaseSync(db, { readOnly: true });
  let coins, curves, lastRun;
  try {
    coins = d.prepare('SELECT * FROM coins WHERE quote = ?').all(quote);
    curves = d.prepare('SELECT curve, quote, mint, complete, creator FROM curves WHERE quote = ? AND mint IS NOT NULL').all(quote);
    lastRun = d.prepare('SELECT finished_at FROM runs ORDER BY finished_at DESC LIMIT 1').get()?.finished_at ?? null;
  } finally { d.close(); }
  const value = { coins: buildIndex({ quote, quoteMint, coins, curves, ...readPads(padsDb) }), censusAt: lastRun, padsAt: existsSync(padsDb) ? statSync(padsDb).mtimeMs : null };
  idxCache.set(quote, { at: now, db, value });
  return value;
}

/** Counts per quote and venue plus the last run report. */
export function summary({ db } = {}) {
  const d = open(db);
  return {
    byQuote: d.prepare('SELECT quote, COUNT(DISTINCT mint) coins, COUNT(*) pools FROM coins WHERE counter_is_major = 0 GROUP BY quote').all(),
    byVenue: d.prepare('SELECT quote, venue, COUNT(*) n FROM coins WHERE counter_is_major = 0 GROUP BY quote, venue').all(),
    unresolvedCurves: d.prepare('SELECT quote, COUNT(*) n FROM curves WHERE mint IS NULL GROUP BY quote').all(),
    lastRun: JSON.parse(d.prepare('SELECT report FROM runs ORDER BY finished_at DESC LIMIT 1').get()?.report || 'null'),
  };
}
