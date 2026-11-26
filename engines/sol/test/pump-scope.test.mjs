import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPads, fetchCensus, MARKETS } from '../../../web/js/data.js';
import { fetchPair } from '../../../web/js/term-data.js';

test('market and terminal requests stay pump-only despite stale all-pad preferences and caller filters', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(new URL(url, 'https://jamtis.example'));
    return new Response(JSON.stringify({ coins: [], pads: [], total: 0 }), { headers: { 'content-type': 'application/json' } });
  });
  assert.deepEqual(loadPads(), ['pump']);
  const preference = loadPads(); preference.length = 0;
  assert.deepEqual(loadPads(), ['pump'], 'returned preferences cannot mutate the release scope');
  for (const [market, { quote }] of Object.entries(MARKETS)) {
    await fetchCensus(market, { pads: [], list: 'new' });
    await fetchCensus(market, { pads: ['launchlab:bonk'], list: 'watch', mints: ['11111111111111111111111111111111'] });
    await fetchPair(quote, 'dbc:bags');
  }
  assert.equal(requests.length, 15);
  assert.ok(requests.every(url => url.pathname === '/api/census' && url.searchParams.get('pads') === 'pump'));
  assert.deepEqual([...new Set(requests.map(url => url.searchParams.get('quote')))].sort(), ['wnear', 'wxmr', 'zec']);
});

test('terminal fallback excludes other origins and does not treat arbitrary PumpSwap pools as pump.fun launches', async t => {
  const { fetchPair: fallback } = await import('../../../web/js/term-data.js?pump-fallback');
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.startsWith('/api/census')) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({ coins: [
      { mint: '11111111111111111111111111111111', symbol: 'CURVE', dexId: 'pumpfun', stage: 'curve' },
      { mint: '22222222222222222222222222222222', symbol: 'MIGRATED', dexId: 'raydium', launchpad: { key: 'pump' }, stage: 'pool' },
      { mint: '33333333333333333333333333333333', symbol: 'OTHER', dexId: 'pumpswap', stage: 'pool' },
      { mint: '4444444444444444444444444444pump', symbol: 'DBC', dexId: 'meteora-dbc', launchpad: { key: 'dbc:bags' }, stage: 'curve' },
    ] }), { headers: { 'content-type': 'application/json' } });
  });
  const result = await fallback('wxmr');
  assert.deepEqual(result.cards.map(c => c.symbol), ['CURVE', 'MIGRATED']);
});
