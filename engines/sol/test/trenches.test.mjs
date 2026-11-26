// The Solana terminal (terminal.html): quick-buy amount rules, slippage caps,
// the review gate, the risk read, curve parsing, the column rule, shortcuts,
// the server's merge of DexScreener + Jupiter + RPC, the swap builder's
// slippage limits, and that nothing signs or sends without the simulation path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CURVE_SALE_UNITS, DAY_MS, IMPACT, MAX_QUICK_UNITS, SLIP,
  age, buyGate, clampSlippage, columns, fmtDate, fmtNum, fmtPct, fmtUsd, formatUnits, keyAction, matches, moonPath, parseCurve, parseWxmr, risk, sanitizePresets,
} from '../shared/trenches.js';
import { cleanLinks, cleanMeta, coinMeta, mergeCoins, metaUrl, pairsByMint } from '../server/trenches.mjs';
import { validateSwap } from '../server/api.mjs';
import { MAX_SLIPPAGE_BPS, TRENCH_MAX_SLIPPAGE_BPS, WXMR_MINT } from '../shared/chain.js';

const ROOT = join(import.meta.dirname, '..');
const W = 'So11111111111111111111111111111111111111112';
const COIN = 'BiSaNQBRqqLow1TDjSFhV6P4wVUphFSxK3EurLCwpump';
const WALLET = 'HiQd1c35Jcc3MA1m7DG9yHbmMwTsKDn4Nf2prEmYWuGf';

test('quick-buy amounts parse exactly in wXMR base units and refuse junk', () => {
  assert.equal(parseWxmr('0.025'), 25_000_000_000n);
  assert.equal(parseWxmr('1'), 10n ** 12n);
  assert.equal(parseWxmr('0.000000000001'), 1n);
  for (const bad of ['', '0', '-1', '1e2', 'abc', '0.0000000000001', '1,5', 'NaN']) assert.throws(() => parseWxmr(bad), Error, bad);
  assert.equal(formatUnits(parseWxmr('0.025')), '0.025');
});

test('stored presets: four amounts, each above 0 and at most 1 wXMR, else the defaults', () => {
  assert.deepEqual(sanitizePresets(['0.02', '0.04', '0.08', '0.5']), ['0.02', '0.04', '0.08', '0.5']);
  assert.deepEqual(sanitizePresets(['0.02', '0.04', '0.08', '2']), ['0.01', '0.025', '0.05', '0.1']);
  assert.deepEqual(sanitizePresets(['x']), ['0.01', '0.025', '0.05', '0.1']);
});

test('slippage defaults to 2%, is clamped to 0.5–10%, and never to the 15% some terminals use', () => {
  assert.equal(SLIP.DEFAULT, 200);
  assert.equal(clampSlippage(1500), 1000);
  assert.equal(clampSlippage(10), 50);
  assert.equal(clampSlippage('abc'), 200);
  assert.ok(SLIP.WARN_ABOVE === 500 && SLIP.MAX === TRENCH_MAX_SLIPPAGE_BPS);
});

test('the gate: small clean buys go straight to the wallet; size, slippage, impact and red flags ask first', () => {
  const small = parseWxmr('0.01');
  assert.deepEqual(buyGate({ amount: small, slippageBps: 200, priceImpactPct: 0.4 }), { ok: true, review: false, reasons: [], ack: false });
  assert.deepEqual(buyGate({ amount: parseWxmr('0.1'), slippageBps: 200 }).reasons, ['amount']);
  const slip = buyGate({ amount: small, slippageBps: 800 });
  assert.equal(slip.review, true);
  assert.equal(slip.ack, true, 'above 5% needs an explicit tick');
  const impact = buyGate({ amount: small, slippageBps: 200, priceImpactPct: IMPACT.WARN });
  assert.deepEqual(impact.reasons, ['impact']);
  assert.equal(impact.ack, true);
  assert.equal(buyGate({ amount: small, slippageBps: 200, riskWorst: 'bad' }).reasons[0], 'risk');
  assert.match(buyGate({ amount: small, slippageBps: 200, priceImpactPct: IMPACT.BLOCK }).reason, /too much/);
  assert.equal(buyGate({ amount: small, slippageBps: 1001 }).ok, false, 'over 10% is refused');
  assert.equal(buyGate({ amount: small, slippageBps: 49 }).ok, false);
  assert.equal(buyGate({ amount: MAX_QUICK_UNITS + 1n, slippageBps: 200 }).ok, false);
  assert.equal(buyGate({ amount: 0n, slippageBps: 200 }).ok, false);
});

test('the risk read: an unknown is never shown as safe, and active authorities are red flags', () => {
  const unknown = risk({ stage: 'pool' });
  assert.ok(unknown.checks.filter((c) => c.key !== 'lp').every((c) => c.level === 'unknown'));
  assert.equal(unknown.checks.find((c) => c.key === 'lp').level, 'unknown', 'LP lock is not checked, so it is not "good"');
  const bad = risk({ stage: 'curve', devPct: 25, top10Pct: 10, liqUsd: 9000, mintAuthorityDisabled: false, freezeAuthorityDisabled: true });
  assert.equal(bad.worst, 'bad');
  assert.equal(bad.checks.find((c) => c.key === 'mint').value, 'ACTIVE');
  const fine = risk({ stage: 'curve', devPct: 1, top10Pct: 12, liqUsd: 8000, mintAuthorityDisabled: true, freezeAuthorityDisabled: true });
  assert.equal(fine.worst, 'good');
  assert.equal(risk({ stage: 'curve', liqUsd: 600 }).checks.find((c) => c.key === 'liq').level, 'bad');
});

test('a pump.fun curve account reads as progress, and a completed curve is full', () => {
  const buf = new Uint8Array(81);
  const v = new DataView(buf.buffer);
  v.setBigUint64(24, CURVE_SALE_UNITS / 4n, true); // three quarters sold
  v.setBigUint64(32, 3_000_000_000_000n, true);
  const c = parseCurve(buf);
  assert.equal(c.progressBps, 7500);
  assert.equal(c.realQuote, 3_000_000_000_000n);
  buf[48] = 1;
  assert.equal(parseCurve(buf).progressBps, 10_000);
  assert.equal(parseCurve(new Uint8Array(10)), null);
});

test('columns: curve coins by progress, pools only if they graduated in the last 24h', () => {
  const now = 10 * DAY_MS;
  const cols = columns([
    { mint: 'a', stage: 'curve', progressBps: 100, createdAt: now - 50 },
    { mint: 'b', stage: 'curve', progressBps: 4999, createdAt: now - 10 },
    { mint: 'c', stage: 'curve', progressBps: 5000 },
    { mint: 'd', stage: 'curve', progressBps: null },
    { mint: 'e', stage: 'pool', graduatedAt: now - 3600_000 },
    { mint: 'f', stage: 'pool', graduatedAt: now - 2 * DAY_MS },
    { mint: 'g', stage: 'pool', graduatedAt: null },
  ], now);
  assert.deepEqual(cols.fresh.map((c) => c.mint), ['b', 'a', 'd']);
  assert.deepEqual(cols.close.map((c) => c.mint), ['c']);
  assert.deepEqual(cols.graduated.map((c) => c.mint), ['e']);
});

test('shortcuts never fire while typing or with a modifier', () => {
  assert.deepEqual(keyAction({ key: 'b' }), { type: 'buy' });
  assert.deepEqual(keyAction({ key: 'r' }), { type: 'risk' });
  assert.deepEqual(keyAction({ key: '2' }), { type: 'preset', index: 1 });
  assert.equal(keyAction({ key: 'b', targetTag: 'INPUT' }), null);
  assert.equal(keyAction({ key: 'b', metaKey: true }), null);
  assert.deepEqual(keyAction({ key: 'Escape', targetTag: 'input' }), { type: 'escape' });
  assert.ok(matches({ symbol: 'ANON', name: 'Anonymous', mint: COIN }, '$anon'));
  assert.equal(age(0, 120_000), '2m');
  assert.equal(moonPath(0), '');
});

test('server merge: wXMR-quoted pairs only, a pool beats the curve, missing audit stays null', () => {
  const pairs = pairsByMint([
    { dexId: 'pumpfun', pairAddress: 'P1', baseToken: { address: COIN, symbol: 'CRIME', name: 'Crime' }, quoteToken: { address: WXMR_MINT }, priceUsd: '0.0001', pairCreatedAt: 1000, txns: { h24: { buys: 5, sells: 2 } } },
    { dexId: 'raydium', pairAddress: 'P2', baseToken: { address: 'X1', symbol: 'X' }, quoteToken: { address: WXMR_MINT }, liquidity: { usd: 100 } },
    { dexId: 'pumpfun', pairAddress: 'P3', baseToken: { address: 'X1', symbol: 'X' }, quoteToken: { address: WXMR_MINT } },
    { dexId: 'raydium', pairAddress: 'P4', baseToken: { address: 'Y1', symbol: 'Y' }, quoteToken: { address: W } },
    { dexId: 'meteora', pairAddress: 'P5', baseToken: { address: WXMR_MINT }, quoteToken: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' } },
  ]);
  assert.deepEqual([...pairs.keys()].sort(), [COIN, 'X1'].sort(), 'only pairs quoted in wXMR');
  assert.equal(pairs.get('X1').pairAddress, 'P2', 'the graduated pool wins over the old curve pair');
  const curve = { progressBps: 2500, realQuote: 2_000_000_000_000n, complete: false };
  const coins = mergeCoins({ pairs, jup: [{ id: COIN, holderCount: 49, audit: { topHoldersPercentage: 11, mintAuthorityDisabled: true, freezeAuthorityDisabled: true } }], curves: new Map([[COIN, curve]]), ours: new Set([COIN]), wxmrUsd: 600 });
  const crime = coins.find((c) => c.mint === COIN);
  assert.equal(crime.stage, 'curve');
  assert.equal(crime.progressBps, 2500);
  assert.equal(crime.liqUsd, 1200, '2 wXMR in the curve at $600');
  assert.equal(crime.devPct, null, 'no dev figure from Jupiter: unknown, not 0');
  assert.equal(crime.ours, true);
  const x = coins.find((c) => c.mint === 'X1');
  assert.equal(x.stage, 'pool');
  assert.equal(x.holders, null);
  assert.equal(x.graduatedAtSource, 'pool-created');
});

test('the recorded fixture still parses into coins (offline mode)', () => {
  const snap = JSON.parse(readFileSync(join(ROOT, 'test/fixtures/sol-trenches.json'), 'utf8'));
  assert.ok(Array.isArray(snap.coins) && snap.coins.length > 0);
  for (const c of snap.coins) assert.ok(['curve', 'pool'].includes(c.stage) && typeof c.mint === 'string');
});

test('the swap builder keeps 3% for every page and allows up to 10% only for terminal quick buys', () => {
  const base = { wallet: WALLET, inputMint: WXMR_MINT, outputMint: COIN, amount: '10000000000' };
  assert.equal(validateSwap({ ...base, slippageBps: MAX_SLIPPAGE_BPS }).slippageBps, 300);
  assert.throws(() => validateSwap({ ...base, slippageBps: 301 }), /between 1 and 300/);
  assert.equal(validateSwap({ ...base, slippageBps: 800, profile: 'trench' }).slippageBps, 800);
  assert.throws(() => validateSwap({ ...base, slippageBps: 1001, profile: 'trench' }), /between 1 and 1000/);
  assert.throws(() => validateSwap({ ...base, slippageBps: 500, profile: 'other' }), /between 1 and 300/);
  assert.throws(() => validateSwap({ ...base, outputMint: W, inputMint: COIN }), /must include wXMR/);
});

test('simulation before send: the terminal never signs or sends itself, and execute re-simulates before the wallet', () => {
  const page = readFileSync(join(ROOT, 'js/trenches.js'), 'utf8');
  assert.ok(!/signTransaction|sendRawTransaction|sendTransaction|secretKey|Keypair/.test(page), 'the page only calls prepareSwap and execute');
  assert.ok(page.indexOf('tx.prepareSwap(') < page.indexOf('tx.execute(plan)'), 'quote and simulate first, then execute');
  const tx = readFileSync(join(ROOT, 'client/transactions.js'), 'utf8');
  const prep = tx.slice(tx.indexOf('export async function prepareSwap'), tx.indexOf('export async function prepareTrade'));
  assert.ok(prep.indexOf('simulateSwap(') > 0 && prep.indexOf('simulateSwap(') < prep.indexOf('return {kind'), 'prepareSwap simulates before it returns a plan');
  const exec = tx.slice(tx.indexOf('export async function execute'), tx.indexOf('function finalize'));
  assert.ok(exec.indexOf('plan.validate()') < exec.indexOf('signTransaction'), 'execute simulates again before asking the wallet');
  assert.ok(exec.indexOf('signTransaction') < exec.indexOf('sendRawTransaction'));
});

// ---------------------------------------------------------------- addendum: number style, market data, metadata

test('one number style: units always shown, digits shrink as numbers grow, no "…"', () => {
  assert.equal(fmtUsd(4123.4), '$4,123');
  assert.equal(fmtUsd(13_100), '$13.1K');
  assert.equal(fmtUsd(1_234_567), '$1.23M');
  assert.equal(fmtUsd(0.0000041), '$0.0₅41', 'tiny prices: zeros as a subscript, three digits');
  assert.equal(fmtUsd(605.33), '$605');
  assert.equal(fmtUsd(null), '—');
  assert.equal(fmtNum(0.1234), '0.123');
  assert.equal(fmtNum(12.34), '12.3');
  assert.equal(fmtPct(-21.14), '−21.1%');
  assert.equal(fmtPct(3.456), '+3.46%');
  assert.equal(fmtPct(0), '0%');
  assert.equal(fmtPct(null), '—', 'unknown change is a dash, not 0%');
  assert.equal(fmtDate(Date.UTC(2026, 9, 29, 21, 14)), '29 Oct 2026, 21:14 UTC');
  for (const v of [1e-12, 2.1e-6, 0.5, 7, 70, 7e3, 7e6, 7e9]) assert.ok(!/…|e[-+]/.test(fmtNum(v)), String(v));
});

test('market data on every coin: market cap, price, 24h change and liquidity, null when the source has none', () => {
  const pairs = pairsByMint([{ dexId: 'pumpswap', pairAddress: 'P9', baseToken: { address: COIN, symbol: 'CRIME', name: 'Crime' }, quoteToken: { address: WXMR_MINT }, priceUsd: '0.0000039', marketCap: 3946, liquidity: { usd: 3710 }, priceChange: { h24: -21.14 },
    info: { socials: [{ type: 'twitter', url: 'https://x.com/crimecoin' }, { type: 'telegram', url: 'https://t.me/crimecoin' }], websites: [{ url: 'https://crime.example' }] } }]);
  const [c] = mergeCoins({ pairs, jup: [{ id: COIN, dev: WALLET }] });
  assert.equal(c.mcUsd, 3946);
  assert.equal(c.priceUsd, 0.0000039);
  assert.equal(c.change24Pct, -21.14);
  assert.equal(c.liqUsd, 3710);
  assert.equal(c.dev, WALLET);
  assert.deepEqual(c.links, { x: 'https://x.com/crimecoin', telegram: 'https://t.me/crimecoin', website: 'https://crime.example/' });
  const [bare] = mergeCoins({ pairs: pairsByMint([{ dexId: 'pumpfun', pairAddress: 'P8', baseToken: { address: COIN, symbol: 'C' }, quoteToken: { address: WXMR_MINT } }]) });
  assert.equal(bare.change24Pct, null);
  assert.equal(bare.mcUsd, null);
  assert.deepEqual(bare.links, {});
});

test('socials: https only, each on the host it claims, handles become links', () => {
  assert.deepEqual(cleanLinks({ x: '@moonero', telegram: 'https://t.me/moonero', website: 'https://moonero.fun' }), { x: 'https://x.com/moonero', telegram: 'https://t.me/moonero', website: 'https://moonero.fun/' });
  assert.deepEqual(cleanLinks({ x: 'https://evil.example/moonero', telegram: 'javascript:alert(1)', website: 'http://plain.example' }), {});
  assert.deepEqual(cleanLinks({ website: 'https://user:pw@site.example' }), {});
});

test('metadata URIs: only IPFS/Arweave gateways over https; anything else is not fetched', () => {
  const cid = 'bafkreid4l5otnobmbqmwadfwmr7ldfa2vvqwch46xylf4426pdooigaafa';
  assert.equal(metaUrl('ipfs://' + cid), 'https://ipfs.filebase.io/ipfs/' + cid, 'IPFS paths are read through a gateway that still answers servers');
  assert.equal(metaUrl('https://ipfs.io/ipfs/' + cid), 'https://ipfs.filebase.io/ipfs/' + cid);
  assert.equal(metaUrl('https://metadata.j7tracker.io/metadata/abc'), 'https://metadata.j7tracker.io/metadata/abc');
  assert.ok(metaUrl('https://gateway.pinata.cloud/ipfs/x'));
  assert.ok(metaUrl('https://metadata.j7tracker.io/metadata/abc'));
  assert.equal(metaUrl('https://api.xmr20.org/meta.json'), null, 'a project server is not fetched');
  for (const bad of ['http://ipfs.io/ipfs/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest', 'https://ipfs.io:8080/x', 'https://evil.example/x', 'file:///etc/passwd', 42, null]) assert.equal(metaUrl(bad), null, String(bad));
});

test('metadata text is cleaned: control and bidi characters removed, length capped, links checked', () => {
  const m = cleanMeta({ description: 'Hello\u202eworld\u0007 ' + 'x'.repeat(700), twitter: 'https://x.com/a', website: 'javascript:1' });
  assert.ok(!/[\u202e\u0007]/.test(m.description));
  assert.equal(m.description.length, 600);
  assert.deepEqual(m.links, { x: 'https://x.com/a' });
});

test('coin metadata: reads the token metadata URI and fetches only an allowed host, without redirects', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push([url, opts.redirect]); return new Response(JSON.stringify({ description: 'A coin.', telegram: 't.me/coinchat' }), { status: 200, headers: { 'content-length': '40' } }); };
  const ok = await coinMeta({ mint: COIN, rpc: null, fetchImpl, getTokenMetadata: async () => ({ uri: 'https://ipfs.io/ipfs/bafy1' }) });
  assert.equal(ok.description, 'A coin.');
  assert.deepEqual(ok.links, { telegram: 'https://t.me/coinchat' });
  assert.deepEqual(calls, [['https://ipfs.io/ipfs/bafy1', 'error']]);
  const other = 'Ez7eLUKEpump111111111111111111111111111111'.slice(0, 44);
  const blocked = await coinMeta({ mint: 'So11111111111111111111111111111111111111112', rpc: null, fetchImpl, getTokenMetadata: async () => ({ uri: 'https://169.254.169.254/latest/meta-data' }) });
  assert.equal(blocked.description, '');
  assert.match(blocked.source, /does not fetch/);
  assert.equal(calls.length, 1, 'the blocked URI was never fetched');
  await assert.rejects(() => coinMeta({ mint: 'not-a-mint', rpc: null, fetchImpl, getTokenMetadata: async () => null }));
  void other;
});

test('older SPL coins: the uri is read from the Metaplex metadata account layout', async () => {
  const { parseMetaplexUri } = await import('../server/trenches.mjs');
  const s = (v) => { const b = Buffer.alloc(4 + v.length); b.writeUInt32LE(v.length); b.write(v, 4); return b; };
  const data = Buffer.concat([Buffer.from([4]), Buffer.alloc(64), s('Anonymous Coin\0\0'), s('ANON'), s('https://ipfs.io/ipfs/QmX\0\0\0')]);
  assert.equal(parseMetaplexUri(data).uri, 'https://ipfs.io/ipfs/QmX');
});

// ---------------------------------------------------------------- r6: funnels pass

test('crashed state: 50% under the 15-minute high, severe at 90%, DexScreener change as fallback, drained pools', async () => {
  const { CRASH, solCrash } = await import('../shared/trenches.js');
  const now = 10_000_000;
  const hist = [{ at: now - 3 * 60_000, mc: 80_000 }, { at: now - 60_000, mc: 60_000 }];
  assert.equal(solCrash({ history: hist, mcUsd: 40_001, now }), null, '49.99% down: not yet');
  const c = solCrash({ history: hist, mcUsd: 1_600, now });
  assert.deepEqual([c.level, c.label, c.source], ['severe', 'Fell 98% in 3 min', 'our market-cap snapshots']);
  assert.equal(solCrash({ history: [{ at: now - 20 * 60_000, mc: 80_000 }], mcUsd: 1_000, now }), null, 'older than 15 min does not count');
  assert.equal(solCrash({ mcUsd: 1000, m5: -62, now }).label, 'Fell 62% in 5 min');
  assert.equal(solCrash({ mcUsd: 1000, h1: -95, now }).level, 'severe');
  assert.equal(solCrash({ mcUsd: 1000, m5: -20, h1: -30, now }), null);
  assert.equal(solCrash({ stage: 'pool', liqUsd: 40, mcUsd: 5000, now }).label, 'Pool drained');
  assert.equal(solCrash({ stage: 'curve', liqUsd: 40, mcUsd: 5000, now }), null, 'a young curve is not a drained pool');
  assert.equal(CRASH.DROP_PCT, 50);
});

test('replaying the recorded fixture with a synthetic 95% drop flips the card to crashed on the next refresh', async () => {
  const { enrich } = await import('../server/trenches.mjs');
  const snap = JSON.parse(readFileSync(join(ROOT, 'test/fixtures/sol-trenches.json'), 'utf8'));
  const mem = { history: new Map(), firstSeen: new Map() };
  const t0 = Date.now();
  const first = enrich(structuredClone(snap.coins).map((c) => ({ ...c, change5mPct: null, change1hPct: null })), { mem, now: t0 });
  assert.ok(first.every((c) => !c.crash || c.crash.label === 'Pool drained'), 'nothing crashed on the first look (drained pools aside)');
  const target = first.find((c) => c.mcUsd > 0 && c.stage === 'curve');
  const next = structuredClone(snap.coins).map((c) => ({ ...c, change5mPct: null, change1hPct: null, mcUsd: c.mint === target.mint ? c.mcUsd * 0.05 : c.mcUsd }));
  const second = enrich(next, { mem, now: t0 + 10_000 });
  const hit = second.find((c) => c.mint === target.mint);
  assert.equal(hit.crash.label, 'Fell 95% in 1 min');
  assert.equal(buyGate({ amount: parseWxmr('0.01'), slippageBps: 200, crash: hit.crash }).review, true, 'quick buy needs the review');
  assert.equal(buyGate({ amount: parseWxmr('0.01'), slippageBps: 200, crash: hit.crash }).ack, true, 'and an explicit tick');
  assert.deepEqual(buyGate({ amount: parseWxmr('0.01'), slippageBps: 200, crash: null }).reasons, []);
});

test('creator history, first sight → now and reused images/links are computed from the list, unknown when missing', async () => {
  const { enrich } = await import('../server/trenches.mjs');
  const mem = { history: new Map(), firstSeen: new Map() };
  const base = { stage: 'curve', mcUsd: 1000, links: {} };
  const coins = [
    { ...base, mint: 'A1', dev: 'D1', devMints: 4, top10Pct: 45, devPct: 8, createdAt: 0, icon: 'https://ipfs.io/x', links: { website: 'https://same.example/' } },
    { ...base, mint: 'B2', dev: 'D1', devMints: 4, stage: 'pool', createdAt: 5, icon: 'https://ipfs.io/x', links: { website: 'https://same.example/' } },
    { ...base, mint: 'C3', dev: null, devMints: null, createdAt: 1 },
  ];
  enrich(coins, { mem, now: 60_000 });
  assert.deepEqual(coins[0].creatorHistory, { launched: 4, inList: 2, graduatedInList: 1, lastAt: 5 });
  assert.equal(coins[2].creatorHistory, null, 'no creator wallet: unknown');
  assert.deepEqual(coins[0].reuse, { image: 1, links: [{ kind: 'website', others: 1 }] });
  assert.equal(coins[2].reuse, null);
  assert.equal(coins[0].firstSeen.top10Pct, 45);
  coins[0].top10Pct = 12;
  enrich(coins, { mem, now: 120_000 });
  assert.equal(coins[0].firstSeen.top10Pct, 45, 'first sight stays');
  assert.equal(coins[0].firstSeen.afterLaunchMin, 1);
  const { thenNow } = await import('../shared/trenches.js');
  assert.equal(thenNow('Top 10', 45, 12), 'Top 10 45% → 12%');
  assert.equal(thenNow('Dev', null, 3), 'Dev ?% → 3%');
});

test('Solana: per-column amounts, filters (clamped, shareable), alerts on a crossing, watchlist ids', async () => {
  const { columnAmount, cleanFilter, decodeFilter, encodeFilter, fireAlerts, passesFilter, sanitizeIds } = await import('../shared/trenches.js');
  const prefs = { presets: ['0.01', '0.025', '0.05', '0.1'], sel: 0, colSel: { graduated: 3 } };
  assert.equal(columnAmount(prefs, 'fresh'), '0.01');
  assert.equal(columnAmount(prefs, 'graduated'), '0.1');
  const f = cleanFilter({ minLiqUsd: '5000', maxTop10: 300, hideCrashed: true, junk: 1 });
  assert.deepEqual(f, { minLiqUsd: 5000, maxTop10: 100, hideCrashed: true });
  assert.deepEqual(decodeFilter(encodeFilter(f)), f);
  assert.equal(decodeFilter('!!'), null);
  const c = { liqUsd: 6000, top10Pct: 20, devPct: 1, holders: 30, createdAt: 0, links: { x: 'https://x.com/a' }, crash: null, reuse: null, stage: 'curve', mintAuthorityDisabled: true, freezeAuthorityDisabled: true };
  assert.equal(passesFilter(c, f), true);
  assert.equal(passesFilter({ ...c, liqUsd: 100 }, f), false);
  assert.equal(passesFilter({ ...c, crash: { label: 'x' } }, f), false);
  assert.equal(passesFilter({ ...c, mintAuthorityDisabled: false }, { hideRisky: true }), false);
  const id = COIN;
  const m = (o) => new Map([[id, { symbol: 'C', stage: 'curve', progressBps: 0, priceUsd: 0.000004, ...o }]]);
  const rules = [{ id, kind: 'close' }, { id, kind: 'graduated' }, { id, kind: 'below', level: 0.000003 }, { id, kind: 'crash' }];
  assert.deepEqual(fireAlerts(rules, m({ progressBps: 7900 }), m({ progressBps: 8000 })).map((a) => a.kind), ['close']);
  assert.deepEqual(fireAlerts(rules, m({ progressBps: 8000 }), m({ progressBps: 8100 })), []);
  assert.deepEqual(fireAlerts(rules, m({}), m({ stage: 'pool' })).map((a) => a.kind), ['graduated']);
  assert.deepEqual(fireAlerts(rules, m({}), m({ priceUsd: 0.000002 })).map((a) => a.kind), ['below']);
  assert.deepEqual(fireAlerts(rules, m({}), m({ crash: { label: 'Fell 90% in 2 min' } })).map((a) => a.text), ['$C: Fell 90% in 2 min.']);
  assert.deepEqual(sanitizeIds([COIN, COIN, 'not a mint', 0]), [COIN]);
});

test('alerts and share links carry no rewards and no tracking: the page has no referral, points or analytics calls', () => {
  const page = readFileSync(join(ROOT, 'js/trenches.js'), 'utf8');
  assert.ok(!/[?&]ref=|referral|cashback|points|reward|jackpot|google-analytics|gtag\(|sendBeacon/i.test(page.replace(/referrerpolicy|no-referrer/g, '')));
  assert.ok(/#coin=/.test(page), 'share link is a plain deep link');
});
