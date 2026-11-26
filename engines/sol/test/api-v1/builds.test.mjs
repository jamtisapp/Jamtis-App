import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  Keypair, PublicKey, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction,
  TransactionInstruction, AddressLookupTableAccount,
} from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import { PUMP_PROGRAM_ID, bondingCurvePda, creatorVaultPda, ammCreatorVaultPda } from '@pump-fun/pump-sdk';
import { createV1 } from '../../server/api-v1/router.mjs';
import { createLimiter, LIMITS } from '../../server/api-v1/limits.mjs';
import { guardTransaction, COMPUTE_CAPS } from '../../server/api-v1/guard.mjs';
import { vaultConfigAddress, splitAmounts, decodeConfig } from '../../server/api-v1/vault-ix.mjs';
import { coinAuthority } from '../../shared/vault.js';
import { VAULT } from '../../shared/fees.js';
import { WXMR_MINT } from '../../shared/chain.js';

const WXMR = new PublicKey(WXMR_MINT);
const VAULT_ID = new PublicKey(VAULT.programId);
const pk = () => Keypair.generate().publicKey;
const WALLET = pk().toBase58();
const A = pk().toBase58(), B = pk().toBase58();
const PAYEE = pk().toBase58(), LIQ = pk().toBase58(), BUY = pk().toBase58(), PLAT = pk().toBase58();
const coinA = coinAuthority(VAULT.programId, A);
const ata = (owner) => getAssociatedTokenAddressSync(WXMR, new PublicKey(owner), true, TOKEN_PROGRAM_ID).toBase58();
const CREATOR_VAULT_ATA = ata(creatorVaultPda(coinA));
const POOL_VAULT_ATA = ata(ammCreatorVaultPda(coinA));
const FEE_ATA = ata(coinA);
const DEST = { deployer: ata(PAYEE), liquidity: ata(LIQ), buyback: ata(BUY), platform: ata(PLAT) };
const CONFIG = vaultConfigAddress(VAULT.programId).toBase58();
const BLOCKHASH = pk().toBase58();

function curve(creator) {
  const d = Buffer.alloc(166); d.writeBigUInt64LE(100n, 24); new PublicKey(creator).toBuffer().copy(d, 49); WXMR.toBuffer().copy(d, 83);
  return { owner: PUMP_PROGRAM_ID, data: d, lamports: 1 };
}
function tokenAcct(owner, amount) {
  const d = Buffer.alloc(165); WXMR.toBuffer().copy(d, 0); new PublicKey(owner).toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64);
  return { owner: TOKEN_PROGRAM_ID, data: d, lamports: 2_039_280 };
}
function configAcct() {
  const d = Buffer.alloc(264); pk().toBuffer().copy(d, 0);
  [80, 50, 50, 20].forEach((v, i) => d.writeUInt16LE(v, 32 + i * 2));
  [LIQ, BUY, PLAT].forEach((w, i) => new PublicKey(w).toBuffer().copy(d, 40 + i * 32));
  return { owner: VAULT_ID, data: d, lamports: 1 };
}
function record() {
  const d = Buffer.alloc(72); new PublicKey(A).toBuffer().copy(d, 0); new PublicKey(PAYEE).toBuffer().copy(d, 32);
  return { owner: VAULT_ID, data: d, lamports: 1 };
}

let chain, simMode, sims;
function setup({ vault = 1_000_000n, fee = 0n, pool = 0n } = {}) {
  chain = new Map();
  chain.set(WALLET, { owner: SystemProgram.programId, data: Buffer.alloc(0), lamports: 1_000_000_000 });
  chain.set(bondingCurvePda(A).toBase58(), curve(coinA));
  chain.set(bondingCurvePda(B).toBase58(), curve(pk()));
  chain.set(coinA.toBase58(), record());
  chain.set(CONFIG, configAcct());
  chain.set(CREATOR_VAULT_ATA, tokenAcct(creatorVaultPda(coinA), vault));
  chain.set(FEE_ATA, tokenAcct(coinA, fee));
  if (pool) chain.set(POOL_VAULT_ATA, tokenAcct(ammCreatorVaultPda(coinA), pool));
  // The payee has no wXMR account yet: the build must create it.
  chain.set(DEST.liquidity, tokenAcct(LIQ, 7n));
  chain.set(DEST.buyback, tokenAcct(BUY, 0n));
  chain.set(DEST.platform, tokenAcct(PLAT, 0n));
}
const conn = {
  getMultipleAccountsInfo: async (keys) => keys.map((k) => chain.get(k.toBase58()) ?? null),
  getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 123 }),
  simulateTransaction: async (tx, opts) => {
    sims.push(tx);
    if (simMode === 'err') return { value: { err: { InstructionError: [3, { Custom: 17 }] }, logs: ['Program log: NothingToDistribute'], accounts: null } };
    // A sweep in the transaction moves the curve's un-swept bucket into the creator vault first.
    const sweeps = tx.message.compiledInstructions.some((ix) => tx.message.staticAccountKeys[ix.programIdIndex].equals(PUMP_PROGRAM_ID));
    const bucket = sweeps ? Buffer.from(chain.get(bondingCurvePda(A).toBase58()).data).readBigUInt64LE(125) : 0n;
    const moved = (chain.get(CREATOR_VAULT_ATA) ? Buffer.from(chain.get(CREATOR_VAULT_ATA).data).readBigUInt64LE(64) : 0n) + bucket + Buffer.from(chain.get(FEE_ATA).data).readBigUInt64LE(64);
    const parts = splitAmounts(moved, { deployer: 80, liquidity: 50, buyback: 50, platform: 20 });
    if (simMode === 'skew') { parts.deployer += 1n; parts.liquidity -= 1n; }
    const owners = { [DEST.deployer]: ['deployer', PAYEE], [DEST.liquidity]: ['liquidity', LIQ], [DEST.buyback]: ['buyback', BUY], [DEST.platform]: ['platform', PLAT] };
    const accounts = opts.accounts.addresses.map((a) => {
      if (a === WALLET) {
        const creates = tx.message.compiledInstructions.filter((ix) => tx.message.staticAccountKeys[ix.programIdIndex].equals(ASSOCIATED_TOKEN_PROGRAM_ID)).length;
        return { lamports: 1_000_000_000 - 5000 - (simMode === 'pricey' ? 50_000_000 : 2_039_280 * creates), data: ['', 'base64'], owner: '11111111111111111111111111111111' };
      }
      const [bucket, owner] = owners[a];
      const prev = chain.get(a) ? Buffer.from(chain.get(a).data).readBigUInt64LE(64) : 0n;
      return { lamports: 2_039_280, data: [tokenAcct(owner, prev + parts[bucket]).data.toString('base64'), 'base64'], owner: TOKEN_PROGRAM_ID.toBase58() };
    });
    return { value: { err: null, logs: [], accounts, unitsConsumed: 91_000 } };
  },
};

let feePushImpl;
let server, base;
before(async () => {
  // Build class gets a distinctive high limit so many test calls fit and the header proves the class.
  const limiter = createLimiter({ limits: { ...LIMITS, build: { windowSeconds: 60, anon: 999, keyed: 999 } } });
  const handler = createV1({ limiter, deps: { rpc: () => conn, buildFeePush: (w) => feePushImpl(w), secret: 'x'.repeat(32) }, log: () => {} });
  server = createServer((req, res) => handler(req, res, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(() => server.close());
beforeEach(() => { setup(); simMode = 'ok'; sims = []; });
const post = async (p, body, headers = { 'content-type': 'application/json' }) => {
  const r = await fetch(base + p, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: r.status, headers: r.headers, body: await r.json() };
};
const decode = (b64) => VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));

test('decodeConfig matches the vault layout and the live split', () => {
  const c = decodeConfig(configAcct(), VAULT.programId);
  assert.deepEqual(c.split, { deployer: 80, liquidity: 50, buyback: 50, platform: 20 });
  assert.deepEqual(c.wallets, { liquidity: LIQ, buyback: BUY, platform: PLAT });
  assert.equal(CONFIG, 'Erv3eJcn8B8vQYd5kAjGBr6yCE6G6CyxjMgXjACwCZAw'); // mainnet config, read 2026-10-10
  assert.deepEqual(splitAmounts(1001n, c.split), { deployer: 400n, liquidity: 251n, buyback: 250n, platform: 100n });
});

test('POST /claim/build returns one guarded, simulated, unsigned transaction', async () => {
  const r = await post('/claim/build', { wallet: WALLET, mint: A });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.headers.get('x-ratelimit-limit'), '999');
  const b = r.body;
  assert.equal(b.kind, 'claim');
  assert.match(b.buildId, /^[A-Za-z0-9_-]{32}$/);
  assert.deepEqual(b.intent, { wallet: WALLET, mint: A });
  assert.equal(b.transactions.length, 1);
  const t = b.transactions[0];
  assert.deepEqual(t.signers, [WALLET]); assert.equal(t.lastValidBlockHeight, 123);
  const tx = decode(t.transaction);
  assert.ok(tx.signatures.every((s) => s.every((x) => x === 0)), 'signature slots are empty');
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  assert.equal(keys[0], WALLET);
  const programs = tx.message.compiledInstructions.map((ix) => keys[ix.programIdIndex]);
  const CB = ComputeBudgetProgram.programId.toBase58();
  assert.deepEqual(programs, [CB, CB, ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), VAULT.programId, VAULT.programId]);
  const [, , create, collect, distribute] = tx.message.compiledInstructions;
  assert.equal(keys[create.accountKeyIndexes[1]], DEST.deployer);
  assert.deepEqual([...collect.data], [7]);
  assert.deepEqual(collect.accountKeyIndexes.slice(0, 4).map((i) => keys[i]), [coinA.toBase58(), FEE_ATA, creatorVaultPda(coinA).toBase58(), CREATOR_VAULT_ATA]);
  assert.deepEqual([...distribute.data], [6]);
  assert.deepEqual(distribute.accountKeyIndexes.map((i) => keys[i]).slice(0, 8), [CONFIG, coinA.toBase58(), FEE_ATA, WXMR_MINT, DEST.deployer, DEST.liquidity, DEST.buyback, DEST.platform]);
  assert.deepEqual(b.expected.payouts.map((p) => [p.bucket, p.owner, p.amount]), [['deployer', PAYEE, '400000'], ['liquidity', LIQ, '250000'], ['buyback', BUY, '250000'], ['platform', PLAT, '100000']]);
  assert.equal(b.expected.total, '1000000');
  assert.deepEqual(b.expected.createsTokenAccounts, [DEST.deployer]);
  assert.equal(b.simulation.ok, true); assert.equal(b.simulation.solCostLamports, String(5000 + 2_039_280));
  assert.ok(Date.parse(b.expiresAt) > Date.now());
  const { readFileSync } = await import('node:fs');
  const spec = JSON.parse(readFileSync(new URL('../../docs/api/openapi.json', import.meta.url), 'utf8')).components.schemas.Build;
  for (const k of spec.required) assert.ok(k in b, `Build missing ${k}`);
  for (const k of spec.properties.transactions.items.required) assert.ok(k in t, `transaction missing ${k}`);
});

test('claim skips collect when only the coin PDA holds fees, and creates no accounts that exist', async () => {
  setup({ vault: 0n, fee: 500n });
  chain.set(DEST.deployer, tokenAcct(PAYEE, 0n));
  const r = await post('/claim/build', { wallet: WALLET, mint: A });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const tx = decode(r.body.transactions[0].transaction);
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  assert.deepEqual(tx.message.compiledInstructions.map((ix) => [...ix.data][0]).slice(2), [6]);
  assert.ok(!keys.includes(ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()));
  assert.deepEqual(r.body.expected.createsTokenAccounts, []);
});

test('claim refuses: nothing waiting, graduated-pool fees, foreign coin, unknown coin', async () => {
  setup({ vault: 0n });
  let r = await post('/claim/build', { wallet: WALLET, mint: A });
  assert.equal(r.status, 422); assert.match(r.body.error.message, /No fees are waiting/);
  setup({ vault: 0n, pool: 9n });
  r = await post('/claim/build', { wallet: WALLET, mint: A });
  assert.equal(r.status, 422); assert.match(r.body.error.message, /graduated pool cannot be claimed/);
  setup();
  r = await post('/claim/build', { wallet: WALLET, mint: B });
  assert.equal(r.status, 404); assert.match(r.body.error.message, /not launched through the pad/);
  r = await post('/claim/build', { wallet: WALLET, mint: pk().toBase58() });
  assert.equal(r.status, 404);
  assert.equal(sims.length, 0, 'nothing was simulated for refused builds');
});

test('claim sweeps fees v3 trades left on the curve before collect, and counts them', async () => {
  setup({ vault: 0n });
  chain.get(bondingCurvePda(A).toBase58()).data.writeBigUInt64LE(600_000n, 125);
  chain.set(DEST.deployer, tokenAcct(PAYEE, 0n));
  const r = await post('/claim/build', { wallet: WALLET, mint: A });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const tx = decode(r.body.transactions[0].transaction);
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const ixs = tx.message.compiledInstructions;
  assert.deepEqual(ixs.map((ix) => keys[ix.programIdIndex]).slice(2), [PUMP_PROGRAM_ID.toBase58(), VAULT.programId, VAULT.programId]);
  const sweep = ixs[2];
  assert.equal(Buffer.from(sweep.data).toString('hex'), '20f6bf3408c949ba');
  const sk = sweep.accountKeyIndexes.map((i) => keys[i]);
  assert.equal(sk[0], WALLET); assert.equal(sk[2], A); assert.equal(sk[3], WXMR_MINT);
  assert.equal(sk[9], creatorVaultPda(coinA).toBase58()); assert.equal(sk[10], CREATOR_VAULT_ATA);
  assert.deepEqual([...ixs[3].data], [7]);
  assert.equal(r.body.expected.sweptFromCurve, '600000');
  assert.equal(r.body.expected.total, '600000');
  assert.equal(r.body.simulation.ok, true);
});

test('claim with an empty curve bucket sends no sweep', async () => {
  const r = await post('/claim/build', { wallet: WALLET, mint: A });
  const tx = decode(r.body.transactions[0].transaction);
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  assert.ok(!keys.includes(PUMP_PROGRAM_ID.toBase58()) || tx.message.compiledInstructions.every((ix) => keys[ix.programIdIndex] !== PUMP_PROGRAM_ID.toBase58()));
  assert.equal(r.body.expected.sweptFromCurve, '0');
});

test('claim refuses when simulation fails, payouts drift from the split, or SOL cost is above the cap', async () => {
  simMode = 'err';
  let r = await post('/claim/build', { wallet: WALLET, mint: A });
  assert.equal(r.status, 422); assert.match(r.body.error.message, /Simulation failed/);
  simMode = 'skew';
  r = await post('/claim/build', { wallet: WALLET, mint: A });
  assert.equal(r.status, 422); assert.match(r.body.error.message, /do not match the on-chain split/);
  simMode = 'pricey';
  r = await post('/claim/build', { wallet: WALLET, mint: A });
  assert.equal(r.status, 422); assert.match(r.body.error.message, /above the limit/);
});

test('build input validation: fields, addresses, media type, JSON, size', async () => {
  assert.equal((await post('/claim/build', { wallet: WALLET, mint: A, payee: PAYEE })).body.error.code, 'invalid_param');
  assert.equal((await post('/claim/build', { wallet: 'nope', mint: A })).status, 400);
  assert.equal((await post('/claim/build', { wallet: WALLET, mint: WXMR_MINT })).status, 400);
  assert.equal((await post('/claim/build', [WALLET])).status, 400);
  assert.equal((await post('/claim/build', '{bad', { 'content-type': 'application/json' })).body.error.code, 'invalid_param');
  assert.equal((await post('/claim/build', 'wallet=x', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await post('/claim/build', JSON.stringify({ wallet: 'x'.repeat(70_000) }))).status, 413);
});

function pumpTx(payer, { extraProgram } = {}) {
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
    new TransactionInstruction({ programId: PUMP_PROGRAM_ID, keys: [{ pubkey: pk(), isSigner: false, isWritable: true }], data: Buffer.from([1, 2, 3]) }),
  ];
  if (extraProgram) ixs.push(new TransactionInstruction({ programId: extraProgram, keys: [], data: Buffer.alloc(0) }));
  return Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: BLOCKHASH, instructions: ixs }).compileToV0Message()).serialize()).toString('base64');
}

test('POST /fees/push/build wraps server/fees.mjs and pins programs and payer', async () => {
  feePushImpl = async (w) => ({ transaction: pumpTx(w), lastValidBlockHeight: 9, treasuryAta: 'T', waitingWxmr: '0.5', sweepCount: 1 });
  let r = await post('/fees/push/build', { wallet: WALLET });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.kind, 'feesPush'); assert.equal(r.body.expected.waitingWxmr, '0.5');
  feePushImpl = async (w) => ({ transaction: pumpTx(w, { extraProgram: pk() }), lastValidBlockHeight: 9 });
  r = await post('/fees/push/build', { wallet: WALLET });
  assert.equal(r.status, 422); assert.match(r.body.error.message, /is not allowed here/);
  feePushImpl = async () => ({ transaction: pumpTx(pk().toBase58()), lastValidBlockHeight: 9 });
  r = await post('/fees/push/build', { wallet: WALLET });
  assert.equal(r.status, 422); assert.match(r.body.error.message, /fee payer/);
});

test('fee push errors: known messages pass through, anything else is hidden', async () => {
  feePushImpl = async () => { throw new Error('No fees are waiting yet. Try again after more trades.'); };
  let r = await post('/fees/push/build', { wallet: WALLET });
  assert.equal(r.status, 422); assert.match(r.body.error.message, /No fees are waiting/);
  feePushImpl = async () => { throw Object.assign(new Error('No pad token is live right now.'), { status: 404 }); };
  assert.equal((await post('/fees/push/build', { wallet: WALLET })).status, 404);
  feePushImpl = async () => { throw new Error('fetch failed https://rpc.example/?api-key=SECRET'); };
  r = await post('/fees/push/build', { wallet: WALLET });
  assert.equal(r.status, 502); assert.doesNotMatch(JSON.stringify(r.body), /SECRET|rpc\.example/);
});

/* ---------------------------------------------------------------- guard unit tests */

const payer = pk();
const cb = (units = 100_000, price = 1000) => [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price })];
const build = (ixs, { alts } = {}) => new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: BLOCKHASH, instructions: ixs }).compileToV0Message(alts));
const CBID = ComputeBudgetProgram.programId.toBase58(), SYS = SystemProgram.programId.toBase58(), ATAP = ASSOCIATED_TOKEN_PROGRAM_ID.toBase58();
const rules = (extra = {}) => ({ payer: payer.toBase58(), signers: [payer.toBase58()], programs: new Set([CBID, SYS, ATAP]), writable: new Set(), ...extra });
const refused = (fn, re) => assert.throws(fn, (e) => e.code === 'refused' && re.test(e.message));

test('guard: compute budget must be explicit, single and under the caps', () => {
  assert.ok(guardTransaction(build(cb()), rules()).size > 0);
  refused(() => guardTransaction(build([cb()[0]]), rules()), /compute budget must be explicit/);
  refused(() => guardTransaction(build(cb(COMPUTE_CAPS.maxUnitLimit + 1)), rules()), /unit limit above the cap/);
  refused(() => guardTransaction(build(cb(1000, COMPUTE_CAPS.maxMicroLamportsPerUnit + 1)), rules()), /priority fee above the cap/);
  refused(() => guardTransaction(build([...cb(), cb()[0]]), rules()), /duplicate compute unit limit/);
  refused(() => guardTransaction(build([...cb(), ComputeBudgetProgram.requestHeapFrame({ bytes: 64 * 1024 })]), rules()), /unsupported compute budget/);
});

test('guard: payer, signers, programs, writable accounts, lookup tables', () => {
  const other = pk();
  refused(() => guardTransaction(build(cb()), rules({ payer: other.toBase58() })), /fee payer/);
  const signed = new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [{ pubkey: other, isSigner: true, isWritable: false }], data: Buffer.from([3, ...Buffer.alloc(8)]) });
  refused(() => guardTransaction(build([cb()[0], signed]), rules()), /unexpected signers/);
  refused(() => guardTransaction(build([...cb(), new TransactionInstruction({ programId: other, keys: [], data: Buffer.alloc(0) })]), rules()), /is not allowed here/);
  const w = pk();
  const touch = new TransactionInstruction({ programId: PUMP_PROGRAM_ID, keys: [{ pubkey: w, isSigner: false, isWritable: true }], data: Buffer.alloc(0) });
  const pr = rules({ programs: new Set([CBID, PUMP_PROGRAM_ID.toBase58()]) });
  refused(() => guardTransaction(build([...cb(), touch]), pr), /must not be writable/);
  assert.ok(guardTransaction(build([...cb(), touch]), { ...pr, writable: new Set([w.toBase58()]) }));
  const ro = new TransactionInstruction({ programId: PUMP_PROGRAM_ID, keys: [{ pubkey: w, isSigner: false, isWritable: false }], data: Buffer.alloc(0) });
  const alt = new AddressLookupTableAccount({ key: pk(), state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: [w] } });
  refused(() => guardTransaction(build([...cb(), ro], { alts: [alt] }), pr), /lookup tables/);
});

test('guard: SOL transfers and token-account creation only as declared', () => {
  const to = pk();
  const transfer = SystemProgram.transfer({ fromPubkey: payer, toPubkey: to, lamports: 10_000_000 });
  const wr = new Set([to.toBase58()]);
  assert.ok(guardTransaction(build([...cb(), transfer]), rules({ writable: wr, transfers: [{ to: to.toBase58(), lamports: 10_000_000n }] })));
  refused(() => guardTransaction(build([...cb(), transfer]), rules({ writable: wr, transfers: [{ to: to.toBase58(), lamports: 9n }] })), /undeclared account or amount/);
  refused(() => guardTransaction(build([...cb(), transfer]), rules({ writable: wr })), /undeclared account or amount/);
  refused(() => guardTransaction(build(cb()), rules({ transfers: [{ to: to.toBase58(), lamports: 1n }] })), /declared transfer is missing/);
  const owner = pk(), a = getAssociatedTokenAddressSync(WXMR, owner, true);
  const create = createAssociatedTokenAccountIdempotentInstruction(payer, a, owner, WXMR, TOKEN_PROGRAM_ID);
  const aw = new Set([a.toBase58()]);
  assert.ok(guardTransaction(build([...cb(), create]), rules({ writable: aw, ataCreates: [{ owner: owner.toBase58(), mint: WXMR_MINT, tokenProgram: TOKEN_PROGRAM_ID.toBase58() }] })));
  refused(() => guardTransaction(build([...cb(), create]), rules({ writable: aw })), /undeclared account/);
});
