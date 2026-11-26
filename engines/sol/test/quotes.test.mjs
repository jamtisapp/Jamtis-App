// ZEC and wNEAR pairs (owner decision, MVP): quote entries, fee route C (direct to the
// creator's wallet, no splitter registration), per-quote /api/trenches, and the swap legs.
// Unit level, no network: fetch is a stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Keypair, PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { PUMP_SDK, QUOTE_CONTROL_PDA } from '@pump-fun/pump-sdk';
import { WXMR_MINT, WSOL_MINT, ZEC_MINT, WNEAR_MINT, PAIR_QUOTE_MINTS } from '../shared/chain.js';
import { QUOTES, quote, quoteAvailability, feeRoute, directSplit, rewardsPlan, routeHops, feeCeiling, parseLaunchTerms, launchTerms, TAX_MODES } from '../shared/builder.js';
import { trenchQuote, TRENCH_QUOTES, pairsByMint, mergeCoins, solTrenches } from '../server/trenches.mjs';
import { validateSwap } from '../server/api.mjs';
import { checkSwapTokenAccounts } from '../third_party/sapling/swapguard.js';

const ROOT = join(import.meta.dirname, '..');
const COIN = 'BiSaNQBRqqLow1TDjSFhV6P4wVUphFSxK3EurLCwpump';
const WALLET = 'HiQd1c35Jcc3MA1m7DG9yHbmMwTsKDn4Nf2prEmYWuGf';

test('ZEC and wNEAR quote entries: mainnet mints, decimals, classic SPL, QuoteControl', () => {
  assert.equal(ZEC_MINT, 'A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS');
  assert.equal(WNEAR_MINT, '3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG');
  const zec = quote('zec'), near = quote('wnear');
  assert.deepEqual([zec.mint, zec.decimals, zec.tokenProgram, zec.admission, zec.label], [ZEC_MINT, 8, 'spl', 'quoteControl', 'ZEC']);
  assert.deepEqual([near.mint, near.decimals, near.tokenProgram, near.admission, near.label], [WNEAR_MINT, 9, 'spl', 'quoteControl', 'wNEAR']);
  assert.deepEqual(PAIR_QUOTE_MINTS, [WXMR_MINT, ZEC_MINT, WNEAR_MINT]);
  assert.equal(new Set(QUOTES.map((q) => q.mint)).size, QUOTES.length, 'no duplicate mints');
  for (const m of [ZEC_MINT, WNEAR_MINT]) assert.equal(new PublicKey(m).toBase58(), m);
});

test('fee route: wXMR stays on the vault, ZEC and wNEAR pay the creator directly, both modes, both programs', () => {
  assert.equal(feeRoute('wxmr'), 'vault');
  assert.equal(feeRoute('moonero'), 'vault');
  for (const id of ['zec', 'wnear']) {
    for (const program of [1, 2]) {
      assert.equal(feeRoute(id, { program }), 'direct');
      for (const { id: mode } of TAX_MODES) assert.deepEqual(quoteAvailability(id, { mode, program }), { ok: true, reason: null });
    }
  }
  assert.deepEqual(directSplit(100), { deployer: 100, liquidity: 0, buyback: 0, platform: 0, referrer: 0 });
  assert.deepEqual(directSplit(50).deployer, 50);
  assert.throws(() => directSplit(101), /at most 1.00%/);
  assert.throws(() => directSplit(200), /at most 1.00%/);
  const plan = rewardsPlan({ quoteId: 'zec', mode: 'off' });
  assert.equal(plan.creatorBps, 100, 'the whole 1% goes to the creator');
  assert.equal(rewardsPlan({ quoteId: 'wxmr', mode: 'off' }).creatorBps, 40, 'wXMR retains v1 splitter proportions');
  assert.deepEqual(routeHops('wnear'), [{ hop: 'SOL->wNEAR', bps: null }]);
  assert.equal(feeCeiling('zec', 'off').withinCap, true);
  assert.equal(parseLaunchTerms(launchTerms({ mode: 'off', quote: quote('wnear') })).quote, 'wnear');
});

test('the create instruction pins the chosen ZEC / wNEAR quote mint and QuoteControl', async () => {
  const user = Keypair.generate(), mint = Keypair.generate();
  for (const q of [ZEC_MINT, WNEAR_MINT]) {
    const ix = await PUMP_SDK.createV2Instruction({ mint: mint.publicKey, name: 'Test', symbol: 'TEST', uri: 'https://example.com/t.json', creator: user.publicKey, user: user.publicKey, mayhemMode: false, creatorFeeBps: 200, quoteMint: new PublicKey(q), quoteTokenProgram: TOKEN_PROGRAM_ID });
    assert.equal(ix.keys[16].pubkey.toBase58(), q);
    assert.ok(ix.keys[19].pubkey.equals(QUOTE_CONTROL_PDA));
  }
});

test('launch path: direct quotes skip vault registration, keep the launch fee, and the simulation checks the chosen quote mint', () => {
  const src = readFileSync(join(ROOT, 'client/transactions.js'), 'utf8');
  assert.match(src, /const direct=!padToken&&feeRoute\(q\.id\)==='direct'/);
  // `sharing` is the opt-in pump fee-sharing route: same as direct at launch (creator = wallet, no registration).
  assert.match(src, /creator=padToken\?treasury:\(direct\|\|sharing\)\?w\.publicKey:coinAuthority/);
  assert.match(src, /if\(!direct&&!sharing\)instructions\.push\(registerCoinIx/);
  assert.match(src, /const sharing=!padToken&&input\.feeShares!=null/);
  assert.match(src, /SystemProgram\.transfer\(\{fromPubkey:w\.publicKey,toPubkey:treasury,lamports:LAUNCH_FEE_LAMPORTS\}\)/);
  assert.match(src, /expect=padToken\|\|direct\|\|sharing\?\{creator,feeBps,quoteMint\}:\{creator,feeBps,quoteMint,coin:creator,programId\}/);
  assert.match(src, /const quoteMint=new PublicKey\(q\.mint\)/);
  assert.match(src, /equals\(expect\.quoteMint\|\|wxmr\)/);
  assert.match(src, /quoteDecimals!==q\.decimals/);
});

test('swap legs: SOL <-> ZEC / wNEAR are allowed, a leg without a pair token is not', () => {
  const base = { wallet: WALLET, inputMint: WSOL_MINT, amount: '10000000', slippageBps: 100 };
  for (const q of PAIR_QUOTE_MINTS) {
    assert.equal(validateSwap({ ...base, outputMint: q }).outputMint, q);
    assert.equal(validateSwap({ ...base, inputMint: q, outputMint: COIN }).inputMint, q);
  }
  assert.throws(() => validateSwap({ ...base, outputMint: COIN }), /must include wXMR, ZEC or wNEAR/);
  assert.throws(() => validateSwap({ ...base, inputMint: ZEC_MINT, outputMint: ZEC_MINT }));
});

test('swap guard measures a ZEC output against the minimum like wXMR', () => {
  const user = Keypair.generate().publicKey;
  const tok = (amount) => ({ mint: new PublicKey(ZEC_MINT), owner: user, amount, delegate: null, closeAuthority: null, delegatedAmount: 0n });
  const address = getAssociatedTokenAddressSync(new PublicKey(ZEC_MINT), user).toBase58();
  const args = { user, inputMint: WSOL_MINT, outputMint: ZEC_MINT, inputAmount: 100n, minOutput: 50n };
  assert.equal(checkSwapTokenAccounts({ ...args, accounts: [{ address, before: tok(0n), after: tok(50n) }] }), null);
  assert.match(checkSwapTokenAccounts({ ...args, accounts: [{ address, before: tok(0n), after: tok(49n) }] }), /below/);
});

test('trenches ?quote=: default wXMR, ZEC and wNEAR known, anything else a 400', () => {
  assert.deepEqual(TRENCH_QUOTES, ['wxmr', 'zec', 'wnear']);
  assert.equal(trenchQuote(null).mint, WXMR_MINT);
  assert.equal(trenchQuote('').id, 'wxmr');
  assert.deepEqual(trenchQuote('ZEC'), { id: 'zec', label: 'ZEC', mint: ZEC_MINT, decimals: 8 });
  assert.deepEqual(trenchQuote('wnear'), { id: 'wnear', label: 'wNEAR', mint: WNEAR_MINT, decimals: 9 });
  for (const bad of ['usdc', 'sol', 'near', 'x']) assert.throws(() => trenchQuote(bad), (e) => e.status === 400);
});

test('per-quote merge: only pairs quoted in the chosen token, curve value in its own decimals', () => {
  const pairs = pairsByMint([
    { dexId: 'pumpfun', pairAddress: 'P1', baseToken: { address: COIN, symbol: 'Z' }, quoteToken: { address: ZEC_MINT } },
    { dexId: 'pumpfun', pairAddress: 'P2', baseToken: { address: 'X1', symbol: 'X' }, quoteToken: { address: WXMR_MINT } },
    { dexId: 'raydium', pairAddress: 'P3', baseToken: { address: ZEC_MINT }, quoteToken: { address: WSOL_MINT } },
  ], ZEC_MINT);
  assert.deepEqual([...pairs.keys()], [COIN]);
  assert.deepEqual([...pairsByMint([{ dexId: 'pumpfun', pairAddress: 'P2', baseToken: { address: 'X1' }, quoteToken: { address: WXMR_MINT } }]).keys()], ['X1'], 'default stays wXMR');
  const curve = { progressBps: 1000, realQuote: 150_000_000n, complete: false }; // 1.5 ZEC at 8 decimals
  const [c] = mergeCoins({ pairs, curves: new Map([[COIN, curve]]), quoteUsd: 40, quoteDecimals: 8, quoteId: 'zec' });
  assert.equal(c.curveQuote, 1.5);
  assert.equal(c.liqUsd, 60);
  assert.equal(c.curveWxmr, null);
  assert.equal(c.quote, 'zec');
  assert.equal(c.quoteMint, ZEC_MINT);
});

test('solTrenches(quote) asks DexScreener and Jupiter for that token only and caches per quote', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    const body = url.includes('dexscreener') ? { pairs: [{ dexId: 'pumpswap', pairAddress: 'PN', baseToken: { address: COIN, symbol: 'N', name: 'Near coin' }, quoteToken: { address: WNEAR_MINT }, marketCap: 5000, volume: { h24: 12 } }] }
      : url.includes('/price/') ? { [WNEAR_MINT]: { usdPrice: 2.5 } } : [];
    return { ok: true, status: 200, json: async () => body };
  };
  const r = await solTrenches({ fetchImpl, quote: 'wnear' }); // no other test reads wNEAR, so the cache starts empty
  const now = Date.now();
  assert.ok(seen.some((u) => u === `https://api.dexscreener.com/latest/dex/tokens/${WNEAR_MINT}`));
  assert.ok(seen.some((u) => u.includes(`/price/v3?ids=${WNEAR_MINT}`)));
  assert.ok(!seen.some((u) => u.includes(WXMR_MINT)), 'never reads wXMR for a wNEAR list');
  assert.equal(r.quote.id, 'wnear');
  assert.equal(r.quoteUsd, 2.5);
  assert.equal(r.wxmrUsd, null);
  assert.equal(r.coins.length, 1);
  assert.equal(r.coins[0].mcUsd, 5000);
  const calls = seen.length;
  assert.equal(await solTrenches({ fetchImpl, quote: 'wnear', now }), r, 'second read within the TTL is cached');
  assert.equal(seen.length, calls);
  await assert.rejects(solTrenches({ fetchImpl, quote: 'doge', now }), (e) => e.status === 400);
});
