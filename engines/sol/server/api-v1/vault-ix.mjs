/* mcp-vault account decoders and the two permissionless instructions the public
 * API builds: collect (tag 7) and distribute (tag 6).
 *
 * Kept here, not in shared/vault.js, because that file belongs to the site and the
 * splitter upgrade (tasks/v2-brief.md item 1) is changing it. Everything below is
 * taken from programs/mcp-vault/src/{lib.rs,handlers.rs}:
 *
 *   config PDA   seeds ["config"]  (lib.rs config_address; NOTE shared/vault.js
 *                configAddress(programId, admin) derives a different address, which
 *                does not exist on mainnet. Verified 2026-10-10: Erv3eJcn… = ["config"].)
 *   config       admin 32 @0 | split 4 x u16 @32 | wallets 3 x 32 @40 (liquidity,
 *                buyback, platform) | bump @136 | pending … | CONFIG_LEN 264
 *   collect      0 coin PDA (w) 1 creator token acct (w) 2 creator vault (w)
 *                3 creator vault token acct (w) 4 quote mint 5 token program
 *                6 associated token program 7 system program 8 pump event authority
 *                9 pump program
 *   distribute   0 config 1 coin PDA 2 fee token acct (w) 3 quote mint
 *                4 payee token (w) 5 liquidity token (w) 6 buyback token (w)
 *                7 platform token (w) 8 token program
 *   split_amounts: deployer, buyback, platform round down; liquidity takes the rest. */
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PUMP_PROGRAM_ID, PUMP_EVENT_AUTHORITY_PDA } from '@pump-fun/pump-sdk';

export const TAG_DISTRIBUTE = 6;
export const TAG_COLLECT = 7;
export const BUCKETS = ['deployer', 'liquidity', 'buyback', 'platform'];
const CREATOR_FEE_BPS = 200n;

export function vaultConfigAddress(programId) {
  return PublicKey.findProgramAddressSync([Buffer.from('config')], new PublicKey(programId))[0];
}

/** Decode the config account. Returns null if it is not a valid config. */
export function decodeConfig(info, programId) {
  if (!info || !info.owner || info.owner.toBase58() !== programId) return null;
  const d = Buffer.from(info.data);
  if (d.length < 264) return null;
  const key = (o) => new PublicKey(d.subarray(o, o + 32)).toBase58();
  const split = [0, 2, 4, 6].map((o) => d.readUInt16LE(32 + o));
  if (split.reduce((a, b) => a + b, 0) !== Number(CREATOR_FEE_BPS)) return null;
  return {
    admin: key(0),
    split: { deployer: split[0], liquidity: split[1], buyback: split[2], platform: split[3] },
    wallets: { liquidity: key(40), buyback: key(72), platform: key(104) },
  };
}

/** Same arithmetic as lib.rs split_amounts. */
export function splitAmounts(total, split) {
  const t = BigInt(total);
  const part = (bps) => (t * BigInt(bps)) / CREATOR_FEE_BPS;
  const deployer = part(split.deployer), buyback = part(split.buyback), platform = part(split.platform);
  return { deployer, liquidity: t - deployer - buyback - platform, buyback, platform };
}

export function collectIx({ programId, coin, feeAccount, creatorVault, creatorVaultAccount, quoteMint }) {
  const k = (pubkey, isWritable) => ({ pubkey: new PublicKey(pubkey), isSigner: false, isWritable });
  return new TransactionInstruction({
    programId: new PublicKey(programId),
    keys: [
      k(coin, true), k(feeAccount, true), k(creatorVault, true), k(creatorVaultAccount, true),
      k(quoteMint, false), k(TOKEN_PROGRAM_ID, false), k(ASSOCIATED_TOKEN_PROGRAM_ID, false),
      k(SystemProgram.programId, false), k(PUMP_EVENT_AUTHORITY_PDA, false), k(PUMP_PROGRAM_ID, false),
    ],
    data: Buffer.from([TAG_COLLECT]),
  });
}

export function distributeIx({ programId, config, coin, feeAccount, quoteMint, destinations }) {
  const k = (pubkey, isWritable) => ({ pubkey: new PublicKey(pubkey), isSigner: false, isWritable });
  return new TransactionInstruction({
    programId: new PublicKey(programId),
    keys: [
      k(config, false), k(coin, false), k(feeAccount, true), k(quoteMint, false),
      k(destinations.deployer, true), k(destinations.liquidity, true), k(destinations.buyback, true), k(destinations.platform, true),
      k(TOKEN_PROGRAM_ID, false),
    ],
    data: Buffer.from([TAG_DISTRIBUTE]),
  });
}
