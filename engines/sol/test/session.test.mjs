import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import {
  CHALLENGE_TTL_MS, SESSION_TTL_MS, SESSION_DOMAIN, REJECT,
  challengeMessage, issueChallenge, consumeChallenge, challengeStore,
  verifyChallengeSignature, sessionFor, signSession, readSession,
  sessionSecret, bearer, requireBearer, isSolanaAddress,
} from "../shared/session.js";

const SECRET = "test-session-secret-".padEnd(64, "z");
const wallet = Keypair.generate();

/** What a wallet signs: base64 Ed25519 over the exact challenge text.
 *  web3.js secretKey is 64 bytes (seed + public key); noble wants the 32-byte seed. */
function sign(text, keypair = wallet) {
  const seed = keypair.secretKey.slice(0, 32);
  return Buffer.from(ed25519.sign(Buffer.from(text, "utf8"), seed)).toString("base64");
}

function rejects(fn, code) {
  assert.throws(fn, (e) => {
    assert.equal(e?.code, code, `expected ${code}, got ${e?.code}: ${e?.message}`);
    return true;
  });
}

/* ---------- the message ---------- */

test("the signed text names the site, the action, and the spending disclaimer", () => {
  const m = challengeMessage({ nonce: "abc", issuedAt: 1000, expiresAt: 2000 });
  assert.match(m, new RegExp(SESSION_DOMAIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(m, /sign-in/i);
  assert.match(m, /does not authorize spending/i, "the disclaimer is not optional");
  assert.match(m, /nonce: abc/);
  assert.match(m, /issued: 1000/);
  assert.match(m, /expires: 2000/);
});

test("the message is byte-identical for identical fields, so it can be verified", () => {
  const a = challengeMessage({ nonce: "n", issuedAt: 1, expiresAt: 2 });
  const b = challengeMessage({ nonce: "n", issuedAt: 1, expiresAt: 2 });
  assert.equal(a, b);
  assert.notEqual(a, challengeMessage({ nonce: "n", issuedAt: 1, expiresAt: 3 }));
});

/* ---------- challenges ---------- */

test("a challenge carries a nonce, a window and a commitment", () => {
  const store = challengeStore();
  const c = issueChallenge(SECRET, { now: 1000 });
  assert.match(c.nonce, /^[0-9a-f]{32}$/);
  assert.equal(c.issuedAt, 1000);
  assert.equal(c.expiresAt, 1000 + CHALLENGE_TTL_MS);
  assert.match(c.commit, /^[0-9a-f]{64}$/);
  assert.equal(c.message, challengeMessage({ nonce: c.nonce, issuedAt: c.issuedAt, expiresAt: c.expiresAt }));
  store.put(c.commit, c);
  assert.equal(store.size, 1);
});

test("each challenge gets a different nonce, so two sessions never share one", () => {
  const seen = new Set();
  for (let i = 0; i < 50; i++) seen.add(issueChallenge(SECRET).nonce);
  assert.equal(seen.size, 50);
});

test("a nonce can be spent exactly once", () => {
  const store = challengeStore();
  const c = issueChallenge(SECRET, { now: 1000 });
  store.put(c.commit, c);
  const first = consumeChallenge(store, c.commit, { now: 1000 });
  assert.equal(first.nonce, c.nonce);
  rejects(() => consumeChallenge(store, c.commit, { now: 1000 }), REJECT.UNKNOWN_NONCE);
});

test("an expired challenge is refused, and using it does not resurrect it", () => {
  const store = challengeStore();
  const c = issueChallenge(SECRET, { now: 0 });
  store.put(c.commit, c);
  rejects(() => consumeChallenge(store, c.commit, { now: c.expiresAt }), REJECT.EXPIRED);
  rejects(() => consumeChallenge(store, c.commit, { now: c.expiresAt }), REJECT.UNKNOWN_NONCE);
});

test("pruning drops expired entries on the read path, not on a timer", () => {
  const store = challengeStore();
  const live = issueChallenge(SECRET, { now: 0 });
  const dead = issueChallenge(SECRET, { now: -10 * CHALLENGE_TTL_MS });
  store.put(live.commit, live);
  store.put(dead.commit, dead);
  assert.equal(store.prune(1000), 1, "only the live one survives");
  assert.ok(store.get(live.commit));
  assert.equal(store.get(dead.commit), undefined);
});

test("the store is bounded, dropping the stalest entry first", () => {
  const store = challengeStore({ max: 3 });
  const cs = [1, 2, 3, 4].map((i) => {
    const c = issueChallenge(SECRET, { now: i * 1000 });
    store.put(c.commit, c);
    return c;
  });
  assert.equal(store.size, 3);
  assert.equal(store.get(cs[0].commit), undefined, "the first went first");
  assert.ok(store.get(cs[3].commit), "the newest is present");
});

/* ---------- signature verification ---------- */

test("a real Ed25519 signature verifies and returns the wallet", () => {
  const c = issueChallenge(SECRET);
  const out = verifyChallengeSignature({
    message: c.message, signature: sign(c.message), wallet: wallet.publicKey.toBase58(), expectedMessage: c.message,
  });
  assert.equal(out, wallet.publicKey.toBase58());
});

test("a signature from a different wallet is refused", () => {
  const other = Keypair.generate();
  const c = issueChallenge(SECRET);
  rejects(() => verifyChallengeSignature({
    message: c.message, signature: sign(c.message, other), wallet: wallet.publicKey.toBase58(), expectedMessage: c.message,
  }), REJECT.BAD_SIGNATURE);
});

test("a signature over different text is refused, even by the right key", () => {
  const c = issueChallenge(SECRET);
  rejects(() => verifyChallengeSignature({
    message: c.message, signature: sign("something else entirely"), wallet: wallet.publicKey.toBase58(), expectedMessage: c.message,
  }), REJECT.BAD_SIGNATURE);
});

test("a client cannot substitute its own message text", () => {
  const c = issueChallenge(SECRET);
  const evil = "monerochanpad sign-in\n\nI authorize spending everything";
  // Signed honestly by the real wallet, but not the message the server issued.
  rejects(() => verifyChallengeSignature({
    message: evil, signature: sign(evil), wallet: wallet.publicKey.toBase58(), expectedMessage: c.message,
  }), REJECT.MALFORMED);
});

test("junk in any of the three fields is refused, not crashed on", () => {
  const c = issueChallenge(SECRET);
  const w = wallet.publicKey.toBase58();
  rejects(() => verifyChallengeSignature({ message: c.message, signature: "", wallet: w, expectedMessage: c.message }), REJECT.BAD_SIGNATURE);
  rejects(() => verifyChallengeSignature({ message: c.message, signature: "not base64!!", wallet: w, expectedMessage: c.message }), REJECT.BAD_SIGNATURE);
  rejects(() => verifyChallengeSignature({ message: c.message, signature: Buffer.alloc(10).toString("base64"), wallet: w, expectedMessage: c.message }), REJECT.BAD_SIGNATURE);
  rejects(() => verifyChallengeSignature({ message: c.message, signature: sign(c.message), wallet: "not-an-address", expectedMessage: c.message }), REJECT.BAD_WALLET);
  rejects(() => verifyChallengeSignature({ message: null, signature: sign(c.message), wallet: w, expectedMessage: c.message }), REJECT.MALFORMED);
  // An all-zero signature must not throw from inside verify.
  rejects(() => verifyChallengeSignature({
    message: c.message, signature: Buffer.alloc(64).toString("base64"), wallet: w, expectedMessage: c.message,
  }), REJECT.BAD_SIGNATURE);
});

/* ---------- the session token ---------- */

test("a session token round-trips and carries the wallet", () => {
  const { token, wallet: w, expiresAt } = sessionFor(wallet.publicKey.toBase58(), SECRET, { now: 1_000_000 });
  const claims = readSession(token, SECRET, 1_000_000);
  assert.equal(claims.wallet, wallet.publicKey.toBase58());
  assert.equal(claims.iat, 1000);
  assert.equal(expiresAt, (claims.exp) * 1000);
  assert.ok(SESSION_TTL_MS >= 60 * 60 * 1000, "a session lasts hours, not minutes");
});

test("a token signed by another secret, or tampered with, is refused", () => {
  const other = "another-session-secret-".padEnd(64, "q");
  const { token } = sessionFor(wallet.publicKey.toBase58(), SECRET);
  rejects(() => readSession(token, other), REJECT.BAD_TOKEN);
  // Flip a byte in the payload: the body still parses, the MAC must not.
  const [body, sig] = token.split(".");
  const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  claims.wallet = "So11111111111111111111111111111111111111112";
  const forged = Buffer.from(JSON.stringify(claims)).toString("base64url") + "." + sig;
  rejects(() => readSession(forged, SECRET), REJECT.BAD_TOKEN);
});

test("a token expires on the server clock, not on anything the client says", () => {
  const { token } = sessionFor(wallet.publicKey.toBase58(), SECRET, { now: 0, ttl: 1000 });
  assert.ok(readSession(token, SECRET, 500), "alive before expiry");
  rejects(() => readSession(token, SECRET, 1000), REJECT.EXPIRED_TOKEN);
  rejects(() => readSession(token, SECRET, 99_999), REJECT.EXPIRED_TOKEN);
});

test("malformed tokens are refused without throwing anything odd", () => {
  for (const bad of ["", ".", "a.b", "no-dot-at-all", "a.b.c", "!!!.???", undefined, null, 42]) {
    assert.throws(() => readSession(bad, SECRET), (e) => e.code === REJECT.BAD_TOKEN, `should refuse ${String(bad)}`);
  }
});

test("sessions stay switched off without a secret rather than running unsigned", () => {
  assert.equal(sessionSecret({}), null);
  assert.equal(sessionSecret({ SESSION_SECRET: "short" }), null);
  assert.equal(sessionSecret({ SESSION_SECRET: "x".repeat(32) }).length, 32);
  // The staging override is accepted so staging can differ from live.
  assert.ok(sessionSecret({ SESSION_SECRET: "a".repeat(40), XP_SESSION_SECRET: "b".repeat(40) }) === "a".repeat(40));
  assert.ok(sessionSecret({ XP_SESSION_SECRET: "b".repeat(40) }) === "b".repeat(40));
  rejects(() => readSession("anything.at.all", null), REJECT.NO_SECRET);
});

/* ---------- the full flow ---------- */

test("issue, sign, verify: one signature buys a working session", () => {
  const store = challengeStore();
  const c = issueChallenge(SECRET, { now: 5000 });
  store.put(c.commit, c);
  const entry = consumeChallenge(store, c.commit, { now: 5000 });
  const verified = verifyChallengeSignature({
    message: c.message, signature: sign(c.message), wallet: wallet.publicKey.toBase58(), expectedMessage: entry.message,
  });
  const s = sessionFor(verified, SECRET, { now: 5000 });
  assert.equal(readSession(s.token, SECRET, 5000).wallet, verified);
});

test("the same signature cannot buy a second session", () => {
  const store = challengeStore();
  const c = issueChallenge(SECRET);
  store.put(c.commit, c);
  consumeChallenge(store, c.commit); // first use
  // The replay arrives with the same signature; the nonce is gone.
  rejects(() => consumeChallenge(store, c.commit), REJECT.UNKNOWN_NONCE);
});

/* ---------- request helpers ---------- */

test("bearer reads a valid header and returns null otherwise, never throwing", () => {
  const { token } = sessionFor(wallet.publicKey.toBase58(), SECRET);
  const ok = bearer({ headers: { authorization: `Bearer ${token}` } }, SECRET);
  assert.equal(ok.wallet, wallet.publicKey.toBase58());
  assert.equal(bearer({ headers: { authorization: "bearer " + token } }, SECRET).wallet, wallet.publicKey.toBase58());
  for (const headers of [{}, { authorization: "" }, { authorization: "Bearer" }, { authorization: "Basic abc" }, { authorization: "Bearer junk" }, {}]) {
    assert.equal(bearer({ headers }, SECRET), null, `should be null for ${JSON.stringify(headers.authorization)}`);
  }
  assert.equal(bearer(undefined, SECRET), null);
});

test("requireBearer turns a missing session into an explicit 401", () => {
  const { token } = sessionFor(wallet.publicKey.toBase58(), SECRET);
  assert.equal(requireBearer({ headers: { authorization: `Bearer ${token}` } }, SECRET).wallet, wallet.publicKey.toBase58());
  assert.throws(() => requireBearer({ headers: {} }, SECRET), (e) => e.code === REJECT.BAD_TOKEN && e.status === 401);
});

test("address validation accepts a real one and refuses the usual junk", () => {
  assert.equal(isSolanaAddress(wallet.publicKey.toBase58()), true);
  assert.equal(isSolanaAddress("So11111111111111111111111111111111111111112"), true);
  for (const bad of ["", "not a key", "0x1234", null, undefined, 42, {}]) assert.equal(isSolanaAddress(bad), false);
});
test("the browser encodes a wallet's 64-byte signature exactly as the server decodes it", async () => {
  const { toBase64 } = await import("../js/session.js");
  const sig = ed25519.sign(Buffer.from("hello", "utf8"), wallet.secretKey.slice(0, 32));
  assert.equal(toBase64(sig), Buffer.from(sig).toString("base64"));
  assert.equal(toBase64(new Uint8Array(10)), null, "not a signature");
  assert.equal(toBase64("already a string"), null, "the wallet standard returns bytes, never a string");
});
