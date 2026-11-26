/* Upstream data for the public API: HTTP JSON, a small TTL cache, and decoders
 * for the on-chain accounts we read. Nothing here invents a number: a value we
 * could not read is null, never a default.
 *
 * Account layouts, verified against mainnet on 2026-10 with pump-sdk-v4's
 * decodeBondingCurve on the $MONEROCHAN curve (166 bytes):
 *   pump BondingCurve: disc 8 | virtualTokenReserves u64 @8 | virtualQuoteReserves @16
 *     | realTokenReserves @24 | realQuoteReserves @32 | tokenTotalSupply @40
 *     | complete bool @48 | creator 32 @49 | isMayhemMode @81 | isCashbackCoin @82
 *     | quoteMint 32 @83 (absent on legacy SOL curves) | ...
 *   mcp-vault CoinRecord (72 bytes, programs/mcp-vault/src/lib.rs):
 *     mint 32 @0 | payee 32 @32 | payeeKind u8 @64 | bump u8 @65
 *   SPL token account: mint 32 @0 | owner 32 @32 | amount u64 @64 */
import { PublicKey } from '@solana/web3.js';
import { ApiError } from './errors.mjs';
import { curveFeeBuckets } from '../../shared/curve-fees.js';

export const DEX_LIST_URL = (quoteMint) => `https://api.dexscreener.com/latest/dex/tokens/${quoteMint}`;
export const DEX_TOKEN_URL = (mint) => `https://api.dexscreener.com/tokens/v1/solana/${mint}`;
export const JUPITER_QUOTE_URL = 'https://api.jup.ag/swap/v1/quote';

/** pump Global initialRealTokenReserves, read on chain 2026-10-08 (see js/curve.js). */
export const INITIAL_REAL_TOKENS = 793_100_000_000_000n;

/** GET JSON with a timeout. Upstream failures become `upstream` errors naming only the host. */
export async function fetchJson(url, { headers = {}, timeoutMs = 12000, fetchImpl = fetch } = {}) {
  const host = new URL(url).host;
  let res;
  try {
    res = await fetchImpl(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new ApiError('upstream', `${host} did not answer in time.`);
  }
  if (!res.ok) throw new ApiError('upstream', `${host} answered ${res.status}.`);
  try { return await res.json(); } catch { throw new ApiError('upstream', `${host} sent a response that is not JSON.`); }
}

/**
 * TTL cache with in-flight de-duplication. On an upstream error it serves the last
 * good value for up to staleFactor x ttl, flagged stale, then gives up.
 */
export function createCache({ now = () => Date.now(), maxEntries = 500, staleFactor = 5 } = {}) {
  const store = new Map();
  return async function cached(key, ttlMs, fn) {
    const t = now();
    const hit = store.get(key);
    if (hit?.value !== undefined && t - hit.at < ttlMs) return { value: hit.value, at: hit.at, stale: false };
    if (hit?.pending) return hit.pending;
    const pending = (async () => {
      try {
        const value = await fn();
        store.set(key, { value, at: now() });
        if (store.size > maxEntries) store.delete(store.keys().next().value);
        return { value, at: now(), stale: false };
      } catch (e) {
        if (hit?.value !== undefined && t - hit.at < ttlMs * staleFactor) {
          store.set(key, { value: hit.value, at: hit.at });
          return { value: hit.value, at: hit.at, stale: true };
        }
        if (hit?.value !== undefined) store.set(key, { value: hit.value, at: hit.at }); else store.delete(key);
        throw e;
      }
    })();
    store.set(key, { ...hit, pending });
    return pending;
  };
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

/** DexScreener pair -> market fields. USD values are display floats from DexScreener. */
export function marketOf(p) {
  const created = num(p.pairCreatedAt);
  return {
    pair: p.pairAddress,
    venue: p.dexId,
    quoteMint: p.quoteToken?.address ?? null,
    quoteSymbol: p.quoteToken?.symbol ?? null,
    priceUsd: num(p.priceUsd),
    marketCapUsd: num(p.marketCap) ?? num(p.fdv),
    liquidityUsd: num(p.liquidity?.usd),
    volume24hUsd: num(p.volume?.h24),
    priceChange24hPct: num(p.priceChange?.h24),
    txns24h: p.txns?.h24 ? (Number(p.txns.h24.buys) || 0) + (Number(p.txns.h24.sells) || 0) : null,
    createdAt: created ? new Date(created).toISOString() : null,
    url: p.pairAddress ? `https://dexscreener.com/solana/${p.pairAddress}` : null,
  };
}

/** Highest-liquidity pair per base mint. */
export function bestPairs(pairs) {
  const byMint = new Map();
  for (const p of pairs) {
    const mint = p.baseToken?.address;
    if (!mint) continue;
    const prev = byMint.get(mint);
    if (!prev || (num(p.liquidity?.usd) ?? 0) > (num(prev.liquidity?.usd) ?? 0)) byMint.set(mint, p);
  }
  return byMint;
}

/** Decode a pump bonding curve. Returns null if the account is not one. */
export function decodeCurve(info, pumpProgramId) {
  if (!info || !info.owner || info.owner.toBase58() !== pumpProgramId) return null;
  const d = Buffer.from(info.data);
  if (d.length < 81) return null;
  const u = (o) => d.readBigUInt64LE(o);
  return {
    virtualTokenReserves: u(8),
    virtualQuoteReserves: u(16),
    realTokenReserves: u(24),
    realQuoteReserves: u(32),
    tokenTotalSupply: u(40),
    complete: d[48] === 1,
    creator: new PublicKey(d.subarray(49, 81)).toBase58(),
    quoteMint: d.length >= 115 ? new PublicKey(d.subarray(83, 115)).toBase58() : null,
    // Creator fees v3 trades left on the curve until a sweep (u64 @125; 0 on older curves).
    unsweptCreatorFee: curveFeeBuckets(d).creatorFee,
  };
}

/** 0..1, four decimals. 1 once complete. */
export function curveProgress(curve) {
  if (curve.complete) return 1;
  const sold = INITIAL_REAL_TOKENS - curve.realTokenReserves;
  const p = Number((sold * 10000n) / INITIAL_REAL_TOKENS) / 10000;
  return Math.max(0, Math.min(1, p));
}

export const PAYEE_KIND_NAMES = ['wallet', 'holders', 'moneroFund'];

/** Decode an mcp-vault coin record. Returns null unless it is the record for `mint`. */
export function decodeCoinRecord(info, vaultProgramId, mint) {
  if (!info || !info.owner || info.owner.toBase58() !== vaultProgramId) return null;
  const d = Buffer.from(info.data);
  if (d.length < 72) return null;
  if (new PublicKey(d.subarray(0, 32)).toBase58() !== mint) return null;
  return { payee: new PublicKey(d.subarray(32, 64)).toBase58(), payeeKind: PAYEE_KIND_NAMES[d[64]] ?? 'unknown' };
}

/** Amount held by an SPL token account, or null if missing / not a token account. */
export function tokenAmount(info, tokenProgramId) {
  if (!info || !info.owner || info.owner.toBase58() !== tokenProgramId) return null;
  const d = Buffer.from(info.data);
  if (d.length < 72) return null;
  return d.readBigUInt64LE(64);
}

/** A display decimal ("12.345") to base units. Truncates extra digits. null if not a plain decimal. */
export function uiToBase(value, decimals) {
  const s = String(value ?? '');
  if (!/^\d{1,30}(\.\d{1,40})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  return (BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0')).toString();
}
