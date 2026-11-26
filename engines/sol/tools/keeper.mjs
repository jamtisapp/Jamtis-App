// Rewards keeper CLI. Reads chain state and simulates; never signs, never sends,
// never reads a key file.
//
//   node tools/keeper.mjs                         dry-run every coin registered with the vault
//   node tools/keeper.mjs --coins MINT,MINT       dry-run these coins only
//   node tools/keeper.mjs --prepare out.json      also write the unsigned transactions
//   node tools/keeper.mjs --buyback               plan the buyback-and-burn too (no trade)
//
// --fee-payer PUBKEY sets who would pay network fees (default: a public account,
// used only as the payer of the simulation). --rpc URL picks the RPC.
import { writeFile } from 'node:fs/promises';
import { Connection, PublicKey } from '@solana/web3.js';
import { VAULT } from '../shared/fees.js';
import { runKeeper, planBuyback, configAddress, decodeConfig } from '../server/keeper.mjs';
import { quote } from '../shared/builder.js';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const rpc = opt('--rpc') || process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
const feePayer = opt('--fee-payer') || 'FauKh2enCxjqMDaEEmo3qMmA9toxyZPFvPhGEZNMzChr';
const prepareOut = opt('--prepare');
if (args.includes('--execute') || args.includes('--send')) {
  console.error('This keeper never sends. Use --prepare, then review and sign the transactions in your own wallet or Squads.');
  process.exit(2);
}
const conn = new Connection(rpc, 'confirmed');
const programId = new PublicKey(VAULT.programId);

let coins = opt('--coins')?.split(',').filter(Boolean);
if (!coins) {
  // Every coin record the vault owns (72-byte v1 records; 112-byte v2 after the upgrade).
  const found = [];
  for (const dataSize of [72, 112]) for (const a of await conn.getProgramAccounts(programId, { filters: [{ dataSize }], dataSlice: { offset: 0, length: 32 } })) found.push(new PublicKey(a.account.data).toBase58());
  coins = found;
}

const report = { at: new Date().toISOString(), mode: prepareOut ? 'prepare' : 'dry-run', rpc, feePayer, coins: await runKeeper({ conn, programId, coins, feePayer, mode: prepareOut ? 'prepare' : 'dry-run' }) };
if (args.includes('--buyback')) {
  const cfg = decodeConfig((await conn.getAccountInfo(configAddress(programId))).data);
  report.buyback = await planBuyback({ conn, buybackWallet: cfg.wallets.buyback, quoteMint: quote('wxmr').mint, burnMint: quote('moonero').mint });
}
const json = JSON.stringify(report, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 1);
if (prepareOut) await writeFile(prepareOut, json);
console.log(prepareOut ? json.replace(/"unsignedTransaction": "[^"]+"/g, '"unsignedTransaction": "(written to file)"') : json);
