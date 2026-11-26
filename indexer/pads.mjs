#!/usr/bin/env node
// Launchpad attribution for every coin in census.sqlite. Read-only on chain and HTTP.
//
//   node indexer/pads.mjs [--skip-jup] [--skip-chain] [--skip-curves]
//
// Writes indexer/data/pads.sqlite, a separate file, so it never takes a write lock on
// census.sqlite while census.mjs is running (census.mjs sets no busy timeout).
// Env: SOLANA_RPC_URL (default public mainnet-beta), RPC_RPS (default 2).
//
// Sources, in order of authority (each row records which one decided it):
//  1. chain:pump-curve   the coin has a pump.fun bonding curve on our quote (census `curves`).
//  2. chain:launchlab    a Raydium LaunchLab PoolState exists at PDA ["pool", mint, quote]
//                        under LanMV9…; its platformId (offset 173) names a PlatformConfig whose
//                        `name` field (offset 112, 64 bytes) is the platform's own name.
//                        Layouts: raydium-sdk-V2 src/raydium/launchpad/layout.ts + pda.ts.
//  3. jupiter            Jupiter Tokens API v2 `launchpad` + `partnerConfig` (DBC config, or the
//                        LaunchLab platform id), used for everything the chain reads above miss.
//  4. dex_id             GeckoTerminal / DexScreener dex ids stored by census.mjs.
//  5. suffix             vanity mint suffix (…pump, …bonk): low confidence, last resort.
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { padOf } from './pad-rules.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { PublicKey } = require('../engines/sol/node_modules/@solana/web3.js');

const QUOTES = {
  wxmr: 'WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp',
  zec: 'A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS',
  wnear: '3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG',
};
const LAUNCHLAB = new PublicKey('LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj');
const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const RPC_RPS = Number(process.env.RPC_RPS || 2);
const args = process.argv.slice(2), flag = (n) => args.includes(n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const log = (...a) => console.error(`[pads ${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);
const b58 = (buf) => new PublicKey(buf).toBase58();

let nextRpc = 0;
async function rpc(method, params) {
  for (let attempt = 0; ; attempt++) {
    const wait = nextRpc - Date.now(); nextRpc = Math.max(Date.now(), nextRpc) + 1000 / RPC_RPS;
    if (wait > 0) await sleep(wait);
    let res, body;
    try { res = await fetch(RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30_000) }); body = await res.json().catch(() => null); }
    catch (e) { body = { error: { message: String(e.message || e) } }; }
    if (body && body.result !== undefined) return body.result;
    if (attempt >= 6) throw new Error(`${method}: ${body?.error?.message || 'HTTP ' + res?.status}`);
    await sleep(Math.min(20_000, 800 * 2 ** attempt));
  }
}
async function getMultiple(keys, dataSlice) {
  const out = [];
  for (let i = 0; i < keys.length; i += 100) {
    const r = await rpc('getMultipleAccounts', [keys.slice(i, i + 100), { encoding: 'base64', ...(dataSlice ? { dataSlice } : {}) }]);
    for (const v of r.value) out.push(v ? { owner: v.owner, data: Buffer.from(v.data[0], 'base64') } : null);
  }
  return out;
}

const cstr = (buf) => buf.toString('utf8').replace(/\0[\s\S]*$/, '').trim();
/** LaunchLab PoolState (layout.ts LaunchpadPool): status @9, configId 141, platformId 173, mintA 205, mintB 237, creator 333. */
export function decodeLaunchlabPool(d) {
  if (!d || d.length < 365) return null;
  return { status: d[9], config: b58(d.subarray(141, 173)), platform: b58(d.subarray(173, 205)), mintA: b58(d.subarray(205, 237)), mintB: b58(d.subarray(237, 269)), creator: b58(d.subarray(333, 365)) };
}
/** LaunchLab PlatformConfig (layout.ts): name [u8;64] @112, web [u8;256] @176. */
export function decodePlatform(d) {
  if (!d || d.length < 432) return null;
  return { name: cstr(d.subarray(112, 176)), web: cstr(d.subarray(176, 432)) };
}
/** pump BondingCurve: real_token @24, real_quote @32, complete @48. 793.1M tokens are for sale. */
function curveProgress(d) {
  if (!d || d.length < 49) return null;
  const realToken = d.readBigUInt64LE(24), complete = d[48] === 1;
  const sold = 793_100_000_000_000n - realToken;
  return { complete, realQuote: String(d.readBigUInt64LE(32)), progressBps: complete ? 10_000 : Math.max(0, Math.min(10_000, Number((sold * 10_000n) / 793_100_000_000_000n))) };
}

function openPads() {
  mkdirSync(join(HERE, 'data'), { recursive: true });
  const db = new DatabaseSync(join(HERE, 'data', 'pads.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;
    CREATE TABLE IF NOT EXISTS pads (
      mint TEXT PRIMARY KEY, pad TEXT NOT NULL, label TEXT NOT NULL, source TEXT NOT NULL, confidence TEXT NOT NULL,
      platform TEXT, jup_launchpad TEXT, partner_config TEXT,
      name TEXT, symbol TEXT, icon TEXT, holders INTEGER, mcap_usd REAL, price_usd REAL, liquidity_usd REAL,
      ch5 REAL, ch1h REAL, ch24 REAL, vol24 REAL, buys24 INTEGER, sells24 INTEGER, dev TEXT, created_at TEXT, graduated_pool TEXT,
      checked_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS platforms (address TEXT PRIMARY KEY, program TEXT NOT NULL, name TEXT, web TEXT, checked_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS launchlab_pools (mint TEXT NOT NULL, quote TEXT NOT NULL, pool TEXT NOT NULL, platform TEXT, config TEXT, status INTEGER, creator TEXT, checked_at TEXT NOT NULL, PRIMARY KEY (mint, quote));
    CREATE TABLE IF NOT EXISTS curve_state (curve TEXT PRIMARY KEY, progress_bps INTEGER, real_quote TEXT, complete INTEGER, checked_at TEXT NOT NULL);
  `);
  return db;
}

async function main() {
  const census = new DatabaseSync(join(HERE, 'data', 'census.sqlite'), { readOnly: true });
  const db = openPads();
  const now = new Date().toISOString();
  const coins = census.prepare('SELECT mint, quote, venue, dex_id FROM coins WHERE counter_is_major = 0').all();
  const curves = census.prepare('SELECT curve, quote, mint FROM curves WHERE mint IS NOT NULL').all();
  const curveMints = new Set(curves.map((c) => c.mint));
  const byMint = new Map();
  for (const c of coins) { const e = byMint.get(c.mint) || { quotes: new Set(), dex: new Set(), venues: new Set() }; e.quotes.add(c.quote); if (c.dex_id) e.dex.add(c.dex_id); e.venues.add(c.venue); byMint.set(c.mint, e); }
  for (const c of curves) { const e = byMint.get(c.mint) || { quotes: new Set(), dex: new Set(), venues: new Set() }; e.quotes.add(c.quote); e.venues.add('pump-curve'); byMint.set(c.mint, e); }
  log(`${byMint.size} mints (${curveMints.size} with a pump curve)`);

  // ---- chain: LaunchLab pools for every mint that is not a pump curve coin ----
  const ll = new Map(); // mint -> pool info
  if (!flag('--skip-chain')) {
    const cands = [];
    for (const [mint, e] of byMint) if (!curveMints.has(mint)) for (const q of e.quotes) {
      const pool = PublicKey.findProgramAddressSync([Buffer.from('pool'), new PublicKey(mint).toBuffer(), new PublicKey(QUOTES[q]).toBuffer()], LAUNCHLAB)[0].toBase58();
      cands.push({ mint, quote: q, pool });
    }
    const accts = await getMultiple(cands.map((c) => c.pool));
    const up = db.prepare('INSERT OR REPLACE INTO launchlab_pools VALUES (?,?,?,?,?,?,?,?)');
    cands.forEach((c, i) => {
      const a = accts[i]; if (!a || a.owner !== LAUNCHLAB.toBase58()) return;
      const p = decodeLaunchlabPool(a.data); if (!p || p.mintA !== c.mint) return;
      ll.set(c.mint, { ...p, pool: c.pool });
      up.run(c.mint, c.quote, c.pool, p.platform, p.config, p.status, p.creator, now);
    });
    log(`launchlab: ${ll.size} of ${cands.length} candidate pools exist`);
  }

  // ---- Jupiter Tokens v2 for every mint (launchpad label + market snapshot) ----
  const jup = new Map();
  if (!flag('--skip-jup')) {
    const mints = [...byMint.keys()];
    for (let i = 0; i < mints.length; i += 100) {
      const batch = mints.slice(i, i + 100);
      for (let attempt = 0; attempt < 5; attempt++) {
        const r = await fetch('https://lite-api.jup.ag/tokens/v2/search?query=' + batch.join(','), { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
        if (r?.ok) { for (const t of await r.json()) jup.set(t.id, t); break; }
        await sleep(3000 * (attempt + 1));
      }
      await sleep(1100);
      if ((i / 100) % 20 === 0) log(`jupiter ${Math.min(i + 100, mints.length)}/${mints.length}`);
    }
    log(`jupiter: ${jup.size} tokens`);
  }

  // ---- LaunchLab platform names from their PlatformConfig accounts ----
  const platAddrs = new Set([...ll.values()].map((p) => p.platform));
  for (const t of jup.values()) if (t.launchpad === 'raydium-launchlab' && t.partnerConfig) platAddrs.add(t.partnerConfig);
  const known = new Map(db.prepare('SELECT address, name FROM platforms').all().map((r) => [r.address, r.name]));
  if (!flag('--skip-chain')) {
    const need = [...platAddrs].filter((a) => !known.has(a));
    const accts = await getMultiple(need);
    const up = db.prepare('INSERT OR REPLACE INTO platforms VALUES (?,?,?,?,?)');
    need.forEach((a, i) => {
      const acc = accts[i]; const p = acc && acc.owner === LAUNCHLAB.toBase58() ? decodePlatform(acc.data) : null;
      up.run(a, 'launchlab', p?.name || null, p?.web || null, now); known.set(a, p?.name || null);
    });
    log(`platforms: ${[...known].map(([a, n]) => `${n || '?'}=${a.slice(0, 6)}`).join(', ')}`);
  }

  // ---- pump curve progress (for the New / Graduating split) ----
  if (!flag('--skip-curves') && !flag('--skip-chain')) {
    const accts = await getMultiple(curves.map((c) => c.curve), { offset: 0, length: 49 });
    const up = db.prepare('INSERT OR REPLACE INTO curve_state VALUES (?,?,?,?,?)');
    db.exec('BEGIN');
    curves.forEach((c, i) => { const p = curveProgress(accts[i]?.data); if (p) up.run(c.curve, p.progressBps, p.realQuote, p.complete ? 1 : 0, now); });
    db.exec('COMMIT');
    log(`curve state: ${curves.length} curves`);
  }

  // ---- decide ----
  const up = db.prepare(`INSERT OR REPLACE INTO pads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const tally = new Map();
  db.exec('BEGIN');
  for (const [mint, e] of byMint) {
    const t = jup.get(mint), p = ll.get(mint);
    const pad = padOf({ mint, hasCurve: curveMints.has(mint), launchlabPlatform: p ? known.get(p.platform) ?? null : null, launchlabPool: !!p,
      jupLaunchpad: t?.launchpad ?? null, jupPartner: t?.partnerConfig ?? null, jupPlatformName: t?.partnerConfig ? known.get(t.partnerConfig) ?? null : null, dexIds: [...e.dex] });
    tally.set(pad.label, (tally.get(pad.label) || 0) + 1);
    const s = (k) => t?.[k] ?? null;
    up.run(mint, pad.key, pad.label, pad.source, pad.confidence, p?.platform ?? (t?.launchpad === 'raydium-launchlab' ? s('partnerConfig') : null), s('launchpad'), s('partnerConfig'),
      s('name'), s('symbol'), /^https:\/\//.test(t?.icon || '') ? t.icon : null, s('holderCount'), s('mcap'), s('usdPrice'), s('liquidity'),
      t?.stats5m?.priceChange ?? null, t?.stats1h?.priceChange ?? null, t?.stats24h?.priceChange ?? null,
      t?.stats24h ? (Number(t.stats24h.buyVolume) || 0) + (Number(t.stats24h.sellVolume) || 0) : null,
      t?.stats24h?.numBuys ?? null, t?.stats24h?.numSells ?? null, s('dev'), s('createdAt') ?? t?.firstPool?.createdAt ?? null, s('graduatedPool'), now);
  }
  db.exec('COMMIT');
  console.log(JSON.stringify({ mints: byMint.size, launchlab_pools: ll.size, jupiter: jup.size, platforms: Object.fromEntries(known), pads: Object.fromEntries([...tally].sort((a, b) => b[1] - a[1])), runtime_s: Math.round((Date.now() - T0) / 1000) }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch((e) => { console.error(e); process.exit(1); });
