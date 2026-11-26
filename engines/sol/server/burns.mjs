/* Every burn of $MONEROCHAN since launch, with a receipt per burn: GET /api/burns.
 *
 * How it is found: getSignaturesForAddress on the mint lists every transaction that
 * touched it (trades too), newest first. Each successful one is fetched once
 * (getTransaction, jsonParsed) and scanned for SPL burn / burnChecked instructions on
 * this mint, outer and inner. A burn always lowers the mint supply, so the sum of
 * receipts is checked against initial supply - live supply on the page.
 *
 * The RPC 429s under bursts, so fetches run one at a time with a spacing and an
 * exponential backoff, and the result is kept in a cache file (.data/burns.json,
 * override with BURNS_DB). After the first scan only newer signatures are read.
 * data/burns-seed.json is a committed checkpoint so a fresh deploy does not rescan
 * from launch; it holds only public chain data.
 *
 * Categories:
 *   graduation  pump.fun's own burn at graduation: PumpSwap's BoostBuyAndBurn, run by pump.fun\n *               right after migration (29 transactions, 2026-10-10 18:21-18:27 UTC). The\n *               burn authority is the PumpSwap pool itself, which only PumpSwap can sign for.
 *   buyback     burned from the pad's buyback wallet (config wallet). None yet.
 *   pull        a holder burned tokens for a Monerochan Pull (memo carries the ticket)
 *   holder      any other burn by a holder
 *
 * USD value: GeckoTerminal OHLCV, the 15-minute candle containing the burn, close
 * price in USD, from the MONEROCHAN/SOL Meteora pool (SOL-priced, so it avoids the
 * wXMR mispricing noted in pad-stats.mjs), or the pump.fun curve before that pool
 * existed. Each burn stores the pool, candle time and price, labelled as approximate. */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { PAD_TOKEN } from '../shared/fees.js';

const ROOT = resolve(import.meta.dirname, '..');
const DB = resolve(ROOT, process.env.BURNS_DB || '.data/burns.json');
const SEED = resolve(ROOT, 'data/burns-seed.json');
// Per-transaction balance changes of every owner.
// Kept out of the seed: it is large and rebuilt by the same scan.
const FLOWS_DB = resolve(ROOT, process.env.FLOWS_DB || '.data/flows.json');
const FLOWS_VERSION = 1;
export const BUYBACK_WALLET = '7rwPQJPGHaHKv6AUtHBRm2XTK4V2NfeJEPChJdoB2c41'; // read from the splitter config, see /api/status
const TOKEN_PROGRAMS = new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);
const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const PUMPSWAP = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const MEMO_PROGRAMS = new Set(['MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', 'Memo1UhkJRfHyvLMcVkwxEDTr2DFeNnTFn6AoAgcVJQ']);
/** Price pools, newest first: [pool, from ISO time, label]. */
export const PRICE_POOLS = [
  ['GC1kSn9bqj5knAG9er8xyxHooGciny83V9S2wVqkSKXk', '2026-10-09T16:09:29Z', 'MONEROCHAN/SOL · Meteora'],
  ['Ett9KCrm3tip78NZjxRz13KeZC5V9eHT3hrh1NBJ7SoE', '2026-10-09T15:47:31Z', 'MONEROCHAN/wXMR · pump.fun curve'],
];
/** The pad token's PumpSwap pool. A burn signed by the pool is PumpSwap's own buy-and-burn. */
export const PUMPSWAP_POOLS = new Set(['CbwvedazheCNb1foNak2HA1vW1wPDqFUFQurgHvV7Tgp']);
/** Bump when the pricing rule changes, so cached prices are recomputed. */
const PRICE_VERSION = 2;
const SCAN_EVERY = 10 * 60_000;
const SPACING_MS = 120;

/** Pure: every burn of `mint` in one jsonParsed transaction. */
export function burnsFromTx(tx, signature, mint = PAD_TOKEN.mint) {
  if (!tx || tx.meta?.err) return [];
  const ixs = [...(tx.transaction?.message?.instructions || [])];
  for (const inner of tx.meta?.innerInstructions || []) ixs.push(...inner.instructions);
  const programs = new Set(ixs.map((i) => i.programId?.toString?.() ?? i.programId));
  const memo = ixs.some((i) => MEMO_PROGRAMS.has(String(i.programId)));
  const boost = (tx.meta?.logMessages || []).some((l) => l === 'Program log: Instruction: BoostBuyAndBurn');
  const out = [];
  for (const ix of ixs) {
    const type = ix.parsed?.type;
    if (!TOKEN_PROGRAMS.has(String(ix.programId)) || (type !== 'burn' && type !== 'burnChecked')) continue;
    const info = ix.parsed.info || {};
    if (info.mint !== mint) continue;
    const raw = type === 'burnChecked' ? info.tokenAmount?.amount : info.amount;
    if (!/^\d+$/.test(String(raw))) continue;
    out.push({
      signature, slot: tx.slot, time: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null,
      amountRaw: String(raw), authority: info.authority || info.multisigAuthority || null, account: info.account || null,
      category: categorise({ authority: info.authority, programs, memo, boost }),
    });
  }
  return out;
}

/** Pure: how much of mint each owner gained or lost in one transaction, and how much of a loss
 *  was a burn (so the points board never counts a burn as a sale).
 *  Returns [slot, unixTime, signature, [[owner, deltaRaw, burnedRaw], ...]] or null. */
export function flowsFromTx(tx, signature, mint = PAD_TOKEN.mint) {
  if (!tx || tx.meta?.err) return null;
  const by = new Map();
  const add = (owner, v) => { if (owner) by.set(owner, (by.get(owner) || 0n) + v); };
  for (const b of tx.meta?.preTokenBalances || []) if (b.mint === mint) add(b.owner, -BigInt(b.uiTokenAmount?.amount || 0));
  for (const b of tx.meta?.postTokenBalances || []) if (b.mint === mint) add(b.owner, BigInt(b.uiTokenAmount?.amount || 0));
  const burned = new Map();
  for (const b of burnsFromTx(tx, signature, mint)) burned.set(b.authority, (burned.get(b.authority) || 0n) + BigInt(b.amountRaw));
  const rows = [...by].filter(([, d]) => d !== 0n).map(([o, d]) => [o, d.toString(), (burned.get(o) || 0n).toString()]);
  return rows.length ? [tx.slot, tx.blockTime || 0, signature, rows] : null;
}

/** Pure: which kind of burn this is. Order matters: the buyback wallet wins over anything else. */
export function categorise({ authority, programs = new Set(), memo = false, boost = false }) {
  if (authority === BUYBACK_WALLET) return 'buyback';
  if (boost || PUMPSWAP_POOLS.has(authority) || (programs.has(PUMP) && programs.has(PUMPSWAP))) return 'graduation';
  if (memo) return 'pull';
  return 'holder';
}

/** Pure: which pool to price a burn at time `iso` from. */
export function pricePool(iso) {
  const t = Date.parse(iso);
  return PRICE_POOLS.find(([, from]) => t >= Date.parse(from)) || PRICE_POOLS.at(-1);
}

export const NO_USABLE_PRICE = 'no usable price in that candle';
/** Pure: a candle's close as a positive finite number, else null (never a bogus price). */
export function candleClose(c) {
  const v = Number(Array.isArray(c) ? c[4] : NaN);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** Pure: totals per category, as decimal strings so nothing rounds. */
export function summarise(burns, decimals = 6) {
  const cats = { graduation: 0n, buyback: 0n, pull: 0n, holder: 0n };
  const usd = { graduation: 0, buyback: 0, pull: 0, holder: 0 };
  const n = { graduation: 0, buyback: 0, pull: 0, holder: 0 };
  for (const b of burns) { cats[b.category] += BigInt(b.amountRaw); n[b.category]++; if (b.usd != null) usd[b.category] += b.usd; }
  const ui = (v) => Number(v) / 10 ** decimals;
  return Object.fromEntries(Object.keys(cats).map((k) => [k, { count: n[k], amount: ui(cats[k]), usd: usd[k] }]));
}

async function load() {
  for (const f of [DB, SEED]) {
    try {
      const j = JSON.parse(await readFile(f, 'utf8'));
      if (j.mint !== PAD_TOKEN.mint) continue;
      // Prices from an older pricing rule are dropped and looked up again.
      if (j.priceVersion !== PRICE_VERSION) { for (const b of j.burns) { delete b.usd; delete b.priceUsd; delete b.price; delete b.priceNote; } j.priceVersion = PRICE_VERSION; }
      // The flows index arrived after the first burn scan: walk the whole history once more.
      if (j.flowsVersion !== FLOWS_VERSION) { j.complete = false; j.oldest = null; j.rescan = true; j.scanned = 0; j.flowsVersion = FLOWS_VERSION; }
      try { const f = JSON.parse(await readFile(FLOWS_DB, 'utf8')); j.flows = f.version === FLOWS_VERSION && f.mint === j.mint ? f.flows : []; } catch { j.flows = []; }
      // Rules can improve after a scan; re-apply the ones that need only the stored fields.
      for (const b of j.burns) if (b.authority === BUYBACK_WALLET) b.category = 'buyback'; else if (PUMPSWAP_POOLS.has(b.authority)) b.category = 'graduation';
      return j;
    } catch {}
  }
  return { mint: PAD_TOKEN.mint, priceVersion: PRICE_VERSION, flowsVersion: FLOWS_VERSION, flows: [], cursor: null, oldest: null, complete: false, scanned: 0, burns: [], scannedAt: null };
}
async function save(state) {
  await mkdir(dirname(DB), { recursive: true });
  const { flows, ...rest } = state;
  const tmp = DB + '.tmp';
  await writeFile(tmp, JSON.stringify(rest));
  await rename(tmp, DB);
  await writeFile(FLOWS_DB + '.tmp', JSON.stringify({ mint: state.mint, version: FLOWS_VERSION, flows: flows || [] }));
  await rename(FLOWS_DB + '.tmp', FLOWS_DB);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function rpcCaller(rpcUrl) {
  return async function rpc(method, params) {
    for (let attempt = 0; ; attempt++) {
      await sleep(SPACING_MS);
      const r = await fetch(typeof rpcUrl === 'function' ? rpcUrl() : rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20000) }).catch((e) => ({ ok: false, status: 0, e }));
      if (r.ok) { const j = await r.json(); if (!j.error) return j.result; if (j.error.code !== 429 && j.error.code !== -32429) throw new Error(j.error.message); }
      if (attempt >= 6) throw new Error(`RPC ${method} failed after retries (${r.status || 'network'})`);
      await sleep(Math.min(30000, 500 * 2 ** attempt)); // 429 or network: back off and retry
    }
  };
}

/** Walk signatures newer than the cursor (and older than `oldest` until the first scan completes). */
async function scan(state, rpc, { log = () => {} } = {}) {
  const fetchRange = async (opts) => {
    const sigs = [];
    let before = opts.before;
    for (;;) {
      const page = await rpc('getSignaturesForAddress', [state.mint, { limit: 1000, before, until: opts.until, commitment: 'confirmed' }]);
      sigs.push(...page);
      if (page.length < 1000) break;
      before = page.at(-1).signature;
    }
    return sigs;
  };
  const handle = async (sigs) => {
    const known = new Set(state.burns.map((b) => b.signature));
    const seen = new Set((state.flows ||= []).map((f) => f[2]));
    let i = 0;
    for (const s of sigs) {
      i++;
      if (s.err || seen.has(s.signature) || (known.has(s.signature) && !state.rescan)) continue;
      const tx = await rpc('getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
      if (!known.has(s.signature)) state.burns.push(...burnsFromTx(tx, s.signature));
      const flow = flowsFromTx(tx, s.signature);
      if (flow) { state.flows.push(flow); seen.add(s.signature); }
      state.scanned++;
      if (i % 250 === 0) { log(`burns: ${i}/${sigs.length}`); await save(state); }
    }
  };
  // Newer than the last scan.
  if (state.cursor) {
    const fresh = await fetchRange({ until: state.cursor });
    if (fresh.length) { await handle(fresh); state.cursor = fresh[0].signature; }
  }
  // First scan, or a scan that was interrupted: from the oldest point reached back to launch.
  if (!state.complete) {
    const older = await fetchRange({ before: state.oldest || undefined });
    if (!state.cursor && older.length) state.cursor = older[0].signature;
    // Oldest last, so an interruption resumes from `oldest`.
    for (let k = 0; k < older.length; k += 250) {
      const chunk = older.slice(k, k + 250);
      await handle(chunk);
      state.oldest = chunk.at(-1).signature;
      await save(state);
    }
    state.complete = true;
    state.rescan = false;
  }
  state.burns.sort((a, b) => (b.slot || 0) - (a.slot || 0));
  state.scannedAt = new Date().toISOString();
}

/** Fill USD values once per burn from GeckoTerminal OHLCV (through the server's queued proxy). */
/** Pure: the candle whose 15-minute window contains `t`, else the nearest within an hour. */
export function pickCandle(list, t, width = 900) {
  const rows = (list || []).filter((c) => Array.isArray(c) && Number.isFinite(c[0]) && Number(c[4]) > 0);
  const inside = rows.find((c) => c[0] <= t && t < c[0] + width);
  if (inside) return inside;
  const near = rows.sort((a, b) => Math.abs(a[0] - t) - Math.abs(b[0] - t))[0];
  return near && Math.abs(near[0] - t) <= 3600 ? near : null;
}

async function price(state, gt) {
  // Many burns share a candle (29 graduation burns sit in two), so each window is fetched once.
  const windows = new Map();
  for (const b of state.burns) {
    if ((b.usd !== undefined && b.usd !== null) || b.priceNote === 'no candle near this time' || b.priceNote === NO_USABLE_PRICE || !b.time) continue;
    const [pool, , label] = pricePool(b.time);
    const t = Math.floor(Date.parse(b.time) / 1000);
    const key = pool + ':' + Math.floor(t / 900);
    try {
      if (!windows.has(key)) {
        const path = `pools/${pool}/ohlcv/minute?aggregate=15&before_timestamp=${t + 1800}&limit=4&currency=usd&token=${state.mint}`;
        let j;
        try { j = await gt(path); } catch (e) { if (!/429/.test(e.message)) throw e; await sleep(30_000); j = await gt(path); }
        windows.set(key, j?.data?.attributes?.ohlcv_list || []); // rows: [time, open, high, low, close, volume]
      }
      const c = pickCandle(windows.get(key), t);
      if (!c) { b.usd = null; b.priceNote = 'no candle near this time'; continue; }
      // A PumpSwap pool can carry negative virtual quote reserves; never store a zero,
      // negative or non-finite close as a price.
      const close = candleClose(c);
      if (close === null) { b.usd = null; b.priceNote = NO_USABLE_PRICE; continue; }
      b.priceUsd = close;
      b.usd = (Number(b.amountRaw) / 1e6) * b.priceUsd;
      b.price = { source: 'GeckoTerminal OHLCV', pool, label, candle: new Date(c[0] * 1000).toISOString(), interval: '15m close' };
      delete b.priceNote;
    } catch (e) { b.priceNote = 'price lookup failed: ' + e.message; } // retried on the next run
  }
}

let state = null;
let running = null;
let lastError = null;

/** Runs one scan + pricing pass; single-flight. */
export function refresh({ rpcUrl, gt, log } = {}) {
  if (running) return running;
  running = (async () => {
    state ||= await load();
    try { await scan(state, rpcCaller(rpcUrl), { log }); if (gt) await price(state, gt); lastError = null; }
    catch (e) { lastError = e.message; }
    await save(state).catch(() => {});
  })().finally(() => { running = null; });
  return running;
}

/** The API answer: whatever is cached now, and a background refresh when stale. */
export async function burnHistory({ rpcUrl, gt }) {
  state ||= await load();
  const stale = !state.scannedAt || Date.now() - Date.parse(state.scannedAt) > SCAN_EVERY;
  if (stale) refresh({ rpcUrl, gt }).catch(() => {});
  return {
    mint: state.mint, scannedAt: state.scannedAt, complete: state.complete, scanning: !!running,
    transactionsScanned: state.scanned, error: lastError, buybackWallet: BUYBACK_WALLET,
    graduationBurnExpected: PAD_TOKEN.graduationBurn, totals: summarise(state.burns),
    burns: state.burns.map(({ signature, time, amountRaw, authority, category, usd, priceUsd, price: p, priceNote }) => ({ signature, time, amount: Number(amountRaw) / 1e6, authority, category, usd: usd ?? null, priceUsd: priceUsd ?? null, price: p || null, priceNote: priceNote || null })),
  };
}

/** For the points board: every owner balance change on the pad token, oldest first. */
export async function holderFlows({ rpcUrl, gt } = {}) {
  state ||= await load();
  const stale = !state.scannedAt || Date.now() - Date.parse(state.scannedAt) > SCAN_EVERY;
  if (stale && rpcUrl) refresh({ rpcUrl, gt }).catch(() => {});
  return { mint: state.mint, complete: state.complete && !state.rescan, scannedAt: state.scannedAt, flows: [...(state.flows || [])].sort((a, b) => a[0] - b[0]) };
}
