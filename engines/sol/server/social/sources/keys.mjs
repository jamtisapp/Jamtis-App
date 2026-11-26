/* Identity sources that prove a key by signing a server challenge.
 *
 *   solana   a Solana wallet (base58 ed25519 public key), signMessage over the challenge.
 *   xmrpad   an xmrpad account key (hex ed25519 public key). For the Monero side, where
 *            users have no Solana wallet. Off unless SOCIAL_XMRPAD_KEYS=1.
 *
 * The challenge (nonce, expiry, "does not authorize spending") is shared/session.js's;
 * it is single-use and consumed before this runs. */
import { ed25519 } from '@noble/curves/ed25519';
import { verifyChallengeSignature } from '../../../shared/session.js';
import { IdentityError } from '../errors.mjs';

export const SOLANA = 'solana';
export const XMRPAD = 'xmrpad';
export const xmrpadKeysEnabled = () => process.env.SOCIAL_XMRPAD_KEYS === '1';

/** Returns { subject, handle: null, proof } for a Solana wallet signature. */
export function verifySolana({ message, signature, wallet, expectedMessage, commit }) {
  const subject = verifyChallengeSignature({ message, signature, wallet, expectedMessage });
  return { subject, handle: null, proof: `sig:${commit}` };
}

/** Returns { subject, handle: null, proof } for an xmrpad ed25519 key signature (hex key, base64 or hex signature). */
export function verifyXmrpadKey({ message, signature, key, expectedMessage, commit }) {
  if (!xmrpadKeysEnabled()) throw new IdentityError('xmrpad keys are not switched on here.', 503);
  if (typeof message !== 'string' || message !== expectedMessage) throw new IdentityError('That is not the message this server issued.');
  const pub = String(key || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pub)) throw new IdentityError('That is not an xmrpad key.');
  const raw = String(signature || '');
  const sig = /^[0-9a-f]{128}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (sig.length !== 64) throw new IdentityError('That signature is not 64 bytes.');
  let ok = false;
  try { ok = ed25519.verify(sig, Buffer.from(message, 'utf8'), Buffer.from(pub, 'hex')); } catch { ok = false; }
  if (!ok) throw new IdentityError('That signature does not match the key.');
  return { subject: pub, handle: null, proof: `sig:${commit}` };
}
