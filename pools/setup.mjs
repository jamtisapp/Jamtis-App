// node setup.mjs [--fund-from <devnet-keypair.json> --fund-sol 0.35]
// Throwaway devnet keypair, SOL (airdrop, else transfer from a local devnet keypair), stand-in SPL mints, minted balances.
import { LAMPORTS_PER_SOL, Keypair, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { readFileSync } from "node:fs";
import { connect, loadOrCreateKeypair, loadState, saveState, explorerAddr, toUnits, arg, KEYPAIR_PATH } from "./lib.mjs";

// Devnet stand-ins. Real mainnet mints differ (see README "Mainnet").
const MINTS = [
  { sym: "TOKEN", decimals: 6, supply: "100000000" },
  { sym: "wXMR-dev", decimals: 8, supply: "1000" },
  { sym: "ZEC-dev", decimals: 8, supply: "10000" },
  { sym: "wNEAR-dev", decimals: 8, supply: "200000" },
];

const conn = connect();
const payer = loadOrCreateKeypair();
const state = loadState();
state.payer = payer.publicKey.toBase58();
console.log(`payer ${payer.publicKey.toBase58()} (secret in ${KEYPAIR_PATH}, gitignored)`);

let bal = await conn.getBalance(payer.publicKey);
if (bal < 2 * LAMPORTS_PER_SOL) {
  for (let attempt = 1; attempt <= 3 && bal < 2 * LAMPORTS_PER_SOL; attempt++) {
    try {
      const sig = await conn.requestAirdrop(payer.publicKey, 2 * LAMPORTS_PER_SOL);
      const bh = await conn.getLatestBlockhash();
      await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
      state.txs.push({ label: "airdrop 2 SOL", sig, ok: true, at: new Date().toISOString() });
    } catch (e) {
      console.log(`  airdrop attempt ${attempt} failed: ${e.message.split("\n")[0]}`);
      await new Promise((r) => setTimeout(r, 4000));
    }
    bal = await conn.getBalance(payer.publicKey);
  }
}
// The public devnet RPC faucet now returns 410. Fallback: move devnet SOL from another local devnet keypair.
const fundFrom = arg("fund-from");
if (bal < 0.25 * LAMPORTS_PER_SOL && fundFrom) {
  const src = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(fundFrom, "utf8"))));
  const lamports = Math.round(Number(arg("fund-sol", "0.35")) * LAMPORTS_PER_SOL);
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: src.publicKey, toPubkey: payer.publicKey, lamports })), [src]);
  state.txs.push({ label: `fund ${lamports / LAMPORTS_PER_SOL} devnet SOL from ${src.publicKey.toBase58()}`, sig, ok: true, at: new Date().toISOString() });
  bal = await conn.getBalance(payer.publicKey);
}
console.log(`balance ${bal / LAMPORTS_PER_SOL} SOL`);
if (bal < 0.25 * LAMPORTS_PER_SOL) {
  console.log(`Faucet is rate-limited. Fund ${payer.publicKey.toBase58()} with devnet SOL (https://faucet.solana.com) and re-run.`);
  process.exit(1);
}

for (const m of MINTS) {
  if (state.mints[m.sym]) { console.log(`  [skip] mint ${m.sym} ${state.mints[m.sym].mint}`); continue; }
  const mint = await createMint(conn, payer, payer.publicKey, null, m.decimals);
  const ata = await getOrCreateAssociatedTokenAccount(conn, payer, mint, payer.publicKey);
  const sig = await mintTo(conn, payer, mint, ata.address, payer, BigInt(toUnits(m.supply, m.decimals).toString()));
  state.mints[m.sym] = { mint: mint.toBase58(), decimals: m.decimals, program: "spl-token", note: "devnet stand-in" };
  state.txs.push({ label: `mint ${m.supply} ${m.sym}`, sig, ok: true, at: new Date().toISOString() });
  saveState(state);
  console.log(`  mint ${m.sym} ${mint.toBase58()}  ${explorerAddr(mint.toBase58())}`);
}
saveState(state);
