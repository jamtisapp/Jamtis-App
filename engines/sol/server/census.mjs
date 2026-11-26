/* GET /api/census: the Markets list read from the quote-mint census (indexer/data/census.sqlite +
 * pads.sqlite, see indexer/README.md), restricted to pump.fun origins and paged. Read-only.
 *
 *   ?quote=wxmr|zec|wnear  &pads=pump  &list=new|grad|live|all
 *   &sort=newest|mcap|vol|liq|progress  &limit=1..500  &cursor=<nextCursor>  &mints=a,b (watchlist)  &q=search
 *
 * Rows have the /api/trenches coin shape plus `launchpad: {key,label,source,confidence}`. The coins
 * /api/trenches is tracking live (DexScreener) overlay their fresher numbers. When the census files
 * are missing (a deploy without indexer/), the same response is built from /api/trenches alone. */

// indexer/ sits outside this engine and is not in every deploy, so it is imported lazily.
const rules = await import('../../../indexer/pad-rules.mjs').catch(() => null);

const PAD_RE = /^[a-z0-9][a-z0-9:-]{0,47}$/;
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const LIVE = ['mcUsd', 'priceUsd', 'change5mPct', 'change1hPct', 'change24Pct', 'vol24Usd', 'liqUsd', 'holders', 'buys24', 'sells24', 'icon', 'crash', 'links', 'top10Pct', 'devPct', 'pair', 'dexId', 'url'];

let query = null;
async function loadQuery() {
  if (query === null) query = await import('../../../indexer/query.mjs').catch(() => false);
  return query || null;
}

/** Query string → validated options. Throws a 400 on anything unknown. */
export function censusParams(sp) {
  const bad = (m) => { throw Object.assign(new Error(m), { status: 400 }); };
  const list = (k, re, max) => {
    const v = sp.get(k); if (v == null || v === '') return null;
    const xs = v.split(',').map((s) => s.trim()).filter(Boolean);
    if (xs.length > max || xs.some((x) => !re.test(x))) bad(`Bad ${k}.`);
    return [...new Set(xs)];
  };
  const limit = sp.get('limit') == null ? 100 : Number(sp.get('limit'));
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) bad('limit must be 1..500.');
  const cursor = sp.get('cursor') || null;
  if (cursor && !/^[0-9a-z]{1,8}$/.test(cursor)) bad('Bad cursor.');
  const q = sp.get('q'); if (q && q.length > 64) bad('Search is too long.');
  return { pads: list('pads', PAD_RE, 30) || [], mints: list('mints', MINT_RE, 200), list: sp.get('list') || 'new', sort: sp.get('sort') || undefined, limit, cursor, search: q || undefined };
}

/** The launchpad of a /api/trenches coin, for the fallback (no census on disk). */
export function trenchPad(c) {
  const p = rules ? rules.padOf({ mint: c.mint, hasCurve: c.dexId === 'pumpfun', dexIds: [c.dexId].filter(Boolean) })
    : /^pump/.test(c.dexId || '') || /pump$/.test(c.mint) ? { key: 'pump', label: 'pump.fun', source: 'dex_id', confidence: 'medium' } : { key: 'other', label: 'Other DEX', source: 'none', confidence: 'low' };
  return { key: p.key, label: p.label, source: p.source, confidence: p.confidence };
}

/**
 * @param {{quote:{id:string,mint:string}, params:object, ours?:Set<string>, trenches?:()=>Promise<object|null>, q?:object|null}} o
 *   q: the indexer/query.mjs module (injected by tests); trenches: the live list, or null when it fails.
 */
export async function censusMarket({ quote, params, ours = new Set(), trenches = async () => null, q }) {
  if (q === undefined) q = await loadQuery();
  let timer;
  const live = await Promise.race([trenches().catch(() => null), new Promise((r) => { timer = setTimeout(r, 2500, null); })]);
  clearTimeout(timer);
  const liveBy = new Map((live?.coins || []).map((c) => [c.mint, c]));
  let all, source, censusAt = null;
  if (q && q.censusAvailable()) {
    const idx = q.loadIndex(quote.id, quote.mint);
    all = [...idx.coins]; censusAt = idx.censusAt; source = 'census';
    for (const c of all) c.ours = ours.has(c.mint);
    const have = new Set(all.map((c) => c.mint));
    // A coin the live list has but the census has not seen yet (launched since the last run).
    for (const c of live?.coins || []) if (!have.has(c.mint)) all.push({ ...c, launchpad: trenchPad(c), fresh: true });
  } else {
    if (!live) throw Object.assign(new Error('Market data is unavailable right now.'), { status: 502 });
    all = live.coins.map((c) => ({ ...c, launchpad: trenchPad(c) })); source = 'trenches';
  }
  // Apply release scope before paging, counts or exact-mint lookups. A migrated
  // pump.fun token remains eligible even when its current pool is on another DEX.
  all = all.filter((c) => c.launchpad?.key === 'pump');
  const pq = q || { pageIndex: fallbackPage, padCounts: fallbackCounts };
  const page = pq.pageIndex(all, params);
  const coins = page.coins.map((c) => {
    const l = source === 'census' ? liveBy.get(c.mint) : null;
    const o = { ...c, icon: iconSrc(c.icon) };
    if (!l) return o;
    o.live = true;
    for (const k of LIVE) if (l[k] != null) o[k] = l[k];
    o.icon = iconSrc(l.icon) || iconSrc(c.icon);
    if (l.stage === 'pool' || o.stage === 'curve') { o.stage = l.stage; o.progressBps = l.progressBps ?? o.progressBps; }
    return o;
  });
  return {
    generatedAt: Date.now(), source, quote, quoteUsd: live?.quoteUsd ?? null, wxmrUsd: quote.id === 'wxmr' ? live?.quoteUsd ?? null : null,
    coins, total: page.total, nextCursor: page.nextCursor, listCounts: page.listCounts, pads: pq.padCounts(all), censusAt, stale: live?.stale === true,
  };
}

/* GET /api/icon?u=<https url>: coin icons from the census (Jupiter's `icon`) through this server.
 * Many icon hosts send Cross-Origin-Resource-Policy: same-origin or fail outright, which the
 * browser logs as errors; same-origin, every failure becomes a 1×1 GIF the page swaps for initials.
 * Only the hosts below are fetched, over https, no redirects, 5 MiB, 8 s, raster images only. */
const ICON_HOSTS = [/^ipfs\.io$/, /^ipfs\.filebase\.io$/, /^[a-z0-9-]+\.myfilebase\.com$/, /^gateway\.pinata\.cloud$/, /^[a-z0-9-]+\.mypinata\.cloud$/, /^gateway\.irys\.xyz$/,
  /^arweave\.net$/, /^[a-z0-9-]+\.arweave\.net$/, /^cf-ipfs\.com$/, /^nftstorage\.link$/, /^[a-z0-9]+\.ipfs\.nftstorage\.link$/, /^axiomtrading-v2\.axiom-cdn\.io$/,
  /^axiomtrading\.sfo3\.cdn\.digitaloceanspaces\.com$/, /^metadata\.j7tracker\.io$/, /^edge\.uxento\.io$/, /^pbs\.twimg\.com$/, /^m\.rapidlaunch\.io$/,
  /^image\.solanatracker\.io$/, /^ipfs\.launchblitz\.ai$/, /^cdn\.dexscreener\.com$/, /^dd\.dexscreener\.com$/, /^img-v1\.raydium\.io$/, /^launch-mint-v1\.raydium\.io$/,
  /^ipfs\.pump\.fun$/, /^metadata\.pump\.fun$/, /^axiom-sol-v2\.sfo3\.cdn\.digitaloceanspaces\.com$/, /^static\.datapi\.jup\.ag$/];
const ICON_TYPES = /^image\/(png|jpeg|gif|webp|avif)$/;
const MAX_ICON_BYTES = 5 * 1024 * 1024; // Matches the launch artwork upload limit.
export const BLANK_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
/** The upstream URL to fetch for an icon, or null when it is not one this server will fetch. */
export function iconSource(u) {
  if (typeof u !== 'string' || u.length > 400) return null;
  try {
    const url = new URL(u.trim().replace(/^ipfs:\/\/(?:ipfs\/)?/, 'https://ipfs.io/ipfs/'));
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !ICON_HOSTS.some((r) => r.test(url.hostname))) return null;
    // ipfs.io refuses servers; read /ipfs/<cid> through the gateway server/trenches.mjs uses.
    const cid = url.hostname === 'ipfs.io' && /^\/ipfs\/([A-Za-z0-9]{20,100}(?:\/[\w.-]{1,80})?)$/.exec(url.pathname);
    if (url.hostname === 'ipfs.io' && !cid) return null;
    return cid ? `https://ipfs.filebase.io/ipfs/${cid[1]}` : url.href;
  } catch { return null; }
}
/** The page-side src for an icon URL: same-origin through /api/icon, or null. */
export const iconSrc = (u) => (iconSource(u) ? '/api/icon?u=' + encodeURIComponent(u) : null);
const iconCache = new Map();
export async function iconProxy(u, { fetchImpl = fetch, now = Date.now } = {}) {
  const src = iconSource(u);
  if (!src) return { status: 200, type: 'image/gif', body: BLANK_GIF, maxAge: 3600 };
  const hit = iconCache.get(src);
  if (hit && hit.until > now()) return hit.value;
  let out = { status: 200, type: 'image/gif', body: BLANK_GIF, maxAge: 60 };
  try {
    const r = await fetchImpl(src, { redirect: 'error', signal: AbortSignal.timeout(8000), headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif' } });
    const type = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (r.ok && ICON_TYPES.test(type) && Number(r.headers.get('content-length') ?? 0) <= MAX_ICON_BYTES) {
      const chunks = []; let size = 0;
      for await (const chunk of r.body) {
        size += chunk.length;
        if (size > MAX_ICON_BYTES) throw new Error('Icon exceeds byte limit');
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      if (body.length && body.length <= MAX_ICON_BYTES) out = { status: 200, type, body, maxAge: 86400 };
    } else await r.body?.cancel();
  } catch { /* the blank stands in */ }
  if (out.body.length <= 200_000) { iconCache.set(src, { value: out, until: now() + out.maxAge * 1000 }); if (iconCache.size > 400) iconCache.delete(iconCache.keys().next().value); }
  return out;
}

// Same rules as indexer/query.mjs, for a deploy that ships without indexer/.
const listOf = (c) => (c.stage === 'pool' ? 'live' : (c.progressBps ?? 0) >= 5_000 ? 'grad' : 'new');
function fallbackPage(all, { pads = [], list = 'new', limit = 100, cursor = null, mints = null } = {}) {
  const match = (c) => !pads.length || pads.includes(c.launchpad.key) || (c.ours && pads.includes('jamtis'));
  const inPads = all.filter(match), listCounts = { new: 0, grad: 0, live: 0 };
  for (const c of inPads) listCounts[listOf(c)]++;
  const rows = mints ? all.filter((c) => mints.includes(c.mint)) : list === 'all' ? inPads : inPads.filter((c) => listOf(c) === list);
  const off = cursor ? parseInt(cursor, 36) : 0;
  return { coins: rows.slice(off, off + limit), total: rows.length, listCounts, nextCursor: off + limit < rows.length ? (off + limit).toString(36) : null };
}
function fallbackCounts(all) {
  const m = new Map();
  for (const c of all) { const e = m.get(c.launchpad.key) || { key: c.launchpad.key, label: c.launchpad.label, count: 0 }; e.count++; m.set(c.launchpad.key, e); }
  const n = all.filter((c) => c.ours).length; if (n) m.set('jamtis', { key: 'jamtis', label: 'jamtis', count: n, within: 'pump' });
  return [...m.values()].sort((a, b) => b.count - a.count);
}
