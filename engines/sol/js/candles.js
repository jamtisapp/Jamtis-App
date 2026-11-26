/* Candles from real trades.
 *
 * GeckoTerminal gives trades, not candles, and a candle chart needs OHLC. We
 * bucket the trade tape into fixed windows and compute open/high/low/close and
 * summed volume from the trades that actually landed inside each window.
 *
 * Two consequences worth stating rather than hiding:
 *   - A window with no trade has no candle. We do not fill gaps.
 *   - The most recent window is still open, so its close is the last trade we
 *     have seen and its high/low are partial. The widget live-updates it.
 */

const SEC = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 };

export function candlesFromTrades(trades, resolution = "5m") {
  const size = SEC[resolution];
  if (!size || !trades?.length) return [];

  const buckets = new Map();
  for (const t of [...trades].sort((a, b) => a.at - b.at)) {
    const sec = Math.floor(t.at.getTime() / 1000);
    const open = Math.floor(sec / size) * size;
    let b = buckets.get(open);
    if (!b) buckets.set(open, (b = { time: open * 1000, open: t.price, high: t.price, low: t.price, close: t.price, volume: 0, trades: 0 }));
    if (t.price > b.high) b.high = t.price;
    if (t.price < b.low) b.low = t.price;
    b.close = t.price;
    b.volume += t.usd;
    b.trades++;
  }

  const rows = [...buckets.values()].sort((a, b) => a.time - b.time);
  // Each candle opens where the previous one closed, like any exchange chart.
  // Without this, a window with one trade is a flat dash and the chart reads as noise.
  for (let i = 1; i < rows.length; i++) {
    const b = rows[i];
    b.open = rows[i - 1].close;
    if (b.open > b.high) b.high = b.open;
    if (b.open < b.low) b.low = b.open;
  }
  return rows;
}

/** Pick the shortest interval that still gives readable candles (at most `max`). */
export function pickResolution(trades, options = ["1m", "5m", "15m", "1h", "4h"], max = 70) {
  for (const r of options) if (candlesFromTrades(trades, r).length <= max) return r;
  return options[options.length - 1];
}

/** The source object createVoxelChart expects: resolve, history, stream.
 *  Everything is served from trades already fetched, so the chart adds no
 *  network calls of its own and cannot be rate-limited. */
export function candleSource(getTrades, { resolution = "5m" } = {}) {
  return {
    defaultSymbol: async () => "wXMR",
    async resolve() {
      return { name: "wXMR", source: "trades", note: "OHLC built from the last trades on this pool" };
    },
    async history({ countBack = 200, from = -Infinity, to = Infinity, resolution: asked } = {}) {
      const all = await getTrades();
      // The voxel widget asks in minutes ("1", "5", "60"); keep our own keys too.
      const key = WIDGET_RES[asked] || (SEC[asked] ? asked : resolution);
      const rows = candlesFromTrades(all, key);
      // Strict upper bound: an "older bars" request must not return the oldest bar again.
      return rows.filter((bar) => bar.time / 1000 >= from && bar.time / 1000 < to).slice(-(countBack || rows.length));
    },
    stream() {
      // The page owns the refresh loop; the widget just gets told about new bars.
      return () => {};
    },
  };
}

export const RESOLUTIONS = Object.keys(SEC);
const WIDGET_RES = { "1": "1m", "5": "5m", "15": "15m", "60": "1h", "240": "4h", "1D": "1d", "D": "1d" };
