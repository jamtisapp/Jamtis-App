// Read-only mainnet simulation. No private keys, signatures, uploads or broadcasts.
// node tools/simulate-launch.mjs <public-payer> [100|50] [wxmr|zec|wnear] [vault|direct]
import assert from 'node:assert/strict';
import { Connection, Keypair, PublicKey, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { OnlinePumpSdk, PUMP_SDK, bondingCurvePda } from '@pump-fun/pump-sdk';
import { VAULT, LAUNCH_FEE_LAMPORTS } from '../shared/fees.js';
import { quote, validateCreatorFee } from '../shared/builder.js';
import { coinAuthority, registerCoinIx, resolvePayee } from '../shared/vault.js';
import { MAINNET_GENESIS } from '../shared/chain.js';

if (!process.argv[2]) throw new Error('Pass a public payer address for unsigned simulation; no key file is needed.');
const user = new PublicKey(process.argv[2]);
const feeBps = Number(process.argv[3] || 100);
const q = quote(process.argv[4] || 'wxmr');
const route = process.argv[5] || (q.id === 'wxmr' ? 'vault' : 'direct');
if (!['vault', 'direct'].includes(route) || (route === 'vault' && q.id !== 'wxmr')) throw new Error('Unsupported route.');
const conn = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com', 'confirmed');
assert.equal(await conn.getGenesisHash(), MAINNET_GENESIS);
const online = new OnlinePumpSdk(conn), global = await online.fetchGlobal();
validateCreatorFee(feeBps, global.maxConfigurableCreatorFeeBps);
const quoteMint = new PublicKey(q.mint), admission = await online.resolveQuoteMint(quoteMint);
const mint = Keypair.generate().publicKey; // throwaway public identity, never signed
const programId = new PublicKey(VAULT.programId);
const creator = route === 'vault' ? coinAuthority(programId, mint) : user;
const create = await PUMP_SDK.createV2Instruction({
  mint, name: 'Simulation Only', symbol: 'SIMTEST', uri: 'https://example.com/sim.json',
  creator, user, mayhemMode: false, cashback: false, holderReward: false,
  creatorFeeBps: feeBps, quoteMint, quoteTokenProgram: admission.quoteTokenProgram,
});
const instructions = [ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }), create];
if (route === 'vault') {
  const { payee, kind } = resolvePayee({ kind: 'self' }, user, VAULT.wallets);
  instructions.push(registerCoinIx({ programId, mint, payer: user, payee, kind }));
}
instructions.push(SystemProgram.transfer({ fromPubkey: user, toPubkey: new PublicKey(VAULT.wallets.treasury), lamports: LAUNCH_FEE_LAMPORTS }));
const { blockhash } = await conn.getLatestBlockhash();
const tx = new VersionedTransaction(new TransactionMessage({ payerKey: user, recentBlockhash: blockhash, instructions }).compileToV0Message());
assert.ok(tx.serialize().length <= 1232);
const sim = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: 'base64', addresses: [bondingCurvePda(mint).toBase58(), ...(route === 'vault' ? [creator.toBase58()] : [])] } });
if (sim.value.err) {
  console.log(JSON.stringify({ route, quote: q.id, feeBps, error: sim.value.err, logs: sim.value.logs?.slice(-12) }));
  process.exitCode = 1;
} else {
  const [curve, record] = sim.value.accounts;
  const d = Buffer.from(curve.data[0], 'base64');
  assert.equal(d.readBigUInt64LE(115), BigInt(feeBps));
  assert.ok(new PublicKey(d.subarray(49, 81)).equals(creator));
  assert.ok(new PublicKey(d.subarray(83, 115)).equals(quoteMint));
  if (route === 'vault') assert.equal(record?.owner, VAULT.programId);
  assert.ok(tx.signatures.every(s => s.every(b => b === 0)));
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), slot: sim.context.slot, route, quote: q.id, liveCapBps: String(global.maxConfigurableCreatorFeeBps), storedFeeBps: Number(d.readBigUInt64LE(115)), vaultRegistered: route === 'vault', bytes: tx.serialize().length, units: sim.value.unitsConsumed, signed: false, broadcast: false }));
}
