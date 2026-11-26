import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Keypair, PublicKey, SystemProgram, ComputeBudgetProgram, VersionedTransaction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { PUMP_PROGRAM_ID, GLOBAL_PDA, QUOTE_CONTROL_PDA, bondingCurvePda } from '@pump-fun/pump-sdk';
import { createV1 } from '../../server/api-v1/router.mjs';
import { createLimiter, LIMITS } from '../../server/api-v1/limits.mjs';
import { coinAuthority } from '../../shared/vault.js';
import { VAULT, LAUNCH_FEE_LAMPORTS } from '../../shared/fees.js';
import { WXMR_MINT } from '../../shared/chain.js';

const pk = () => Keypair.generate().publicKey;
const WALLET = pk().toBase58();
const OTHER = pk().toBase58();
const VAULT_ID = new PublicKey(VAULT.programId);
const BLOCKHASH = pk().toBase58();

let mint, mode, existing, vaultDeployed, liveFeeCap;
const conn = {
  getMultipleAccountsInfo: async (keys) => keys.map((k) => {
    const s = k.toBase58();
    if (s === mint) return existing ? { owner: TOKEN_2022_PROGRAM_ID, data: Buffer.alloc(82), lamports: 1, executable: false } : null;
    if (s === VAULT.programId) return vaultDeployed ? { owner: new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'), data: Buffer.alloc(36), lamports: 1, executable: true } : null;
    if (s === GLOBAL_PDA.toBase58() || s === QUOTE_CONTROL_PDA.toBase58()) return { owner: PUMP_PROGRAM_ID, data: Buffer.alloc(8), lamports: 1, executable: false };
    if (s === WALLET) return { owner: SystemProgram.programId, data: Buffer.alloc(0), lamports: 1_000_000_000, executable: false };
    return null;
  }),
  getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 55 }),
  simulateTransaction: async (tx, opts) => {
    if (mode === 'err') return { value: { err: 'InsufficientFundsForRent', logs: [] } };
    const coin = coinAuthority(VAULT.programId, mint);
    const curve = Buffer.alloc(166);
    (mode === 'creator' ? pk() : coin).toBuffer().copy(curve, 49);
    (mode === 'quote' ? pk() : new PublicKey(WXMR_MINT)).toBuffer().copy(curve, 83);
    curve.writeBigUInt64LE(mode === 'fee' ? 200n : 100n, 115);
    const rec = Buffer.alloc(72); new PublicKey(mint).toBuffer().copy(rec, 0); new PublicKey(mode === 'payee' ? OTHER : lastPayee).toBuffer().copy(rec, 32);
    const enc = (b) => [b.toString('base64'), 'base64'];
    const byKey = {
      [WALLET]: { lamports: 1_000_000_000 - 18_000_000 - (mode === 'pricey' ? 50_000_000 : 0), owner: SystemProgram.programId.toBase58(), data: enc(Buffer.alloc(0)) },
      [mint]: { lamports: 1, owner: (mode === 'mint' ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID).toBase58(), data: enc(Buffer.alloc(82)) },
      [bondingCurvePda(mint).toBase58()]: { lamports: 1, owner: PUMP_PROGRAM_ID.toBase58(), data: enc(curve) },
      [coin.toBase58()]: mode === 'record' ? null : { lamports: 1, owner: VAULT.programId, data: enc(rec) },
    };
    return { value: { err: null, logs: [], unitsConsumed: 158_486, accounts: opts.accounts.addresses.map((a) => byKey[a] ?? null) } };
  },
};
let lastPayee = WALLET;

let server, tight, base, tightBase;
before(async () => {
  const deps = { rpc: () => conn, decodeGlobal: () => ({ maxConfigurableCreatorFeeBps: liveFeeCap }), resolveQuote: async () => ({ quoteTokenProgram: TOKEN_PROGRAM_ID }), secret: 'z'.repeat(32) };
  const loose = createV1({ limiter: createLimiter({ limits: { ...LIMITS, launch: { windowSeconds: 3600, anon: 999, keyed: 999 } } }), deps, log: () => {} });
  const strict = createV1({ deps, log: () => {} });
  server = createServer((q, r) => loose(q, r, new URL(q.url, 'http://x')));
  tight = createServer((q, r) => strict(q, r, new URL(q.url, 'http://x')));
  await Promise.all([server, tight].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
  tightBase = `http://127.0.0.1:${tight.address().port}/api/v1`;
});
after(() => { server.close(); tight.close(); });
beforeEach(() => { mint = pk().toBase58(); mode = 'ok'; existing = false; vaultDeployed = true; lastPayee = WALLET; liveFeeCap = 100n; });
const req = (extra = {}) => ({ wallet: WALLET, mint, name: 'Test Coin', symbol: 'TEST', uri: 'https://example.com/meta.json', ...extra });
const post = async (body, at = base) => {
  const r = await fetch(at + '/launch/build', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, headers: r.headers, body: await r.json() };
};

test('POST /launch/build: creator is the vault PDA, fee to treasury, two signers, simulated', async () => {
  const r = await post(req());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const b = r.body;
  assert.equal(b.kind, 'launch');
  assert.deepEqual(b.transactions[0].signers, [WALLET, mint]);
  const coin = coinAuthority(VAULT.programId, mint).toBase58();
  assert.equal(b.expected.creator, coin);
  assert.equal(b.expected.payee, WALLET); assert.equal(b.expected.payeeKind, 'wallet');
  assert.equal(b.expected.creatorFeeBps, 100);
  assert.equal(b.simulation.solCostLamports, '18000000');
  const tx = VersionedTransaction.deserialize(Buffer.from(b.transactions[0].transaction, 'base64'));
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  assert.deepEqual(keys.slice(0, 2), [WALLET, mint]);
  assert.equal(tx.message.header.numRequiredSignatures, 2);
  const CB = ComputeBudgetProgram.programId.toBase58();
  assert.deepEqual(tx.message.compiledInstructions.map((ix) => keys[ix.programIdIndex]), [CB, CB, PUMP_PROGRAM_ID.toBase58(), VAULT.programId, SystemProgram.programId.toBase58()]);
  const fee = tx.message.compiledInstructions[4];
  assert.equal(keys[fee.accountKeyIndexes[1]], VAULT.wallets.treasury);
  assert.equal(Buffer.from(fee.data).readBigUInt64LE(4), BigInt(LAUNCH_FEE_LAMPORTS));
  const reg = tx.message.compiledInstructions[3];
  assert.equal(Buffer.from(reg.data)[0], 4);
  assert.equal(new PublicKey(Buffer.from(reg.data).subarray(1, 33)).toBase58(), WALLET);
});

test('launch payee: another wallet is recorded; unconfigured or program payees are refused', async () => {
  lastPayee = OTHER;
  const r = await post(req({ payee: { kind: 'wallet', address: OTHER } }));
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.expected.payee, OTHER);
  assert.equal((await post(req({ payee: { kind: 'holders' } }))).status, 400);
  assert.equal((await post(req({ payee: { kind: 'wallet', address: coinAuthority(VAULT.programId, mint).toBase58() } }))).status, 400);
  assert.equal((await post(req({ payee: { kind: 'wallet', address: OTHER, extra: 1 } }))).status, 400);
});

test('launch input validation', async () => {
  const pda = coinAuthority(VAULT.programId, pk()).toBase58();
  for (const [bad, code] of [
    [{ mint: WALLET }, 400], [{ mint: pda }, 400], [{ name: 'x'.repeat(33) }, 400], [{ name: '' }, 400],
    [{ symbol: 'test' }, 400], [{ symbol: 'TOOLONGSYMB' }, 400], [{ uri: 'http://example.com/m.json' }, 400],
    [{ uri: 'https://example.com/' + 'a'.repeat(200) }, 400], [{ uri: 'https://exa mple.com' }, 400],
    [{ quote: 'wsol' }, 501], [{ quote: 'usdc' }, 400], [{ description: 'hi' }, 400],
  ]) {
    const r = await post(req(bad));
    assert.equal(r.status, code, JSON.stringify(bad));
  }
});

test('launch gates: existing mint, splitter not deployed', async () => {
  existing = true;
  let r = await post(req());
  assert.equal(r.status, 400); assert.match(r.body.error.message, /already exists/);
  existing = false; vaultDeployed = false;
  r = await post(req());
  assert.equal(r.status, 503); assert.match(r.body.error.message, /not deployed/);
});

test('launch refuses when simulation disagrees with the intent', async () => {
  for (const [m, re] of [
    ['err', /enough SOL|Simulation failed/], ['creator', /creator is not the vault PDA/], ['quote', /quote is not wXMR/],
    ['fee', /creator fee is not 100 bps/], ['mint', /Token-2022 mint/], ['record', /register the coin/], ['payee', /requested payee/],
    ['pricey', /above the limit/],
  ]) {
    mode = m;
    const r = await post(req());
    assert.equal(r.status, 422, m); assert.match(r.body.error.message, re, m);
  }
});

test('launch has its own tight rate limit (3 per hour without a key)', async () => {
  const statuses = [];
  for (let i = 0; i < 4; i++) { mint = pk().toBase58(); statuses.push((await post(req(), tightBase)).status); }
  assert.deepEqual(statuses, [200, 200, 200, 429]);
});

test('launch API refuses a reduced or unreadable live cap and caller fee overrides', async () => {
  for (const cap of [50n, 0n, 'bad', undefined]) {
    liveFeeCap = cap;
    const r = await post(req());
    assert.equal(r.status, 503);
    assert.match(r.body.error.message, /creator fee limit/);
    assert.equal(r.body.transactions, undefined);
  }
  liveFeeCap = 100n;
  assert.equal((await post(req({ creatorFeeBps: 200 }))).status, 400);
});
