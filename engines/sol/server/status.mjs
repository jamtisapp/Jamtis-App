/* "What works today": the facts on status.html that can be read from Solana mainnet,
 * read live and cached 5 minutes, one endpoint: GET /api/status.
 *
 *   program    the fee splitter. Its upgrade authority lives in the ProgramData account
 *              (BPF upgradeable loader), so "who can upgrade it" is read, not asserted.
 *   multisig   the Squads v4 multisig behind that authority: threshold, members, time lock
 *              and config authority (a non-default config authority could change members
 *              without a vote, so it is reported too).
 *   config     the splitter's config PDA: admin, live split, pending change.
 *   coins      every coin record the splitter holds (one per coin launched through it).
 *   padToken   $MONEROCHAN mint (Token-2022): mint, freeze and metadata authorities,
 *              and the pump.fun bonding curve's "complete" flag.
 *
 * Every decoder is pure and tested in test/status.test.mjs. A failed read leaves its
 * block null with a reason in `errors`; nothing is filled in from memory. */
import { PublicKey } from '@solana/web3.js';
import { PAD_TOKEN, VAULT } from '../shared/fees.js';
import { curvePda, decodeCurve } from './pad-stats.mjs';

export const SQUADS_PROGRAM = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf';
/** Proven with tools/check-squads.mjs: the treasury Euo2… is vault #0 of this multisig. */
export const MULTISIG = 'BfhaqGQDvLbBrnAaRSiHiFXKCoPYVH1QUcf4VF9teesY';
const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
const DEFAULT_KEY = '11111111111111111111111111111111';
const key = (b, at) => new PublicKey(b.subarray(at, at + 32)).toBase58();
const buf = (d) => (Buffer.isBuffer(d) ? d : Buffer.from(d));

/** Upgradeable program account: u32 tag 2, then the ProgramData address. */
export function decodeProgram(data) {
  const b = buf(data);
  if (b.length < 36 || b.readUInt32LE(0) !== 2) throw new Error('not an upgradeable program account');
  return { programData: key(b, 4) };
}

/** ProgramData header: u32 tag 3, u64 last deploy slot, Option<Pubkey> upgrade authority. */
export function decodeProgramData(data) {
  const b = buf(data);
  if (b.length < 13 || b.readUInt32LE(0) !== 3) throw new Error('not a ProgramData account');
  const has = b[12] === 1;
  if (has && b.length < 45) throw new Error('ProgramData header too short');
  return { lastDeploySlot: Number(b.readBigUInt64LE(4)), upgradeAuthority: has ? key(b, 13) : null };
}

/** Squads v4 Multisig: 8 discriminator, create_key, config_authority, threshold u16,
 *  time_lock u32, transaction_index u64, stale_transaction_index u64,
 *  rent_collector Option<Pubkey>, bump u8, members Vec<{key, permissions u8}>. */
export function decodeMultisig(data) {
  const b = buf(data);
  if (b.length < 99) throw new Error('multisig account too short');
  const configAuthority = key(b, 40);
  let o = 94;
  o += 1 + (b[o] === 1 ? 32 : 0); // rent_collector
  o += 1; // bump
  const n = b.readUInt32LE(o); o += 4;
  if (n > 65 || b.length < o + n * 33) throw new Error('multisig member list is malformed');
  const members = [];
  for (let i = 0; i < n; i++, o += 33) members.push({ key: key(b, o), permissions: b[o + 32] });
  return {
    threshold: b.readUInt16LE(72),
    timeLockSeconds: b.readUInt32LE(74),
    transactionIndex: Number(b.readBigUInt64LE(78)),
    configAuthority: configAuthority === DEFAULT_KEY ? null : configAuthority,
    members,
  };
}

/** Fee splitter config PDA, layout from programs/mcp-vault/src/lib.rs (CONFIG_LEN 264). */
export function decodeVaultConfig(data) {
  const b = buf(data);
  if (b.length < 264) throw new Error('config account too short');
  const split = (at) => ({ deployer: b.readUInt16LE(at), liquidity: b.readUInt16LE(at + 2), buyback: b.readUInt16LE(at + 4), platform: b.readUInt16LE(at + 6) });
  const wallets = (at) => ({ liquidity: key(b, at), buyback: key(b, at + 32), platform: key(b, at + 64) });
  const exists = b[256] === 1;
  return {
    admin: key(b, 0),
    splitBps: split(32),
    wallets: wallets(40),
    pending: exists ? { splitBps: split(144), wallets: wallets(152), effectiveAt: new Date(Number(b.readBigUInt64LE(248)) * 1000).toISOString() } : null,
  };
}

/** Pure: from a jsonParsed Token-2022 mint, the three authorities that matter to a holder. */
export function mintAuthorities(info) {
  const ext = (name) => (info.extensions || []).find((e) => e.extension === name)?.state;
  const meta = ext('tokenMetadata');
  const pointer = ext('metadataPointer');
  return {
    mintAuthority: info.mintAuthority ?? null,
    freezeAuthority: info.freezeAuthority ?? null,
    // Metadata lives on the mint itself (Token-2022 extension). Both the metadata's update
    // authority and the pointer's authority must be null for the name/logo to be fixed.
    metadataUpdateAuthority: meta ? meta.updateAuthority ?? null : undefined,
    metadataPointerAuthority: pointer ? pointer.authority ?? null : undefined,
    name: meta?.name ?? null,
    symbol: meta?.symbol ?? null,
    supply: info.supply,
    decimals: info.decimals,
  };
}

const TTL = 5 * 60_000;
let cache = null;
let inflight = null;

export async function chainStatus(conn) {
  if (cache && Date.now() - cache.at < TTL) return cache.value;
  if (inflight) return inflight;
  inflight = read(conn).finally(() => { inflight = null; });
  return inflight;
}

async function read(conn) {
  const program = new PublicKey(VAULT.programId);
  const configAddr = PublicKey.findProgramAddressSync([Buffer.from('config')], program)[0];
  const mint = new PublicKey(PAD_TOKEN.mint);
  const out = { at: new Date().toISOString(), errors: {}, program: null, multisig: null, config: null, coins: null, padToken: null };

  // One batched read for the four fixed accounts, so the RPC sees one request, not four.
  const [batch, mintRes, coinsRes] = await Promise.allSettled([
    conn.getMultipleAccountsInfo([program, new PublicKey(MULTISIG), configAddr, curvePda(mint)]),
    conn.getParsedAccountInfo(mint),
    conn.getProgramAccounts(program, { dataSlice: { offset: 0, length: 32 } }),
  ]);

  if (batch.status === 'fulfilled') {
    const [prog, ms, cfg, curve] = batch.value;
    try {
      if (!prog || prog.owner.toBase58() !== LOADER) throw new Error('program account not found or not upgradeable');
      const { programData } = decodeProgram(prog.data);
      const pd = await conn.getAccountInfo(new PublicKey(programData), { dataSlice: { offset: 0, length: 45 } });
      if (!pd) throw new Error('ProgramData account not found');
      out.program = { id: program.toBase58(), programData, ...decodeProgramData(pd.data) };
      out.program.authorityIsTreasuryVault = out.program.upgradeAuthority === VAULT.wallets.treasury;
    } catch (e) { out.errors.program = e.message; }
    try {
      if (!ms || ms.owner.toBase58() !== SQUADS_PROGRAM) throw new Error('multisig account not found or not owned by Squads v4');
      out.multisig = { address: MULTISIG, vault: VAULT.wallets.treasury, ...decodeMultisig(ms.data) };
    } catch (e) { out.errors.multisig = e.message; }
    try {
      if (!cfg || !cfg.owner.equals(program)) throw new Error('config account not found');
      out.config = { address: configAddr.toBase58(), ...decodeVaultConfig(cfg.data) };
    } catch (e) { out.errors.config = e.message; }
    try {
      if (!curve) throw new Error('bonding curve account not found');
      // Bytes 49-80 of the curve account: pump.fun's creator, who is paid the creator fee.
      const creator = curve.data.length >= 81 ? new PublicKey(curve.data.subarray(49, 81)).toBase58() : null;
      out.curve = { address: curvePda(mint).toBase58(), complete: decodeCurve(curve.data).complete, creator, creatorIsTreasury: creator === VAULT.wallets.treasury };
    } catch (e) { out.errors.curve = e.message; }
  } else out.errors.program = out.errors.multisig = out.errors.config = batch.reason?.message || 'RPC read failed';

  if (mintRes.status === 'fulfilled' && mintRes.value?.value?.data?.parsed) {
    const v = mintRes.value.value;
    out.padToken = { mint: mint.toBase58(), tokenProgram: v.owner.toBase58(), ...mintAuthorities(v.data.parsed.info) };
  } else out.errors.padToken = mintRes.reason?.message || 'mint account not found';

  if (coinsRes.status === 'fulfilled') {
    // Every program account except the config PDA is a coin record; its first 32 bytes are the mint.
    out.coins = coinsRes.value
      .filter((a) => !a.pubkey.equals(configAddr))
      .map((a) => ({ record: a.pubkey.toBase58(), mint: new PublicKey(a.account.data).toBase58() }));
  } else out.errors.coins = coinsRes.reason?.message || 'getProgramAccounts failed';

  // Do not cache a read where every block failed: the next visitor should try again.
  const ok = out.program || out.multisig || out.padToken;
  if (ok) cache = { at: Date.now(), value: out };
  return out;
}
