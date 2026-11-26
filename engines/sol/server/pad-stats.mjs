/* $MONEROCHAN live stats for the site and the Telegram bot: one endpoint,
 * /api/pad/stats, cached 30 s, so the spotlight, /token, /burn, the daily post
 * and graduation alerts all read the same numbers.
 *
 *   curve     pump.fun bonding-curve account, read on chain (progress, complete)
 *   burned    tokenTotalSupply from the curve account minus the mint's live supply.
 *             Every burn (pad buyback + burn, pulls) lowers the mint supply, so
 *             this counts all of them and needs no event indexer.
 *   volume    GeckoTerminal token pools (DexScreener undercounts the pump.fun
 *             curve: 291 vs 538 trades measured 2026-10-10)
 *   price/mc  DexScreener pump.fun pair (GeckoTerminal misprices wXMR pairs)
 *
 * A failed source leaves its fields null with a reason; nothing is guessed. */
import { PublicKey } from '@solana/web3.js';
import { PAD_TOKEN } from '../shared/fees.js';

const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const INITIAL_REAL_TOKENS = 793_100_000_000_000n;
const u64 = (b, at) => { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[at + i]); return v; };

export function curvePda(mint) {
  return PublicKey.findProgramAddressSync([Buffer.from('bonding-curve'), new PublicKey(mint).toBuffer()], PUMP)[0];
}

/** Pure decode of a pump.fun bonding-curve account. */
export function decodeCurve(data) {
  const b = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (b.length < 49) throw new Error('curve account too short');
  const realTokens = u64(b, 24);
  const totalSupply = u64(b, 40);
  const complete = b[48] === 1;
  const sold = INITIAL_REAL_TOKENS - realTokens;
  const progress = complete ? 1 : Math.max(0, Math.min(1, Number((sold * 10000n) / INITIAL_REAL_TOKENS) / 10000));
  return { progress, complete, totalSupply };
}

/** Pure: burned = initial total supply - live supply, as a decimal token amount. */
export function burnedFrom(totalSupply, liveSupply, decimals) {
  const burned = BigInt(totalSupply) - BigInt(liveSupply);
  return Number(burned > 0n ? burned : 0n) / 10 ** decimals;
}

let cache = null;
let lastVolume = null;
/** `gt(path)` reads GeckoTerminal through the server's queued, cached proxy so this
 *  endpoint shares the 30 req/min budget instead of fighting it (429s measured on
 *  Railway when it fetched directly). */
export async function padStats(conn, { gt } = {}) {
  if (cache && Date.now() - cache.at < 30_000) return cache.value;
  const mint = PAD_TOKEN.mint;
  const out = { mint, symbol: PAD_TOKEN.symbol, at: new Date().toISOString(), errors: {} };

  const curveAddr = curvePda(mint);
  out.curveAddress = curveAddr.toBase58();
  const [curveRes, supplyRes, gtRes, dsRes] = await Promise.allSettled([
    conn.getAccountInfo(curveAddr),
    conn.getTokenSupply(new PublicKey(mint)),
    gt ? gt(`tokens/${mint}/pools`) : fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}/pools`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error('GeckoTerminal ' + r.status)))),
    fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error('DexScreener ' + r.status)))),
  ]);

  let curve = null;
  if (curveRes.status === 'fulfilled' && curveRes.value && curveRes.value.owner.equals(PUMP)) {
    curve = decodeCurve(curveRes.value.data);
    out.curve = { progress: curve.progress, complete: curve.complete };
  } else out.errors.curve = curveRes.reason?.message || 'curve account not found';

  if (supplyRes.status === 'fulfilled') {
    const v = supplyRes.value.value;
    out.supply = Number(v.uiAmountString);
    out.decimals = v.decimals;
    out.burned = curve ? burnedFrom(curve.totalSupply, v.amount, v.decimals) : null;
    out.initialSupply = curve ? Number(curve.totalSupply) / 10 ** v.decimals : null;
    // Split the graduation burn (pump.fun, one-off) from every other burn.
    if (out.burned != null && PAD_TOKEN.graduationBurn && curve?.complete) {
      out.graduationBurn = PAD_TOKEN.graduationBurn;
      out.otherBurned = Math.max(0, out.burned - PAD_TOKEN.graduationBurn);
    }
  } else out.errors.supply = supplyRes.reason?.message;

  if (gtRes.status === 'fulfilled') {
    const pools = (gtRes.value.data || []).map((d) => d.attributes || {});
    const sum = (f) => pools.reduce((n, a) => n + (Number(f(a)) || 0), 0);
    out.volume = { h24: sum((a) => a.volume_usd?.h24), h6: sum((a) => a.volume_usd?.h6), h1: sum((a) => a.volume_usd?.h1) };
    out.trades24 = { buys: sum((a) => a.transactions?.h24?.buys), sells: sum((a) => a.transactions?.h24?.sells) };
    out.pools = (gtRes.value.data || []).map((d) => ({ address: d.attributes?.address, name: d.attributes?.name, dex: d.relationships?.dex?.data?.id }));
    lastVolume = structuredClone({ volume: out.volume, trades24: out.trades24, pools: out.pools, at: out.at });
  } else {
    out.errors.volume = gtRes.reason?.message;
    // Keep the last good read (marked stale) rather than showing no volume.
    if (lastVolume) Object.assign(out, structuredClone({ volume: lastVolume.volume, trades24: lastVolume.trades24, pools: lastVolume.pools }), { volumeAt: lastVolume.at, volumeStale: true });
  }

  if (dsRes.status === 'fulfilled') {
    const pairs = (dsRes.value.pairs || []).filter((p) => p.baseToken?.address === mint);
    // After graduation the PumpSwap pool is the token's home market; before, the curve.
    const main = pairs.find((p) => p.dexId === 'pumpswap') || pairs.find((p) => p.dexId === 'pumpfun') || pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
    // Pools GeckoTerminal has not indexed yet (a fresh PumpSwap pool): add them to the
    // pool list (so buy alerts watch them) and their DexScreener volume to the totals.
    const known = new Set((out.pools || []).map((x) => x.address));
    for (const p of pairs) {
      if (known.has(p.pairAddress) || !(Number(p.volume?.h24) > 0 || Number(p.liquidity?.usd) > 0)) continue;
      (out.pools ||= []).push({ address: p.pairAddress, name: `MONEROCHAN / ${p.quoteToken?.symbol || '?'}`, dex: p.dexId, source: 'DexScreener' });
      if (out.volume) { out.volume.h24 += Number(p.volume?.h24) || 0; out.volume.h6 += Number(p.volume?.h6) || 0; out.volume.h1 += Number(p.volume?.h1) || 0; }
      if (out.trades24) { out.trades24.buys += Number(p.txns?.h24?.buys) || 0; out.trades24.sells += Number(p.txns?.h24?.sells) || 0; }
    }
    if (main) {
      out.price = Number(main.priceUsd) || null;
      out.mc = Number(main.marketCap) || Number(main.fdv) || null;
      out.chg24 = Number(main.priceChange?.h24) || 0;
      out.chartUrl = `https://dexscreener.com/solana/${mint}`;
    }
  } else out.errors.price = dsRes.reason?.message;

  cache = { at: Date.now(), value: out };
  return out;
}
