/* The Solana terminal's coin list (GET /api/trenches) and ticker (GET /api/ticker).
 *
 * Read-only. The server makes every outside call so the page makes none:
 *   pairs     DexScreener, every pair QUOTED in wXMR (plus our own launches)
 *   audit     Jupiter Tokens API v2: holders, dev and top-10 share, mint and
 *             freeze authority, graduation time, 24h buys and sells
 *   curve     Solana RPC: each pump.fun bonding-curve account, for progress
 *             and the wXMR it holds
 * A source that fails leaves its fields null ("unknown" on the page); it never
 * fills in a number. TRENCHES_FIXTURE=<file> serves a recorded snapshot
 * instead, for offline work, and says so in the response. */

import { readFile } from 'node:fs/promises';
import { PublicKey } from '@solana/web3.js';
import { bondingCurvePda } from '@pump-fun/pump-sdk';
import { WXMR_MINT, ZEC_MINT, WNEAR_MINT } from '../shared/chain.js';
import { CRASH, parseCurve, solCrash } from '../shared/trenches.js';
import { quote as quoteInfo } from '../shared/builder.js';

export const MOONERO_MINT = '5urtZSdyA4NreUvNatq4ZV14djo5ohuWNG415YxBpump';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const TTL = 10_000;
// One cache and one in-flight build per pair token.
const cache = new Map();
const inflight = new Map();

/** The pair tokens the terminal lists (?quote=). Unknown ids are a 400, never a silent wXMR. */
export const TRENCH_QUOTES = Object.freeze(['wxmr', 'zec', 'wnear']);
export function trenchQuote(id) {
  const key = id == null || id === '' ? 'wxmr' : String(id).toLowerCase();
  if (!TRENCH_QUOTES.includes(key)) throw Object.assign(new Error('Unknown quote. Use one of: ' + TRENCH_QUOTES.join(', ') + '.'), { status: 400 });
  const q = quoteInfo(key);
  return { id: q.id, label: q.label, mint: q.mint, decimals: q.decimals };
}

const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const ms = (v) => (v == null ? null : typeof v === 'number' ? v : Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);

async function getJson(fetchImpl, url) {
  const r = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
}

/** Socials as https links only, each on the host it claims to be. Anything else is dropped. */
export function cleanLinks({ x, telegram, website } = {}) {
  const ok = (v, hosts) => {
    if (typeof v !== 'string' || v.length > 200) return null;
    let s = v.trim();
    if (hosts && /^@?[A-Za-z0-9_]{1,32}$/.test(s)) s = `https://${hosts[0]}/${s.replace(/^@/, '')}`;
    else if (hosts && hosts.some((h) => s.startsWith(h + '/'))) s = `https://${s}`;
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:' || u.username || u.password) return null;
      if (hosts && !hosts.includes(u.hostname.replace(/^www\./, ''))) return null;
      return u.href;
    } catch { return null; }
  };
  const out = {};
  const xv = ok(x, ['x.com', 'twitter.com']); if (xv) out.x = xv;
  const tv = ok(telegram, ['t.me', 'telegram.me']); if (tv) out.telegram = tv;
  const wv = ok(website, null); if (wv) out.website = wv;
  return out;
}

/* Coin metadata for the details drawer: the token's own metadata (Token-2022
 * extension, as pump.fun writes it), then the JSON at its URI. Server-side, so
 * the URI is held to IPFS/Arweave/Irys gateways and the two metadata hosts
 * pump.fun launch tools use (seen on wXMR coins, 30 Oct), over https, no redirects, 64 KB,
 * 8 s: an on-chain URI must not make this server fetch anything else. */
const META_HOSTS = [/^ipfs\.io$/, /^ipfs\.filebase\.io$/, /^gateway\.pinata\.cloud$/, /^[a-z0-9-]+\.mypinata\.cloud$/, /^cf-ipfs\.com$/, /^dweb\.link$/, /^[a-z0-9]+\.ipfs\.dweb\.link$/, /^nftstorage\.link$/, /^[a-z0-9]+\.ipfs\.nftstorage\.link$/, /^arweave\.net$/, /^[a-z0-9-]+\.arweave\.net$/, /^ipfs\.pump\.fun$/, /^metadata\.pump\.fun$/, /^gateway\.irys\.xyz$/, /^metadata\.j7tracker\.io$/];
export function metaUrl(uri) {
  if (typeof uri !== 'string' || uri.length > 300) return null;
  const s = uri.trim().replace(/^ipfs:\/\//, 'https://ipfs.io/ipfs/');
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.port || u.username || !META_HOSTS.some((r) => r.test(u.hostname))) return null;
    // ipfs.io and dweb.link now refuse servers (429, 'service worker gateway only', 30 Oct),
    // so any /ipfs/<cid> path is read through one gateway that answers.
    const cid = /^\/ipfs\/([A-Za-z0-9]{20,100}(?:\/[\w.-]{1,80})?)$/.exec(u.pathname);
    return cid ? `https://ipfs.filebase.io/ipfs/${cid[1]}` : u.href;
  } catch { return null; }
}
/** What the drawer may show from untrusted metadata JSON: text with control characters removed, links cleaned. */
export function cleanMeta(json) {
  const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, max) : '');
  return { description: text(json?.description, 600), image: text(json?.image, 400) || null, links: cleanLinks({ x: json?.twitter, telegram: json?.telegram, website: json?.website }) };
}
const METAPLEX = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
/** The uri field of a Metaplex metadata account: key u8, update authority, mint, then name, symbol, uri as u32-length strings. */
export function parseMetaplexUri(data) {
  let at = 1 + 32 + 32;
  const str = () => { const n = data.readUInt32LE(at); at += 4; if (n > 400) throw new Error('bad string'); const s = data.subarray(at, at + n).toString('utf8'); at += n; return s.replace(/\0+$/, ''); };
  str(); str();
  return { uri: str() };
}
async function metaplexUri(rpc, mint) {
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from('metadata'), METAPLEX.toBuffer(), new PublicKey(mint).toBuffer()], METAPLEX);
  const info = await rpc.getAccountInfo(pda);
  return info?.owner.equals(METAPLEX) ? parseMetaplexUri(info.data) : null;
}
const metaCache = new Map();
export async function coinMeta({ mint, rpc, fetchImpl = fetch, getTokenMetadata }) {
  const key = new PublicKey(mint).toBase58();
  const hit = metaCache.get(key);
  if (hit && Date.now() - hit.at < (hit.value.description || Object.keys(hit.value.links).length ? 3_600_000 : 300_000)) return hit.value;
  let value = { description: '', links: {}, source: 'none: this token has no readable metadata' };
  // Token-2022 coins (pump.fun create_v2) carry metadata in the mint; older SPL
  // coins keep it in a Metaplex metadata account.
  let failed = false;
  const md = (await getTokenMetadata(rpc, new PublicKey(key)).catch((e) => { if (!/InvalidAccountOwner|AccountNotFound/.test(e?.name ?? '')) failed = true; return null; })) ?? (rpc ? await metaplexUri(rpc, key).catch(() => { failed = true; return null; }) : null);
  if (!md && failed) value.source = 'the token metadata could not be read right now (Solana RPC); try again in a minute';
  const url = metaUrl(md?.uri);
  if (url) {
    try {
      const r = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } });
      const body = r.ok && Number(r.headers.get('content-length') ?? 0) <= 65_536 ? await r.text() : '';
      if (body && body.length <= 65_536) value = { ...cleanMeta(JSON.parse(body)), source: `token metadata (${new URL(url).hostname})` };
      else value.source = `metadata host answered ${r.status}`;
    } catch { value.source = 'metadata host did not answer'; }
  } else if (md?.uri) value.source = 'metadata is hosted somewhere this server does not fetch from';
  metaCache.set(key, { at: Date.now(), value });
  if (metaCache.size > 500) metaCache.delete(metaCache.keys().next().value);
  return value;
}

/** One coin per mint from DexScreener pairs quoted in wXMR: a pool beats the curve, then the deepest. */
export function pairsByMint(pairs, quoteMint = WXMR_MINT) {
  const out = new Map();
  for (const p of pairs ?? []) {
    if (p?.quoteToken?.address !== quoteMint || !p.baseToken?.address || p.baseToken.address === quoteMint) continue;
    const prev = out.get(p.baseToken.address);
    const rank = (x) => (x.dexId === 'pumpfun' ? 0 : 1) * 1e15 + (Number(x.liquidity?.usd) || 0);
    if (!prev || rank(p) > rank(prev)) out.set(p.baseToken.address, p);
  }
  return out;
}

/** Merge the three sources into the coin rows the page draws. Pure, so it is tested. */
export function mergeCoins({ pairs, jup = [], curves = new Map(), ours = new Set(), wxmrUsd = null, quoteUsd = wxmrUsd, quoteDecimals = 12, quoteId = 'wxmr' }) {
  const audit = new Map(jup.map((t) => [t.id, t]));
  const coins = [];
  const scale = 10 ** quoteDecimals;
  for (const [mint, p] of pairs) {
    const j = audit.get(mint) ?? {};
    const curve = curves.get(mint) ?? null;
    const onCurve = p.dexId === 'pumpfun' && !(curve?.complete);
    const curveQuote = curve ? Number(curve.realQuote) / scale : null;
    const curveUsd = curveQuote != null && quoteUsd ? curveQuote * quoteUsd : null;
    const social = (type) => p.info?.socials?.find((s) => s.type === type)?.url ?? null;
    coins.push({
      mint,
      change24Pct: num(p.priceChange?.h24),
      change5mPct: num(p.priceChange?.m5),
      change1hPct: num(p.priceChange?.h1),
      devMints: num(j.audit?.devMints),
      links: cleanLinks({
        x: social('twitter') ?? j.twitter,
        telegram: social('telegram') ?? j.telegram,
        website: p.info?.websites?.[0]?.url ?? j.website,
      }),
      symbol: String(p.baseToken.symbol ?? j.symbol ?? '').trim() || '?',
      name: p.baseToken.name ?? j.name ?? '',
      icon: p.info?.imageUrl ?? j.icon ?? null,
      pair: p.pairAddress,
      dexId: p.dexId,
      url: `https://dexscreener.com/solana/${p.pairAddress}`,
      stage: onCurve ? 'curve' : 'pool',
      createdAt: num(p.pairCreatedAt) ?? ms(j.firstPool?.createdAt) ?? ms(j.createdAt),
      graduatedAt: onCurve ? null : ms(j.graduatedAt) ?? (p.dexId !== 'pumpfun' ? num(p.pairCreatedAt) : null),
      graduatedAtSource: onCurve ? null : j.graduatedAt ? 'jupiter' : p.dexId !== 'pumpfun' ? 'pool-created' : null,
      progressBps: onCurve ? curve?.progressBps ?? null : 10_000,
      curveWxmr: quoteId === 'wxmr' ? curveQuote : null,
      curveQuote,
      quote: quoteId,
      quoteMint: p.quoteToken.address,
      holders: num(j.holderCount),
      mcUsd: num(p.marketCap) ?? num(p.fdv) ?? num(j.mcap),
      liqUsd: onCurve ? curveUsd : num(p.liquidity?.usd) ?? num(j.liquidity),
      vol24Usd: num(p.volume?.h24),
      buys24: num(p.txns?.h24?.buys) ?? num(j.stats24h?.numBuys),
      sells24: num(p.txns?.h24?.sells) ?? num(j.stats24h?.numSells),
      priceUsd: num(p.priceUsd) ?? num(j.usdPrice),
      top10Pct: num(j.audit?.topHoldersPercentage),
      devPct: num(j.audit?.devBalancePercentage),
      dev: j.dev ?? null,
      mintAuthorityDisabled: j.audit?.mintAuthorityDisabled ?? null,
      freezeAuthorityDisabled: j.audit?.freezeAuthorityDisabled ?? null,
      ours: ours.has(mint),
    });
  }
  return coins;
}

/* What the server remembers between refreshes (memory only; a restart starts
 * over, and the page says "since we first saw it"): market-cap snapshots for
 * the crash rule, and each coin's concentration the first time we saw it. */
const memory = { history: new Map(), firstSeen: new Map() };

/**
 * Crash state, creator history, first sight → now, and reused images/links.
 * Pure apart from the `mem` it is given, so the tests drive it with their own.
 */
export function enrich(coins, { mem = { history: new Map(), firstSeen: new Map() }, now = Date.now() } = {}) {
  const byDev = new Map();
  const iconUse = new Map();
  const linkUse = new Map();
  for (const c of coins) {
    if (c.dev) byDev.set(c.dev, [...(byDev.get(c.dev) ?? []), c]);
    if (c.icon) iconUse.set(c.icon, (iconUse.get(c.icon) ?? 0) + 1);
    for (const v of Object.values(c.links ?? {})) linkUse.set(v, (linkUse.get(v) ?? 0) + 1);
  }
  for (const c of coins) {
    const h = (mem.history.get(c.mint) ?? []).filter((p) => now - p.at <= CRASH.WINDOW_MS);
    c.crash = solCrash({ history: h, mcUsd: c.mcUsd, m5: c.change5mPct, h1: c.change1hPct, stage: c.stage, liqUsd: c.liqUsd, now });
    if (c.mcUsd != null) h.push({ at: now, mc: c.mcUsd });
    mem.history.set(c.mint, h.slice(-120));
    if (!mem.firstSeen.has(c.mint)) mem.firstSeen.set(c.mint, { at: now, top10Pct: c.top10Pct, devPct: c.devPct, holders: c.holders });
    const fs = mem.firstSeen.get(c.mint);
    c.firstSeen = { ...fs, afterLaunchMin: c.createdAt != null ? Math.max(0, Math.round((fs.at - c.createdAt) / 60_000)) : null };
    const same = c.dev ? byDev.get(c.dev) : null;
    c.creatorHistory = c.dev ? { launched: c.devMints, inList: same.length, graduatedInList: same.filter((x) => x.stage === 'pool').length, lastAt: Math.max(...same.map((x) => x.createdAt ?? 0)) } : null;
    const links = Object.entries(c.links ?? {}).filter(([, v]) => (linkUse.get(v) ?? 0) > 1).map(([k, v]) => ({ kind: k, others: linkUse.get(v) - 1 }));
    const image = c.icon && (iconUse.get(c.icon) ?? 0) > 1 ? iconUse.get(c.icon) - 1 : 0;
    c.reuse = image || links.length ? { image, links } : null;
  }
  if (mem.history.size > 2000) for (const k of [...mem.history.keys()].slice(0, 500)) mem.history.delete(k);
  if (mem.firstSeen.size > 5000) for (const k of [...mem.firstSeen.keys()].slice(0, 1000)) mem.firstSeen.delete(k);
  return coins;
}

async function build({ fetchImpl, rpc, ours, q }) {
  const notes = [];
  const ds = await getJson(fetchImpl, `https://api.dexscreener.com/latest/dex/tokens/${q.mint}`);
  const pairs = pairsByMint(ds.pairs, q.mint);
  const missing = [...ours].filter((m) => !pairs.has(m)).slice(0, 29);
  if (missing.length) {
    try {
      const more = await getJson(fetchImpl, `https://api.dexscreener.com/latest/dex/tokens/${missing.join(',')}`);
      for (const [k, v] of pairsByMint(more.pairs, q.mint)) pairs.set(k, v);
    } catch (e) { notes.push('our launches: ' + e.message); }
  }
  const mints = [...pairs.keys()];
  let jup = [];
  try { jup = mints.length ? await getJson(fetchImpl, `https://lite-api.jup.ag/tokens/v2/search?query=${mints.slice(0, 100).join(',')}`) : []; }
  catch (e) { notes.push('audit: ' + e.message); }
  let quoteUsd = null;
  try { quoteUsd = num((await getJson(fetchImpl, `https://lite-api.jup.ag/price/v3?ids=${q.mint}`))[q.mint]?.usdPrice); }
  catch (e) { notes.push(q.label + ' price: ' + e.message); }
  const curves = new Map();
  const onCurve = mints.filter((m) => pairs.get(m).dexId === 'pumpfun');
  if (onCurve.length && rpc) {
    try {
      const infos = await rpc.getMultipleAccountsInfo(onCurve.map((m) => bondingCurvePda(new PublicKey(m))));
      infos.forEach((info, i) => { const c = info ? parseCurve(new Uint8Array(info.data)) : null; if (c) curves.set(onCurve[i], c); });
    } catch (e) { notes.push('curves: ' + e.message); }
  }
  return {
    generatedAt: Date.now(),
    sources: { pairs: 'DexScreener', audit: 'Jupiter Tokens API v2', curve: 'Solana RPC (pump.fun curve accounts)', price: 'Jupiter Price API v3' },
    quote: q,
    quoteUsd,
    wxmrUsd: q.id === 'wxmr' ? quoteUsd : null,
    notes,
    coins: enrich(mergeCoins({ pairs, jup, curves, ours, quoteUsd, quoteDecimals: q.decimals, quoteId: q.id }), { mem: memory }),
    counting: {
      crash: `market cap now vs its high in our snapshots of the last ${CRASH.WINDOW_MS / 60_000} min (DexScreener 5 min / 1 h change until we have them); ${CRASH.DROP_PCT}% down is crashed`,
      creatorHistory: `launched = all coins this wallet created (Jupiter); inList/graduated = among the ${q.label} pairs listed here`,
      firstSeen: 'concentration when this server first saw the coin, held in memory; launch-block bundles are not indexed',
    },
  };
}

export async function solTrenches({ fetchImpl = fetch, rpc = null, ours = new Set(), now = Date.now(), quote = 'wxmr' } = {}) {
  const q = trenchQuote(quote);
  if (process.env.TRENCHES_FIXTURE) {
    // The recorded snapshot is wXMR pairs; other quotes have no fixture and list nothing.
    const snap = JSON.parse(await readFile(process.env.TRENCHES_FIXTURE, 'utf8'));
    return { ...snap, quote: q, coins: q.id === 'wxmr' ? enrich(snap.coins, { mem: memory }) : [], fixture: true };
  }
  const hit = cache.get(q.id);
  if (hit && now - hit.generatedAt < TTL) return hit;
  if (!inflight.has(q.id)) inflight.set(q.id, build({ fetchImpl, rpc, ours, q })
    .then((v) => { cache.set(q.id, v); return v; })
    .catch((e) => {
      const old = cache.get(q.id);
      if (old) return { ...old, stale: true, error: e.message };
      throw Object.assign(new Error('Market data is unavailable right now: ' + e.message), { status: 502 });
    })
    .finally(() => { inflight.delete(q.id); }));
  return inflight.get(q.id);
}

/* Ticker: XMR (Kraken + Bitfinex median), SOL (Kraken + Bitfinex), wXMR and
 * $MOONERO (Jupiter). Each names its sources; a dead feed is null. */
let tick = null;
export async function ticker({ fetchImpl = fetch, now = Date.now() } = {}) {
  if (tick && now - tick.at < 60_000) return tick;
  const pick = async (sources) => {
    const got = await Promise.all(sources.map(async ([name, url, parse]) => {
      try { const v = parse(await getJson(fetchImpl, url)); return Number.isFinite(v) && v > 0 ? [name, v] : null; } catch { return null; }
    }));
    const ok = got.filter(Boolean).sort((a, b) => a[1] - b[1]);
    if (!ok.length) return { usd: null, sources: [] };
    const mid = ok.length % 2 ? ok[(ok.length - 1) / 2][1] : (ok[ok.length / 2 - 1][1] + ok[ok.length / 2][1]) / 2;
    return { usd: mid, sources: ok.map((x) => x[0]) };
  };
  const kr = (pair) => (j) => Number(Object.values(j?.result ?? {})[0]?.c?.[0]);
  const bf = (j) => Number(j?.[6]);
  const jupPrice = (id) => (j) => Number(j?.[id]?.usdPrice);
  // zec / wnear are the Solana pair tokens' own prices (Jupiter), like wxmr: what a pair actually trades against.
  const [xmr, sol, wxmr, moonero, zec, wnear] = await Promise.all([
    pick([['kraken', 'https://api.kraken.com/0/public/Ticker?pair=XMRUSD', kr()], ['bitfinex', 'https://api-pub.bitfinex.com/v2/ticker/tXMRUSD', bf]]),
    pick([['kraken', 'https://api.kraken.com/0/public/Ticker?pair=SOLUSD', kr()], ['bitfinex', 'https://api-pub.bitfinex.com/v2/ticker/tSOLUSD', bf]]),
    pick([['jupiter', `https://lite-api.jup.ag/price/v3?ids=${WXMR_MINT}`, jupPrice(WXMR_MINT)]]),
    pick([['jupiter', `https://lite-api.jup.ag/price/v3?ids=${MOONERO_MINT}`, jupPrice(MOONERO_MINT)]]),
    pick([['jupiter', `https://lite-api.jup.ag/price/v3?ids=${ZEC_MINT}`, jupPrice(ZEC_MINT)]]),
    pick([['jupiter', `https://lite-api.jup.ag/price/v3?ids=${WNEAR_MINT}`, jupPrice(WNEAR_MINT)]]),
  ]);
  tick = { at: now, xmr, sol, wxmr, moonero, zec, wnear };
  return tick;
}
export { SOL_MINT };
