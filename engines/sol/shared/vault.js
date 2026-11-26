// Instruction builders for the mcp-vault program (programs/mcp-vault).
// One encoder used by the website AND by tools/vault-live.mjs, so the bytes the
// site sends are the same bytes that were proven against the real program.
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';

export const TAG = { INIT: 1, PROPOSE: 2, APPLY_PENDING: 3, REGISTER_COIN: 4, SET_PAYEE: 5, DISTRIBUTE: 6, COLLECT: 7 };

/** On-chain payee kinds. Must match PayeeKind in programs/mcp-vault/src/lib.rs. */
export const PAYEE_KIND = { wallet: 0, holders: 1, moneroFund: 2 };

/** The PDA pump.fun lists as the coin's creator, and that signs every fee move. */
export function coinAuthority(programId, mint) {
  return PublicKey.findProgramAddressSync([Buffer.from('coin-authority'), new PublicKey(mint).toBuffer()], new PublicKey(programId))[0];
}

export function configAddress(programId, admin) {
  return PublicKey.findProgramAddressSync([Buffer.from('config'), new PublicKey(admin).toBuffer()], new PublicKey(programId))[0];
}

/**
 * Record a new coin and its payee. Must sit in the same transaction as pump's
 * create_v2, because the new mint has to sign it.
 */
export function registerCoinIx({ programId, mint, payer, payee, kind }) {
  if (!Number.isInteger(kind) || kind < 0 || kind > 2) throw new Error('Unknown payee kind.');
  const data = Buffer.concat([Buffer.from([TAG.REGISTER_COIN]), new PublicKey(payee).toBuffer(), Buffer.from([kind])]);
  return new TransactionInstruction({
    programId: new PublicKey(programId),
    keys: [
      { pubkey: coinAuthority(programId, mint), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(mint), isSigner: true, isWritable: false },
      { pubkey: new PublicKey(payer), isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/**
 * Turn the create form's choice into the on-chain payee.
 * `wallets` holds the pad's own receiving wallets; a choice whose wallet is not
 * configured yet is refused instead of silently falling back to something else.
 */
export function resolvePayee(choice, user, wallets = {}) {
  switch (choice?.kind) {
    case 'self':
    // Creator-signed holder rewards: on chain the share goes to the creator's own wallet;
    // holder payouts are prepared by the keeper and signed by the creator (server/keeper.mjs).
    case 'holders-signed':
      return { payee: new PublicKey(user), kind: PAYEE_KIND.wallet };
    case 'wallet': {
      let key;
      try { key = new PublicKey(String(choice.address || '').trim()); } catch { throw new Error('That wallet address is not a valid Solana address.'); }
      if (!PublicKey.isOnCurve(key.toBytes())) throw new Error('Use a normal wallet address, not a program account.');
      return { payee: key, kind: PAYEE_KIND.wallet };
    }
    case 'holders':
      if (!wallets.holderRewards) throw new Error('Holder rewards are not switched on yet. Choose your wallet or another wallet for now.');
      return { payee: new PublicKey(wallets.holderRewards), kind: PAYEE_KIND.holders };
    case 'monero-fund':
      if (!wallets.donation) throw new Error('The Monero fund payout is not set up yet. Choose your wallet or another wallet for now.');
      return { payee: new PublicKey(wallets.donation), kind: PAYEE_KIND.moneroFund };
    default:
      throw new Error('Choose where your 0.80% goes.');
  }
}