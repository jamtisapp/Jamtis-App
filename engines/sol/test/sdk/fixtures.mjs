/* Mock chain + real v1 server for SDK tests. Builds come from the real server
 * code (router, guard, builders); only RPC and upstreams are faked. */
import { createServer } from 'node:http';
import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { PUMP_PROGRAM_ID, GLOBAL_PDA, QUOTE_CONTROL_PDA, bondingCurvePda, creatorVaultPda } from '@pump-fun/pump-sdk';
import { createV1 } from '../../server/api-v1/router.mjs';
import { createLimiter, LIMITS } from '../../server/api-v1/limits.mjs';
import { createKeyStore } from '../../server/api-v1/keys.mjs';
import { vaultConfigAddress, splitAmounts } from '../../server/api-v1/vault-ix.mjs';
import { coinAuthority } from '../../shared/vault.js';
import { VAULT } from '../../shared/fees.js';
import { WXMR_MINT } from '../../shared/chain.js';

export const pk = () => Keypair.generate().publicKey;
export const WALLET_KP = Keypair.generate();
export const WALLET = WALLET_KP.publicKey.toBase58();
export const COIN = pk().toBase58(); // an existing pad coin, for claims
export const PAYEE = pk().toBase58(), LIQ = pk().toBase58(), BUY = pk().toBase58(), PLAT = pk().toBase58();
const WXMR = new PublicKey(WXMR_MINT);
const VAULT_ID = new PublicKey(VAULT.programId);
const ata = (owner) => getAssociatedTokenAddressSync(WXMR, new PublicKey(owner), true, TOKEN_PROGRAM_ID).toBase58();
const coinPda = coinAuthority(VAULT.programId, COIN);
export const DEST = { deployer: ata(PAYEE), liquidity: ata(LIQ), buyback: ata(BUY), platform: ata(PLAT) };
const CREATOR_VAULT_ATA = ata(creatorVaultPda(coinPda));
const FEE_ATA = ata(coinPda);

const tokenAcct = (owner, amount, mint = WXMR) => {
  const d = Buffer.alloc(165); mint.toBuffer().copy(d, 0); new PublicKey(owner).toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = 1;
  return { owner: TOKEN_PROGRAM_ID, data: d, lamports: 2_039_280, executable: false };
};

export const state = { launchMint: null, simOverride: null };
const chain = new Map();
function reset() {
  chain.clear();
  chain.set(WALLET, { owner: SystemProgram.programId, data: Buffer.alloc(0), lamports: 1_000_000_000, executable: false });
  chain.set(VAULT.programId, { owner: new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'), data: Buffer.alloc(36), lamports: 1, executable: true });
  for (const p of [GLOBAL_PDA, QUOTE_CONTROL_PDA]) chain.set(p.toBase58(), { owner: PUMP_PROGRAM_ID, data: Buffer.alloc(8), lamports: 1, executable: false });
  const curve = Buffer.alloc(166); coinPda.toBuffer().copy(curve, 49); WXMR.toBuffer().copy(curve, 83); curve.writeBigUInt64LE(200n, 115);
  chain.set(bondingCurvePda(COIN).toBase58(), { owner: PUMP_PROGRAM_ID, data: curve, lamports: 1, executable: false });
  const rec = Buffer.alloc(72); new PublicKey(COIN).toBuffer().copy(rec, 0); new PublicKey(PAYEE).toBuffer().copy(rec, 32);
  chain.set(coinPda.toBase58(), { owner: VAULT_ID, data: rec, lamports: 1, executable: false });
  const cfg = Buffer.alloc(264); [80, 50, 50, 20].forEach((v, i) => cfg.writeUInt16LE(v, 32 + i * 2)); [LIQ, BUY, PLAT].forEach((w, i) => new PublicKey(w).toBuffer().copy(cfg, 40 + i * 32));
  chain.set(vaultConfigAddress(VAULT.programId).toBase58(), { owner: VAULT_ID, data: cfg, lamports: 1, executable: false });
  chain.set(CREATOR_VAULT_ATA, tokenAcct(creatorVaultPda(coinPda), 1_000_000n));
  chain.set(FEE_ATA, tokenAcct(coinPda, 0n));
  for (const [b, owner] of [['deployer', PAYEE], ['liquidity', LIQ], ['buyback', BUY], ['platform', PLAT]]) chain.set(DEST[b], tokenAcct(owner, 0n));
}
reset();
/** Creator fees v3 trades left on COIN's curve (not swept yet). */
export function setCurveBucket(amount) { chain.get(bondingCurvePda(COIN).toBase58()).data.writeBigUInt64LE(BigInt(amount), 125); }

const enc = (b) => [Buffer.from(b).toString('base64'), 'base64'];
export const conn = {
  getMultipleAccountsInfo: async (keys) => keys.map((k) => chain.get(k.toBase58()) ?? null),
  getAccountInfo: async (k) => chain.get(k.toBase58()) ?? null,
  getLatestBlockhash: async () => ({ blockhash: pk().toBase58(), lastValidBlockHeight: 99 }),
  getAddressLookupTable: async () => ({ value: null }),
  simulateTransaction: async (tx, opts) => {
    if (state.simOverride) return state.simOverride(tx, opts);
    const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
    const isLaunch = !!state.launchMint && keys.includes(state.launchMint);
    const parts = splitAmounts(1_000_000n, { deployer: 80, liquidity: 50, buyback: 50, platform: 20 });
    const out = opts.accounts.addresses.map((a) => {
      if (a === WALLET) return { lamports: 1_000_000_000 - (isLaunch ? 18_000_000 : 5000), owner: SystemProgram.programId.toBase58(), data: enc(Buffer.alloc(0)) };
      if (isLaunch) {
        const m = state.launchMint;
        const c = coinAuthority(VAULT.programId, m);
        if (a === m) return { lamports: 1, owner: TOKEN_2022_PROGRAM_ID.toBase58(), data: enc(Buffer.alloc(82)) };
        if (a === bondingCurvePda(m).toBase58()) { const d = Buffer.alloc(166); c.toBuffer().copy(d, 49); WXMR.toBuffer().copy(d, 83); d.writeBigUInt64LE(100n, 115); return { lamports: 1, owner: PUMP_PROGRAM_ID.toBase58(), data: enc(d) }; }
        if (a === c.toBase58()) { const d = Buffer.alloc(72); new PublicKey(m).toBuffer().copy(d, 0); new PublicKey(state.launchPayee ?? WALLET).toBuffer().copy(d, 32); return { lamports: 1, owner: VAULT.programId, data: enc(d) }; }
        return null;
      }
      const bucket = Object.keys(DEST).find((b) => DEST[b] === a);
      const owners = { deployer: PAYEE, liquidity: LIQ, buyback: BUY, platform: PLAT };
      if (bucket) return { lamports: 2_039_280, owner: TOKEN_PROGRAM_ID.toBase58(), data: enc(tokenAcct(owners[bucket], parts[bucket]).data) };
      return null;
    });
    return { value: { err: null, logs: [], unitsConsumed: 100_000, accounts: out } };
  },
};

/** Start a real v1 server over the mock chain. Returns { base, close, keyLines }. */
export async function startServer() {
  const keyLines = [];
  const keyStore = createKeyStore({ append: (l) => keyLines.push(l), readAll: () => keyLines.join('\n') });
  const limiter = createLimiter({ limits: Object.fromEntries(Object.entries(LIMITS).map(([k, v]) => [k, { ...v, anon: 999, keyed: 9999 }])) });
  const handler = createV1({ limiter, keyStore, deps: { rpc: () => conn, decodeGlobal: () => ({ maxConfigurableCreatorFeeBps: 100n }), resolveQuote: async () => ({ quoteTokenProgram: TOKEN_PROGRAM_ID }), secret: 's'.repeat(32) }, log: () => {} });
  const server = createServer((q, r) => handler(q, r, new URL(q.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close(), keyLines };
}
