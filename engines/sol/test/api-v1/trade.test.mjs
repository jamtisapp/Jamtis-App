import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Keypair, PublicKey, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction, TransactionInstruction } from '@solana/web3.js';
import { AccountLayout, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { createV1 } from '../../server/api-v1/router.mjs';
import { createLimiter, LIMITS } from '../../server/api-v1/limits.mjs';
import { JUPITER_PROGRAM_ID } from '../../third_party/sapling/swapguard.js';
import { WXMR_MINT, WSOL_MINT } from '../../shared/chain.js';

const pk = () => Keypair.generate().publicKey;
const WALLET = pk().toBase58();
const MINT = pk().toBase58();
const ata = (mint) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(WALLET), true, TOKEN_PROGRAM_ID).toBase58();
const BLOCKHASH = pk().toBase58();
const LAMPORTS = 1_000_000_000n;

function tokenData(mint, amount) {
  const d = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({
    mint: new PublicKey(mint), owner: new PublicKey(WALLET), amount, delegateOption: 0, delegate: PublicKey.default,
    state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default,
  }, d);
  return d;
}

let balances, mode, swapOpts;
const conn = {
  getMultipleAccountsInfo: async (keys) => keys.map((k) => {
    const b = balances.get(k.toBase58());
    return b ? { owner: TOKEN_PROGRAM_ID, data: tokenData(b.mint, b.amount), lamports: 2_039_280, executable: false } : null;
  }),
  getBalance: async () => Number(LAMPORTS),
  getAddressLookupTable: async () => ({ value: null }),
  simulateTransaction: async (tx, opts) => {
    if (mode === 'err') return { value: { err: { InstructionError: [2, { Custom: 6001 }] }, logs: ['Program log: SlippageToleranceExceeded'] } };
    const { inputMint, outputMint, amount, out } = swapOpts.last;
    let lamports = LAMPORTS - 10_000n;
    if (inputMint === WSOL_MINT) lamports -= amount;
    if (outputMint === WSOL_MINT) lamports += out;
    if (mode === 'pricey') lamports -= 20_000_000n;
    const accounts = opts.accounts.addresses.map((a, i) => {
      if (i === 0) return { lamports: Number(lamports), owner: SystemProgram.programId.toBase58(), data: ['', 'base64'] };
      const b = balances.get(a);
      let amt = b.amount;
      if (b.mint === inputMint) amt -= amount + (mode === 'overspend' ? 1n : 0n);
      if (b.mint === outputMint) amt += mode === 'short' ? 1n : out;
      return { lamports: 2_039_280, owner: TOKEN_PROGRAM_ID.toBase58(), data: [tokenData(b.mint, amt).toString('base64'), 'base64'] };
    });
    return { value: { err: null, logs: [], accounts } };
  },
};

function swapTx({ inputMint, outputMint, price = 50_000, foreign = false }) {
  const keys = [{ pubkey: new PublicKey(WALLET), isSigner: true, isWritable: true }];
  for (const m of [inputMint, outputMint]) if (m !== WSOL_MINT) keys.push({ pubkey: new PublicKey(ata(m)), isSigner: false, isWritable: true });
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }),
    new TransactionInstruction({ programId: JUPITER_PROGRAM_ID, keys, data: Buffer.from([0xe5, 1, 2]) }),
  ];
  if (foreign) ixs.push(new TransactionInstruction({ programId: pk(), keys: [], data: Buffer.alloc(0) }));
  return Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(WALLET), recentBlockhash: BLOCKHASH, instructions: ixs }).compileToV0Message()).serialize()).toString('base64');
}

async function buildSwap({ wallet, inputMint, outputMint, amount, slippageBps }) {
  assert.equal(wallet, WALLET);
  const out = BigInt(amount) * 2n;
  swapOpts.last = { inputMint, outputMint, amount: BigInt(amount), out };
  if (swapOpts.throw) throw swapOpts.throw;
  return {
    quote: {
      inputMint, outputMint: swapOpts.wrongOutput ? pk().toBase58() : outputMint, inAmount: amount, outAmount: String(out),
      otherAmountThreshold: String(swapOpts.lowMin ? out / 2n : (out * BigInt(10_000 - slippageBps)) / 10_000n),
      swapMode: 'ExactIn', slippageBps, routePlan: [{ swapInfo: { label: 'Pump.fun' } }],
      ...(swapOpts.platformFee ? { platformFee: { amount: '5', feeBps: 50 } } : {}),
    },
    transaction: swapTx({ inputMint, outputMint, price: swapOpts.price, foreign: swapOpts.foreign }),
    lastValidBlockHeight: 77,
  };
}

let server, base;
before(async () => {
  const limiter = createLimiter({ limits: { ...LIMITS, build: { windowSeconds: 60, anon: 999, keyed: 999 } } });
  const handler = createV1({ limiter, deps: { rpc: () => conn, buildSwap, secret: 'y'.repeat(32) }, log: () => {} });
  server = createServer((req, res) => handler(req, res, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(() => server.close());
beforeEach(() => {
  mode = 'ok'; swapOpts = {};
  balances = new Map([[ata(WXMR_MINT), { mint: WXMR_MINT, amount: 10n ** 13n }], [ata(MINT), { mint: MINT, amount: 10n ** 12n }]]);
});
const post = async (body) => {
  const r = await fetch(base + '/trade/build', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

test('buy with wXMR: one step, simulated, no next step', async () => {
  const r = await post({ wallet: WALLET, mint: MINT, side: 'buy', amount: '1000000', slippageBps: 100 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const b = r.body;
  assert.equal(b.kind, 'trade');
  assert.deepEqual(b.intent, { wallet: WALLET, mint: MINT, side: 'buy', pay: 'WXMR', amount: '1000000', slippageBps: 100, step: 1 });
  assert.deepEqual([b.expected.inputMint, b.expected.outputMint, b.expected.minOut], [WXMR_MINT, MINT, '1980000']);
  assert.deepEqual(b.expected.step, { n: 1, of: 1 });
  assert.equal(b.next, null);
  assert.equal(b.simulation.solCostLamports, '10000');
  assert.equal(b.simulation.priorityLamportsMax, '15000');
  assert.deepEqual(b.transactions[0].signers, [WALLET]);
  assert.equal(b.transactions[0].lastValidBlockHeight, 77);
});

test('buy with SOL: step 1 is SOL -> wXMR and next is the wXMR -> coin request', async () => {
  const r = await post({ wallet: WALLET, mint: MINT, side: 'buy', pay: 'SOL', amount: '500000000' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.expected.inputMint, r.body.expected.outputMint], [WSOL_MINT, WXMR_MINT]);
  assert.deepEqual(r.body.expected.step, { n: 1, of: 2 });
  assert.deepEqual(r.body.next, { wallet: WALLET, mint: MINT, side: 'buy', pay: 'SOL', amount: '990000000', slippageBps: 100, step: 2 });
  const s2 = await post(r.body.next);
  assert.equal(s2.status, 200, JSON.stringify(s2.body));
  assert.deepEqual([s2.body.expected.inputMint, s2.body.expected.outputMint], [WXMR_MINT, MINT]);
  assert.equal(s2.body.next, null);
});

test('sell for SOL: step 2 is wXMR -> SOL', async () => {
  const r = await post({ wallet: WALLET, mint: MINT, side: 'sell', receive: 'SOL', amount: '1000', step: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.expected.inputMint, r.body.expected.outputMint], [WXMR_MINT, WSOL_MINT]);
  assert.equal(r.body.simulation.solCostLamports, String(10_000n - 2000n));
});

test('trade input validation', async () => {
  const base = { wallet: WALLET, mint: MINT, amount: '1' };
  for (const bad of [
    { ...base, side: 'hold' }, { ...base, side: 'buy', receive: 'SOL' }, { ...base, side: 'sell', pay: 'SOL' },
    { ...base, side: 'buy', pay: 'USDC' }, { ...base, side: 'buy', amount: '0' }, { ...base, side: 'buy', slippageBps: 301 },
    { ...base, side: 'buy', step: 2 }, { ...base, side: 'buy', mint: WXMR_MINT }, { ...base, side: 'buy', extra: 1 },
  ]) assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
});

test('trade refuses: route mismatch, platform fee, low minimum, compute price, foreign program', async () => {
  const req = { wallet: WALLET, mint: MINT, side: 'buy', amount: '1000' };
  for (const [opts, re] of [
    [{ wrongOutput: true }, /does not match the request/],
    [{ platformFee: true }, /platform fee/],
    [{ lowMin: true }, /below the slippage bound/],
    [{ price: 100_000_000 }, /priority fee above the cap/],
    [{ foreign: true }, /is not allowed/],
  ]) {
    swapOpts = opts;
    const r = await post(req);
    const label = Object.keys(opts).filter((k) => k !== 'last').join();
    assert.equal(r.status, 422, label); assert.match(r.body.error.message, re, label);
  }
});

test('trade refuses on simulation: failure, overspend, short output, SOL cost', async () => {
  const req = { wallet: WALLET, mint: MINT, side: 'buy', amount: '1000' };
  for (const [m, re] of [['err', /Simulation failed/], ['overspend', /spend exceeds/], ['short', /below the requested minimum/], ['pricey', /above the limit/]]) {
    mode = m;
    const r = await post(req);
    assert.equal(r.status, 422, m); assert.match(r.body.error.message, re, m);
  }
});

test('upstream errors are hidden unless they are known route messages', async () => {
  const req = { wallet: WALLET, mint: MINT, side: 'buy', amount: '1000' };
  swapOpts = { throw: Object.assign(new Error('Upstream service refused the request (401). key=SECRET'), { status: 502 }) };
  let r = await post(req);
  assert.equal(r.status, 502); assert.doesNotMatch(JSON.stringify(r.body), /SECRET/);
  swapOpts = { throw: new Error('Jupiter could not build a valid swap transaction.') };
  r = await post(req);
  assert.equal(r.status, 422); assert.match(r.body.error.message, /Jupiter could not build/);
});
