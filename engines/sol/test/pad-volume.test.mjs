import test from 'node:test';
import assert from 'node:assert/strict';
import { sumCandles, sum24h, padVolume, padVolumeSettled } from '../server/pad-volume.mjs';

test('sumCandles adds the volume column and finds the first day, skipping bad rows', () => {
  const s = sumCandles([[200, 1, 1, 1, 1, 10.5], [100, 1, 1, 1, 1, 4], [300, 1, 1, 1, 1, 'x'], null, [400, 1, 1, 1, 1, -3]]);
  assert.equal(s.usd, 14.5);
  assert.equal(s.first, 100);
  assert.deepEqual(sumCandles([]), { usd: 0, first: null });
});

test('sum24h totals volume and trades across pools', () => {
  const d = sum24h([
    { attributes: { volume_usd: { h24: '100.5' }, transactions: { h24: { buys: 3, sells: 2 } } } },
    { attributes: { volume_usd: { h24: null }, transactions: {} } },
    { volume_usd: { h24: 9.5 }, transactions: { h24: { buys: 1, sells: 0 } } },
  ]);
  assert.deepEqual(d, { usd: 110, trades: 6, buys: 4, sells: 2 });
});

test('padVolume answers at once, then reports every coin and pool after the background read', async () => {
  const calls = [];
  const gt = async (path) => {
    calls.push(path);
    if (path === 'tokens/PAD/pools') return { data: [{ attributes: { address: 'P1', volume_usd: { h24: '50' }, transactions: { h24: { buys: 2, sells: 1 } } } }] };
    if (path === 'tokens/C1/pools') return { data: [{ attributes: { address: 'P2', volume_usd: { h24: '5' }, transactions: { h24: { buys: 1, sells: 0 } } } }] };
    if (path.startsWith('pools/P1/ohlcv')) return { data: { attributes: { ohlcv_list: [[1_791_000_000, 0, 0, 0, 0, 1000], [1_791_086_400, 0, 0, 0, 0, 500]] } } };
    if (path.startsWith('pools/P2/ohlcv')) throw new Error('GeckoTerminal returned 429');
    throw new Error('unexpected ' + path);
  };
  const first = padVolume({ gt, mints: ['PAD', 'C1'], retryMs: 0 });
  assert.equal(first.padVolumePending, true, 'never blocks the stats endpoint');
  assert.equal(first.padVolumeAllTime, null);
  await padVolumeSettled();
  const v = padVolume({ gt, mints: ['PAD', 'C1'] });
  assert.equal(v.padVolumeAllTime.usd, 1500);
  assert.equal(v.padVolumeAllTime.poolsRead, 1);
  assert.equal(v.padVolumeAllTime.poolsSeen, 2);
  assert.equal(v.padVolumeAllTime.partial, true, 'a failed pool read marks the total partial');
  assert.equal(v.padVolumeAllTime.since, new Date(1_791_000_000_000).toISOString());
  assert.deepEqual(v.padVolume24h.usd, 55);
  assert.equal(v.padVolume24h.trades, 4);
  assert.match(v.padVolumeAllTime.source, /GeckoTerminal/);
  assert.equal(v.padVolumeErrors.length, 1);
});
