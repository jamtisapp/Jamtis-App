/* Self-serve API keys, Sapling-style.
 *
 * A key only raises rate limits. It cannot move funds, sign anything, or read
 * anything private, so a leaked key costs its owner some rate limit and nothing else.
 *
 * Getting one: sign the key-management message (keyMessage) with a Solana wallet
 * and POST it. The server checks the ed25519 signature (@noble/curves, audited),
 * a timestamp within 5 minutes and a nonce it has not seen, then returns a random
 * key once. Only its SHA-256 is stored. Up to 5 active keys per wallet. Revoking
 * takes effect on the next request (one process, in-memory index).
 *
 * Storage: append-only JSONL (default .data/api-keys.jsonl, gitignored). Lines: {t:"create",id,wallet,hash,prefix,label,createdAt}
 * and {t:"revoke",id,at}. Folded into memory at start. */
import { createHash, randomBytes as defaultRandomBytes } from 'node:crypto';
import { readFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PublicKey } from '@solana/web3.js';
import { ed25519 } from '@noble/curves/ed25519';
import bs58 from 'bs58';
import { ApiError, invalid } from './errors.mjs';
import { address, object } from './validate.mjs';

export const MAX_KEYS_PER_WALLET = 5;
export const TIMESTAMP_WINDOW_SECONDS = 300;
export const KEY_PREFIX = 'mcp_';
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const KEY = /^mcp_[A-Za-z0-9_-]{43}$/;
const ID = /^[0-9a-f]{16}$/;

/** The exact text a wallet signs. The SDK builds the same string (tested). */
export function keyMessage({ action, wallet, timestamp, nonce }) {
  return [
    'Monerochanpad API',
    `Action: ${action}`,
    `Wallet: ${wallet}`,
    `Timestamp: ${timestamp}`,
    `Nonce: ${nonce}`,
    'This signature only manages API keys. It cannot move funds.',
  ].join('\n');
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function createKeyStore({
  path = process.env.API_KEYS_DB || '.data/api-keys.jsonl',
  now = () => Date.now(),
  randomBytes = defaultRandomBytes,
  append = (line) => { mkdirSync(dirname(path), { recursive: true }); appendFileSync(path, line + '\n', { mode: 0o600 }); },
  readAll = () => { try { return readFileSync(path, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } },
} = {}) {
  const byId = new Map(), byHash = new Map(), usedNonces = new Map();
  for (const line of readAll().split('\n')) {
    if (!line.trim()) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; } // a torn last line must not take the API down
    if (ev.t === 'create' && ID.test(ev.id) && /^[0-9a-f]{64}$/.test(ev.hash)) {
      const rec = { id: ev.id, wallet: ev.wallet, hash: ev.hash, prefix: ev.prefix, label: ev.label ?? null, createdAt: ev.createdAt, revokedAt: null, uses: 0, lastUsedAt: null };
      byId.set(rec.id, rec); byHash.set(rec.hash, rec);
    } else if (ev.t === 'revoke' && byId.has(ev.id)) {
      const rec = byId.get(ev.id); rec.revokedAt = ev.at; byHash.delete(rec.hash);
    }
  }
  const write = (ev) => {
    try { append(JSON.stringify(ev)); } catch { throw new ApiError('unavailable', 'Key storage is unavailable. Try again later.'); }
  };
  const active = (wallet) => [...byId.values()].filter((r) => r.wallet === wallet && !r.revokedAt);
  const view = (r) => ({ id: r.id, prefix: r.prefix, label: r.label, createdAt: r.createdAt, usesSinceRestart: r.uses, lastUsedAt: r.lastUsedAt });

  /** Authorization header -> key record id, or null when no header. Bad or revoked keys are 401, never silently downgraded. */
  function authenticate(header) {
    if (header === undefined || header === '') return null;
    const m = /^Bearer (\S+)$/.exec(String(header));
    if (!m || !KEY.test(m[1])) throw new ApiError('unauthorized', 'Authorization must be "Bearer mcp_…" with a valid API key.');
    const rec = byHash.get(sha256(m[1]));
    if (!rec) throw new ApiError('unauthorized', 'This API key is not valid or was revoked.');
    rec.uses += 1; rec.lastUsedAt = new Date(now()).toISOString();
    return rec.id;
  }

  /** Verify a signed key-management request. Returns the wallet. */
  function verifySigned(body, action) {
    const wallet = address(body.wallet, 'wallet');
    if (typeof body.timestamp !== 'string' || !TIMESTAMP.test(body.timestamp)) throw invalid('timestamp must be an ISO 8601 UTC time like 2026-10-10T12:00:00Z.');
    const skew = Math.abs(now() - Date.parse(body.timestamp));
    if (!(skew <= TIMESTAMP_WINDOW_SECONDS * 1000)) throw new ApiError('unauthorized', `timestamp must be within ${TIMESTAMP_WINDOW_SECONDS / 60} minutes of the server clock. Sign a fresh message.`);
    if (typeof body.nonce !== 'string' || !NONCE.test(body.nonce)) throw invalid('nonce must be 16-64 characters of A-Z, a-z, 0-9, _ or -.');
    let sig;
    try { sig = bs58.decode(String(body.signature ?? '')); } catch { sig = null; }
    if (!sig || sig.length !== 64) throw invalid('signature must be a base58 ed25519 signature (64 bytes).');
    const msg = new TextEncoder().encode(keyMessage({ action, wallet, timestamp: body.timestamp, nonce: body.nonce }));
    let ok = false;
    try { ok = ed25519.verify(sig, msg, new PublicKey(wallet).toBytes()); } catch { ok = false; }
    if (!ok) throw new ApiError('unauthorized', 'Signature does not match the key-management message for this wallet.');
    const t = now();
    for (const [n, until] of usedNonces) if (until < t) usedNonces.delete(n);
    const nonceKey = `${wallet}:${body.nonce}`;
    if (usedNonces.has(nonceKey)) throw new ApiError('unauthorized', 'This signed message was already used. Sign a fresh one.');
    usedNonces.set(nonceKey, t + TIMESTAMP_WINDOW_SECONDS * 2000);
    return wallet;
  }

  function create(body) {
    const input = object(body, ['wallet', 'timestamp', 'nonce', 'signature', 'label']);
    if (input.label !== undefined && (typeof input.label !== 'string' || !/^[\x20-\x7e]{1,40}$/.test(input.label))) throw invalid('label must be 1-40 printable ASCII characters.');
    const wallet = verifySigned(input, 'create-key');
    if (active(wallet).length >= MAX_KEYS_PER_WALLET) throw new ApiError('refused', `This wallet already has ${MAX_KEYS_PER_WALLET} active keys. Revoke one first.`);
    const key = KEY_PREFIX + Buffer.from(randomBytes(32)).toString('base64url');
    const rec = {
      id: Buffer.from(randomBytes(8)).toString('hex'), wallet, hash: sha256(key), prefix: key.slice(0, 12),
      label: input.label ?? null, createdAt: new Date(now()).toISOString(), revokedAt: null, uses: 0, lastUsedAt: null,
    };
    write({ t: 'create', id: rec.id, wallet, hash: rec.hash, prefix: rec.prefix, label: rec.label, createdAt: rec.createdAt });
    byId.set(rec.id, rec); byHash.set(rec.hash, rec);
    return { key, ...view(rec), wallet, note: 'Shown once. Only its hash is stored. Send it as "Authorization: Bearer <key>".' };
  }

  function list(body) {
    const wallet = verifySigned(object(body, ['wallet', 'timestamp', 'nonce', 'signature']), 'list-keys');
    return { wallet, data: active(wallet).map(view), maxPerWallet: MAX_KEYS_PER_WALLET };
  }

  function revoke(body) {
    const input = object(body, ['wallet', 'timestamp', 'nonce', 'signature', 'id']);
    if (typeof input.id !== 'string' || !ID.test(input.id)) throw invalid('id must be a key id from the list.');
    const wallet = verifySigned(input, `revoke-key ${input.id}`);
    const rec = byId.get(input.id);
    if (!rec || rec.wallet !== wallet || rec.revokedAt) throw new ApiError('not_found', 'No active key with this id for this wallet.');
    const at = new Date(now()).toISOString();
    write({ t: 'revoke', id: rec.id, at });
    rec.revokedAt = at; byHash.delete(rec.hash);
    return { id: rec.id, revokedAt: at };
  }

  return {
    authenticate,
    ops: {
      createKey: ({ body }) => ({ body: create(body), status: 201 }),
      listKeys: ({ body }) => ({ body: list(body) }),
      revokeKey: ({ body }) => ({ body: revoke(body) }),
    },
  };
}
