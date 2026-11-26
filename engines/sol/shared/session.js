/* Wallet sign-in: one signature per session, then a short-lived bearer token.

   The shape is deliberate and it is the fix for the hoodstonk defect where the
   profile messages carried no nonce:

     1. GET  /api/session/challenge  -> { nonce, message, issuedAt, expiresAt }
     2. POST /api/session/verify     -> { token, wallet, expiresAt }
     3. every later call sends `Authorization: Bearer <token>`

   One signMessage buys a short window of normal API use. No per-action
   signatures, so chat posting and check-ins stay cheap, and a leaked token stops
   working on its own.

   What each part is for:

     nonce      makes every challenge single-use, so a signature captured from a
                log or a replayed request cannot be reused for a fresh session
     server     clock decides the day and the expiry. The client never supplies
                either, because a client that picks its own "today" picks its own XP
     domain     the message names this site and the action, so a signature given
                for one thing cannot be spent on another
     expiry     a signature older than the window is refused even if unused

   Verification uses @noble/curves ed25519, already a dependency. Signature
   checking is not the place to save bytes by rolling our own. */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";

/** How long a challenge stays usable, and how long a session lasts. */
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export const SESSION_DOMAIN = "monerochanpad";

/** Reasons a session is refused, as codes rather than prose, so tests can match. */
export const REJECT = Object.freeze({
  NO_SECRET: "session_signing_is_not_configured",
  BAD_WALLET: "that_is_not_a_solana_address",
  BAD_SIGNATURE: "signature_did_not_match",
  EXPIRED: "that_request_expired",
  UNKNOWN_NONCE: "unknown_or_already_used_challenge",
  MALFORMED: "malformed_session_request",
  BAD_TOKEN: "invalid_session",
  EXPIRED_TOKEN: "session_expired",
});

const err = (code, status = 400) => Object.assign(new Error(code), { status, code });

/**
 * The exact text a wallet signs. It must be reproducible byte for byte, so it is
 * built from sorted, explicit fields rather than JSON.stringify of an object.
 *
 * The "does not authorize spending" line is not decoration. A signMessage prompt
 * that does not say this is how people approve things they did not read.
 */
export function challengeMessage({ domain = SESSION_DOMAIN, nonce, issuedAt, expiresAt }) {
  return [
    `${domain} sign-in`,
    "",
    "Sign this to start a session on Monerochanpad.",
    "This does not authorize spending, sending, or any transaction.",
    "",
    `nonce: ${nonce}`,
    `issued: ${issuedAt}`,
    `expires: ${expiresAt}`,
  ].join("\n");
}

export function makeNonce() {
  return randomBytes(16).toString("hex");
}

/* ---------- secret handling ---------- */

const b64u = (buf) => Buffer.from(buf).toString("base64url");

/**
 * The session secret. SESSION_SECRET is preferred; XP_SESSION_SECRET is accepted so
 * staging can be given its own without disturbing the live service. Without one,
 * sessions stay switched off, because an unsigned session token is not a session.
 */
export function sessionSecret(env = process.env) {
  const raw = env.SESSION_SECRET || env.XP_SESSION_SECRET || "";
  return raw.length >= 32 ? raw : null;
}

function mac(secret, text) {
  return createHmac("sha256", secret).update(text).digest();
}

/* ---------- the token ---------- */

export function signSession(claims, secret) {
  const body = b64u(JSON.stringify(claims));
  return body + "." + b64u(mac(secret, "session:" + body));
}

/**
 * Verifies a bearer token and returns its claims, or throws with a REJECT code.
 *
 * The comparison is constant time and the MAC length is checked first, because a
 * length mismatch makes timingSafeEqual throw rather than return false.
 */
export function readSession(token, secret, now = Date.now()) {
  if (!secret) throw err(REJECT.NO_SECRET, 503);
  const parts = String(token || "").split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw err(REJECT.BAD_TOKEN, 401);
  const want = mac(secret, "session:" + parts[0]);
  const got = Buffer.from(parts[1], "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw err(REJECT.BAD_TOKEN, 401);
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    throw err(REJECT.BAD_TOKEN, 401);
  }
  if (!claims || typeof claims.wallet !== "string" || typeof claims.exp !== "number") {
    throw err(REJECT.BAD_TOKEN, 401);
  }
  if (claims.exp * 1000 <= now) throw err(REJECT.EXPIRED_TOKEN, 401);
  return claims;
}

/* ---------- challenge issuance ---------- */

/**
 * Builds a challenge and its commitment. The nonce is returned to the client and
 * also stored, so the server can tell a live challenge from a replayed one.
 *
 * `commit` is an HMAC over the nonce rather than the nonce itself, so a leaked
 * store still cannot be replayed as a signed message without the secret.
 */
export function issueChallenge(secret, { now = Date.now(), wallet = null } = {}) {
  const nonce = makeNonce();
  const issuedAt = now;
  const expiresAt = now + CHALLENGE_TTL_MS;
  return {
    nonce,
    issuedAt,
    expiresAt,
    message: challengeMessage({ nonce, issuedAt, expiresAt }),
    commit: mac(secret, "challenge:" + nonce).toString("hex"),
    wallet,
  };
}

/**
 * Consumes a challenge. Returns the nonce only if it was issued, is unused, and is
 * still inside its window. One call, because a used nonce is gone.
 */
export function consumeChallenge(store, commit, { now = Date.now() } = {}) {
  const entry = store.get(commit);
  if (!entry) throw err(REJECT.UNKNOWN_NONCE);
  store.delete(commit);
  if (entry.expiresAt <= now) throw err(REJECT.EXPIRED);
  return entry;
}

/* ---------- the verify step ---------- */

/**
 * Checks a real Ed25519 signature over the challenge text and returns the wallet.
 *
 * The message is REBUILT from the stored challenge rather than trusted from the
 * request. A client that sent its own message text alongside a valid signature
 * would otherwise be able to sign anything and have it checked against itself.
 */
export function verifyChallengeSignature({ message, signature, wallet, expectedMessage }) {
  if (typeof message !== "string" || message !== expectedMessage) throw err(REJECT.MALFORMED);
  if (typeof signature !== "string" || signature.length === 0) throw err(REJECT.BAD_SIGNATURE);
  let pub;
  let walletKey;
  try {
    pub = new PublicKey(wallet);
    walletKey = pub.toBytes();
  } catch {
    throw err(REJECT.BAD_WALLET);
  }
  let sig;
  try {
    sig = Buffer.from(signature, "base64");
    if (sig.length !== 64) throw new Error("wrong length");
  } catch {
    throw err(REJECT.BAD_SIGNATURE);
  }
  // ed25519.verify throws on a malformed point, which is itself a rejection.
  let ok = false;
  try {
    ok = ed25519.verify(sig, Buffer.from(message, "utf8"), walletKey);
  } catch {
    ok = false;
  }
  if (!ok) throw err(REJECT.BAD_SIGNATURE);
  return pub.toBase58();
}

/** The bearer token for a verified wallet. */
export function sessionFor(wallet, secret, { now = Date.now(), ttl = SESSION_TTL_MS } = {}) {
  const claims = { wallet, iat: Math.floor(now / 1000), exp: Math.floor((now + ttl) / 1000) };
  return { token: signSession(claims, secret), wallet, expiresAt: claims.exp * 1000 };
}

/* ---------- the store ---------- */

/**
 * In-memory challenge store. Deliberately in-memory: a restart drops outstanding
 * challenges, which costs a user one retry. Persisting them would mean writing
 * single-use secrets to disk for no benefit, since a challenge is worthless
 * after the window anyway.
 *
 * Pruned on read rather than on a timer, so an idle process holds nothing and
 * there is no timer to keep the process alive.
 */
export function challengeStore({ max = 5000 } = {}) {
  const store = new Map();
  return {
    get size() { return store.size; },
    put(commit, entry) {
      if (store.size >= max) {
        // Oldest first: Map preserves insertion order, so the front is the stalest.
        const oldest = store.keys().next();
        if (!oldest.done) store.delete(oldest.value);
      }
      store.set(commit, entry);
    },
    get: (commit) => store.get(commit),
    delete: (commit) => store.delete(commit),
    /** Drops expired entries. Called on the read path, not on a timer. */
    prune(now = Date.now()) {
      for (const [k, v] of store) if (v.expiresAt <= now) store.delete(k);
      return store.size;
    },
    clear: () => store.clear(),
  };
}

/* ---------- helpers the routes use ---------- */

/** The wallet on a request, or null. Never throws, so read routes stay simple. */
export function bearer(req, secret, now = Date.now()) {
  const raw = req?.headers?.authorization || "";
  if (!/^Bearer\s+\S+/i.test(raw)) return null;
  try {
    return readSession(raw.replace(/^Bearer\s+/i, ""), secret, now);
  } catch {
    return null;
  }
}

/** As `bearer`, but a missing or dead session is an error rather than null. */
export function requireBearer(req, secret, now = Date.now()) {
  const claims = bearer(req, secret, now);
  if (!claims) throw err(REJECT.BAD_TOKEN, 401);
  return claims;
}

export function isSolanaAddress(value) {
  try {
    new PublicKey(String(value));
    return true;
  } catch {
    return false;
  }
}