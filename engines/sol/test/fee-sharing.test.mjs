import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction, SystemProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PUMP_PROGRAM_ID, PUMP_AMM_PROGRAM_ID, PUMP_FEE_PROGRAM_ID, feeSharingConfigPda, bondingCurvePda } from 'pump-sdk-v4';
import { validateFeeShares, sharingEditable, sharesSummary, MAX_SHAREHOLDERS, FeeShareError } from '../shared/fee-sharing.js';
import { feeSharingInstructions, buildFeeSharing, feeSharingStatus, packFirstTransaction } from '../server/fee-sharing.mjs';

const WXMR = new PublicKey('WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp');
const key = () => Keypair.generate().publicKey;
const b58 = () => key().toBase58();
const ME = b58();
const UPDATE = '6ffb31064e4e6a12';

test('valid split: self + wallet + holders + Monero fund wallets resolve to addresses', () => {
  const holderRewards = b58(), donation = b58(), friend = b58();
  const out = validateFeeShares([
    { role: 'self', shareBps: 5000 }, { role: 'wallet', address: friend, shareBps: 2000 },
    { role: 'holders', shareBps: 2000 }, { role: 'moneroFund', shareBps: 1000 },
  ], { creator: ME, wallets: { holderRewards, donation } });
  assert.deepEqual(out.map((s) => [s.role, s.address, s.shareBps]), [['self', ME, 5000], ['wallet', friend, 2000], ['holders', holderRewards, 2000], ['moneroFund', donation, 1000]]);
  assert.match(sharesSummary(out, { creator: ME }), /^50\.00% your wallet, 20\.00% .+, 20\.00% holder rewards, 10\.00% the Monero General Fund wallet$/);
});

test('shares must sum to exactly 100%, be positive integers, at most 10 recipients, no duplicates', () => {
  const v = (shares, ctx = {}) => () => validateFeeShares(shares, { creator: ME, wallets: {}, ...ctx });
  assert.throws(v([]), /at least one/);
  assert.throws(v(null), /at least one/);
  assert.throws(v([{ role: 'self', shareBps: 9999 }]), /exactly 100\.00%/);
  assert.throws(v([{ role: 'self', shareBps: 6000 }, { role: 'wallet', address: b58(), shareBps: 4001 }]), /100\.01%/);
  assert.throws(v([{ role: 'self', shareBps: 10000 }, { role: 'wallet', address: b58(), shareBps: 0 }]), /above 0/);
  assert.throws(v([{ role: 'self', shareBps: 10000.5 }]), /whole number/);
  assert.throws(v([{ role: 'self', shareBps: '10000' }]), /whole number/);
  assert.throws(v([{ role: 'self', shareBps: -1 }, { role: 'wallet', address: b58(), shareBps: 10001 }]), /above 0/);
  const eleven = Array.from({ length: MAX_SHAREHOLDERS + 1 }, () => ({ role: 'wallet', address: b58(), shareBps: 1 }));
  assert.throws(v(eleven), /at most 10/);
  const ten = Array.from({ length: MAX_SHAREHOLDERS }, () => ({ role: 'wallet', address: b58(), shareBps: 1000 }));
  assert.equal(validateFeeShares(ten, { creator: ME }).length, 10);
  assert.throws(v([{ role: 'self', shareBps: 5000 }, { role: 'wallet', address: ME, shareBps: 5000 }]), /listed twice/);
  const dup = b58();
  assert.throws(v([{ role: 'wallet', address: dup, shareBps: 5000 }, { role: 'wallet', address: dup, shareBps: 5000 }]), /listed twice/);
  assert.throws(v([{ role: 'github', shareBps: 10000 }]), /unknown recipient type/);
});

test('addresses must be valid and must not be programs, the coin, or a burn address', () => {
  const v = (address, ctx = {}) => () => validateFeeShares([{ role: 'self', shareBps: 5000 }, { role: 'wallet', address, shareBps: 5000 }], { creator: ME, ...ctx });
  for (const a of ['', 'not-an-address', '0OIl' + 'x'.repeat(40), ME + 'x']) assert.throws(v(a), /valid Solana address/, a);
  for (const a of [SystemProgram.programId.toBase58(), PUBLIC_ZERO(), PUMP_PROGRAM_ID.toBase58(), PUMP_FEE_PROGRAM_ID.toBase58(), TOKEN_PROGRAM_ID.toBase58(), '1nc1nerator11111111111111111111111111111111']) assert.throws(v(a), /cannot receive fees/, a);
  const mint = b58();
  assert.throws(v(mint, { mint }), /cannot receive fees/);
  assert.throws(() => validateFeeShares([{ role: 'self', shareBps: 10000 }], { creator: 'nope' }), /Your wallet/);
});
function PUBLIC_ZERO() { return PublicKey.default.toBase58(); }

test('holders and Monero fund are refused until the pad wallets are set', () => {
  assert.throws(() => validateFeeShares([{ role: 'holders', shareBps: 10000 }], { creator: ME, wallets: { holderRewards: null } }), /Holder rewards are not switched on/);
  assert.throws(() => validateFeeShares([{ role: 'moneroFund', shareBps: 10000 }], { creator: ME, wallets: { donation: null } }), /Monero General Fund payout is not set up/);
  // Default: the live VAULT.wallets, where both are unset today.
  assert.throws(() => validateFeeShares([{ role: 'holders', shareBps: 10000 }], { creator: ME }), FeeShareError);
});

test('lock state follows pump: v1 is final, v2 is final once admin is revoked, no config is editable', () => {
  assert.equal(sharingEditable(null), true);
  assert.equal(sharingEditable({ version: 1, adminRevoked: false }), false);
  assert.equal(sharingEditable({ version: 2, adminRevoked: true }), false);
  assert.equal(sharingEditable({ version: 2, adminRevoked: false }), true);
});

const fresh = (wallet, extra = {}) => ({ complete: false, creator: new PublicKey(wallet), quoteMint: WXMR, unswept: 0n, ...extra });
function decodeUpdate(ix) {
  const d = Buffer.from(ix.data);
  assert.equal(d.subarray(0, 8).toString('hex'), UPDATE);
  const n = d.readUInt32LE(8);
  return Array.from({ length: n }, (_, i) => [new PublicKey(d.subarray(12 + i * 34, 44 + i * 34)).toBase58(), d.readUInt16LE(44 + i * 34)]);
}

test('new coin: [budget, creator ATA, create config, update shares], shares encoded exactly as chosen', async () => {
  const wallet = key(), mint = key(), friend = b58();
  const r = await feeSharingInstructions({ wallet, mint, curve: fresh(wallet), quoteTokenProgram: TOKEN_PROGRAM_ID, sharingConfig: null, shares: [{ role: 'self', shareBps: 7000 }, { role: 'wallet', address: friend, shareBps: 3000 }], wallets: {} });
  assert.deepEqual(r.steps, ['create fee sharing config', 'set shares (locks the split)']);
  const programs = r.instructions.map((ix) => ix.programId.toBase58());
  assert.deepEqual(programs.slice(2), ['ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', PUMP_FEE_PROGRAM_ID.toBase58(), PUMP_FEE_PROGRAM_ID.toBase58()]);
  assert.deepEqual(decodeUpdate(r.instructions.at(-1)), [[wallet.toBase58(), 7000], [friend, 3000]]);
  assert.equal(r.sharingConfig, feeSharingConfigPda(mint).toBase58());
  for (const ix of r.instructions) for (const k of ix.keys) if (k.isSigner) assert.ok(k.pubkey.equals(wallet), 'only the creator signs');
});

test('un-swept curve and pool fees are swept first (6095 / 6081 / 6033), in that order', async () => {
  const wallet = key(), mint = key();
  const pool = Buffer.alloc(300); wallet.toBuffer().copy(pool, 211); pool.writeBigUInt64LE(77n, 279);
  const r = await feeSharingInstructions({ wallet, mint, curve: fresh(wallet, { complete: true, unswept: 55n }), quoteTokenProgram: TOKEN_PROGRAM_ID, sharingConfig: null, poolData: pool, shares: [{ role: 'self', shareBps: 10000 }] });
  assert.deepEqual(r.steps, ['sweep curve creator fees', 'sweep pool creator fees', 'create fee sharing config', 'set shares (locks the split)']);
  const p = r.instructions.map((ix) => ix.programId.toBase58());
  assert.ok(p.indexOf(PUMP_PROGRAM_ID.toBase58()) < p.indexOf(PUMP_AMM_PROGRAM_ID.toBase58()));
  assert.ok(p.indexOf(PUMP_AMM_PROGRAM_ID.toBase58()) < p.indexOf(PUMP_FEE_PROGRAM_ID.toBase58()));
});

test('refuses: locked config, someone else\'s coin, wrong admin, the sharing PDA or curve as recipient', async () => {
  const wallet = key(), mint = key();
  const base = { wallet, mint, quoteTokenProgram: TOKEN_PROGRAM_ID, shares: [{ role: 'self', shareBps: 10000 }] };
  await assert.rejects(feeSharingInstructions({ ...base, curve: fresh(feeSharingConfigPda(mint)), sharingConfig: { version: 2, adminRevoked: true, admin: wallet, shareholders: [] } }), /already set and locked/);
  await assert.rejects(feeSharingInstructions({ ...base, curve: fresh(feeSharingConfigPda(mint)), sharingConfig: { version: 1, adminRevoked: false, admin: wallet, shareholders: [] } }), /locked/);
  await assert.rejects(feeSharingInstructions({ ...base, curve: fresh(key()), sharingConfig: null }), /Only the coin's creator/);
  await assert.rejects(feeSharingInstructions({ ...base, curve: fresh(feeSharingConfigPda(mint)), sharingConfig: { version: 2, adminRevoked: false, admin: key(), shareholders: [] } }), /Only the fee-sharing admin/);
  for (const bad of [feeSharingConfigPda(mint), bondingCurvePda(mint), mint]) {
    await assert.rejects(feeSharingInstructions({ ...base, curve: fresh(wallet), sharingConfig: null, shares: [{ role: 'self', shareBps: 5000 }, { role: 'wallet', address: bad.toBase58(), shareBps: 5000 }] }), /cannot receive fees/);
  }
});

test('an existing, still-editable config: no second create, its own shareholders are current', async () => {
  const wallet = key(), mint = key(), holder = key();
  const r = await feeSharingInstructions({ wallet, mint, curve: fresh(feeSharingConfigPda(mint)), quoteTokenProgram: TOKEN_PROGRAM_ID, sharingConfig: { version: 2, adminRevoked: false, admin: wallet, shareholders: [{ address: holder, shareBps: 10000 }] }, shares: [{ role: 'self', shareBps: 10000 }] });
  assert.ok(!r.steps.includes('create fee sharing config'));
  const ataIx = r.instructions.find((ix) => ix.programId.toBase58() === 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  assert.ok(ataIx.keys[2].pubkey.equals(holder));
});

test('ten recipients fit one transaction on a fresh coin; with sweeps the work splits in order, split set last', async () => {
  const wallet = key(), mint = key(), blockhash = key().toBase58();
  const shares = [{ role: 'self', shareBps: 1000 }, ...Array.from({ length: 9 }, () => ({ role: 'wallet', address: b58(), shareBps: 1000 }))];
  const one = await feeSharingInstructions({ wallet, mint, curve: fresh(wallet), quoteTokenProgram: TOKEN_PROGRAM_ID, sharingConfig: null, shares });
  const p1 = packFirstTransaction({ payer: wallet, blockhash, budget: one.budget, groups: one.groups });
  assert.equal(p1.final, true);
  const size = new VersionedTransaction(new TransactionMessage({ payerKey: wallet, recentBlockhash: blockhash, instructions: p1.instructions }).compileToV0Message()).serialize().length;
  assert.ok(size <= 1232, String(size));
  // A v3 bucket to sweep pushes it over 1232 bytes: first transaction prepares, sets nothing.
  const swept = await feeSharingInstructions({ wallet, mint, curve: fresh(wallet, { unswept: 1n }), quoteTokenProgram: TOKEN_PROGRAM_ID, sharingConfig: null, shares });
  const p2 = packFirstTransaction({ payer: wallet, blockhash, budget: swept.budget, groups: swept.groups });
  assert.equal(p2.final, false);
  assert.deepEqual(p2.steps, ['create shareholder token accounts', 'sweep curve creator fees', 'create fee sharing config']);
  assert.ok(!p2.instructions.some((ix) => Buffer.from(ix.data).subarray(0, 8).toString('hex') === UPDATE));
  // Built again after it lands (config exists, bucket swept): the split, alone.
  const rest = await feeSharingInstructions({ wallet, mint, curve: fresh(feeSharingConfigPda(mint)), quoteTokenProgram: TOKEN_PROGRAM_ID, sharingConfig: { version: 2, adminRevoked: false, admin: wallet, shareholders: [{ address: wallet, shareBps: 10000 }] }, shares });
  const p3 = packFirstTransaction({ payer: wallet, blockhash, budget: rest.budget, groups: rest.groups });
  assert.equal(p3.final, true);
  assert.equal(decodeUpdate(p3.instructions.at(-1)).length, 10);
});

test('online builder reads chain, simulates, refuses non-wXMR coins and simulation errors; status reports lock state', async () => {
  const wallet = key(), mint = key();
  const curve = Buffer.alloc(166); wallet.toBuffer().copy(curve, 49); WXMR.toBuffer().copy(curve, 83);
  const accounts = new Map([[bondingCurvePda(mint).toBase58(), { owner: PUMP_PROGRAM_ID, data: curve }], [WXMR.toBase58(), { owner: TOKEN_PROGRAM_ID, data: Buffer.alloc(82) }]]);
  let simErr = null;
  const conn = {
    getMultipleAccountsInfo: async (keys) => keys.map((k) => accounts.get(k.toBase58()) ?? null),
    getLatestBlockhash: async () => ({ blockhash: key().toBase58(), lastValidBlockHeight: 9 }),
    simulateTransaction: async (tx, o) => { assert.equal(o.sigVerify, false); return { value: { err: simErr, unitsConsumed: 1 } }; },
  };
  const ok = await buildFeeSharing(conn, { wallet: wallet.toBase58(), mint: mint.toBase58(), shares: [{ role: 'self', shareBps: 10000 }] });
  const tx = VersionedTransaction.deserialize(Buffer.from(ok.transaction, 'base64'));
  assert.ok(tx.message.staticAccountKeys[0].equals(wallet)); assert.equal(tx.message.header.numRequiredSignatures, 1);
  assert.equal(ok.locksAfter, true); assert.equal(ok.final, true);
  simErr = { InstructionError: [4, { Custom: 6095 }] };
  await assert.rejects(buildFeeSharing(conn, { wallet: wallet.toBase58(), mint: mint.toBase58(), shares: [{ role: 'self', shareBps: 10000 }] }), /would reject/);
  const other = Buffer.from(curve); key().toBuffer().copy(other, 83); accounts.set(bondingCurvePda(mint).toBase58(), { owner: PUMP_PROGRAM_ID, data: other });
  await assert.rejects(buildFeeSharing(conn, { wallet: wallet.toBase58(), mint: mint.toBase58(), shares: [{ role: 'self', shareBps: 10000 }], allowAnyQuote: true }), /wXMR-quoted coins only/);
  await assert.rejects(buildFeeSharing(conn, { wallet: wallet.toBase58(), mint: key().toBase58(), shares: [] }), /No pump.fun bonding curve/);
  const s = await feeSharingStatus(conn, mint.toBase58());
  assert.equal(s.sharing, false); assert.equal(s.locked, false); assert.equal(s.creator, wallet.toBase58());
});
