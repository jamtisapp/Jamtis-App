// One-off: hand the vault's admin to the Squads multisig vault.
// Signed by the current admin (the deployer). Irreversible from this key.
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import { readFileSync } from 'node:fs';
const env = Object.fromEntries(readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const conn = new Connection(env.SOLANA_RPC_URL, 'confirmed');
const deployer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync('\\\\wsl.localhost\\Ubuntu\\home\\marik945\\.config\\solana\\monerochanpad-deployer.json', 'utf8'))));
const PROGRAM = new PublicKey('3zRgReVhKv6VwUjZi45ubHQ68YtnUREWpohvKDumNWR4');
const MULTISIG_VAULT = new PublicKey('Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17');
const config = PublicKey.findProgramAddressSync([Buffer.from('config')], PROGRAM)[0];

const before = await conn.getAccountInfo(config);
const adminNow = new PublicKey(before.data.subarray(0, 32));
if (adminNow.equals(MULTISIG_VAULT)) {
  console.log('admin is already the multisig; nothing to do');
} else {
  const ix = new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: deployer.publicKey, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([8]), MULTISIG_VAULT.toBuffer()]),
  });
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20000 }), ix), [deployer], { commitment: 'confirmed' });
  console.log('set_admin signature:', sig);
}
const after = await conn.getAccountInfo(config);
console.log('admin now:', new PublicKey(after.data.subarray(0, 32)).toBase58());