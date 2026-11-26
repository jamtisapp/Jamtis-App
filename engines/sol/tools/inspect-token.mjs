// Read-only: inspect the $MONEROCHAN launch on chain.
import { Connection, PublicKey } from '@solana/web3.js';
import { bondingCurvePda } from '@pump-fun/pump-sdk';
import { readFileSync } from 'node:fs';
const env = Object.fromEntries(readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const conn = new Connection(env.SOLANA_RPC_URL, 'confirmed');
const mint = new PublicKey(process.argv[2]);
const names = { Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17: 'TREASURY MULTISIG', WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp: 'wXMR', So11111111111111111111111111111111111111112: 'SOL (wrapped)', '11111111111111111111111111111111': 'none (SOL curve)' };
const tag = (k) => `${k} ${names[k] ? '(' + names[k] + ')' : ''}`;
const m = await conn.getParsedAccountInfo(mint);
console.log('mint exists:', !!m.value, '| program:', m.value?.owner.toBase58());
const info = m.value?.data?.parsed?.info;
if (info) console.log('supply:', info.supply, 'decimals:', info.decimals, '| mint authority:', info.mintAuthority, '| freeze:', info.freezeAuthority);
const curve = await conn.getAccountInfo(bondingCurvePda(mint));
if (!curve) { console.log('no pump bonding curve found'); process.exit(0); }
const d = curve.data;
console.log('curve owner:', curve.owner.toBase58(), '| length:', d.length);
console.log('complete:', d[48] === 1);
console.log('creator:', tag(new PublicKey(d.subarray(49, 81)).toBase58()));
if (d.length >= 123) {
  console.log('quote mint:', tag(new PublicKey(d.subarray(83, 115)).toBase58()));
  console.log('creator_fee_bps:', d.readBigUInt64LE(115).toString());
}
const sigs = await conn.getSignaturesForAddress(mint, { limit: 1000 });
const first = sigs[sigs.length - 1];
console.log('transactions on mint:', sigs.length, '| first:', first?.signature, new Date((first?.blockTime || 0) * 1000).toISOString());
if (first) {
  const tx = await conn.getParsedTransaction(first.signature, { maxSupportedTransactionVersion: 0 });
  console.log('launched by (fee payer):', tx.transaction.message.accountKeys[0].pubkey.toBase58());
  console.log('programs in launch tx:', [...new Set(tx.transaction.message.instructions.map((i) => i.programId.toBase58()))].join(', '));
}