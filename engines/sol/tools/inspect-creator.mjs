// Read-only: what is 2W3F…, and who can claim the pad token's creator fees?
import { Connection, PublicKey } from '@solana/web3.js';
import { readFileSync } from 'node:fs';
const env = Object.fromEntries(readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const conn = new Connection(env.SOLANA_RPC_URL, 'confirmed');
const creator = new PublicKey('2W3FrJ72Xk58tvgq8PFW95dUocXCJ5ue23UnwPeDUtn9');
const a = await conn.getAccountInfo(creator);
console.log('2W3F exists:', !!a, '| owner program:', a?.owner.toBase58(), '| data bytes:', a?.data.length, '| lamports:', a?.lamports);
console.log('is a normal wallet (on curve):', PublicKey.isOnCurve(creator.toBytes()));
if (a && a.data.length) {
  const d = a.data;
  // Print every 32-byte window that decodes to a known address, so we can see shareholders.
  const known = { Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17: 'TREASURY MULTISIG', '5eab3STwMcvdBhbCkkWu3Eshydi5F6zjG6qyDVeSSFSJ': 'old deployer', '6u7rpMujMmWnpn4FDaXhsi3ru5oAnFhRP8eQHxfNpump': 'MONEROCHAN mint' };
  for (let o = 0; o + 32 <= d.length; o++) {
    const k = new PublicKey(d.subarray(o, o + 32)).toBase58();
    if (known[k]) console.log('  offset', o, '->', known[k]);
  }
  console.log('raw (first 200 bytes hex):', d.subarray(0, 200).toString('hex'));
}
// The pump creator vault for this creator, where unclaimed fees sit.
const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const vault = PublicKey.findProgramAddressSync([Buffer.from('creator-vault'), creator.toBuffer()], PUMP)[0];
const wxmr = new PublicKey('WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp');
const toks = await conn.getParsedTokenAccountsByOwner(vault, { mint: wxmr }).catch(() => ({ value: [] }));
for (const t of toks.value) console.log('unclaimed wXMR in creator vault:', t.account.data.parsed.info.tokenAmount.uiAmountString, '(token acct', t.pubkey.toBase58() + ')');
console.log('creator vault SOL:', (await conn.getBalance(vault)) / 1e9);