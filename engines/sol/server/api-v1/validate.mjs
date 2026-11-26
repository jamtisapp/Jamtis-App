/* Input validation for the public API. Every value that reaches a handler went
 * through one of these. They return the normalized value or throw invalid_param.
 * Nothing here trusts length, type or encoding of caller input. */
import { PublicKey } from '@solana/web3.js';
import { invalid } from './errors.mjs';

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const U64_MAX = 18446744073709551615n;

/** A Solana address. Decodes to exactly 32 bytes; returns canonical base58. */
export function address(value, name = 'address') {
  if (typeof value !== 'string' || !BASE58.test(value)) throw invalid(`${name} must be a base58 Solana address.`);
  let key;
  try { key = new PublicKey(value); } catch { throw invalid(`${name} must be a base58 Solana address.`); }
  const canonical = key.toBase58();
  if (canonical !== value) throw invalid(`${name} must be a base58 Solana address.`);
  return canonical;
}

/** A positive integer amount in base units, as a decimal string (u64). */
export function baseUnits(value, name = 'amount') {
  const s = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof s !== 'string' || !/^[1-9]\d{0,19}$/.test(s) || BigInt(s) > U64_MAX) {
    throw invalid(`${name} must be a positive integer in base units, as a string.`);
  }
  return s;
}

/** An integer within [min, max]. Accepts numbers or digit strings (query params). */
export function int(value, name, { min, max, fallback } = {}) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw invalid(`${name} is required.`);
  }
  const s = String(value);
  if (!/^-?\d{1,16}$/.test(s)) throw invalid(`${name} must be an integer.`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || (min !== undefined && n < min) || (max !== undefined && n > max)) {
    throw invalid(`${name} must be an integer between ${min} and ${max}.`);
  }
  return n;
}

/** One of a fixed set of strings. */
export function oneOf(value, name, allowed, fallback) {
  if ((value === undefined || value === null || value === '') && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value)) throw invalid(`${name} must be one of: ${allowed.join(', ')}.`);
  return value;
}

/** Opaque pagination cursor issued by this API: short URL-safe base64. */
export function cursor(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw invalid('cursor is not valid.');
  return value;
}

/** Plain JSON object body with only the allowed keys. Unknown keys are refused, not ignored. */
export function object(value, allowedKeys, name = 'body') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${name} must be a JSON object.`);
  for (const k of Object.keys(value)) if (!allowedKeys.includes(k)) throw invalid(`Unknown field: ${k}.`);
  return value;
}

/** Only the listed query parameters may appear, each at most once. */
export function query(searchParams, allowedKeys) {
  const out = {};
  for (const [k, v] of searchParams) {
    if (!allowedKeys.includes(k)) throw invalid(`Unknown query parameter: ${k}.`);
    if (k in out) throw invalid(`Query parameter ${k} appears more than once.`);
    if (v.length > 256) throw invalid(`Query parameter ${k} is too long.`);
    out[k] = v;
  }
  return out;
}
