// Push the $MONEROCHAN creator fees into the treasury multisig.
// pump's distribute_creator_fees_v2 is permissionless: the payer only pays the
// network fee; the wXMR goes to the shareholders in the fee-sharing config
// (100% Euo2â€¦, the Squads vault). Simulates first; sends only with --send.
import { Connection, Keypair, PublicKey, ComputeBudgetProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
// pump.fun upgraded on 2026-10-08: fees must be swept from the curve before they
// can be distributed (error 6095 CreatorFeesNotSwept). SDK 4 adds the sweep step.
import { OnlinePumpSdk } from 'pump-sdk-v4';
import { readFileSync } from 'node:fs';
const env = Object.fromEntries(readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const conn = new Connection(env.SOLANA_RPC_URL, 'confirmed');
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync('\\\\wsl.localhost\\Ubuntu\\home\\marik945\\.config\\solana\\monerochanpad-deployer.json', 'utf8'))));
// Mint from the first argument that is not a flag, else the live pad token.
import { PAD_TOKEN } from '../shared/fees.js';
const MINT = new PublicKey(process.argv.slice(2).find((a) => !a.startsWith('--')) || PAD_TOKEN.mint);
const WXMR = new PublicKey('WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp');
const TREASURY = new PublicKey('Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17');

const treasuryWxmr = async () => {
  const r = await conn.getParsedTokenAccountsByOwner(TREASURY, { mint: WXMR });
  return r.value.reduce((n, t) => n + Number(t.account.data.parsed.info.tokenAmount.uiAmount || 0), 0);
};
const before = await treasuryWxmr();
console.log('treasury wXMR before:', before);

const sdk = new OnlinePumpSdk(conn);
const { instructions, isGraduated, sweepCount } = await sdk.buildDistributeCreatorFeesInstructions(MINT, { payer: payer.publicKey, quoteMint: WXMR });
console.log('graduated:', isGraduated, '| sweeps:', sweepCount, '| instructions:', instructions.length);
const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
const tx = new VersionedTransaction(new TransactionMessage({
  payerKey: payer.publicKey, recentBlockhash: blockhash,
  instructions: [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20000 }), ...instructions],
}).compileToV0Message());
tx.sign([payer]);
const sim = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
console.log('simulation error:', JSON.stringify(sim.value.err));
(sim.value.logs || []).filter((l) => /distribut|error|failed|Program log/i.test(l)).slice(0, 12).forEach((l) => console.log('  ', l));
if (sim.value.err || !process.argv.includes('--send')) process.exit(sim.value.err ? 1 : 0);

const sig = await conn.sendTransaction(tx, { skipPreflight: false });
await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
console.log('sent:', sig);
const after = await treasuryWxmr();
console.log('treasury wXMR after:', after, '| received:', (after - before).toFixed(12));