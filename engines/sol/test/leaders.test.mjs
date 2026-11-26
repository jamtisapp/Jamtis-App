import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { PUMP_PROGRAM_ID, bondingCurvePda } from "@pump-fun/pump-sdk";
import { createLeaders } from "../server/leaders.mjs";
import { WXMR_MINT } from "../shared/chain.js";
import { VAULT } from "../shared/fees.js";
import { coinAuthority } from "../shared/vault.js";

const SYSTEM = new PublicKey("11111111111111111111111111111111");
const key = () => Keypair.generate().publicKey.toBase58();
const pda = () => PublicKey.findProgramAddressSync([Keypair.generate().publicKey.toBuffer()], PUMP_PROGRAM_ID)[0].toBase58();

function curve(creator) {
  const d = Buffer.alloc(120);
  new PublicKey(creator).toBuffer().copy(d, 49);
  return { owner: PUMP_PROGRAM_ID, data: d };
}
const pair = (mint, symbol, vol, mc) => ({
  baseToken: { address: mint, symbol }, quoteToken: { address: WXMR_MINT },
  volume: { h24: vol }, marketCap: mc, liquidity: { usd: 1 },
});

function setup() {
  const alice = key(), bob = key(), padLauncher = key(), feeSharing = pda();
  const programOwned = key();
  const m = { a1: key(), a2: key(), b1: key(), pad: key(), padBad: key(), shared: key(), prog: key(), none: key() };
  const curves = new Map([
    [m.a1, curve(alice)], [m.a2, curve(alice)], [m.b1, curve(bob)],
    [m.pad, curve(coinAuthority(VAULT.programId, m.pad).toBase58())],
    [m.padBad, curve(coinAuthority(VAULT.programId, m.padBad).toBase58())],
    [m.shared, curve(feeSharing)], [m.prog, curve(programOwned)],
  ]);
  const byCurve = new Map([...curves].map(([mint, info]) => [bondingCurvePda(mint).toBase58(), info]));
  const owners = new Map([[alice, { owner: SYSTEM }], [programOwned, { owner: PUMP_PROGRAM_ID }]]); // bob: empty wallet
  const sigs = new Map([
    [coinAuthority(VAULT.programId, m.pad).toBase58(), [{ signature: "late", err: null }, { signature: "first", err: null }]],
    [coinAuthority(VAULT.programId, m.padBad).toBase58(), [{ signature: "other", err: null }]],
  ]);
  const txs = new Map([
    ["first", [padLauncher, m.pad]],
    ["other", [key(), key()]],
  ]);
  const calls = { getTransaction: 0 };
  const conn = {
    async getMultipleAccountsInfo(keys) { return keys.map((k) => byCurve.get(k.toBase58()) ?? owners.get(k.toBase58()) ?? null); },
    async getSignaturesForAddress(k) { return sigs.get(k.toBase58()) ?? []; },
    async getTransaction(sig) {
      calls.getTransaction++;
      const keys = txs.get(sig);
      return keys ? { transaction: { message: { staticAccountKeys: keys.map((x) => new PublicKey(x)) } } } : null;
    },
  };
  const pairs = [
    pair(m.a1, "A1", 100, 1000), pair(m.a2, "A2", 50, 5000), pair(m.b1, "B1", 900, 10),
    pair(m.pad, "PAD", 5, 5), pair(m.padBad, "PADX", 1, 1), pair(m.shared, "SH", 1, 1),
    pair(m.prog, "PG", 1, 1), pair(m.none, "NONE", 1, 1),
  ];
  const leaders = createLeaders({ rpc: () => conn, fetchJson: async () => ({ pairs }) });
  return { leaders, alice, bob, padLauncher, m, calls };
}

test("launcher board ranks only proven wallets, by coins then volume", async () => {
  const { leaders, alice, bob, padLauncher, m } = setup();
  const b = await leaders.launchers();
  assert.equal(b.coinsRead, 8);
  assert.deepEqual(b.rows.map((r) => [r.rank, r.wallet, r.coins]), [[1, alice, 2], [2, bob, 1], [3, padLauncher, 1]]);
  assert.equal(b.rows[0].volume24hUsd, 150);
  assert.equal(b.rows[0].top.mint, m.a2, "biggest coin is by market cap");
  assert.equal(b.rows[2].padCoins, 1);
  assert.equal(b.rows[2].launches[0].proof, "first", "pad launcher comes from the oldest transaction on the coin PDA");
  assert.deepEqual(b.sources, ["dexscreener", "solana-rpc"]);
});

test("unprovable creators are listed with a reason, never credited", async () => {
  const { leaders, m } = setup();
  const b = await leaders.launchers();
  const why = Object.fromEntries(b.unattributed.map((u) => [u.mint, u.reason]));
  assert.deepEqual(Object.keys(why).sort(), [m.padBad, m.shared, m.prog, m.none].sort());
  assert.match(why[m.shared], /program address/, "an off-curve address with no account is a PDA, not an empty wallet");
  assert.match(why[m.prog], /program account/);
  assert.match(why[m.padBad], /does not name this mint/);
  assert.match(why[m.none], /No pump\.fun bonding curve/);
  const credited = b.rows.flatMap((r) => r.launches.map((l) => l.mint));
  for (const mint of Object.keys(why)) assert.ok(!credited.includes(mint));
});

test("a pad launcher is resolved once and remembered", async () => {
  const { leaders, m, calls } = setup();
  await leaders.launcherOfPadCoin(m.pad, coinAuthority(VAULT.programId, m.pad).toBase58());
  await leaders.launcherOfPadCoin(m.pad, coinAuthority(VAULT.programId, m.pad).toBase58());
  assert.equal(calls.getTransaction, 1);
});
