/* Identity source: Telegram Login Widget.
 *
 * Verified exactly as Telegram documents it: HMAC-SHA256 over the data-check-string
 * (every received field except `hash`, as key=value, sorted, joined by \n), keyed with
 * SHA256(bot token). auth_date must be recent. Only Telegram's documented fields are
 * accepted, so nothing unexpected is ever signed over. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { IdentityError } from '../errors.mjs';

export const SOURCE = 'telegram';
export const TG_AUTH_MAX_AGE_S = 15 * 60;
const FIELDS = ['id', 'first_name', 'last_name', 'username', 'photo_url', 'auth_date'];

/** Pure: true when `payload.hash` is Telegram's signature over the other fields. */
export function telegramHashOk(payload, botToken) {
  if (!payload || typeof payload !== 'object' || !botToken) return false;
  const hash = String(payload.hash || '');
  if (!/^[0-9a-f]{64}$/.test(hash)) return false;
  const check = Object.keys(payload).filter((k) => k !== 'hash' && payload[k] != null).sort()
    .map((k) => `${k}=${payload[k]}`).join('\n');
  const secret = createHash('sha256').update(botToken).digest();
  const want = createHmac('sha256', secret).update(check).digest();
  return timingSafeEqual(want, Buffer.from(hash, 'hex'));
}

/**
 * Checks a Login Widget payload. Returns { subject, handle, proof } or throws.
 * Does not consume the proof; the identity store does that, once.
 */
export function verifyTelegramLogin(payload, { now = Date.now(), botToken = process.env.TELEGRAM_BOT_TOKEN } = {}) {
  if (!botToken) throw new IdentityError('Telegram sign-in is not set up on this server.', 503);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new IdentityError('Telegram did not send a login.');
  for (const k of Object.keys(payload)) if (k !== 'hash' && !FIELDS.includes(k)) throw new IdentityError('Telegram login has unexpected fields.');
  if (!telegramHashOk(payload, botToken)) throw new IdentityError('That Telegram login could not be verified.');
  const authDate = Number(payload.auth_date);
  if (!Number.isInteger(authDate)) throw new IdentityError('That Telegram login has no date.');
  const age = Math.floor(now / 1000) - authDate;
  if (age > TG_AUTH_MAX_AGE_S) throw new IdentityError('That Telegram login is too old. Log in again.');
  if (age < -60) throw new IdentityError('That Telegram login is dated in the future.');
  if (!/^\d{1,20}$/.test(String(payload.id))) throw new IdentityError('That Telegram login has no account id.');
  const handle = /^[A-Za-z0-9_]{4,32}$/.test(String(payload.username || '')) ? String(payload.username) : null;
  return { subject: String(payload.id), handle, proof: `login:${payload.hash}` };
}
