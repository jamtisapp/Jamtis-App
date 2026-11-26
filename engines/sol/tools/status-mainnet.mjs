// Read-only status check of everything Monerochanpad has on mainnet.
import { Connection, PublicKey } from '@solana/web3.js';
import { readFileSync } from 'node:fs';
const env = Object.fromEntries(readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const conn = new Connection(env.SOLANA_RPC_URL, 'confirmed');
const P = new PublicKey('3zRgReVhKv6VwUjZi45ubHQ68YtnUREWpohvKDumNWR4');
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const pd = PublicKey.findProgramAddressSync([P.toBuffer()], LOADER)[0];
const cfg = PublicKey.findProgramAddressSync([Buffer.from('config')], P)[0];
const names = {
  '5eab3STwMcvdBhbCkkWu3Eshydi5F6zjG6qyDVeSSFSJ': 'deployer',
  'Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17': 'treasury multisig',
  '6chdhSsztT3QLrXmCMW1inEWSdg1sjXy9K8dtU4Gfsd7': 'LP treasury',
  '7rwPQJPGHaHKv6AUtHBRm2XTK4V2NfeJEPChJdoB2c41': 'buyback',
};
const tag = (k) => `${k.slice(0, 4)}…${k.slice(-4)} (${names[k] || 'UNKNOWN'})`;
const [prog, progData, config, buffer] = await conn.getMultipleAccountsInfo([P, pd, cfg, new PublicKey('GaLq7ruyr3vDxb4icZKd3Hup45S2n7J6eM8FBRZ2bQiD')]);
console.log('program executable:', !!prog?.executable);
const auth = progData.data[12] === 1 ? new PublicKey(progData.data.subarray(13, 45)).toBase58() : 'NONE (immutable)';
console.log('upgrade authority:', tag(auth));
const k = (o) => new PublicKey(config.data.subarray(o, o + 32)).toBase58();
console.log('admin:', tag(k(0)));
console.log('split:', [32, 34, 36, 38].map((o) => config.data.readUInt16LE(o)).join('/'));
console.log('liquidity ->', tag(k(40)));
console.log('buyback   ->', tag(k(72)));
console.log('platform  ->', tag(k(104)));
console.log('pending change:', config.data[256] === 1);
console.log('leftover deploy buffer GaLq7…:', buffer ? `EXISTS, ${buffer.lamports / 1e9} SOL stuck` : 'none (closed, SOL returned)');
for (const a of Object.keys(names)) console.log('balance', tag(a), (await conn.getBalance(new PublicKey(a))) / 1e9, 'SOL');