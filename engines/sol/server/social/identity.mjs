/* Accounts and identities: the root of the social layer.
 *
 * An ACCOUNT is the thing that has a profile and chat messages. Its id
 * is opaque (`acc_` + 16 hex). It is never a wallet address, so the same social layer
 * runs where people have no Solana wallet at all (xmrpad, on the Monero side).
 *
 * An IDENTITY is a proven handle on the outside world, attached to exactly one account:
 *
 *   source     sign in?  proof
 *   telegram   yes       Login Widget hash, bot token          (sources/telegram.mjs)
 *   solana     yes       signMessage over a server challenge   (sources/keys.mjs)
 *   xmrpad     yes       ed25519 key over a server challenge   (sources/keys.mjs, off by default)
 *   x          no        one-time code in a tweet or the bio   (sources/x.mjs)
 *
 * Signing in with an identity that has no account creates one; that identity is its
 * root. Every other identity is LINKED to an existing account with a fresh proof. A
 * proof is single-use. One identity, one account; one identity per source per account.
 *
 * Moving an identity between accounts: allowed with a fresh proof, EXCEPT when it is
 * the other account's only way to sign in, because that would strand its profile. The
 * user is told to sign in with that identity and link from there instead.
 *
 * Only handles and subject ids are stored: no names, no photos. The identity_paid
 * table is legacy (it recorded link rewards, which no longer exist). */
import { randomBytes } from 'node:crypto';
import { IdentityError } from './errors.mjs';

export { IdentityError };
export const SIGN_IN_SOURCES = ['telegram', 'solana', 'xmrpad'];
export const SOURCES = [...SIGN_IN_SOURCES, 'x'];
export const X_CODE_TTL_MS = 24 * 3600_000;
const ACCOUNT_RE = /^acc_[0-9a-f]{16}$/;
export const isAccountId = (s) => typeof s === 'string' && ACCOUNT_RE.test(s);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id      TEXT PRIMARY KEY,
  created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS identities (
  source    TEXT NOT NULL,
  subject   TEXT NOT NULL,
  account   TEXT NOT NULL,
  handle    TEXT,
  proof     TEXT NOT NULL,
  proved_at TEXT NOT NULL,
  PRIMARY KEY (source, subject)
);
CREATE UNIQUE INDEX IF NOT EXISTS identities_account ON identities(source, account);
CREATE INDEX IF NOT EXISTS identities_by_account ON identities(account);
CREATE TABLE IF NOT EXISTS identity_proofs (
  source TEXT NOT NULL,
  proof  TEXT NOT NULL,
  at     TEXT NOT NULL,
  PRIMARY KEY (source, proof)
);
CREATE TABLE IF NOT EXISTS identity_paid (
  source  TEXT NOT NULL,
  subject TEXT NOT NULL,
  account TEXT NOT NULL,
  at      TEXT NOT NULL,
  PRIMARY KEY (source, subject)
);
CREATE TABLE IF NOT EXISTS x_codes (
  account TEXT PRIMARY KEY,
  code    TEXT NOT NULL UNIQUE,
  expires INTEGER NOT NULL
);
`;
const ready = new WeakSet();
export function ensureIdentitySchema(d) {
  if (!ready.has(d)) { d.exec(SCHEMA); ready.add(d); }
  return d;
}

function tx(d, fn) {
  d.exec('BEGIN IMMEDIATE');
  try { const r = fn(); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; }
}

function consumeProof(d, source, proof, at) {
  if (d.prepare('SELECT 1 FROM identity_proofs WHERE source = ? AND proof = ?').get(source, proof)) {
    throw new IdentityError('That proof was already used. Make a fresh one.');
  }
  d.prepare('INSERT INTO identity_proofs (source, proof, at) VALUES (?, ?, ?)').run(source, proof, at);
}

const signInCount = (d, account) => d.prepare(
  `SELECT COUNT(*) AS n FROM identities WHERE account = ? AND source IN (${SIGN_IN_SOURCES.map(() => '?').join(',')})`,
).get(account, ...SIGN_IN_SOURCES).n;

/* ---------- reading ---------- */

export function accountOf(d, source, subject) {
  ensureIdentitySchema(d);
  return d.prepare('SELECT account FROM identities WHERE source = ? AND subject = ?').get(source, String(subject))?.account ?? null;
}

/** Accepts an account id or a Solana wallet address (for profile links); returns the account or null. */
export function resolveAccount(d, idOrWallet) {
  ensureIdentitySchema(d);
  const s = String(idOrWallet || '');
  if (isAccountId(s)) return d.prepare('SELECT id FROM accounts WHERE id = ?').get(s)?.id ?? null;
  return accountOf(d, 'solana', s) || accountOf(d, 'xmrpad', s.toLowerCase());
}

/** Public view of an account's identities: handles and public keys only. */
export function identitiesOf(d, account) {
  ensureIdentitySchema(d);
  const out = { telegram: null, solana: null, xmrpad: null, x: null };
  for (const r of d.prepare('SELECT source, subject, handle, proved_at FROM identities WHERE account = ?').all(account)) {
    if (!(r.source in out)) continue;
    out[r.source] = r.source === 'solana' || r.source === 'xmrpad'
      ? { address: r.subject, linkedAt: r.proved_at }
      : { handle: r.handle ?? null, linkedAt: r.proved_at };
  }
  return out;
}

const short = (s) => (s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s);

/** The name shown for an account: a proven handle first, never a self-chosen one. */
export function displayName(d, account) {
  const i = identitiesOf(d, account);
  if (i.telegram?.handle) return '@' + i.telegram.handle;
  if (i.x?.handle) return '@' + i.x.handle;
  if (i.solana) return short(i.solana.address);
  if (i.xmrpad) return 'xmr:' + short(i.xmrpad.address);
  const tg = d.prepare("SELECT subject FROM identities WHERE account = ? AND source = 'telegram'").get(account);
  if (tg) return 'TG ' + tg.subject.slice(-4);
  return 'acc ' + String(account).slice(-4);
}

/* ---------- sign-in and linking ---------- */

/**
 * Signs in with a verified identity. Returns { account, created }. The proof is consumed.
 * @param {{source:string, subject:string, handle?:string|null, proof:string}} v
 */
export function signIn(d, v, { now = Date.now() } = {}) {
  ensureIdentitySchema(d);
  if (!SIGN_IN_SOURCES.includes(v.source)) throw new IdentityError('That cannot be used to sign in.');
  const at = new Date(now).toISOString();
  return tx(d, () => {
    consumeProof(d, v.source, v.proof, at);
    const existing = d.prepare('SELECT account FROM identities WHERE source = ? AND subject = ?').get(v.source, v.subject);
    if (existing) {
      if (v.handle) d.prepare('UPDATE identities SET handle = ? WHERE source = ? AND subject = ?').run(v.handle, v.source, v.subject);
      return { account: existing.account, created: false };
    }
    const account = 'acc_' + randomBytes(8).toString('hex');
    d.prepare('INSERT INTO accounts (id, created) VALUES (?, ?)').run(account, at);
    d.prepare('INSERT INTO identities (source, subject, account, handle, proof, proved_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(v.source, v.subject, account, v.handle ?? null, v.proof, at);
    return { account, created: true };
  });
}

/**
 * Links a verified identity to `account`. Returns { linked, moved, replaced }.
 * Replaces this account's previous identity of the same source.
 */
export function link(d, account, v, { now = Date.now() } = {}) {
  ensureIdentitySchema(d);
  if (!SOURCES.includes(v.source)) throw new IdentityError('Unknown identity source.');
  if (!isAccountId(account)) throw new IdentityError('Sign in first.', 401);
  const at = new Date(now).toISOString();
  return tx(d, () => {
    const prior = d.prepare('SELECT account FROM identities WHERE source = ? AND subject = ?').get(v.source, v.subject);
    if (prior && prior.account !== account && SIGN_IN_SOURCES.includes(v.source) && signInCount(d, prior.account) <= 1) {
      throw new IdentityError('That account already has its own profile here. Sign in with it, then link this one from there.', 409);
    }
    const mine = d.prepare('SELECT subject FROM identities WHERE source = ? AND account = ?').get(v.source, account);
    // Replacing this account's only sign-in identity with another of the same source is fine:
    // the new one signs in. Nothing else is left without a way in.
    consumeProof(d, v.source, v.proof, at);
    d.prepare('DELETE FROM identities WHERE source = ? AND (subject = ? OR account = ?)').run(v.source, v.subject, account);
    d.prepare('INSERT INTO identities (source, subject, account, handle, proof, proved_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(v.source, v.subject, account, v.handle ?? null, v.proof, at);
    return { linked: true, moved: !!prior && prior.account !== account, replaced: !!mine && mine.subject !== v.subject };
  });
}

/** Removes a linked identity. The last way to sign in can never be removed. */
export function unlink(d, account, source) {
  ensureIdentitySchema(d);
  if (!SOURCES.includes(source)) throw new IdentityError('Unknown identity source.');
  const has = d.prepare('SELECT 1 FROM identities WHERE source = ? AND account = ?').get(source, account);
  if (!has) return { unlinked: false };
  if (SIGN_IN_SOURCES.includes(source) && signInCount(d, account) <= 1) {
    throw new IdentityError('That is your only way to sign in. Link another one first.', 409);
  }
  d.prepare('DELETE FROM identities WHERE source = ? AND account = ?').run(source, account);
  return { unlinked: true };
}

/* ---------- X codes ---------- */

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function newCode(bytes = randomBytes(8)) {
  return 'MCHAN-' + [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

/** Issues (or re-issues) the account's X code. One live code per account. */
export function issueXCode(d, account, { now = Date.now() } = {}) {
  ensureIdentitySchema(d);
  const code = newCode();
  const expires = now + X_CODE_TTL_MS;
  d.prepare('INSERT INTO x_codes (account, code, expires) VALUES (?, ?, ?) ON CONFLICT(account) DO UPDATE SET code = excluded.code, expires = excluded.expires')
    .run(account, code, expires);
  return { code, expiresAt: new Date(expires).toISOString() };
}

export function liveXCode(d, account, { now = Date.now() } = {}) {
  ensureIdentitySchema(d);
  const r = d.prepare('SELECT code, expires FROM x_codes WHERE account = ?').get(account);
  if (!r) throw new IdentityError('Get a code first.');
  if (r.expires < now) throw new IdentityError('That code expired. Get a new one.');
  return r.code;
}

export function spendXCode(d, account) {
  d.prepare('DELETE FROM x_codes WHERE account = ?').run(account);
}
