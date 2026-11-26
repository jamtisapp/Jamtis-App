// Read-only check of a pad token launch: name, quote, creator, fee sharing.
// Usage: node tools/verify-pad-token.mjs <mint>
import { Connection, PublicKey } from '@solana/web3.js';
import { PUMP_SDK, bondingCurvePda, feeSharingConfigPda } from 'pump-sdk-v4';
import { readFileSync } from 'node:fs';
const env = Object.fromEntries(readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const conn = new Connection(env.SOLANA_RPC_URL, 'confirmed');
const mint = new PublicKey(process.argv[2]);
const TREASURY = 'Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17';
const WXMR = 'WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp';

const mintInfo = await conn.getParsedAccountInfo(mint);
const ext = mintInfo.value?.data?.parsed?.info?.extensions || [];
const meta = ext.find((e) => e.extension === 'tokenMetadata')?.state;
console.log('token program:', mintInfo.value?.owner.toBase58());
console.log('name:', JSON.stringify(meta?.name), '| symbol:', JSON.stringify(meta?.symbol));
console.log('uri:', meta?.uri);
console.log('mint authority:', mintInfo.value?.data?.parsed?.info?.mintAuthority ?? null, '| freeze:', mintInfo.value?.data?.parsed?.info?.freezeAuthority ?? null);

const curveInfo = await conn.getAccountInfo(bondingCurvePda(mint));
const raw = curveInfo.data;
const creator = new PublicKey(raw.subarray(49, 81)).toBase58();
const quote = new PublicKey(raw.subarray(83, 115)).toBase58();
console.log('curve creator:', creator);
console.log('quote is wXMR:', quote === WXMR, quote);
console.log('creator_fee_bps:', raw.readBigUInt64LE(115).toString());

const scAddr = feeSharingConfigPda(mint);
console.log('creator is fee-sharing config:', creator === scAddr.toBase58());
const sc = await conn.getAccountInfo(scAddr);
if (!sc) console.log('fee-sharing config: NOT FOUND');
else {
  const cfg = PUMP_SDK.decodeSharingConfig(sc);
  const holders = cfg.shareholders.map((s) => [s.address.toBase58(), Number(s.shareBps)]);
  console.log('shareholders:', JSON.stringify(holders));
  console.log('100% to treasury multisig:', holders.length === 1 && holders[0][0] === TREASURY && holders[0][1] === 10000);
  console.log('admin revoked:', !!cfg.adminRevoked, '| admin:', cfg.admin?.toBase58());
}
