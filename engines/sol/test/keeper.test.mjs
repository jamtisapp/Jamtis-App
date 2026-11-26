import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { PUMP_SDK, canonicalPumpPoolPdaWithQuote, creatorVaultPda } from 'pump-sdk-v4';
import {
  runKeeper, planCoin, collectIx, canonicalPool, configAddress, bondingCurve, pumpCreatorVault, PUMP_PROGRAM_ID,
  prepareHolderPayouts, systemHolders,
} from '../server/keeper.mjs';
import { coinAuthority } from '../shared/vault.js';
import { splitAmounts } from '../shared/builder.js';

const PROGRAM = new PublicKey('3zRgReVhKv6VwUjZi45ubHQ68YtnUREWpohvKDumNWR4');
const WXMR = new PublicKey('WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp');
const T22 = new PublicKey('5urtZSdyA4NreUvNatq4ZV14djo5ohuWNG415YxBpump');
const key = () => Keypair.generate().publicKey;
const wallets = { liquidity: key(), buyback: key(), platform: key() };
const payer = key();

function configData() {
  const d = Buffer.alloc(264);
  key().toBuffer().copy(d, 0);
  [80, 50, 50, 20].forEach((v, i) => d.writeUInt16LE(v, 32 + i * 2));
  wallets.liquidity.toBuffer().copy(d, 40); wallets.buyback.toBuffer().copy(d, 72); wallets.platform.toBuffer().copy(d, 104);
  return d;
}
function curveData(creator, quoteMint, { complete = false, fee = 300n, bucket = 0n } = {}) {
  const d = Buffer.alloc(150);
  d[48] = complete ? 1 : 0; creator.toBuffer().copy(d, 49); quoteMint.toBuffer().copy(d, 83); d.writeBigUInt64LE(fee, 115); d.writeBigUInt64LE(bucket, 125);
  return d;
}
function tokenAccount(mint, owner, amount) {
  const d = Buffer.alloc(165); mint.toBuffer().copy(d, 0); owner.toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = 1;
  return d;
}

/** A fake RPC holding a map of accounts. Records every simulated transaction; has no send method at all. */
function fakeChain({ mint, quoteMint = WXMR, quoteOwner = TOKEN_PROGRAM_ID, creator, fees = 22752762085n, existing = 'payee+platform', bucket = 0n }) {
  const coin = coinAuthority(PROGRAM, mint);
  const payee = key();
  const rec = Buffer.alloc(72); mint.toBuffer().copy(rec, 0); payee.toBuffer().copy(rec, 32);
  const vault = pumpCreatorVault(coin);
  const accounts = new Map([
    [configAddress(PROGRAM).toBase58(), { owner: PROGRAM, data: configData(), lamports: 1 }],
    [coin.toBase58(), { owner: PROGRAM, data: rec, lamports: 1 }],
    [bondingCurve(mint).toBase58(), { owner: PUMP_PROGRAM_ID, data: curveData(creator || coin, quoteMint, { bucket }), lamports: 1 }],
    [quoteMint.toBase58(), { owner: quoteOwner, data: Buffer.alloc(82), lamports: 1 }],
    [getAssociatedTokenAddressSync(quoteMint, vault, true, quoteOwner).toBase58(), { owner: quoteOwner, data: tokenAccount(quoteMint, vault, fees), lamports: 1 }],
  ]);
  if (existing.includes('payee')) accounts.set(getAssociatedTokenAddressSync(quoteMint, payee, true).toBase58(), { owner: TOKEN_PROGRAM_ID, data: tokenAccount(quoteMint, payee, 0n), lamports: 1 });
  if (existing.includes('platform')) accounts.set(getAssociatedTokenAddressSync(quoteMint, wallets.platform, true).toBase58(), { owner: TOKEN_PROGRAM_ID, data: tokenAccount(quoteMint, wallets.platform, 0n), lamports: 1 });
  const simulated = [];
  return {
    coin, payee, simulated,
    async getMultipleAccountsInfo(keys) { return keys.map((k) => accounts.get(new PublicKey(k).toBase58()) || null); },
    async getLatestBlockhash() { return { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1 }; },
    async simulateTransaction(tx, opts) { assert.equal(opts.sigVerify, false); simulated.push(tx); return { value: { err: null, unitsConsumed: 80544 } }; },
  };
}

test('collect is byte-identical to pump-sdk 4.0.0 collect_creator_fee_v2 with the coin PDA as creator', async () => {
  const coin = coinAuthority(PROGRAM, key());
  const pump = await PUMP_SDK.offlinePumpProgram.methods.collectCreatorFeeV2().accountsPartial({ creator: coin, quoteMint: WXMR, quoteTokenProgram: TOKEN_PROGRAM_ID, creatorVault: creatorVaultPda(coin) }).instruction();
  const ours = collectIx({ programId: PROGRAM, coin, quoteMint: WXMR });
  assert.deepEqual(Buffer.from(ours.data), Buffer.from([7]));
  assert.equal(ours.keys.length, pump.keys.length);
  ours.keys.forEach((k, i) => { assert.ok(k.pubkey.equals(pump.keys[i].pubkey), `account ${i}`); assert.equal(k.isWritable, pump.keys[i].isWritable, `writable ${i}`); assert.equal(k.isSigner, false); });
  assert.ok(pumpCreatorVault(coin).equals(creatorVaultPda(coin)));
});

test('canonical PumpSwap pool matches the pump SDK derivation', () => {
  const mint = new PublicKey('87sezD3dkRJfmVtJfFivMKTjd4afSDahTjq664Yapump');
  assert.ok(canonicalPool(mint, WXMR).equals(canonicalPumpPoolPdaWithQuote(mint, WXMR)));
  assert.equal(canonicalPool(mint, WXMR).toBase58(), 'CbwvedazheCNb1foNak2HA1vW1wPDqFUFQurgHvV7Tgp');
});

test('dry-run plans ATAs + collect + distribute, predicts the exact split and only simulates', async () => {
  const mint = key();
  const chain = fakeChain({ mint });
  const [row] = await runKeeper({ conn: chain, programId: PROGRAM, coins: [mint.toBase58()], feePayer: payer });
  assert.equal(row.skip, null);
  assert.deepEqual(row.steps, ['create coin PDA token account', 'create liquidity token account', 'create buyback token account', 'collect curve fees', 'distribute']);
  assert.deepEqual(row.expected, splitAmounts(22752762085n, { program: 1 }));
  assert.equal(row.expected.deployer, 9101104834n);
  assert.equal(row.simulation.err, null);
  assert.equal(row.unsignedTransaction, undefined);
  assert.equal(chain.simulated.length, 1);
  assert.ok(!('sendTransaction' in chain));
});

test('prepare returns an unsigned transaction whose only signer is the fee payer', async () => {
  const mint = key();
  const chain = fakeChain({ mint });
  const [row] = await runKeeper({ conn: chain, programId: PROGRAM, coins: [mint], feePayer: payer, mode: 'prepare' });
  const tx = VersionedTransaction.deserialize(Buffer.from(row.unsignedTransaction, 'base64'));
  assert.equal(tx.message.header.numRequiredSignatures, 1);
  assert.ok(tx.message.staticAccountKeys[0].equals(payer));
  assert.ok(tx.signatures.every((s) => s.every((b) => b === 0)), 'nothing is signed');
  // The fee money only moves to the four recorded buckets.
  const dist = tx.message.compiledInstructions.at(-1);
  const keys = dist.accountKeyIndexes.map((i) => tx.message.staticAccountKeys[i]);
  assert.ok(tx.message.staticAccountKeys[dist.programIdIndex].equals(PROGRAM));
  assert.ok(keys[4].equals(getAssociatedTokenAddressSync(WXMR, chain.payee, true)));
  assert.ok(keys[5].equals(getAssociatedTokenAddressSync(WXMR, wallets.liquidity, true)));
  assert.ok(keys[6].equals(getAssociatedTokenAddressSync(WXMR, wallets.buyback, true)));
  assert.ok(keys[7].equals(getAssociatedTokenAddressSync(WXMR, wallets.platform, true)));
});

test('the keeper refuses to send and skips coins it cannot split', async () => {
  await assert.rejects(runKeeper({ conn: {}, programId: PROGRAM, coins: [], feePayer: payer, mode: 'send' }), /never sends/);
  const m1 = key();
  assert.match((await planCoin({ conn: fakeChain({ mint: m1, quoteMint: T22, quoteOwner: TOKEN_2022_PROGRAM_ID }), programId: PROGRAM, mint: m1, feePayer: payer })).skip, /Token-2022/);
  const m2 = key();
  assert.match((await planCoin({ conn: fakeChain({ mint: m2, creator: key() }), programId: PROGRAM, mint: m2, feePayer: payer })).skip, /not the vault coin PDA/);
  const m3 = key();
  const r = await planCoin({ conn: fakeChain({ mint: m3, fees: 0n }), programId: PROGRAM, mint: m3, feePayer: payer });
  assert.equal(r.skip, 'nothing to collect');
  assert.equal(r.instructions.length, 0);
});

test('fees left on the curve by v3 trades are swept before collect and counted in the split', async () => {
  const mint = key();
  const chain = fakeChain({ mint, fees: 0n, bucket: 1_000_000n });
  const plan = await planCoin({ conn: chain, programId: PROGRAM, mint, feePayer: payer });
  assert.equal(plan.skip, null);
  assert.deepEqual(plan.steps.slice(-3), ['sweep curve creator fees', 'collect curve fees', 'distribute']);
  assert.equal(plan.pending.unsweptCurve, 1_000_000n); assert.equal(plan.pending.curve, 1_000_000n);
  assert.deepEqual(plan.expected, splitAmounts(1_000_000n, { program: 1 }));
  const sweep = plan.instructions.find((ix) => ix.programId.equals(PUMP_PROGRAM_ID));
  const ref = await PUMP_SDK.sweepCreatorFeeInstruction({ payer, mint, creator: chain.coin, quoteMint: WXMR, quoteTokenProgram: TOKEN_PROGRAM_ID });
  assert.deepEqual(Buffer.from(sweep.data), Buffer.from(ref.data));
  assert.deepEqual(sweep.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), ref.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]));
  const idx = (pred) => plan.instructions.findIndex(pred);
  assert.ok(idx((ix) => ix.programId.equals(PUMP_PROGRAM_ID)) < idx((ix) => ix.programId.equals(PROGRAM) && ix.data[0] === 7), 'sweep comes before collect');
});

test('an empty curve bucket adds no sweep', async () => {
  const mint = key();
  const plan = await planCoin({ conn: fakeChain({ mint }), programId: PROGRAM, mint, feePayer: payer });
  assert.ok(!plan.steps.includes('sweep curve creator fees'));
  assert.equal(plan.pending.unsweptCurve, 0n);
});

test('holder payouts are prepared for the creator to sign, in small batches, excluding pump accounts', () => {
  const creator = key(), mint = key();
  const holders = Array.from({ length: 13 }, (_, i) => ({ owner: key().toBase58(), amount: BigInt(1000 + i) }));
  holders.push({ owner: creator.toBase58(), amount: 10_000_000n });
  const exclude = systemHolders({ mint, quoteMint: WXMR });
  holders.push({ owner: exclude[0], amount: 900_000_000n });
  const r = prepareHolderPayouts({ creator, quoteMint: WXMR, quoteDecimals: 12, holders, pool: 1_000_000n, exclude });
  assert.equal(r.signer, creator.toBase58());
  assert.equal(r.payouts.length, 13);
  assert.ok(!r.payouts.some((p) => p.owner === creator.toBase58() || p.owner === exclude[0]));
  assert.equal(r.batches.length, 3);
  assert.ok(r.paid <= 1_000_000n);
  for (const b of r.batches) for (const ix of b.instructions) for (const k of ix.keys) if (k.isSigner) assert.ok(k.pubkey.equals(creator));
});
