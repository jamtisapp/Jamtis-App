// Terminal data: live pump.fun "trenches" for one pair token, from the Solana engine
// (engines/sol, tools/serve.mjs). Prefers /api/census when the server has it, else
// /api/trenches?quote=. Real data only: no samples, no fixtures shown as live.

import { tokenIconSrc } from './token-links.js';
export const POLL_MS = 4_000;
// Same threshold as shared/trenches.js CLOSE_BPS: a curve coin at 50%+ is "graduating".
const CLOSE_BPS = 5_000;

// Toggle order is wXMR / ZEC / wNEAR. `m` matches body[data-m] in ui.css (chain accent).
export const PAIRS = Object.freeze({
  wxmr: { m: 'xmr', quote: 'wxmr', label: 'wXMR', name: 'Monero', mint: 'WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp' },
  zec: { m: 'zec', quote: 'zec', label: 'ZEC', name: 'Zcash', mint: 'A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS' },
  wnear: { m: 'near', quote: 'wnear', label: 'wNEAR', name: 'NEAR', mint: '3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG' },
});

export async function getJson(url, ms = 15_000) {
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw Object.assign(new Error(j?.error || 'HTTP ' + r.status), { status: r.status });
  return j;
}

// Coin icons: IPFS links go through one gateway that serves images cross-origin (ipfs.io and most
// subdomain gateways block hotlinks); other hosts load only when they are known image CDNs
// (measured in a browser, 8 Nov 2026). Anything else shows the ticker initials: no broken image,
// no console error, and fewer third parties see the visit.
const ICON_HOSTS = ['cdn.dexscreener.com', 'dd.dexscreener.com', 'arweave.net', 'ardrive.net', 'ipfs.filebase.io', 'myfilebase.com', 'axiom-cdn.io', 'digitaloceanspaces.com', 'pbs.twimg.com', 'static.datapi.jup.ag', 'static-create.jup.ag', 'image.solanatracker.io', 'raw.githubusercontent.com', 'storage.googleapis.com', 'cdn.tokencdn.xyz', 'api.xmr20.org', 'edge.uxento.io', 'r2.dev', 'i.postimg.cc'];
const CID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,})$/;
export function iconUrl(u) {
  // The engine's same-origin icon proxy (when the server has it) is used as given.
  if (typeof u === 'string' && /^\/api\/icon\?u=[^"'<>\s]+$/.test(u)) return u;
  if (typeof u !== 'string' || !/^https:\/\//.test(u)) return null;
  let x; try { x = new URL(u); } catch { return null; }
  const path = x.pathname.match(/^\/ipfs\/([^/?#]+)(\/[^?#]*)?/), sub = x.hostname.match(/^([a-z0-9]+)\.ipfs\./);
  const cid = path?.[1] || sub?.[1];
  // Two public gateways that pass that test, picked by CID so each sees about half of the burst.
  const gw = cid && cid.charCodeAt(cid.length - 1) % 2 ? 'gateway.pinata.cloud' : 'ipfs.filebase.io';
  if (cid && CID.test(cid)) return `https://${gw}/ipfs/${cid}${(path?.[2] || (sub ? x.pathname : '')).replace(/^\/$/, '')}`;
  return ICON_HOSTS.some((h) => x.hostname === h || x.hostname.endsWith('.' + h)) ? x.href : null;
}

const num = (v) => (v == null || v === '' || !Number.isFinite(+v) ? null : +v);
const https = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : null);

// One coin from either endpoint -> the card model. Census field names are read with
// trenches names as the fallback, so either server shape renders the same card.
export function toCard(c, pair) {
  const stage = c.stage === 'pool' ? 'pool' : 'curve';
  const bps = num(c.progressBps) ?? (num(c.bondedPct) != null ? num(c.bondedPct) * 100 : null);
  const links = {};
  for (const [k, v] of Object.entries(c.links || {})) { const u = https(v); if (u && ['x', 'telegram', 'website'].includes(k)) links[k] = u; }
  const buys = num(c.buys24), sells = num(c.sells24);
  return {
    mint: String(c.mint || ''), symbol: String(c.symbol || '?'), name: String(c.name || c.symbol || ''),
    icon: tokenIconSrc(c), pair: c.pair || null, url: https(c.url), dex: c.dexId || null,
    pad: typeof c.launchpad === 'string' ? c.launchpad : typeof c.launchpad?.label === 'string' ? c.launchpad.label : null,
    padKey: typeof c.launchpad?.key === 'string' ? c.launchpad.key : null,
    stage, bonded: stage === 'pool' ? 100 : bps == null ? null : Math.max(0, Math.min(100, bps / 100)),
    list: stage === 'pool' ? 'live' : (bps ?? 0) >= CLOSE_BPS ? 'grad' : 'new',
    createdAt: num(c.createdAt), graduatedAt: num(c.graduatedAt),
    mcap: num(c.mcUsd ?? c.mcap), ch5: num(c.change5mPct ?? c.ch5), vol: num(c.vol24Usd ?? c.vol),
    liq: num(c.liqUsd), holders: num(c.holders), txns: buys == null && sells == null ? null : (buys || 0) + (sells || 0),
    links, ours: c.ours === true, crash: c.crash?.label || null,
    quoteMint: c.quoteMint || pair.mint,
  };
}

const SORT = {
  new: (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
  grad: (a, b) => (b.bonded ?? 0) - (a.bonded ?? 0),
  live: (a, b) => (b.graduatedAt ?? b.createdAt ?? 0) - (a.graduatedAt ?? a.createdAt ?? 0),
};
export function split(cards) {
  const out = { new: [], grad: [], live: [] };
  for (const c of cards) if (c.mint) out[c.list].push(c);
  for (const k of Object.keys(out)) out[k].sort(SORT[k]);
  return out;
}

// Column filters: { minMcap, minHolders, socials }. A missing figure fails a minimum (never guessed).
export function passes(c, f) {
  if (!f) return true;
  if (f.minMcap > 0 && !((c.mcap ?? 0) >= f.minMcap)) return false;
  if (f.minHolders > 0 && !((c.holders ?? 0) >= f.minHolders)) return false;
  if (f.socials && !Object.keys(c.links).length) return false;
  return true;
}
export const filterOn = (f) => !!f && (f.minMcap > 0 || f.minHolders > 0 || !!f.socials);

// Does this server have /api/census (server/census.mjs)? Asked once per page load; anything but a
// JSON body with a coin list (404, 405, HTML, error) means no, and the terminal stays on /api/trenches.
// Census is paged per list, so each column asks for its own first page.
let censusOk = null;
const PAGE = 80;
const coinsOf = (j) => (Array.isArray(j?.coins) ? j.coins : null);
async function viaCensus(pair, pads) {
  const qs = (list) => new URLSearchParams({ quote: pair.quote, list, limit: String(PAGE), ...(pads ? { pads } : {}) });
  // First call probes with one request, so a server without census logs one failed request, not three.
  const first = censusOk ? null : await getJson('/api/census?' + qs('new'), 12_000);
  if (first && !coinsOf(first)) throw new Error('census shape');
  const pages = await Promise.all(['new', 'grad', 'live'].map((l, i) => (i === 0 && first ? first : getJson('/api/census?' + qs(l), 12_000))));
  if (!pages.every(coinsOf)) throw new Error('census shape');
  const seen = new Set(), coins = [];
  for (const p of pages) for (const c of p.coins) if (!seen.has(c.mint)) { seen.add(c.mint); coins.push(c); }
  const j = pages[0];
  return { ...j, coins, stale: pages.some((p) => p.stale === true), totals: Object.fromEntries(['new', 'grad', 'live'].map((l, i) => [l, num(pages[i].total)])) };
}

// This release lists pump.fun origins, including their graduated pools.
export async function fetchPair(key) {
  const pads = 'pump';
  const pair = PAIRS[key];
  let j = null, source = 'trenches';
  if (censusOk !== false) {
    try { j = await viaCensus(pair, pads); censusOk = true; source = 'census'; } catch { if (censusOk === null) censusOk = false; }
  }
  if (!j) j = await getJson('/api/trenches?quote=' + pair.quote);
  const list = coinsOf(j);
  if (!list) throw new Error('Unexpected market data.');
  let cards = list.map((c) => toCard(c, pair));
  // /api/trenches has no pad filter; apply the same key match here (pump.fun curves are 'pump').
  if (source === 'trenches') cards = cards.filter((c) => c.padKey ? c.padKey === 'pump' : /^(pumpfun|pump-fun|pump\.fun)$/.test(c.dex || '') || /pump$/.test(c.mint));
  const padList = Array.isArray(j.pads) ? j.pads.filter((p) => typeof p?.key === 'string').map((p) => ({ key: p.key, label: String(p.label || p.key), count: num(p.count) })) : null;
  return { cards, cols: split(cards), quoteUsd: num(j.quoteUsd ?? j.wxmrUsd), stale: j.stale === true, fixture: j.fixture === true, at: num(j.generatedAt) ?? Date.now(), source, pads: padList, totals: j.totals || null };
}
// Census answers three pages per poll; give its rate limit (120/min) room.
export const pollMs = () => (censusOk ? 6_000 : POLL_MS);

export async function fetchTicker() {
  const j = await getJson('/api/ticker', 10_000);
  return { sol: j.sol?.usd ?? null, wxmr: j.wxmr?.usd ?? null, zec: j.zec?.usd ?? null, wnear: j.wnear?.usd ?? null };
}

export function age(ms, now = Date.now()) {
  if (!ms) return '—';
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return Math.round(s) + 's';
  if (s < 3600) return Math.round(s / 60) + 'm';
  if (s < 86400) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}
