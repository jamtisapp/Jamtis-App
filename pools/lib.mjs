// Shared helpers for the Jamtis treasury-pool devnet tooling.
// DEVNET ONLY: every script goes through connect(), which refuses any RPC that is not devnet.
import { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { CpAmm, derivePositionNftAccount } from "@meteora-ag/cp-amm-sdk";
import BN from "bn.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export { BN, PublicKey, Keypair, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, derivePositionNftAccount };

const HERE = dirname(fileURLToPath(import.meta.url));
export const SECRET_DIR = join(HERE, ".devnet");
export const KEYPAIR_PATH = join(SECRET_DIR, "keypair.json");
// Public addresses and tx signatures only (no secrets): safe to commit.
export const STATE_PATH = join(HERE, "devnet-state.json");

export const RPC = process.env.DEVNET_RPC ?? "https://api.devnet.solana.com";
export const explorerTx = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
export const explorerAddr = (a) => `https://explorer.solana.com/address/${a}?cluster=devnet`;

/** Pool keys used by every script. tokenA = TOKEN, tokenB = the privacy-coin side (fees collect in B). */
export const POOLS = {
  xmr: { quote: "wXMR-dev", label: "TOKEN/wXMR (main)" },
  zec: { quote: "ZEC-dev", label: "TOKEN/ZEC (side)" },
  near: { quote: "wNEAR-dev", label: "TOKEN/wNEAR (side)" },
};

export function connect() {
  if (!/devnet/i.test(RPC)) throw new Error(`Refusing to run: RPC ${RPC} is not a devnet endpoint. This tooling is devnet-only.`);
  return new Connection(RPC, "confirmed");
}

export function loadKeypair() {
  if (!existsSync(KEYPAIR_PATH)) throw new Error(`No keypair at ${KEYPAIR_PATH}. Run: node setup.mjs`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(KEYPAIR_PATH, "utf8"))));
}

export function loadOrCreateKeypair() {
  if (existsSync(KEYPAIR_PATH)) return loadKeypair();
  mkdirSync(SECRET_DIR, { recursive: true });
  const kp = Keypair.generate();
  writeFileSync(KEYPAIR_PATH, JSON.stringify(Array.from(kp.secretKey)));
  return kp;
}

export function loadState() {
  if (!existsSync(STATE_PATH)) return { cluster: "devnet", mints: {}, pools: {}, txs: [] };
  return JSON.parse(readFileSync(STATE_PATH, "utf8"));
}
export function saveState(s) {
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2) + "\n");
}

export function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}
export const flag = (name) => process.argv.includes(`--${name}`);

/** Which pools a command targets: --pool xmr|zec|near|all (default all). */
export function targetPools() {
  const p = arg("pool", "all");
  if (p === "all") return Object.keys(POOLS);
  if (!POOLS[p]) throw new Error(`Unknown --pool ${p}; use ${Object.keys(POOLS).join("|")}|all`);
  return [p];
}

export const toUnits = (human, decimals) => {
  const [i, f = ""] = String(human).split(".");
  return new BN(i + f.padEnd(decimals, "0").slice(0, decimals));
};
export const fromUnits = (bn, decimals) => {
  const s = bn.toString().padStart(decimals + 1, "0");
  const i = s.slice(0, -decimals) || "0";
  const f = s.slice(-decimals).replace(/0+$/, "");
  return f ? `${i}.${f}` : i;
};

async function finalize(conn, payer, tx, signers) {
  tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
  tx.feePayer = payer.publicKey;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  const uniq = [payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey))];
  tx.sign(...uniq);
  return { blockhash, lastValidBlockHeight };
}

/** Send, confirm, log to state.txs. Throws on failure. */
export async function send(conn, state, label, tx, payer, signers = []) {
  const bh = await finalize(conn, payer, tx, signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  const res = await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
  if (res.value.err) throw new Error(`${label} failed: ${JSON.stringify(res.value.err)} ${explorerTx(sig)}`);
  state.txs.push({ label, sig, ok: true, at: new Date().toISOString() });
  saveState(state);
  console.log(`  ok  ${label}\n      ${explorerTx(sig)}`);
  return sig;
}

/**
 * Send a tx that is EXPECTED to fail, with preflight skipped so the failure lands on chain
 * and has a signature anyone can inspect. Returns { sig, err, logs }. Throws if it succeeds.
 */
export async function sendExpectFail(conn, state, label, tx, payer, signers = []) {
  const bh = await finalize(conn, payer, tx, signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  let res;
  try {
    res = await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
  } catch (e) {
    res = { value: { err: e } }; // some web3.js paths throw the raw InstructionError instead of returning it
  }
  if (!res.value.err) throw new Error(`${label}: expected failure but tx SUCCEEDED ${explorerTx(sig)}`);
  let logs = [];
  for (let i = 0; i < 10 && logs.length === 0; i++) {
    const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    logs = t?.meta?.logMessages ?? [];
    if (!logs.length) await new Promise((r) => setTimeout(r, 1500));
  }
  const errLine = logs.find((l) => /AnchorError|Error Code|failed/i.test(l)) ?? JSON.stringify(res.value.err);
  state.txs.push({ label, sig, ok: false, expectedFailure: true, error: errLine, at: new Date().toISOString() });
  saveState(state);
  console.log(`  REJECTED (as expected)  ${label}\n      ${errLine}\n      ${explorerTx(sig)}`);
  return { sig, err: res.value.err, errLine, logs };
}

/** Simulate only (nothing lands). Used for the permanent-lock option so the demo pools stay retrievable. */
export async function simulate(conn, label, tx, payer, signers = []) {
  await finalize(conn, payer, tx, signers);
  const r = await conn.simulateTransaction(tx);
  const ok = !r.value.err;
  console.log(`  ${ok ? "sim ok" : "sim FAIL"}  ${label}${ok ? "" : " " + JSON.stringify(r.value.err)}`);
  if (!ok) console.log((r.value.logs ?? []).slice(-6).map((l) => "      " + l).join("\n"));
  return r.value;
}

export const cpAmmFor = (conn) => new CpAmm(conn);

export async function chainTime(conn) {
  const slot = await conn.getSlot("confirmed");
  const t = (await conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
  return { slot, time: t };
}

/** Context for one pool: state entry, live pool state, mints/decimals. */
export async function poolCtx(conn, cp, state, key) {
  const entry = state.pools[key];
  if (!entry?.pool) throw new Error(`Pool ${key} not created yet. Run: node create-pool.mjs --pool ${key}`);
  const pool = new PublicKey(entry.pool);
  const ps = await cp.fetchPoolState(pool);
  const a = state.mints.TOKEN, b = state.mints[POOLS[key].quote];
  return { key, entry, pool, ps, decA: a.decimals, decB: b.decimals, symA: "TOKEN", symB: POOLS[key].quote };
}

/** Constant-product growth factor for a compounding pool: a*b*2^128 / L^2. Exactly ~1 at creation; rises only when fees compound into reserves. */
export function growth(ps) {
  const num = ps.tokenAAmount.mul(ps.tokenBAmount).shln(128);
  const den = ps.liquidity.mul(ps.liquidity);
  const SCALE = new BN(10).pow(new BN(12));
  return Number(num.mul(SCALE).div(den).toString()) / 1e12;
}

/** Price of TOKEN in quote units (human), from compounding reserves. */
export function priceAinB(ps, decA, decB) {
  return (Number(ps.tokenBAmount.toString()) / 10 ** decB) / (Number(ps.tokenAAmount.toString()) / 10 ** decA);
}

export const nowSec = () => Math.floor(Date.now() / 1000);
