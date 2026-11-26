import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey } from '@solana/web3.js';
import { tokenArt, artworkRpc } from '../server/token-art.mjs';
import { BLANK_GIF, censusMarket, iconProxy, iconSource } from '../server/census.mjs';
import { coinMeta } from '../server/trenches.mjs';

const mint = n => new PublicKey(Buffer.alloc(32, n)).toBase58();
const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const response = () => new Response(image, { headers: { 'content-type': 'image/png' } });

test('missing census artwork resolves from token metadata for all three quote markets', async () => {
  for (const [i, quote] of ['wxmr', 'wnear', 'zec'].entries()) {
    const key = mint(31 + i), url = `https://pbs.twimg.com/art-${quote}.png`;
    let chainReads = 0;
    const out = await tokenArt(key, {
      rpc: null, metadata: coinMeta,
      getTokenMetadata: async (_, pubkey) => { chainReads++; assert.equal(pubkey.toBase58(), key); return { uri: `https://metadata.j7tracker.io/art-${quote}` }; },
      fetchImpl: async (src) => src === url ? response() : new Response(JSON.stringify({ image: url }), { headers: { 'content-type': 'application/json' } }),
    });
    assert.equal(chainReads, 1);
    assert.deepEqual(out.body, image);
  }
});

test('cached/live/fresh census images all use the proxy without losing indexed art', async () => {
  const icon = 'https://pbs.twimg.com/indexed.png', liveIcon = 'https://pbs.twimg.com/live.png';
  const rows = [{ mint: mint(40), icon }, { mint: mint(41), icon, pair: mint(43), dexId: 'pumpfun' }].map(c => ({ ...c, launchpad: { key: 'pump', label: 'pump.fun' } }));
  const q = { censusAvailable: () => true, loadIndex: () => ({ coins: rows }), pageIndex: coins => ({ coins }), padCounts: () => [] };
  const r = await censusMarket({ quote: { id: 'zec' }, params: {}, q, trenches: async () => ({ coins: [
    { mint: mint(40), icon: 'https://untrusted.example/x' }, { mint: mint(41), icon: liveIcon, pair: mint(44), dexId: 'pumpswap' }, { mint: mint(42), icon: liveIcon, dexId: 'pumpfun' },
  ] }) });
  assert.deepEqual(r.coins.map(c => c.icon), [icon, liveIcon, liveIcon].map(u => '/api/icon?u=' + encodeURIComponent(u)));
  assert.equal(r.coins[1].pair, mint(44), 'live market replaces the stale indexed curve address');
  assert.equal(r.coins[1].dexId, 'pumpswap');
});

test('indexed artwork skips RPC; a dead indexed image falls back to metadata; duplicate loads share work', async () => {
  const url = 'https://pbs.twimg.com/index-first.png';
  const ok = await tokenArt(mint(50), { url: '/api/icon?u=' + encodeURIComponent(url), fetchImpl: response, metadata: () => assert.fail('no RPC needed') });
  assert.deepEqual(ok.body, image);
  let reads = 0;
  const options = { url: 'https://pbs.twimg.com/dead-index.png', metadata: async () => { reads++; return { image: 'https://pbs.twimg.com/metadata-fallback.png' }; },
    fetchImpl: async src => src.includes('dead-index') ? new Response('', { status: 404 }) : response() };
  const results = await Promise.all([tokenArt(mint(51), options), tokenArt(mint(51), options)]);
  assert.equal(reads, 1);
  assert.ok(results.every(r => r.body.equals(image)));
});

test('negative artwork caches expire and metadata cannot fetch arbitrary image hosts', async () => {
  let time = 1000, calls = 0;
  const options = { now: () => time, metadata: async () => ({ image: 'https://pbs.twimg.com/recover-art.png' }), fetchImpl: async () => ++calls === 1 ? new Response('', { status: 503 }) : response() };
  assert.deepEqual((await tokenArt(mint(52), options)).body, BLANK_GIF);
  await tokenArt(mint(52), options); assert.equal(calls, 1);
  time += 61_000;
  assert.deepEqual((await tokenArt(mint(52), options)).body, image);
  const blocked = await tokenArt(mint(53), { metadata: async () => ({ image: 'https://127.0.0.1/private' }), fetchImpl: () => assert.fail('must not fetch') });
  assert.deepEqual(blocked.body, BLANK_GIF);
  const invalid = await tokenArt('not-a-mint', { metadata: () => assert.fail('must not read RPC') });
  assert.deepEqual(invalid.body, BLANK_GIF);
  assert.equal(iconSource('ipfs://bafkreibjdhl4zp2qlrphzritylatyhzypxjyyhuqo4lipoqrankixzjyfe'), 'https://ipfs.filebase.io/ipfs/bafkreibjdhl4zp2qlrphzritylatyhzypxjyyhuqo4lipoqrankixzjyfe');
});

test('streamed images stop at the size limit even without content-length', async () => {
  let chunks = 0;
  const out = await iconProxy('https://pbs.twimg.com/oversized-stream.png', { fetchImpl: async () => new Response(new ReadableStream({ pull(c) { chunks++; c.enqueue(new Uint8Array(3_000_000)); if (chunks >= 10) c.close(); } }), { headers: { 'content-type': 'image/png' } }) });
  assert.deepEqual(out.body, BLANK_GIF);
  assert.ok(chunks < 10);
});

test('artwork matching the launch upload limit is accepted instead of silently dropped', async () => {
  const body = Buffer.alloc(2_005_375, 1);
  const out = await iconProxy('https://pbs.twimg.com/large-launch-art.png', { fetchImpl: async () => new Response(body, { headers: { 'content-type': 'image/png', 'content-length': String(body.length) } }) });
  assert.equal(out.body.length, body.length);
});

test('concurrent metadata RPC reads batch without mixing commitments or account identities', async () => {
  const calls = [];
  const rpc = artworkRpc({ getMultipleAccountsInfo: async (keys, commitment) => { calls.push({ keys, commitment }); return keys.map(key => ({ key })); } });
  const result = await Promise.all([rpc.getAccountInfo('A'), rpc.getAccountInfo('B'), rpc.getAccountInfo('C', 'finalized')]);
  assert.deepEqual(result, [{ key: 'A' }, { key: 'B' }, { key: 'C' }]);
  assert.deepEqual(calls, [{ keys: ['A', 'B'], commitment: undefined }, { keys: ['C'], commitment: 'finalized' }]);
  const broken = artworkRpc({ getMultipleAccountsInfo: async () => { throw new Error('RPC unavailable'); } });
  const failures = await Promise.allSettled([broken.getAccountInfo('A'), broken.getAccountInfo('B')]);
  assert.ok(failures.every(r => r.status === 'rejected'));
});
