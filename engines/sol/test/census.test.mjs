// GET /api/census: launchpad attribution, the census index, pad filters and paging. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey } from '@solana/web3.js';
import { padOf, slug } from '../../../indexer/pad-rules.mjs';
import { buildIndex, pageIndex, padCounts, padMatch } from '../../../indexer/query.mjs';
import { decodeLaunchlabPool, decodePlatform } from '../../../indexer/pads.mjs';
import { BLANK_GIF, censusMarket, censusParams, iconProxy, iconSource, iconSrc, trenchPad } from '../server/census.mjs';
import { WXMR_MINT } from '../shared/chain.js';

const Q = { id: 'wxmr', mint: WXMR_MINT };
const key = (n) => new PublicKey(Buffer.alloc(32, n)).toBase58();
const A = key(1), B = key(2), C = key(3), D = key(4), E = key(5);
const NOW = '2026-11-08T12:00:00.000Z';
const row = (o) => ({ quote: 'wxmr', counter_is_major: 0, symbol: null, name: null, dex_id: null, complete: null, creator: null, liquidity_usd: null, mcap_usd: null, volume_24h_usd: null, price_usd: null, created_at: null, first_seen: NOW, ...o });

test('padOf: chain beats Jupiter beats dex ids beats the mint suffix', () => {
  assert.equal(padOf({ mint: A, hasCurve: true, jupLaunchpad: 'met-dbc' }).key, 'pump');
  assert.deepEqual(padOf({ mint: A, launchlabPool: true, launchlabPlatform: 'Grainpad' }), { key: 'launchlab:grainpad', label: 'Grainpad', source: 'chain:launchlab-platform', confidence: 'high' });
  assert.equal(padOf({ mint: A, launchlabPool: true, launchlabPlatform: 'Bonk.fun main' }).key, 'launchlab:bonk');
  assert.equal(padOf({ mint: A, launchlabPool: true }).label, 'LaunchLab (other)');
  assert.equal(padOf({ mint: A, jupLaunchpad: 'met-dbc' }).label, 'Meteora DBC (other)');
  assert.equal(padOf({ mint: A, jupLaunchpad: 'believe' }).label, 'Believe');
  assert.equal(padOf({ mint: A, jupLaunchpad: 'stonkfun' }).key, 'launchlab:stonkfun');
  assert.equal(padOf({ mint: A, jupLaunchpad: 'raydium-launchlab', jupPlatformName: 'Float' }).key, 'launchlab:float');
  assert.equal(padOf({ mint: A, dexIds: ['pump-fun'] }).key, 'pump');
  assert.equal(padOf({ mint: A, dexIds: ['meteora-dbc'] }).key, 'dbc:other');
  assert.deepEqual(padOf({ mint: 'Fake1111pump', dexIds: ['raydium'] }), { key: 'pump', label: 'pump.fun', source: 'suffix', confidence: 'low' });
  assert.deepEqual(padOf({ mint: A, dexIds: ['orca'] }), { key: 'other', label: 'Other DEX', source: 'none', confidence: 'low' });
  assert.equal(slug('XMR ROOTS'), 'xmr-roots');
});

test('LaunchLab PoolState and PlatformConfig decode at the raydium-sdk-V2 layout offsets', () => {
  const pool = Buffer.alloc(429);
  pool[9] = 2; Buffer.alloc(32, 7).copy(pool, 173); Buffer.alloc(32, 1).copy(pool, 205); new PublicKey(WXMR_MINT).toBuffer().copy(pool, 237); Buffer.alloc(32, 9).copy(pool, 333);
  const p = decodeLaunchlabPool(pool);
  assert.deepEqual([p.status, p.platform, p.mintA, p.mintB, p.creator], [2, key(7), A, WXMR_MINT, key(9)]);
  assert.equal(decodeLaunchlabPool(Buffer.alloc(100)), null);
  const plat = Buffer.alloc(900);
  plat.write('Grainpad', 112); plat.write('https://grainpad.example', 176);
  assert.deepEqual(decodePlatform(plat), { name: 'Grainpad', web: 'https://grainpad.example' });
});

const fixture = () => buildIndex({
  quote: 'wxmr', quoteMint: WXMR_MINT,
  coins: [
    row({ mint: A, pool: 'curveA', venue: 'pump-curve', dex_id: 'pump.fun', symbol: 'AAA', liquidity_usd: 900 }),
    row({ mint: B, pool: 'curveB', venue: 'pump-curve', dex_id: 'pump.fun', symbol: 'BBB', complete: 1 }),
    row({ mint: B, pool: 'poolB', venue: 'pumpswap', dex_id: 'pumpswap', liquidity_usd: 5000, volume_24h_usd: 70 }),
    row({ mint: C, pool: 'llC', venue: 'raydium', dex_id: 'raydium-launchlab', symbol: 'CCC', created_at: '2026-11-07T00:00:00Z' }),
    row({ mint: D, pool: 'orcaD', venue: 'orca', dex_id: 'orca', symbol: 'DDD', volume_24h_usd: 10 }),
    row({ mint: E, pool: 'x', venue: 'raydium', dex_id: 'raydium', symbol: 'USDC', counter_is_major: 1 }),
    row({ mint: A, pool: 'z', quote: 'zec', venue: 'pumpswap' }),
  ],
  curves: [{ curve: 'curveA', quote: 'wxmr', mint: A, complete: 0, creator: key(8) }, { curve: 'curveG', quote: 'wxmr', mint: key(6), complete: 0 }],
  pads: new Map([[A, { icon: 'https://x/a.png', mcap_usd: 4200, ch5: 3.5, created_at: '2026-11-08T10:00:00Z' }], [C, { jup_launchpad: 'raydium-launchlab', partner_config: 'P1' }]]),
  ll: new Map([[C, 'P1']]), plat: new Map([['P1', 'Grainpad']]),
  curve: new Map([['curveA', { progress_bps: 6200, complete: 0 }], ['curveG', { progress_bps: 100, complete: 0 }]]),
});

test('buildIndex: one row per coin on the quote, majors dropped, stage/progress/launchpad set', () => {
  const all = fixture();
  assert.deepEqual(all.map((c) => c.mint).sort(), [A, B, C, D, key(6)].sort());
  const a = all.find((c) => c.mint === A);
  assert.equal(a.stage, 'curve'); assert.equal(a.progressBps, 6200); assert.equal(a.mcUsd, 4200); assert.equal(a.change5mPct, 3.5);
  assert.equal(a.icon, 'https://x/a.png'); assert.equal(a.dev, key(8)); assert.equal(a.launchpad.key, 'pump'); assert.equal(a.pair, 'curveA');
  const b = all.find((c) => c.mint === B);
  assert.equal(b.stage, 'pool'); assert.equal(b.pair, 'poolB'); assert.equal(b.liqUsd, 5000); assert.equal(b.launchpad.label, 'pump.fun');
  assert.equal(all.find((c) => c.mint === C).launchpad.label, 'Grainpad');
  assert.equal(all.find((c) => c.mint === C).stage, 'curve');
  assert.equal(all.find((c) => c.mint === D).launchpad.key, 'other');
  assert.equal(all.find((c) => c.mint === key(6)).symbol, '?');
});

test('pageIndex: pad filter, list split, counts, cursor paging, watchlist mints', () => {
  const all = fixture();
  all.find((c) => c.mint === key(6)).ours = true;
  const pump = pageIndex(all, { pads: ['pump'], list: 'new' });
  assert.deepEqual(pump.listCounts, { new: 1, grad: 1, live: 1 });
  assert.deepEqual(pump.coins.map((c) => c.mint), [key(6)]);
  assert.deepEqual(pageIndex(all, { pads: ['pump'], list: 'grad' }).coins.map((c) => c.mint), [A]);
  assert.equal(pageIndex(all, { pads: ['jamtis'], list: 'new' }).total, 1);
  assert.equal(padMatch(all.find((c) => c.mint === key(6)), ['jamtis']), true);
  const any = pageIndex(all, { list: 'all', limit: 2 });
  assert.equal(any.total, 5); assert.equal(any.coins.length, 2); assert.equal(any.nextCursor, '2');
  const next = pageIndex(all, { list: 'all', limit: 2, cursor: any.nextCursor });
  assert.equal(next.coins.length, 2); assert.equal(next.nextCursor, '4');
  assert.equal(new Set([...any.coins, ...next.coins].map((c) => c.mint)).size, 4);
  assert.deepEqual(pageIndex(all, { mints: [D] }).coins.map((c) => c.symbol), ['DDD']);
  assert.throws(() => pageIndex(all, { list: 'bogus' }), /Unknown list/);
  assert.throws(() => pageIndex(all, { sort: 'drop table' }), /Unknown sort/);
  const counts = padCounts(all);
  assert.equal(counts[0].key, 'pump'); assert.equal(counts[0].count, 3);
  assert.deepEqual(counts.find((p) => p.key === 'jamtis'), { key: 'jamtis', label: 'jamtis', count: 1, within: 'pump' });
});

test('censusParams validates every field', () => {
  const p = censusParams(new URLSearchParams('pads=pump,launchlab:bonk&list=live&limit=50&cursor=2s'));
  assert.deepEqual([p.pads, p.list, p.limit, p.cursor], [['pump', 'launchlab:bonk'], 'live', 50, '2s']);
  assert.deepEqual(censusParams(new URLSearchParams('')).pads, []);
  for (const bad of ['pads=<script>', 'limit=0', 'limit=9999', 'cursor=-1', 'mints=nope', 'pads=' + Array(31).fill('a').join(',')]) assert.throws(() => censusParams(new URLSearchParams(bad)), (e) => e.status === 400, bad);
});

test('censusMarket: census rows, live overlay, new coins from the live list, jamtis counts', async () => {
  const all = fixture();
  const q = { censusAvailable: () => true, loadIndex: () => ({ coins: all, censusAt: NOW }), pageIndex, padCounts };
  const live = { quoteUsd: 300, coins: [{ mint: A, mcUsd: 9999, stage: 'curve', progressBps: 6500, dexId: 'pumpfun' }, { mint: 'NewCoin1111111111111111111111111pump', symbol: 'NEW', name: 'New', stage: 'curve', progressBps: 10, dexId: 'pumpfun', createdAt: Date.now() }] };
  const r = await censusMarket({ quote: Q, params: { pads: ['pump'], list: 'grad' }, ours: new Set([key(6)]), trenches: async () => live, q });
  assert.equal(r.source, 'census'); assert.equal(r.quoteUsd, 300);
  assert.equal(r.coins[0].mint, A); assert.equal(r.coins[0].mcUsd, 9999); assert.equal(r.coins[0].icon, null, 'https://x/ is not an allowed icon host'); assert.equal(r.coins[0].progressBps, 6500); assert.equal(r.coins[0].live, true);
  assert.equal(all.find((c) => c.mint === A).mcUsd, 4200, 'the cached index is not mutated by the overlay');
  assert.equal(r.pads.find((p) => p.key === 'pump').count, 4);
  assert.equal(r.pads.find((p) => p.key === 'jamtis').count, 1);
  const again = await censusMarket({ quote: Q, params: { list: 'all' }, trenches: async () => live, q });
   assert.equal(again.total, 4, 'only pump origins are returned and the live-only coin is not accumulated');
});

test('icon proxy: allowlisted https hosts only, ipfs.io rewritten, every failure a 1x1 GIF', async () => {
  assert.equal(iconSource('https://ipfs.io/ipfs/QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'), 'https://ipfs.filebase.io/ipfs/QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG');
  assert.equal(iconSource('https://pbs.twimg.com/profile_images/1/a.jpg'), 'https://pbs.twimg.com/profile_images/1/a.jpg');
  for (const bad of ['http://pbs.twimg.com/a.png', 'https://169.254.169.254/latest', 'https://evil.example/a.png', 'https://pbs.twimg.com:8443/a.png', 'https://ipfs.io/api/v0/x', 'javascript:alert(1)', 42]) assert.equal(iconSource(bad), null, String(bad));
  assert.equal(iconSrc('https://evil.example/a.png'), null);
  assert.match(iconSrc('https://pbs.twimg.com/a.png'), /^\/api\/icon\?u=https%3A%2F%2Fpbs/);
  let calls = 0;
  const ok = async () => { calls++; return new Response(Buffer.from([1, 2, 3]), { headers: { 'content-type': 'image/png' } }); };
  const r = await iconProxy('https://pbs.twimg.com/ok.png', { fetchImpl: ok });
  assert.deepEqual([r.type, r.body.length, r.maxAge], ['image/png', 3, 86400]);
  await iconProxy('https://pbs.twimg.com/ok.png', { fetchImpl: ok }); assert.equal(calls, 1, 'cached');
  const svg = await iconProxy('https://pbs.twimg.com/x.svg', { fetchImpl: async () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }) });
  assert.deepEqual([svg.type, svg.body], ['image/gif', BLANK_GIF]);
  const down = await iconProxy('https://pbs.twimg.com/down.png', { fetchImpl: async () => { throw new Error('ECONNRESET'); } });
  assert.equal(down.body, BLANK_GIF);
  assert.equal((await iconProxy('https://evil.example/a.png', { fetchImpl: () => assert.fail('must not fetch') })).body, BLANK_GIF);
});

test('censusMarket falls back to /api/trenches without a census, and 502s with neither', async () => {
  const live = { quoteUsd: 1, coins: [{ mint: A, dexId: 'pumpfun', stage: 'curve', progressBps: 100 }, { mint: B, dexId: 'raydium', stage: 'pool' }] };
  const r = await censusMarket({ quote: Q, params: { list: 'new', pads: ['pump'] }, trenches: async () => live, q: null });
  assert.equal(r.source, 'trenches'); assert.deepEqual(r.coins.map((c) => c.mint), [A]); assert.equal(r.coins[0].launchpad.label, 'pump.fun');
  assert.deepEqual(r.pads.map((p) => p.key), ['pump']);
  assert.equal(trenchPad({ mint: B, dexId: 'raydium' }).key, 'other');
  await assert.rejects(censusMarket({ quote: Q, params: {}, trenches: async () => null, q: null }), (e) => e.status === 502);
});

test('release scope excludes other launch origins before paging, watchlists and explicit mint lookups', async () => {
  for (const id of ['wxmr', 'zec', 'wnear']) {
    const all = fixture();
    // A pump-origin token can have secondary liquidity elsewhere; origin is the filter.
    all.find(c => c.mint === B).dexId = 'raydium';
    const q = { censusAvailable: () => true, loadIndex: () => ({ coins: all }), pageIndex, padCounts };
    const options = { quote: { id, mint: WXMR_MINT }, q, ours: new Set([C]) };
    const page = await censusMarket({ ...options, params: { list: 'all', limit: 2 } });
    assert.equal(page.total, 3);
    assert.equal(page.coins.length, 2);
    assert.ok(page.coins.every(c => c.launchpad.key === 'pump'));
    assert.deepEqual(page.listCounts, { new: 1, grad: 1, live: 1 });
    assert.deepEqual(page.pads.map(p => p.key), ['pump'], 'ours does not admit an unsupported origin');
    const next = await censusMarket({ ...options, params: { list: 'all', limit: 2, cursor: page.nextCursor } });
    assert.equal(next.coins.length, 1);
    assert.equal(new Set([...page.coins, ...next.coins].map(c => c.mint)).size, 3);
    const direct = await censusMarket({ ...options, params: { mints: [B, C, D] } });
    assert.deepEqual(direct.coins.map(c => c.mint), [B]);
    assert.equal(direct.coins[0].dexId, 'raydium');
    assert.equal((await censusMarket({ ...options, params: { pads: ['launchlab:grainpad'], list: 'all' } })).total, 0);
  }
  const fallback = await censusMarket({ quote: Q, params: { list: 'all', mints: [A, B] }, q: null,
    trenches: async () => ({ coins: [{ mint: A, dexId: 'pumpfun', stage: 'curve' }, { mint: B, dexId: 'meteora-dbc', stage: 'curve' }] }) });
  assert.deepEqual(fallback.coins.map(c => c.mint), [A]);
});
