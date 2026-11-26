// Read-only: is Euo2… a Squads v4 vault? Look at the transactions that touched it.
import { Connection, PublicKey } from '@solana/web3.js';
import { readFileSync } from 'node:fs';
const env = Object.fromEntries(readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const conn = new Connection(env.SOLANA_RPC_URL, 'confirmed');
const SQUADS = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf';
const vault = new PublicKey('Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17');
const sigs = await conn.getSignaturesForAddress(vault, { limit: 10 });
console.log('transactions touching it:', sigs.length);
for (const s of sigs) {
  const tx = await conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 });
  const programs = [...new Set(tx.transaction.message.instructions.map((i) => i.programId.toBase58()))];
  console.log(s.signature.slice(0, 10) + '…', 'programs:', programs.map((p) => (p === SQUADS ? 'SQUADS v4' : p.slice(0, 6) + '…')).join(', '));
  // If Squads created the multisig in this tx, the vault 0 PDA of that multisig must equal Euo2.
  for (const ix of tx.transaction.message.instructions) {
    if (ix.programId.toBase58() !== SQUADS) continue;
    for (const acc of ix.accounts || []) {
      const ms = acc;
      const [v0] = PublicKey.findProgramAddressSync([Buffer.from('multisig'), ms.toBuffer(), Buffer.from('vault'), Buffer.from([0])], new PublicKey(SQUADS));
      if (v0.equals(vault)) console.log('  -> PROVEN: Euo2 is vault #0 of Squads multisig', ms.toBase58());
    }
  }
}