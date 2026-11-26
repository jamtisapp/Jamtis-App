/* Total trading volume through pad coins: every coin launched through the fee splitter
 * plus $MONEROCHAN itself, across every pool GeckoTerminal indexes for them.
 *
 *   all time  sum of GeckoTerminal daily OHLCV candle volumes (USD, valued at trade
 *             time by GeckoTerminal), every pool, since each pool was created
 *   24h       sum of the pools' 24h USD volume and trade counts (same source)
 *
 * Owner direction 2026-10-13: report volume, not price or market cap. The slow part
 * (one OHLCV read per pool through the shared 30/min GeckoTerminal queue) runs in the
 * background; /api/pad/stats returns the last finished read and never waits on it.
 * Pools GeckoTerminal does not index are not counted, and the answer says how many
 * pools were read, so a gap is visible rather than hidden. */

export const VOLUME_SOURCE = 'GeckoTerminal: daily OHLCV volume per pool (USD at trade time), plus each pool\'s 24h volume';
const REFRESH_MS = 15 * 60_000;

/** Pure: total volume of OHLCV rows [time, open, high, low, close, volume]. Bad rows count as 0. */
export function sumCandles(rows) {
  let usd = 0, first = null;
  for (const r of rows || []) {
    const v = Number(r?.[5]);
    if (!Number.isFinite(v) || v < 0) continue;
    usd += v;
    if (Number.isFinite(r[0]) && (first == null || r[0] < first)) first = r[0];
  }
  return { usd, first };
}

/** Pure: 24h totals from GeckoTerminal token-pool rows. */
export function sum24h(pools) {
  let usd = 0, buys = 0, sells = 0;
  for (const p of pools || []) {
    const a = p.attributes || p;
    usd += Number(a.volume_usd?.h24) || 0;
    buys += Number(a.transactions?.h24?.buys) || 0;
    sells += Number(a.transactions?.h24?.sells) || 0;
  }
  return { usd, trades: buys + sells, buys, sells };
}

let last = null;
let running = null;

async function read({ gt: raw, mints, retryMs = 20_000 }) {
  // The GeckoTerminal queue is shared with the rest of the site; on a 429, wait once and retry.
  const gt = async (path) => { try { return await raw(path); } catch (e) { if (!/429/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, retryMs)); return raw(path); } };
  const errors = [];
  let allUsd = 0, since = null, poolsRead = 0, poolsSeen = 0;
  const day = { usd: 0, trades: 0, buys: 0, sells: 0 };
  const perCoin = [];
  for (const mint of mints) {
    let pools = [];
    try { pools = (await gt(`tokens/${mint}/pools`))?.data || []; }
    catch (e) { errors.push(`${mint.slice(0, 4)}… pools: ${e.message}`); continue; }
    const d = sum24h(pools);
    day.usd += d.usd; day.trades += d.trades; day.buys += d.buys; day.sells += d.sells;
    let coinUsd = 0;
    for (const p of pools) {
      const addr = p.attributes?.address;
      if (!addr) continue;
      poolsSeen++;
      try {
        const j = await gt(`pools/${addr}/ohlcv/day?aggregate=1&limit=1000&currency=usd`);
        const s = sumCandles(j?.data?.attributes?.ohlcv_list);
        coinUsd += s.usd;
        if (s.first != null && (since == null || s.first < since)) since = s.first;
        poolsRead++;
      } catch (e) { errors.push(`${addr.slice(0, 4)}… candles: ${e.message}`); }
    }
    allUsd += coinUsd;
    perCoin.push({ mint, pools: pools.length, allTimeUsd: coinUsd, h24Usd: d.usd });
  }
  return {
    padVolumeAllTime: { usd: allUsd, since: since ? new Date(since * 1000).toISOString() : null, coins: mints.length, poolsRead, poolsSeen, partial: poolsRead < poolsSeen || errors.length > 0, source: VOLUME_SOURCE },
    padVolume24h: { usd: day.usd, trades: day.trades, buys: day.buys, sells: day.sells, source: 'GeckoTerminal pool 24h volume and trade counts' },
    padVolumeCoins: perCoin,
    padVolumeAt: new Date().toISOString(),
    padVolumeErrors: errors,
  };
}

/** Last finished read (or null while the first one runs); starts a refresh when stale. */
export function padVolume({ gt, mints, retryMs }) {
  const stale = !last || Date.now() - last.at > REFRESH_MS;
  if (stale && !running && mints?.length) {
    running = read({ gt, mints, retryMs })
      .then((value) => { last = { at: Date.now(), value }; })
      .catch(() => {})
      .finally(() => { running = null; });
  }
  return last ? { ...last.value, padVolumePending: false } : { padVolumeAllTime: null, padVolume24h: null, padVolumePending: true };
}

/** For tests and the first-boot wait in tools: resolves when the current read finishes. */
export const padVolumeSettled = () => running || Promise.resolve();
