import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey } from '@solana/web3.js';
import { decodeProgram, decodeProgramData, decodeMultisig, decodeVaultConfig, mintAuthorities } from '../server/status.mjs';

const K = (s) => new PublicKey(s);
const A = K('Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17');
const B = K('3zRgReVhKv6VwUjZi45ubHQ68YtnUREWpohvKDumNWR4');
const C = K('87sezD3dkRJfmVtJfFivMKTjd4afSDahTjq664Yapump');

test('decodeProgram reads the ProgramData address and rejects other accounts', () => {
  const b = Buffer.alloc(36); b.writeUInt32LE(2, 0); A.toBuffer().copy(b, 4);
  assert.equal(decodeProgram(b).programData, A.toBase58());
  const wrong = Buffer.alloc(36); wrong.writeUInt32LE(3, 0);
  assert.throws(() => decodeProgram(wrong));
});

test('decodeProgramData reads slot and upgrade authority, null when revoked', () => {
  const b = Buffer.alloc(45); b.writeUInt32LE(3, 0); b.writeBigUInt64LE(454656504n, 4); b[12] = 1; A.toBuffer().copy(b, 13);
  assert.deepEqual(decodeProgramData(b), { lastDeploySlot: 454656504, upgradeAuthority: A.toBase58() });
  const frozen = Buffer.alloc(13); frozen.writeUInt32LE(3, 0);
  assert.equal(decodeProgramData(frozen).upgradeAuthority, null);
});

function multisig({ configAuthority = null, rentCollector = null, members = [A, B, C], threshold = 2, timeLock = 0 } = {}) {
  const parts = [Buffer.alloc(8), Buffer.alloc(32), configAuthority ? configAuthority.toBuffer() : Buffer.alloc(32)];
  const head = Buffer.alloc(22); head.writeUInt16LE(threshold, 0); head.writeUInt32LE(timeLock, 2); head.writeBigUInt64LE(1n, 6);
  parts.push(head, rentCollector ? Buffer.concat([Buffer.from([1]), rentCollector.toBuffer()]) : Buffer.from([0]), Buffer.from([255]));
  const len = Buffer.alloc(4); len.writeUInt32LE(members.length, 0); parts.push(len);
  for (const m of members) parts.push(m.toBuffer(), Buffer.from([7]));
  return Buffer.concat(parts);
}

test('decodeMultisig reads threshold, time lock, members, autonomous config', () => {
  const m = decodeMultisig(multisig());
  assert.equal(m.threshold, 2);
  assert.equal(m.timeLockSeconds, 0);
  assert.equal(m.configAuthority, null);
  assert.deepEqual(m.members.map((x) => x.key), [A, B, C].map((k) => k.toBase58()));
});

test('decodeMultisig handles a rent collector and reports a config authority', () => {
  const m = decodeMultisig(multisig({ configAuthority: C, rentCollector: B, timeLock: 172800 }));
  assert.equal(m.configAuthority, C.toBase58());
  assert.equal(m.timeLockSeconds, 172800);
  assert.equal(m.members.length, 3);
});

test('decodeMultisig rejects a truncated member list', () => {
  assert.throws(() => decodeMultisig(multisig().subarray(0, 120)));
});

test('decodeVaultConfig follows the program layout', () => {
  const b = Buffer.alloc(264);
  A.toBuffer().copy(b, 0);
  [80, 50, 50, 20].forEach((v, i) => b.writeUInt16LE(v, 32 + i * 2));
  B.toBuffer().copy(b, 40); C.toBuffer().copy(b, 72); A.toBuffer().copy(b, 104);
  const c = decodeVaultConfig(b);
  assert.equal(c.admin, A.toBase58());
  assert.deepEqual(c.splitBps, { deployer: 80, liquidity: 50, buyback: 50, platform: 20 });
  assert.deepEqual(c.wallets, { liquidity: B.toBase58(), buyback: C.toBase58(), platform: A.toBase58() });
  assert.equal(c.pending, null);
  b[256] = 1; b.writeBigUInt64LE(1_800_000_000n, 248);
  assert.equal(decodeVaultConfig(b).pending.effectiveAt, new Date(1_800_000_000_000).toISOString());
});

test('mintAuthorities reports revoked authorities as null and missing extensions as undefined', () => {
  const live = mintAuthorities({ decimals: 6, supply: '1', mintAuthority: null, freezeAuthority: null, extensions: [
    { extension: 'metadataPointer', state: { authority: null } },
    { extension: 'tokenMetadata', state: { updateAuthority: null, name: 'Monero-Chan', symbol: 'MONEROCHAN' } },
  ] });
  assert.equal(live.mintAuthority, null);
  assert.equal(live.metadataUpdateAuthority, null);
  assert.equal(live.metadataPointerAuthority, null);
  assert.equal(live.symbol, 'MONEROCHAN');
  const legacy = mintAuthorities({ decimals: 6, supply: '1', mintAuthority: A.toBase58(), freezeAuthority: null });
  assert.equal(legacy.mintAuthority, A.toBase58());
  assert.equal(legacy.metadataUpdateAuthority, undefined);
});
