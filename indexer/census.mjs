#!/usr/bin/env node
// Census of every Solana coin paired with wXMR / ZEC / wNEAR.
// Read-only: JSON-RPC reads + public HTTP APIs. Never signs or sends anything.
//
//   node indexer/census.mjs [--skip-chain] [--skip-apis] [--resolve-limit N] [--resolve-budget-s S]
//
// Env: SOLANA_RPC_URL (default public mainnet-beta), RPC_RPS (per-method req/s, default 3.5).
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { PublicKey } = require('../engines/sol/node_modules/@solana/web3.js');

export const QUOTES = {
  wxmr: { mint: 'WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp', decimals: 12 },
  zec: { mint: 'A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS', decimals: 8 },
  wnear: { mint: '3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG', decimals: 9 },
};
const QUOTE_BY_MINT = Object.fromEntries(Object.entries(QUOTES).map(([k, v]) => [v.mint, k]));
const MAJORS = new Set([
  'So11111111111111111111111111111111111111112', // wSOL
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  ...Object.values(QUOTES).map((q) => q.mint),
]);

const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const PUMP_AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const MPL = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
// Anchor discriminators from @pump-fun/pump-sdk src/idl/pump.json and pump_amm.json.
const DISC_CURVE = Buffer.from([23, 183, 248, 55, 96, 216, 172, 96]);
const DISC_POOL = Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]);

const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const RPC_RPS = Number(process.env.RPC_RPS || 3.5);
const DB_PATH = join(HERE, 'data', 'census.sqlite');
const JSON_PATH = join(HERE, 'data', 'census.json');

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? Number(args[i + 1]) : d; };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b58 = (buf) => new PublicKey(buf).toBase58();
const log = (...a) => console.error(`[census ${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);
const T0 = Date.now();

function base58Encode(bytes) {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0')), s = '';
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = '1' + s; else break; }
  return s;
}

// ---------- JSON-RPC with per-method pacing and 429 backoff ----------
const nextSlot = new Map();
async function rpc(method, params, { tries = 8 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const now = Date.now(), slot = Math.max(now, nextSlot.get(method) || 0);
    nextSlot.set(method, slot + 1000 / RPC_RPS);
    if (slot > now) await sleep(slot - now);
    let res, body;
    try {
      res = await fetch(RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      body = await res.json().catch(() => null);
    } catch (e) { body = { error: { message: String(e.message || e) } }; }
    if (body && body.result !== undefined) return body.result;
    const msg = body?.error?.message || `HTTP ${res?.status}`;
    const retryable = res?.status === 429 || res?.status >= 500 || body?.error?.code === 429 || /timeout|fetch failed|ECONN/i.test(msg);
    if (!retryable || attempt >= tries) { const err = new Error(`${method}: ${msg}`); err.code = body?.error?.code ?? res?.status; throw err; }
    await sleep(Math.min(30000, 500 * 2 ** attempt));
  }
}
async function getMultiple(keys, dataSlice) {
  const out = [];
  for (let i = 0; i < keys.length; i += 100) {
    const r = await rpc('getMultipleAccounts', [keys.slice(i, i + 100), { encoding: 'base64', ...(dataSlice ? { dataSlice } : {}) }]);
    for (const v of r.value) out.push(v ? Buffer.from(v.data[0], 'base64') : null);
  }
  return out;
}

// ---------- HTTP APIs (GeckoTerminal ~30/min, DexScreener 300/min) ----------
const apiNext = { gecko: 0, dex: 0 };
async function api(kind, url, gapMs) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const wait = apiNext[kind] - Date.now();
    if (wait > 0) await sleep(wait);
    apiNext[kind] = Date.now() + gapMs;
    const res = await fetch(url, { headers: { accept: 'application/json' } }).catch((e) => ({ ok: false, status: 0, e }));
    if (res.ok) return res.json();
    if (res.status === 404) return null;
    if (res.status === 429 || res.status >= 500 || res.status === 0) { await sleep(5000 * (attempt + 1)); continue; }
    throw new Error(`${url} → HTTP ${res.status}`);
  }
  throw new Error(`${url} → gave up after retries`);
}
const gecko = (path) => api('gecko', `https://api.geckoterminal.com/api/v2${path}`, 2600);
const dexs = (path) => api('dex', `https://api.dexscreener.com${path}`, 250);

// ---------- decoders ----------
const bondingCurvePda = (mint) => PublicKey.findProgramAddressSync([Buffer.from('bonding-curve'), new PublicKey(mint).toBuffer()], PUMP)[0].toBase58();

/** pump BondingCurve (IDL): 5×u64 @8, complete @48, creator 49..81, mayhem @81, cashback @82, quote_mint 83..115, creator_fee_bps u64 @115. */
function decodeCurve(d) {
  return {
    vToken: d.readBigUInt64LE(8), vQuote: d.readBigUInt64LE(16), realToken: d.readBigUInt64LE(24), realQuote: d.readBigUInt64LE(32),
    supply: d.readBigUInt64LE(40), complete: d[48] === 1, creator: b58(d.subarray(49, 81)),
    quoteMint: b58(d.subarray(83, 115)), creatorFeeBps: d.length >= 123 ? Number(d.readBigUInt64LE(115)) : null,
  };
}
/** PumpSwap Pool (IDL): bump @8, index u16 @9, creator 11..43, base_mint 43..75, quote_mint 75..107, lp_mint, base/quote vaults 139/171, lp_supply @203, coin_creator 211..243, …, creator_fee_bps @261. */
function decodePool(d) {
  return {
    creator: b58(d.subarray(11, 43)), baseMint: b58(d.subarray(43, 75)), quoteMint: b58(d.subarray(75, 107)),
    baseVault: b58(d.subarray(139, 171)), quoteVault: b58(d.subarray(171, 203)),
    coinCreator: d.length >= 243 ? b58(d.subarray(211, 243)) : null,
    creatorFeeBps: d.length >= 269 ? Number(d.readBigUInt64LE(261)) : null,
  };
}
function readBorshStr(d, o) { const n = d.readUInt32LE(o); return [d.subarray(o + 4, o + 4 + n).toString('utf8').replace(/\0+$/, '').trim(), o + 4 + n]; }
/** Mint account → { decimals, supply, name?, symbol? } (Token-2022 TokenMetadata TLV ext type 19 if present). */
function decodeMint(d) {
  if (!d || d.length < 82) return null;
  const out = { supply: d.readBigUInt64LE(36), decimals: d[44] };
  if (d.length > 166 && d[165] === 1) {
    for (let o = 166; o + 4 <= d.length;) {
      const type = d.readUInt16LE(o), len = d.readUInt16LE(o + 2);
      if (type === 19) {
        try { let p = o + 4 + 64; [out.name, p] = readBorshStr(d, p); [out.symbol] = readBorshStr(d, p); } catch {}
        break;
      }
      if (type === 0 && len === 0) break;
      o += 4 + len;
    }
  }
  return out;
}
const metaplexPda = (mint) => PublicKey.findProgramAddressSync([Buffer.from('metadata'), MPL.toBuffer(), new PublicKey(mint).toBuffer()], MPL)[0].toBase58();
function decodeMetaplex(d) { try { let [name, p] = readBorshStr(d, 65); const [symbol] = readBorshStr(d, p); return { name, symbol }; } catch { return null; } }

function venueOf(dexId = '') {
  const id = dexId.toLowerCase();
  if (id.includes('pump') && /swap|amm/.test(id)) return 'pumpswap';
  if (id.includes('pump')) return 'pump-curve';
  for (const v of ['raydium', 'meteora', 'orca']) if (id.includes(v)) return v;
  return 'other';
}

// ---------- DB ----------
function openDb() {
  mkdirSync(dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS coins (
      mint TEXT NOT NULL, pool TEXT NOT NULL, quote TEXT NOT NULL, venue TEXT NOT NULL,
      symbol TEXT, name TEXT, dex_id TEXT,
      complete INTEGER, creator TEXT, creator_fee_bps INTEGER,
      liquidity_usd REAL, mcap_usd REAL, volume_24h_usd REAL, price_usd REAL,
      counter_is_major INTEGER NOT NULL DEFAULT 0,
      created_at TEXT, first_seen TEXT NOT NULL, last_checked TEXT NOT NULL, sources TEXT NOT NULL,
      PRIMARY KEY (mint, pool)
    );
    CREATE INDEX IF NOT EXISTS coins_quote ON coins(quote);
    CREATE INDEX IF NOT EXISTS coins_mcap ON coins(mcap_usd);
    -- pump curves with our quote mint; mint is NULL until resolved (curve PDA is one-way).
    CREATE TABLE IF NOT EXISTS curves (
      curve TEXT PRIMARY KEY, quote TEXT NOT NULL, mint TEXT, complete INTEGER, creator TEXT, creator_fee_bps INTEGER,
      real_quote TEXT, data_size INTEGER, resolve_tries INTEGER NOT NULL DEFAULT 0,
      first_seen TEXT NOT NULL, last_checked TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runs (started_at TEXT, finished_at TEXT, rpc_url TEXT, report TEXT);
  `);
  return db;
}

// ---------- main ----------
async function main() {
  const db = openDb();
  const now = new Date().toISOString();
  const report = { rpc: RPC_URL.replace(/api-key=[^&]+/, 'api-key=***'), started_at: now, errors: [], blocked: [] };
  /** key mint|pool → record */
  const recs = new Map();
  const put = (r, source) => {
    const k = `${r.mint}|${r.pool}`, cur = recs.get(k);
    if (!cur) { recs.set(k, { ...r, sources: new Set([source]) }); return; }
    // Authority: chain fields already present win; APIs fill gaps (volume, created_at, symbol…).
    for (const [f, v] of Object.entries(r)) if (v !== null && v !== undefined && (cur[f] === null || cur[f] === undefined)) cur[f] = v;
    cur.sources.add(source);
  };

  // Quote USD prices (needed to turn on-chain reserves into USD).
  const quoteUsd = {};
  if (!flag('--skip-apis')) {
    try {
      const j = await gecko(`/simple/networks/solana/token_price/${Object.values(QUOTES).map((q) => q.mint).join(',')}`);
      for (const [k, q] of Object.entries(QUOTES)) quoteUsd[k] = Number(j?.data?.attributes?.token_prices?.[q.mint]) || null;
    } catch (e) { report.errors.push(`quote prices: ${e.message}`); }
  }
  report.quote_usd = quoteUsd;

  // ---- APIs (run first so their mints resolve curves by PDA; merged after chain so chain fields win) ----
  const apiQueue = [];
  const apiCounts = { gecko: {}, dexscreener: {} };
  if (!flag('--skip-apis')) {
    for (const [quote, q] of Object.entries(QUOTES)) {
      // GeckoTerminal: paginate until an empty page (it caps at 10 pages).
      let n = 0;
      for (let page = 1; page <= 10; page++) {
        let j;
        try { j = await gecko(`/networks/solana/tokens/${q.mint}/pools?page=${page}&include=base_token,quote_token,dex`); }
        catch (e) { report.errors.push(`gecko ${quote} p${page}: ${e.message}`); break; }
        const inc = new Map((j?.included || []).map((x) => [x.id, x.attributes]));
        const rows = j?.data || [];
        for (const p of rows) {
          const a = p.attributes, rel = p.relationships;
          const base = rel.base_token.data.id.replace(/^solana_/, ''), qt = rel.quote_token.data.id.replace(/^solana_/, '');
          const coinIsBase = base !== q.mint, coin = coinIsBase ? base : qt, ti = inc.get(`solana_${coin}`) || {};
          const dexId = rel.dex?.data?.id || '';
          apiQueue.push([{
            mint: coin, pool: a.address, quote, venue: venueOf(dexId), symbol: ti.symbol || null, name: ti.name || null, dex_id: dexId,
            complete: null, creator: null, creator_fee_bps: null,
            price_usd: Number(coinIsBase ? a.base_token_price_usd : a.quote_token_price_usd) || null,
            mcap_usd: coinIsBase ? (Number(a.market_cap_usd) || Number(a.fdv_usd) || null) : null,
            liquidity_usd: Number(a.reserve_in_usd) || null, volume_24h_usd: Number(a.volume_usd?.h24) || 0,
            created_at: a.pool_created_at || null, counter_is_major: MAJORS.has(coin) ? 1 : 0,
          }, 'geckoterminal']);
          n++;
        }
        if (rows.length < 20) break;
      }
      apiCounts.gecko[quote] = n;
      // DexScreener cross-check.
      try {
        const j = await dexs(`/token-pairs/v1/solana/${q.mint}`);
        let m = 0;
        for (const p of j || []) {
          const coinIsBase = p.baseToken.address !== q.mint, t = coinIsBase ? p.baseToken : p.quoteToken;
          if (p.baseToken.address !== q.mint && p.quoteToken.address !== q.mint) continue;
          apiQueue.push([{
            mint: t.address, pool: p.pairAddress, quote, venue: venueOf(p.dexId), symbol: t.symbol || null, name: t.name || null, dex_id: p.dexId,
            complete: null, creator: null, creator_fee_bps: null,
            price_usd: coinIsBase ? Number(p.priceUsd) || null : null,
            mcap_usd: coinIsBase ? (p.marketCap ?? p.fdv ?? null) : null,
            liquidity_usd: p.liquidity?.usd ?? null, volume_24h_usd: p.volume?.h24 ?? null,
            created_at: p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null, counter_is_major: MAJORS.has(t.address) ? 1 : 0,
          }, 'dexscreener']);
          m++;
        }
        apiCounts.dexscreener[quote] = m;
      } catch (e) { report.errors.push(`dexscreener ${quote}: ${e.message}`); }
      log(`apis ${quote}: gecko ${apiCounts.gecko[quote]}, dexscreener ${apiCounts.dexscreener[quote] ?? 'err'}`);
    }
  }
  report.apis = apiCounts;

  // ---- 1+2: on-chain ----
  let chainOk = !flag('--skip-chain');
  const curvesSeen = {}, poolsSeen = {};
  const mintInfo = new Map(); // mint → decodeMint result
  if (chainOk) {
    try {
      // PumpSwap pools first: base_mint is stored, and it lets us resolve graduated curves for free.
      const poolRows = [];
      for (const [quote, q] of Object.entries(QUOTES)) {
        const res = await rpc('getProgramAccounts', [PUMP_AMM, { encoding: 'base64', filters: [{ memcmp: { offset: 0, bytes: base58Encode(DISC_POOL) } }, { memcmp: { offset: 75, bytes: q.mint } }] }]);
        poolsSeen[quote] = res.length;
        for (const a of res) poolRows.push({ quote, pool: a.pubkey, ...decodePool(Buffer.from(a.account.data[0], 'base64')) });
        log(`pumpswap ${quote}: ${res.length} pools`);
      }
      const vaults = await getMultiple(poolRows.flatMap((p) => [p.baseVault, p.quoteVault]), { offset: 64, length: 8 });
      poolRows.forEach((p, i) => { p.baseAmt = vaults[2 * i]?.length === 8 ? vaults[2 * i].readBigUInt64LE(0) : null; p.quoteAmt = vaults[2 * i + 1]?.length === 8 ? vaults[2 * i + 1].readBigUInt64LE(0) : null; });

      // Curves.
      const curveRows = [];
      for (const [quote, q] of Object.entries(QUOTES)) {
        const res = await rpc('getProgramAccounts', [PUMP.toBase58(), { encoding: 'base64', dataSlice: { offset: 0, length: 125 }, filters: [{ memcmp: { offset: 0, bytes: base58Encode(DISC_CURVE) } }, { memcmp: { offset: 83, bytes: q.mint } }] }]);
        curvesSeen[quote] = res.length;
        for (const a of res) curveRows.push({ quote, curve: a.pubkey, size: a.account.space, ...decodeCurve(Buffer.from(a.account.data[0], 'base64')) });
        log(`pump curves ${quote}: ${res.length}`);
      }
      const upCurve = db.prepare(`INSERT INTO curves (curve, quote, complete, creator, creator_fee_bps, real_quote, data_size, first_seen, last_checked)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(curve) DO UPDATE SET complete=excluded.complete, creator=excluded.creator,
        creator_fee_bps=excluded.creator_fee_bps, real_quote=excluded.real_quote, data_size=excluded.data_size, last_checked=excluded.last_checked`);
      db.exec('BEGIN');
      for (const c of curveRows) upCurve.run(c.curve, c.quote, c.complete ? 1 : 0, c.creator, c.creatorFeeBps, String(c.realQuote), c.size, now, now);
      db.exec('COMMIT');

      // Resolve curve → mint. Cheap paths first (PumpSwap base mints), then per-curve token-account lookup.
      const setMint = db.prepare('UPDATE curves SET mint = ? WHERE curve = ?');
      const byCurve = new Map(curveRows.map((c) => [c.curve, c]));
      for (const p of poolRows) { const pda = bondingCurvePda(p.baseMint); if (byCurve.has(pda)) setMint.run(p.baseMint, pda); }
      for (const [r] of apiQueue) { const pda = bondingCurvePda(r.mint); if (byCurve.has(pda)) setMint.run(r.mint, pda); }
      const known = new Map(db.prepare('SELECT curve, mint FROM curves WHERE mint IS NOT NULL').all().map((r) => [r.curve, r.mint]));
      // Most valuable first: by real quote reserves in USD.
      const pending = curveRows.filter((c) => !known.has(c.curve))
        .sort((a, b) => Number(b.realQuote) / 10 ** QUOTES[b.quote].decimals * (quoteUsd[b.quote] || 1) - Number(a.realQuote) / 10 ** QUOTES[a.quote].decimals * (quoteUsd[a.quote] || 1));
      const limit = opt('--resolve-limit', Infinity), budgetMs = opt('--resolve-budget-s', Infinity) * 1000, tStart = Date.now();
      const bump = db.prepare('UPDATE curves SET resolve_tries = resolve_tries + 1 WHERE curve = ?');
      let resolved = 0, failed = 0, i = 0;
      const findMint = async (c, method) => {
        // The curve owns exactly two token accounts: its quote ATA and its coin ATA; the coin is the one whose PDA matches.
        const progs = [TOKEN_2022, TOKEN];
        for (const prog of progs) {
          const list = method === 'gpa'
            ? (await rpc('getProgramAccounts', [prog, { encoding: 'base64', dataSlice: { offset: 0, length: 32 }, filters: [{ memcmp: { offset: 32, bytes: c.curve } }] }])).map((a) => a.account.data[0])
            : (await rpc('getTokenAccountsByOwner', [c.curve, { programId: prog }, { encoding: 'base64', dataSlice: { offset: 0, length: 32 } }])).value.map((a) => a.account.data[0]);
          for (const d of list) { const m = b58(Buffer.from(d, 'base64')); if (m !== c.quoteMint && bondingCurvePda(m) === c.curve) return m; }
        }
        return null;
      };
      // Two workers on two different RPC methods = 2× the public per-method rate limit.
      const worker = async (method) => {
        while (i < pending.length && resolved + failed < limit && Date.now() - tStart < budgetMs) {
          const c = pending[i++];
          try { const m = await findMint(c, method); if (m) { setMint.run(m, c.curve); known.set(c.curve, m); resolved++; } else { bump.run(c.curve); failed++; } }
          catch (e) { bump.run(c.curve); failed++; if (failed < 5) report.errors.push(`resolve ${c.curve}: ${e.message}`); }
          if ((resolved + failed) % 250 === 0) log(`resolve ${resolved + failed}/${pending.length} (ok ${resolved}, fail ${failed})`);
        }
      };
      if (pending.length) log(`resolving ${pending.length} curves → mint (est ${(pending.length / (2 * RPC_RPS) / 60).toFixed(0)} min at ${RPC_RPS} rps/method)`);
      await Promise.all([worker('tabo'), worker('gpa')]);
      report.curve_resolution = { pending_at_start: pending.length, resolved_this_run: resolved, failed_this_run: failed, unresolved_now: curveRows.filter((c) => !known.has(c.curve)).length };

      // Mint metadata/supply for every on-chain coin.
      const mints = [...new Set([...known.values(), ...poolRows.map((p) => p.baseMint)])];
      const minted = await getMultiple(mints);
      mints.forEach((m, k) => mintInfo.set(m, decodeMint(minted[k])));
      const needMpl = mints.filter((m) => mintInfo.get(m) && !mintInfo.get(m).name);
      const mpl = await getMultiple(needMpl.map(metaplexPda));
      needMpl.forEach((m, k) => { const md = mpl[k] && decodeMetaplex(mpl[k]); if (md) Object.assign(mintInfo.get(m), md); });
      log(`metadata: ${mints.length} mints (${needMpl.length} via Metaplex)`);

      for (const c of curveRows) {
        const mint = known.get(c.curve); if (!mint) continue;
        const mi = mintInfo.get(mint) || {}, qd = QUOTES[c.quote].decimals, cd = mi.decimals ?? 6, usd = quoteUsd[c.quote];
        const price = c.vToken > 0n ? (Number(c.vQuote) / 10 ** qd) / (Number(c.vToken) / 10 ** cd) : null;
        put({
          mint, pool: c.curve, quote: c.quote, venue: 'pump-curve', symbol: mi.symbol || null, name: mi.name || null, dex_id: 'pump.fun',
          complete: c.complete ? 1 : 0, creator: c.creator, creator_fee_bps: c.creatorFeeBps,
          price_usd: price !== null && usd ? price * usd : null,
          mcap_usd: price !== null && usd ? price * usd * Number(mi.supply ?? c.supply) / 10 ** cd : null,
          liquidity_usd: c.complete ? 0 : (usd ? Number(c.realQuote) / 10 ** qd * usd : null),
          volume_24h_usd: null, created_at: null, counter_is_major: 0,
        }, 'chain:pump-curve');
      }
      for (const p of poolRows) {
        const mi = mintInfo.get(p.baseMint) || {}, qd = QUOTES[p.quote].decimals, cd = mi.decimals ?? 6, usd = quoteUsd[p.quote];
        const q = p.quoteAmt !== null ? Number(p.quoteAmt) / 10 ** qd : null, b = p.baseAmt !== null ? Number(p.baseAmt) / 10 ** cd : null;
        const price = q !== null && b ? q / b : null;
        const curve = db.prepare('SELECT creator_fee_bps FROM curves WHERE mint = ?').get(p.baseMint);
        put({
          mint: p.baseMint, pool: p.pool, quote: p.quote, venue: 'pumpswap', symbol: mi.symbol || null, name: mi.name || null, dex_id: 'pumpswap',
          complete: 1, creator: p.coinCreator || p.creator, creator_fee_bps: p.creatorFeeBps ?? curve?.creator_fee_bps ?? null,
          price_usd: price !== null && usd ? price * usd : null,
          mcap_usd: price !== null && usd && mi.supply !== undefined ? price * usd * Number(mi.supply) / 10 ** cd : null,
          liquidity_usd: q !== null && usd ? 2 * q * usd : null, volume_24h_usd: null, created_at: null,
          counter_is_major: MAJORS.has(p.baseMint) ? 1 : 0,
        }, 'chain:pumpswap');
      }
    } catch (e) {
      chainOk = false;
      report.blocked.push(`on-chain scan failed on ${report.rpc}: ${e.message}. Set SOLANA_RPC_URL to a paid RPC (Helius/Triton/QuickNode) that allows getProgramAccounts.`);
      log('CHAIN BLOCKED:', e.message);
    }
  }
  report.chain = { ok: chainOk, curves: curvesSeen, pumpswap_pools: poolsSeen };

  for (const [r, src] of apiQueue) put(r, src);

  // ---- upsert ----
  const up = db.prepare(`INSERT INTO coins (mint,pool,quote,venue,symbol,name,dex_id,complete,creator,creator_fee_bps,liquidity_usd,mcap_usd,volume_24h_usd,price_usd,counter_is_major,created_at,first_seen,last_checked,sources)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(mint,pool) DO UPDATE SET
      quote=excluded.quote, venue=excluded.venue, dex_id=COALESCE(excluded.dex_id,dex_id),
      symbol=COALESCE(excluded.symbol,symbol), name=COALESCE(excluded.name,name),
      complete=COALESCE(excluded.complete,complete), creator=COALESCE(excluded.creator,creator), creator_fee_bps=COALESCE(excluded.creator_fee_bps,creator_fee_bps),
      liquidity_usd=COALESCE(excluded.liquidity_usd,liquidity_usd), mcap_usd=COALESCE(excluded.mcap_usd,mcap_usd),
      volume_24h_usd=COALESCE(excluded.volume_24h_usd,volume_24h_usd), price_usd=COALESCE(excluded.price_usd,price_usd),
      counter_is_major=excluded.counter_is_major, created_at=COALESCE(created_at,excluded.created_at),
      last_checked=excluded.last_checked, sources=excluded.sources`);
  const prevSources = new Map(db.prepare('SELECT mint, pool, sources FROM coins').all().map((r) => [`${r.mint}|${r.pool}`, r.sources]));
  db.exec('BEGIN');
  for (const [k, r] of recs) {
    const src = new Set([...(prevSources.get(k)?.split(',') || []), ...r.sources]);
    up.run(r.mint, r.pool, r.quote, r.venue, r.symbol, r.name, r.dex_id, r.complete, r.creator, r.creator_fee_bps,
      r.liquidity_usd, r.mcap_usd, r.volume_24h_usd, r.price_usd, r.counter_is_major, r.created_at, now, now, [...src].sort().join(','));
  }
  // Graduation: a curve whose coin also has a PumpSwap pool is graduated.
  db.exec(`UPDATE coins SET complete = 1 WHERE venue='pump-curve' AND mint IN (SELECT mint FROM coins WHERE venue='pumpswap')`);
  db.exec('COMMIT');

  // ---- report ----
  const q = (sql) => db.prepare(sql).all();
  report.totals = {
    rows: q('SELECT COUNT(*) n FROM coins')[0].n,
    distinct_coins: q('SELECT COUNT(DISTINCT mint) n FROM coins WHERE counter_is_major=0')[0].n,
    by_quote: q('SELECT quote, COUNT(*) rows, COUNT(DISTINCT mint) coins FROM coins WHERE counter_is_major=0 GROUP BY quote'),
    by_venue: q('SELECT quote, venue, COUNT(*) n FROM coins WHERE counter_is_major=0 GROUP BY quote, venue ORDER BY quote, venue'),
    by_origin: q(`SELECT CASE WHEN sources LIKE '%chain:%' AND (sources LIKE '%gecko%' OR sources LIKE '%dexscreener%') THEN 'chain+api'
      WHEN sources LIKE '%chain:%' THEN 'chain-only' ELSE 'api-only' END origin, COUNT(*) n FROM coins GROUP BY origin`),
    curves_total: q('SELECT quote, COUNT(*) n, SUM(mint IS NULL) unresolved, SUM(complete) complete FROM curves GROUP BY quote'),
  };
  report.finished_at = new Date().toISOString();
  report.runtime_s = Math.round((Date.now() - T0) / 100) / 10;
  db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run(report.started_at, report.finished_at, report.rpc, JSON.stringify(report));
  const coins = q('SELECT * FROM coins ORDER BY quote, mcap_usd DESC NULLS LAST');
  writeFileSync(JSON_PATH, JSON.stringify({ generated_at: report.finished_at, report, coins }, null, 1));
  db.close();
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
