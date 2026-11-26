/* Real trade tape.
 *
 * GeckoTerminal's public endpoint gives the last 300 trades on a pool: side,
 * size in USD, timestamp, tx hash. No key, no invented data. We pull the top
 * pools by volume and merge them into one tape.
 *
 * The intraday chart on a coin page is drawn from these same trades, so the
 * chart and the tape can never disagree with each other.
 */

// Same-origin proxy (server/api.mjs): one shared queue + 45 s cache, no CORS failures on 429.
const GT = "/api/gt/pools";
const MAX_POOLS = 6;   // free tier allows 30 calls/min; stay well under it

export async function trades(pools, { limit = 60 } = {}) {
  const targets = pools.slice(0, MAX_POOLS);
  if (!targets.length) return { trades: [], fetchedAt: new Date(), error: null };

  const out = [];
  let error = null;

  const results = await Promise.allSettled(
    targets.map((p) =>
      fetch(`${GT}/${p.pair}/trades`, { signal: AbortSignal.timeout(12000) })
        .then((r) => {
          if (!r.ok) throw new Error("trades " + r.status);
          return r.json();
        })
        .then((j) => ({ pool: p, rows: j.data || [] }))
    )
  );

  for (const r of results) {
    if (r.status === "rejected") { error ??= String(r.reason?.message || r.reason); continue; }
    for (const row of r.value.rows) {
      const a = row.attributes;
      const usd = Number(a.volume_in_usd);
      const price = priceForMint(a, r.value.pool.mint);
      if (!Number.isFinite(usd) || usd <= 0) continue;
      out.push({
        side: a.kind === "buy" ? "buy" : "sell",
        usd,
        price: Number.isFinite(price) && price > 0 ? price : null,
        at: new Date(a.block_timestamp),
        tx: a.tx_hash,
        wallet: a.tx_from_address,
        symbol: r.value.pool.symbol,
        mint: r.value.pool.mint,
        pair: r.value.pool.pair,
      });
    }
  }

  out.sort((a, b) => b.at - a.at);
  return { trades: out.slice(0, limit), fetchedAt: new Date(), error: error && out.length === 0 ? error : null };
}

/** One pool, for the chart on a coin page. */
function priceForMint(trade, mint) {
  if (trade.to_token_address === mint) return Number(trade.price_to_in_usd);
  if (trade.from_token_address === mint) return Number(trade.price_from_in_usd);
  return NaN;
}

export async function poolTrades(pair, { limit = 300, mint } = {}) {
  try {
    const res = await fetch(`${GT}/${pair}/trades`, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) throw new Error("trades " + res.status);
    const json = await res.json();
    const rows = (json.data || [])
      .map((row) => {
        const a = row.attributes;
        const price = priceForMint(a, mint);
        return { side: a.kind === "buy" ? "buy" : "sell", usd: Number(a.volume_in_usd), price, at: new Date(a.block_timestamp) };
      })
      .filter((t) => Number.isFinite(t.price) && t.price > 0 && Number.isFinite(t.usd) && t.usd > 0);
    rows.sort((a, b) => a.at - b.at);
    return { trades: rows.slice(-limit), error: null };
  } catch (err) {
    return { trades: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export function agoShort(at) {
  const s = Math.max(0, Math.floor((Date.now() - at.getTime()) / 1000));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m";
  return Math.floor(s / 3600) + "h";
}
