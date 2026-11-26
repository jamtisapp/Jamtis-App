import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Keypair, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PUMP_PROGRAM_ID, bondingCurvePda, creatorVaultPda, ammCreatorVaultPda } from '@pump-fun/pump-sdk';
import { createV1 } from '../../server/api-v1/router.mjs';
import { createKeyStore } from '../../server/api-v1/keys.mjs';
import { INITIAL_REAL_TOKENS, uiToBase, createCache } from '../../server/api-v1/sources.mjs';
import { coinAuthority } from '../../shared/vault.js';
import { VAULT, PAD_TOKEN } from '../../shared/fees.js';
import { canonicalPool } from '../../shared/curve-fees.js';
import { WXMR_MINT, WSOL_MINT } from '../../shared/chain.js';

/** A v1 handler over an explicit account map, for cases the main fixture does not cover. */
function serverOver(accounts) {
  const handler = createV1({ keyStore: createKeyStore({ readAll: () => '', append: () => {} }), deps: { rpc: () => ({ getMultipleAccountsInfo: async (keys) => keys.map((k) => accounts.get(k.toBase58()) ?? null) }) }, log: () => {} });
  const s = createServer((q, r) => handler(q, r, new URL(q.url, 'http://x')));
  return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${s.address().port}/api/v1`, close: () => s.close() })));
}
function tokenAcct(owner, amount) { const d = Buffer.alloc(165); WXMR.toBuffer().copy(d, 0); new PublicKey(owner).toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64); return { owner: TOKEN_PROGRAM_ID, data: d, lamports: 2_039_280 }; }

const WXMR = new PublicKey(WXMR_MINT);
const A = Keypair.generate().publicKey.toBase58(); // pad coin, on the curve
const B = Keypair.generate().publicKey.toBase58(); // foreign coin, graduated
const C = Keypair.generate().publicKey.toBase58(); // quoted in SOL: must never be listed
const D = Keypair.generate().publicKey.toBase58(); // wXMR pool, never on pump.fun
const HIDDEN = '6u7rpMujMmWnpn4FDaXhsi3ru5oAnFhRP8eQHxfNpump';
const PAYEE = Keypair.generate().publicKey.toBase58();
const sig = (n) => '5'.repeat(87) + n;

function curveBytes({ creator, complete = false, realTokens, quoteMint = WXMR_MINT }) {
  const d = Buffer.alloc(166);
  d.writeBigUInt64LE(1n, 8); d.writeBigUInt64LE(2n, 16); d.writeBigUInt64LE(realTokens, 24);
  d.writeBigUInt64LE(3n, 32); d.writeBigUInt64LE(1_000_000_000_000_000n, 40);
  d[48] = complete ? 1 : 0;
  new PublicKey(creator).toBuffer().copy(d, 49);
  new PublicKey(quoteMint).toBuffer().copy(d, 83);
  return d;
}
function tokenAccount(amount) { const d = Buffer.alloc(165); d.writeBigUInt64LE(amount, 64); return { owner: TOKEN_PROGRAM_ID, data: d }; }

const coinA = coinAuthority(VAULT.programId, A);
const chain = new Map();
chain.set(bondingCurvePda(A).toBase58(), { owner: PUMP_PROGRAM_ID, data: curveBytes({ creator: coinA, realTokens: INITIAL_REAL_TOKENS / 2n }) });
chain.set(bondingCurvePda(B).toBase58(), { owner: PUMP_PROGRAM_ID, data: curveBytes({ creator: Keypair.generate().publicKey, complete: true, realTokens: 0n }) });
{
  const rec = Buffer.alloc(72); new PublicKey(A).toBuffer().copy(rec, 0); new PublicKey(PAYEE).toBuffer().copy(rec, 32); rec[64] = 0;
  chain.set(coinA.toBase58(), { owner: new PublicKey(VAULT.programId), data: rec });
  chain.set(getAssociatedTokenAddressSync(WXMR, creatorVaultPda(coinA), true).toBase58(), tokenAccount(1_000_000n));
  chain.set(getAssociatedTokenAddressSync(WXMR, coinA, true).toBase58(), tokenAccount(500_000n));
  // ammCreatorVault ATA intentionally missing: counts as 0.
  void ammCreatorVaultPda;
}

const pair = (mint, { dexId, quote = WXMR_MINT, mcap, vol, liq, created, chg, pairAddress }) => ({
  chainId: 'solana', dexId, pairAddress: pairAddress ?? Keypair.generate().publicKey.toBase58(),
  baseToken: { address: mint, name: 'Coin ' + mint.slice(0, 4), symbol: 'C' + mint.slice(0, 3) },
  quoteToken: { address: quote, symbol: quote === WXMR_MINT ? 'wXMR' : 'SOL' },
  priceUsd: '0.001', marketCap: mcap, fdv: mcap, liquidity: { usd: liq }, volume: { h24: vol },
  priceChange: { h24: chg }, txns: { h24: { buys: 3, sells: 2 } }, pairCreatedAt: created,
});
const PAIR_A = pair(A, { dexId: 'pumpfun', mcap: 5000, vol: 100, liq: 10, created: 2000, chg: 5, pairAddress: bondingCurvePda(A).toBase58() });
const PAIR_B = pair(B, { dexId: 'pumpswap', mcap: 90000, vol: 50, liq: 900, created: 1000, chg: -3 });
const LIST = { pairs: [PAIR_A, PAIR_B, pair(C, { dexId: 'raydium', quote: WSOL_MINT, mcap: 1, vol: 1, liq: 1, created: 1 }), pair(HIDDEN, { dexId: 'pumpfun', mcap: 1, vol: 1, liq: 1, created: 3000 })] };

let calls, rpcDown, jupiterBroken;
function fetchJson(url) {
  calls.push(url);
  const u = new URL(url);
  if (u.host === 'api.dexscreener.com' && u.pathname.startsWith('/latest/dex/tokens/')) return Promise.resolve(LIST);
  if (u.host === 'api.dexscreener.com' && u.pathname.startsWith('/tokens/v1/solana/')) {
    const mint = u.pathname.split('/').pop();
    if (mint === A) return Promise.resolve([PAIR_A, pair(A, { dexId: 'meteora', quote: WSOL_MINT, mcap: 1, vol: 1, liq: 1, created: 1 })]);
    if (mint === D) return Promise.resolve([pair(D, { dexId: 'raydium', mcap: 9, vol: 9, liq: 9, created: 9 })]);
    if (mint === PAD_TOKEN.mint) return Promise.resolve([pair(PAD_TOKEN.mint, { dexId: 'pumpfun', mcap: 77, vol: 7, liq: 7, created: 7 })]);
    return Promise.resolve([]);
  }
  if (u.host === 'api.jup.ag') {
    const p = u.searchParams;
    const out = BigInt(p.get('amount')) * 2n;
    return Promise.resolve({
      inputMint: p.get('inputMint'), outputMint: jupiterBroken ? WSOL_MINT : p.get('outputMint'), inAmount: p.get('amount'),
      outAmount: String(out), otherAmountThreshold: String((out * 99n) / 100n), priceImpactPct: '0.01',
      routePlan: [{ swapInfo: { label: 'Pump.fun' } }],
    });
  }
  return Promise.reject(new Error('unexpected ' + url));
}
const rpc = () => ({
  getMultipleAccountsInfo: async (keys) => { if (rpcDown) throw new Error('rpc https://secret.example down'); return keys.map((k) => chain.get(k.toBase58()) ?? null); },
});
const GECKO = { data: [
  { attributes: { kind: 'buy', tx_hash: sig(1), block_timestamp: '2026-10-10T00:00:00Z', tx_from_address: PAYEE, from_token_address: WXMR_MINT, to_token_address: A, from_token_amount: '0.5', to_token_amount: '1234.5678901', volume_in_usd: '80.5' } },
  { attributes: { kind: 'sell', tx_hash: sig(2), from_token_address: A, to_token_address: WXMR_MINT, from_token_amount: '10', to_token_amount: '0.000000000001' } },
  { attributes: { kind: 'buy', tx_hash: sig(3), from_token_address: WSOL_MINT, to_token_address: A, from_token_amount: '1', to_token_amount: '1' } },
  { attributes: { kind: 'buy', tx_hash: 'not-a-sig', from_token_address: WXMR_MINT, to_token_address: A, from_token_amount: '1', to_token_amount: '1' } },
] };
let geckoPools;
const deps = () => ({
  rpc, fetchJson,
  gecko: async (pool) => { geckoPools.push(pool); return GECKO; },
  feeStatus: async () => ({ treasury: VAULT.wallets.treasury, sharing: true, waitingWxmr: '0.100000', treasuryWxmr: '1.000000', canPush: true, checkedAt: 'x' }),
  jupiterHeaders: () => ({}),
});

let server, base;
beforeEach(() => { calls = []; geckoPools = []; rpcDown = false; jupiterBroken = false; });
function fresh() {
  return new Promise((resolve) => {
    const s = createServer((req, res) => createV1Handler(req, res, new URL(req.url, 'http://x')));
    let createV1Handler = createV1({ deps: deps(), log: () => {} });
    s.reset = () => { createV1Handler = createV1({ deps: deps(), log: () => {} }); };
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}
before(async () => { server = await fresh(); base = `http://127.0.0.1:${server.address().port}/api/v1`; });
after(() => server.close());
const get = async (p) => { const r = await fetch(base + p); return { status: r.status, headers: r.headers, body: await r.json() }; };

test('GET /coins lists wXMR coins only, with chain facts, and caches upstream', async () => {
  server.reset();
  const r = await get('/coins');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.map((c) => c.mint), [A, B]); // newest first; SOL pair and hidden mint dropped
  const [a, b] = r.body.data;
  assert.equal(a.padRegistered, true); assert.equal(a.stage, 'curve'); assert.equal(a.curveProgress, 0.5);
  assert.equal(b.padRegistered, false); assert.equal(b.stage, 'graduated'); assert.equal(b.curveProgress, 1);
  assert.equal(a.market.txns24h, 5);
  assert.equal(r.body.partial, false); assert.equal(r.body.next, null); assert.equal(r.body.total, 2);
  await get('/coins?sort=mcap');
  assert.equal(calls.filter((u) => u.includes('/latest/dex/')).length, 1, 'second call served from cache');
});

test('GET /coins sorts, filters and paginates with an opaque cursor', async () => {
  server.reset();
  assert.deepEqual((await get('/coins?sort=mcap')).body.data.map((c) => c.mint), [B, A]);
  assert.deepEqual((await get('/coins?registered=true')).body.data.map((c) => c.mint), [A]);
  assert.deepEqual((await get('/coins?stage=graduated')).body.data.map((c) => c.mint), [B]);
  const p1 = (await get('/coins?sort=volume&limit=1')).body;
  assert.deepEqual(p1.data.map((c) => c.mint), [A]);
  const p2 = (await get('/coins?sort=volume&limit=1&cursor=' + p1.next)).body;
  assert.deepEqual(p2.data.map((c) => c.mint), [B]);
  assert.equal(p2.next, null);
  for (const bad of ['sort=hot', 'limit=0', 'limit=101', 'cursor=!!', 'cursor=Zm9v', 'stage=seed', 'x=1']) {
    const r = await get('/coins?' + bad);
    assert.equal(r.status, 400, bad); assert.equal(r.body.error.code, 'invalid_param', bad);
  }
});

test('GET /coins still answers when RPC is down, marked partial with unknown registration', async () => {
  server.reset(); rpcDown = true;
  const r = await get('/coins');
  assert.equal(r.status, 200);
  assert.equal(r.body.partial, true);
  assert.ok(r.body.data.every((c) => c.padRegistered === null && c.curveProgress === null));
});

test('GET /coins/{mint} returns curve, vault payee and market', async () => {
  server.reset();
  const r = await get('/coins/' + A);
  assert.equal(r.status, 200);
  assert.equal(r.body.padRegistered, true);
  assert.equal(r.body.quoteMint, WXMR_MINT);
  assert.equal(r.body.curve.progress, 0.5);
  assert.equal(r.body.curve.realTokenReserves, String(INITIAL_REAL_TOKENS / 2n));
  assert.deepEqual(r.body.vault, { coin: coinA.toBase58(), payee: PAYEE, payeeKind: 'wallet' });
  assert.equal(r.body.market.venue, 'pumpfun'); // the wXMR pair wins over the SOL pair
  const b = await get('/coins/' + B);
  assert.equal(b.body.padRegistered, false); assert.equal(b.body.vault, null); assert.equal(b.body.market, null);
  // Readable chain, no pump.fun curve: definitely not a pad coin (false, not null).
  const d = await get('/coins/' + D);
  assert.equal(d.status, 200); assert.equal(d.body.padRegistered, false); assert.equal(d.body.curve, null); assert.equal(d.body.stage, 'graduated');
});

test('GET /coins/{mint} errors: unknown 404, quote asset 400, bad address 400, all sources down 502', async () => {
  server.reset();
  assert.equal((await get('/coins/' + Keypair.generate().publicKey.toBase58())).body.error.code, 'not_found');
  assert.equal((await get('/coins/' + WXMR_MINT)).status, 400);
  assert.equal((await get('/coins/notamint')).status, 400);
  rpcDown = true;
  const r = await get('/coins/' + Keypair.generate().publicKey.toBase58());
  assert.equal(r.status, 502);
  assert.doesNotMatch(JSON.stringify(r.body), /secret/);
});

test('GET /coins/{mint}/pools lists every pair, biggest liquidity first', async () => {
  server.reset();
  const r = await get('/coins/' + A + '/pools');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.map((p) => p.venue), ['pumpfun', 'meteora']);
});

test('GET /coins/{mint}/trades maps GeckoTerminal rows to base units and drops foreign rows', async () => {
  server.reset();
  const r = await get('/coins/' + A + '/trades');
  assert.equal(r.status, 200);
  assert.deepEqual(geckoPools, [bondingCurvePda(A).toBase58()]);
  assert.equal(r.body.data.length, 2);
  assert.deepEqual(r.body.data[0], { signature: sig(1), time: '2026-10-10T00:00:00Z', side: 'buy', wallet: PAYEE, tokens: '1234567890', wxmr: '500000000000', volumeUsd: 80.5 });
  assert.equal(r.body.data[1].side, 'sell'); assert.equal(r.body.data[1].wxmr, '1'); assert.equal(r.body.data[1].tokens, '10000000');
  assert.equal((await get('/coins/' + A + '/trades?limit=1')).body.data.length, 1);
});

test('GET /coins/{mint}/fees reads waiting fees for pad coins and refuses foreign coins', async () => {
  server.reset();
  const r = await get('/coins/' + A + '/fees');
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'on_curve'); assert.equal(r.body.claimable, '1500000');
  assert.deepEqual(r.body.waiting, { curve: '1000000', pool: '0', collected: '500000', total: '1500000', unsweptCurve: '0', unsweptPool: '0' });
  assert.deepEqual(r.body.splitEstimate.map((s) => s.amount), ['600000', '375000', '375000', '150000']);
  assert.equal(r.body.accounts.coin, coinA.toBase58());
  const b = await get('/coins/' + B + '/fees');
  assert.equal(b.status, 404); assert.match(b.body.error.message, /not launched through the pad/);
});

test('GET /coins/{mint}/quote chains two Jupiter legs for SOL and scales the minimum', async () => {
  server.reset();
  const r = await get(`/coins/${A}/quote?side=buy&pay=SOL&amount=1000&slippageBps=100`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-ratelimit-limit'), '30'); // quote class
  assert.equal(r.body.transactions, 2);
  assert.deepEqual(r.body.legs.map((l) => [l.inputMint, l.outputMint, l.inAmount]), [[WSOL_MINT, WXMR_MINT, '1000'], [WXMR_MINT, A, '2000']]);
  assert.equal(r.body.amountOut, '4000');
  assert.equal(r.body.minOutEstimate, String((3960n * 1980n) / 2000n));
  const s = await get(`/coins/${A}/quote?side=sell&amount=500`);
  assert.equal(s.body.transactions, 1); assert.equal(s.body.receive, 'WXMR'); assert.equal(s.body.minOutEstimate, '990');
});

test('GET /coins/{mint}/quote validates input and refuses mismatched upstream quotes', async () => {
  server.reset();
  for (const q of ['side=buy&receive=SOL&amount=1', 'side=sell&pay=SOL&amount=1', 'side=buy&amount=0', 'side=buy&amount=1&slippageBps=301', 'side=hold&amount=1', 'side=buy&pay=USDC&amount=1']) {
    assert.equal((await get(`/coins/${A}/quote?${q}`)).status, 400, q);
  }
  jupiterBroken = true;
  const r = await get(`/coins/${A}/quote?side=buy&amount=1`);
  assert.equal(r.status, 502); assert.equal(r.body.error.code, 'upstream');
});

test('GET /stats aggregates pad, pad token and fee status, excluding the pad token from counts', async () => {
  server.reset();
  const r = await get('/stats');
  assert.equal(r.status, 200);
  assert.equal(r.body.pad.coins, 2); assert.equal(r.body.pad.padRegistered, 1); assert.equal(r.body.pad.volume24hUsd, 150);
  assert.equal(r.body.padToken.market.marketCapUsd, 77);
  assert.equal(r.body.padFees.waitingWxmr, '0.100000');
  assert.deepEqual(r.body.errors, {});
});

test('GET /leaderboards/{board} is 501 until V2 lands; unknown boards are 400', async () => {
  server.reset();
  const r = await get('/leaderboards/launchers');
  assert.equal(r.status, 501); assert.equal(r.body.error.code, 'not_ready');
  assert.equal((await get('/leaderboards/whales')).status, 400);
  assert.equal((await get('/leaderboards/xp')).status, 400);
});

test('a graduated pad coin: state graduated, pool fees visible but not claimable and not in the split', async () => {
  // A second pad coin whose curve has completed, with 300 in the curve vault and 700 in the pool vault.
  const G = Keypair.generate().publicKey.toBase58(), coinG = new PublicKey(coinAuthority(VAULT.programId, G));
  const completed = Buffer.alloc(166); completed[48] = 1; coinG.toBuffer().copy(completed, 49); WXMR.toBuffer().copy(completed, 83);
  const curveVault = creatorVaultPda(coinG), poolVault = ammCreatorVaultPda(coinG);
  const srv2 = await serverOver(new Map([
    [bondingCurvePda(G).toBase58(), { owner: PUMP_PROGRAM_ID, data: completed, lamports: 1 }],
    [getAssociatedTokenAddressSync(WXMR, curveVault, true).toBase58(), tokenAcct(curveVault, 300n)],
    [getAssociatedTokenAddressSync(WXMR, poolVault, true).toBase58(), tokenAcct(poolVault, 700n)],
  ]));
  const r = await fetch(srv2.url + '/coins/' + G + '/fees');
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.state, 'graduated');
  assert.equal(body.claimable, '300');                       // pool fees are not claimable
  assert.equal(body.waiting.total, '1000');                  // but they are visible
  assert.deepEqual(body.splitEstimate.map((s) => s.amount), ['120', '75', '75', '30']);
  assert.match(body.note, /cannot be collected through the vault yet/);
  srv2.close();
});
const coinGBuffer = (b58) => new PublicKey(b58).toBuffer();

test('fees count creator fees still on the curve and in the pool (v3 / pool-v2 trades, not swept yet)', async () => {
  const G = Keypair.generate().publicKey.toBase58(), coinG = new PublicKey(coinAuthority(VAULT.programId, G));
  const curve = Buffer.alloc(166); curve[48] = 1; coinG.toBuffer().copy(curve, 49); WXMR.toBuffer().copy(curve, 83); curve.writeBigUInt64LE(40n, 125);
  const pool = Buffer.alloc(300); pool.writeBigUInt64LE(9n, 279);
  pool.writeBigUInt64LE(5n, 245); pool.writeBigInt64LE(-1n, 253); // negative virtual quote reserves must not break the read
  const srv2 = await serverOver(new Map([
    [bondingCurvePda(G).toBase58(), { owner: PUMP_PROGRAM_ID, data: curve, lamports: 1 }],
    [getAssociatedTokenAddressSync(WXMR, creatorVaultPda(coinG), true).toBase58(), tokenAcct(creatorVaultPda(coinG), 300n)],
    [canonicalPool(G, WXMR).toBase58(), { owner: new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA'), data: pool, lamports: 1 }],
  ]));
  const body = await (await fetch(srv2.url + '/coins/' + G + '/fees')).json();
  assert.equal(body.waiting.unsweptCurve, '40'); assert.equal(body.waiting.unsweptPool, '9');
  assert.equal(body.waiting.curve, '340'); assert.equal(body.waiting.pool, '9');
  assert.equal(body.claimable, '340');
  assert.equal(body.accounts.pool, canonicalPool(G, WXMR).toBase58());
  srv2.close();
});

test('responses carry every field openapi.json marks required', async () => {
  const { readFileSync } = await import('node:fs');
  const spec = JSON.parse(readFileSync(new URL('../../docs/api/openapi.json', import.meta.url), 'utf8')).components.schemas;
  server.reset();
  const cases = [
    ['/coins', 'CoinList'], ['/coins/' + A, 'CoinDetail'], ['/coins/' + A + '/fees', 'Fees'],
    [`/coins/${A}/quote?side=buy&amount=10`, 'Quote'], ['/stats', 'Stats'],
  ];
  for (const [p, schema] of cases) {
    const body = (await get(p)).body;
    for (const k of spec[schema].required) assert.ok(k in body, `${p} missing ${k} (${schema})`);
  }
  for (const k of spec.CoinSummary.required) assert.ok(k in (await get('/coins')).body.data[0], `CoinSummary missing ${k}`);
});

test('uiToBase and the stale-on-error cache', async () => {
  assert.equal(uiToBase('1.5', 6), '1500000');
  assert.equal(uiToBase('0.1234567', 6), '123456');
  assert.equal(uiToBase('1e5', 6), null);
  assert.equal(uiToBase('-1', 6), null);
  let t = 0, fail = false;
  const cached = createCache({ now: () => t });
  const fn = async () => { if (fail) throw new Error('down'); return t; };
  assert.deepEqual(await cached('k', 1000, fn), { value: 0, at: 0, stale: false });
  t = 2000; fail = true;
  assert.equal((await cached('k', 1000, fn)).stale, true);
  t = 10_000;
  await assert.rejects(cached('k', 1000, fn), /down/);
});
