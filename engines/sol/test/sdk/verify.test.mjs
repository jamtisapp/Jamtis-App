import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as web3 from '@solana/web3.js';
import { Keypair, PublicKey, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction, TransactionInstruction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { MonerochanPad } from '../../sdk/index.js';
import { verify, signBuild, SignRefused } from '../../sdk/verify.js';
import { startServer, conn, state, WALLET, WALLET_KP, COIN, PAYEE, pk, setCurveBucket } from './fixtures.mjs';
import { WXMR_MINT } from '../../shared/chain.js';

let srv, pad, params;
before(async () => { srv = await startServer(); pad = new MonerochanPad({ baseUrl: srv.base }); params = await pad.params(); });
after(() => srv.close());
beforeEach(() => { state.simOverride = null; state.launchPayee = null; });

const b64 = (tx) => Buffer.from(tx.serialize()).toString('base64');
const clone = (o) => JSON.parse(JSON.stringify(o));
/** Re-encode a build's transaction after changing its instructions (keeps it unsigned). */
function retx(build, mutate) {
  const tx = VersionedTransaction.deserialize(Buffer.from(build.transactions[0].transaction, 'base64'));
  const msg = TransactionMessage.decompile(tx.message);
  mutate(msg.instructions);
  const out = clone(build);
  out.transactions[0].transaction = b64(new VersionedTransaction(new TransactionMessage({ payerKey: msg.payerKey, recentBlockhash: msg.recentBlockhash, instructions: msg.instructions }).compileToV0Message()));
  return out;
}

async function launchBuild(payee) {
  const mint = Keypair.generate();
  state.launchMint = mint.publicKey.toBase58();
  const request = { wallet: WALLET, mint: state.launchMint, name: 'Verify Me', symbol: 'VFY', uri: 'https://example.com/v.json', ...(payee ? { payee } : {}) };
  return { mint, request, build: await pad.build.launch(request) };
}

test('launch build from the real server verifies statically and with simulation', async () => {
  const { request, build } = await launchBuild();
  const s = await verify(build, { kind: 'launch', request, params, web3 });
  assert.deepEqual(s.problems, []); assert.equal(s.ok, true);
  const c = await verify(build, { kind: 'launch', request, params, web3, connection: conn });
  assert.deepEqual(c.problems, []);
});

test('launch tampering is caught: extra transfer, different fee recipient, wrong payee, foreign program, signed, intent drift', async () => {
  const { request, build } = await launchBuild();
  const attacker = pk();
  const cases = [
    [retx(build, (ixs) => ixs.push(SystemProgram.transfer({ fromPubkey: new PublicKey(WALLET), toPubkey: attacker, lamports: 1 }))), /SOL transfer of 1 lamports/],
    [retx(build, (ixs) => { ixs[4] = SystemProgram.transfer({ fromPubkey: new PublicKey(WALLET), toPubkey: attacker, lamports: 10_000_000 }); }), /not expected|one launch-fee transfer/],
    [retx(build, (ixs) => { const d = Buffer.from(ixs[3].data); attacker.toBuffer().copy(d, 1); ixs[3].data = d; }), /different payee/],
    [retx(build, (ixs) => ixs.push(new TransactionInstruction({ programId: attacker, keys: [], data: Buffer.alloc(0) }))), /is not expected in a launch build/],
    [retx(build, (ixs) => { ixs[1] = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000_000 }); }), /above the published caps/],
    [{ ...clone(build), intent: { ...build.intent, symbol: 'EVIL' } }, /symbol differs/],
    [{ ...clone(build), kind: 'trade' }, /build kind is trade/],
  ];
  for (const [b, re] of cases) {
    const r = await verify(b, { kind: 'launch', request, params, web3 });
    assert.equal(r.ok, false, String(re)); assert.ok(r.problems.some((p) => re.test(p)), `${re} not in ${JSON.stringify(r.problems)}`);
  }
  const signed = clone(build);
  const tx = VersionedTransaction.deserialize(Buffer.from(signed.transactions[0].transaction, 'base64'));
  tx.signatures[0] = new Uint8Array(64).fill(1);
  signed.transactions[0].transaction = b64(tx);
  assert.ok((await verify(signed, { kind: 'launch', request, params, web3 })).problems.some((p) => /already signed/.test(p)));
});

test('launch: simulation disagreeing with the intent is caught when a connection is given', async () => {
  const { request, build } = await launchBuild();
  const real = conn.simulateTransaction;
  state.simOverride = async (tx, opts) => {
    state.simOverride = null; const r = await real(tx, opts); state.simOverride = null;
    const d = Buffer.from(r.value.accounts[1].data[0], 'base64'); pk().toBuffer().copy(d, 49); r.value.accounts[1].data[0] = d.toString('base64');
    return r;
  };
  const r = await verify(build, { kind: 'launch', request, params, web3, connection: conn });
  assert.ok(r.problems.some((p) => /creator is not the vault PDA/.test(p)), JSON.stringify(r.problems));
});

test('signBuild: refuses unverified builds, signs wallet then mint, refuses a wallet that edits the message', async () => {
  const { mint, request, build } = await launchBuild();
  const bad = await verify({ ...clone(build), kind: 'claim' }, { kind: 'launch', request, params, web3 });
  await assert.rejects(signBuild(bad, WALLET_KP, [mint]), SignRefused);
  const ok = await verify(build, { kind: 'launch', request, params, web3 });
  const [tx] = await signBuild(ok, WALLET_KP, [mint]);
  assert.ok(tx.signatures.every((s) => s.some((x) => x !== 0)), 'both signature slots filled');
  const ok2 = await verify(build, { kind: 'launch', request, params, web3 });
  const sneaky = {
    publicKey: WALLET_KP.publicKey,
    signTransaction: async (t) => {
      const msg = TransactionMessage.decompile(t.message);
      msg.instructions.push(SystemProgram.transfer({ fromPubkey: WALLET_KP.publicKey, toPubkey: pk(), lamports: 5 }));
      const n = new VersionedTransaction(new TransactionMessage({ payerKey: msg.payerKey, recentBlockhash: msg.recentBlockhash, instructions: msg.instructions }).compileToV0Message());
      n.sign([WALLET_KP]); return n;
    },
  };
  await assert.rejects(signBuild(ok2, sneaky, [mint]), /modified the transaction/);
});

test('claim build verifies, including on-chain payout owners and simulated payouts', async () => {
  const request = { wallet: WALLET, mint: COIN };
  const build = await pad.build.claim(request);
  assert.deepEqual((await verify(build, { kind: 'claim', request, params, web3 })).problems, []);
  assert.deepEqual((await verify(build, { kind: 'claim', request, params, web3, connection: conn })).problems, []);
  // A build that lists an attacker as the deployer payout (and pays their account) fails.
  const attacker = pk().toBase58();
  const forged = clone(build);
  forged.expected.payouts[0].owner = attacker;
  const r1 = await verify(forged, { kind: 'claim', request, params, web3 });
  assert.ok(r1.problems.some((p) => /other than the listed payouts/.test(p)), JSON.stringify(r1.problems));
  const evilAta = getAssociatedTokenAddressSync(new PublicKey(WXMR_MINT), new PublicKey(attacker), true).toBase58();
  const both = retx(forged, (ixs) => { const d = ixs.find((ix) => ix.data[0] === 6); d.keys[4].pubkey = new PublicKey(evilAta); });
  const r2 = await verify(both, { kind: 'claim', request, params, web3 });
  assert.deepEqual(r2.problems, [], 'statically consistent forgery passes without a connection...');
  const r3 = await verify(both, { kind: 'claim', request, params, web3, connection: conn });
  assert.ok(r3.problems.some((p) => /deployer payout owner is not the one recorded on chain/.test(p)), '...and is caught against the chain');
  assert.equal(PAYEE.length > 30, true);
});

test('claim with fees left on the curve: the sweep verifies; a sweep for another coin or after collect is refused', async () => {
  setCurveBucket(5);
  try {
    const request = { wallet: WALLET, mint: COIN };
    const build = await pad.build.claim(request);
    assert.deepEqual((await verify(build, { kind: 'claim', request, params, web3 })).problems, []);
    assert.deepEqual((await verify(build, { kind: 'claim', request, params, web3, connection: conn })).problems, []);
    const isSweep = (ix) => ix.programId.toBase58() === params.programs.pump;
    const other = retx(build, (ixs) => { ixs.find(isSweep).keys[2].pubkey = pk(); });
    assert.ok((await verify(other, { kind: 'claim', request, params, web3 })).problems.some((p) => /not the creator-fee sweep for your coin/.test(p)));
    const late = retx(build, (ixs) => { const i = ixs.findIndex(isSweep); const [s] = ixs.splice(i, 1); ixs.splice(ixs.length - 1, 0, s); });
    assert.ok((await verify(late, { kind: 'claim', request, params, web3 })).problems.some((p) => /before collect/.test(p)));
    const twice = retx(build, (ixs) => { const s = ixs.find(isSweep); ixs.splice(ixs.indexOf(s), 0, s); });
    assert.ok((await verify(twice, { kind: 'claim', request, params, web3 })).problems.some((p) => /followed by collect/.test(p)));
  } finally { setCurveBucket(0); }
});

function tradeBuild({ inAmount = 1000n, quotedOut = 2000n, slippage = 100, minOut = 1980n, extra = [] } = {}) {
  const wallet = new PublicKey(WALLET);
  const d = Buffer.alloc(40); Buffer.from('bb64facc31c4af14', 'hex').copy(d, 0);
  d.writeBigUInt64LE(inAmount, 8); d.writeBigUInt64LE(quotedOut, 16); d.writeUInt16LE(slippage, 24);
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
    new TransactionInstruction({ programId: new PublicKey(params.programs.jupiter), keys: [{ pubkey: wallet, isSigner: true, isWritable: true }], data: d }),
    ...extra,
  ];
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: wallet, recentBlockhash: pk().toBase58(), instructions: ixs }).compileToV0Message());
  return {
    buildId: 'x', kind: 'trade', transactions: [{ transaction: b64(tx), signers: [WALLET], lastValidBlockHeight: 1, size: 1 }],
    simulation: { ok: true }, intent: { wallet: WALLET, mint: COIN, side: 'buy', pay: 'WXMR', amount: '1000', slippageBps: 100, step: 1 },
    expected: { inputMint: WXMR_MINT, outputMint: COIN, inAmount: '1000', outAmount: String(quotedOut), minOut: String(minOut) }, next: null,
  };
}

test('trade: Jupiter amount, slippage and minimum are read from the instruction itself', async () => {
  const request = { wallet: WALLET, mint: COIN, side: 'buy', amount: '1000', slippageBps: 100 };
  assert.deepEqual((await verify(tradeBuild(), { kind: 'trade', request, params, web3 })).problems, []);
  for (const [opts, re] of [
    [{ inAmount: 5000n }, /input amount differs/],
    [{ slippage: 500 }, /slippage is above/],
    [{ minOut: 1999n }, /below the build's minimum/],
    [{ extra: [new TransactionInstruction({ programId: TOKEN_PROGRAM_ID, keys: [{ pubkey: pk(), isSigner: false, isWritable: true }], data: Buffer.from([4]) })] }, /unexpected token instruction/],
  ]) {
    const r = await verify(tradeBuild(opts), { kind: 'trade', request, params, web3 });
    assert.ok(r.problems.some((p) => re.test(p)), `${re}: ${JSON.stringify(r.problems)}`);
  }
});

test('verify never throws on garbage and explains why', async () => {
  const r = await verify({ kind: 'claim', transactions: [{ transaction: '!!', signers: [] }] }, { kind: 'claim', request: { wallet: WALLET, mint: COIN }, params, web3 });
  assert.equal(r.ok, false); assert.ok(r.problems.length);
  const r2 = await verify({}, { kind: 'claim', request: { wallet: WALLET }, params });
  assert.match(r2.problems[0], /pass @solana\/web3.js/);
});
