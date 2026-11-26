// One-off: set up the mainnet config for mcp-vault with the real payout wallets.
// Signs with the deployer (the program's upgrade authority) from the WSL keyfile.
// Reads the RPC from .env without printing it.
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import { readFileSync } from 'node:fs';

const env = Object.fromEntries(readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const conn = new Connection(env.SOLANA_RPC_URL, 'confirmed');
const deployer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync('\\\\wsl.localhost\\Ubuntu\\home\\marik945\\.config\\solana\\monerochanpad-deployer.json', 'utf8'))));

const PROGRAM = new PublicKey('3zRgReVhKv6VwUjZi45ubHQ68YtnUREWpohvKDumNWR4');
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const WALLETS = {
  liquidity: new PublicKey('6chdhSsztT3QLrXmCMW1inEWSdg1sjXy9K8dtU4Gfsd7'),
  buyback: new PublicKey('7rwPQJPGHaHKv6AUtHBRm2XTK4V2NfeJEPChJdoB2c41'),
  platform: new PublicKey('Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17'), // the multisig treasury
};

const config = PublicKey.findProgramAddressSync([Buffer.from('config')], PROGRAM)[0];
const programData = PublicKey.findProgramAddressSync([PROGRAM.toBuffer()], LOADER)[0];
const existing = await conn.getAccountInfo(config);
if (existing) {
  console.log('config already exists, not re-running init:', config.toBase58());
} else {
  const data = Buffer.concat([Buffer.from([1]), WALLETS.liquidity.toBuffer(), WALLETS.buyback.toBuffer(), WALLETS.platform.toBuffer()]);
  const ix = new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: deployer.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: programData, isSigner: false, isWritable: false },
    ],
    data,
  });
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20000 }), ix), [deployer], { commitment: 'confirmed' });
  console.log('init signature:', sig);
}

const c = await conn.getAccountInfo(config);
const key = (o) => new PublicKey(c.data.subarray(o, o + 32)).toBase58();
console.log('config:', config.toBase58(), 'owner ok:', c.owner.equals(PROGRAM));
console.log('admin:', key(0));
console.log('split bps:', [32, 34, 36, 38].map((o) => c.data.readUInt16LE(o)).join(' / '), '(deployer / liquidity / buyback / platform)');
console.log('liquidity wallet:', key(40));
console.log('buyback wallet:  ', key(72));
console.log('platform wallet: ', key(104));
console.log('pending change:', c.data[256] === 1 ? 'YES' : 'none');
console.log('deployer balance:', (await conn.getBalance(deployer.publicKey)) / 1e9, 'SOL');