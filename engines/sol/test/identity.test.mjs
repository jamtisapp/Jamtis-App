// The social layer's identity module (server/social/): accounts rooted in any sign-in
// source, linked identities, single-use proofs, and each source's verifier.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import { openMemory } from "../server/store.mjs";
import {
  signIn, link, unlink, identitiesOf, displayName, resolveAccount, accountOf, issueXCode, liveXCode, newCode, isAccountId,
} from "../server/social/identity.mjs";
import { verifyTelegramLogin, telegramHashOk, TG_AUTH_MAX_AGE_S } from "../server/social/sources/telegram.mjs";
import { parseXUrl, verifyXProof, isPrivateAddress, X_TWEET_MAX_AGE_MS } from "../server/social/sources/x.mjs";
import { verifySolana, verifyXmrpadKey } from "../server/social/sources/keys.mjs";

const NOW = Date.parse("2026-10-14T12:00:00Z");
const BOT = "123456:TEST-bot-token";

function tgLogin(fields, token = BOT) {
  const check = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join("\n");
  return { ...fields, hash: createHmac("sha256", createHash("sha256").update(token).digest()).update(check).digest("hex") };
}
const tg = (extra = {}) => tgLogin({ id: 5551234, first_name: "Ann", username: "ann_xmr", auth_date: Math.floor(NOW / 1000) - 30, ...extra });
const tgV = (login) => ({ source: "telegram", ...verifyTelegramLogin(login, { now: NOW, botToken: BOT }) });
let n = 0;
const sol = (addr = Keypair.generate().publicKey.toBase58()) => ({ source: "solana", subject: addr, handle: null, proof: `sig:${++n}` });
const xV = (id, handle, proof = `tweet:${++n}`) => ({ source: "x", subject: String(id), handle, proof });

/* ---------- accounts ---------- */

test("signing in with Telegram creates a Telegram-rooted account; signing in again finds it", () => {
  const d = openMemory();
  const a = signIn(d, tgV(tg()), { now: NOW });
  assert.ok(isAccountId(a.account) && a.created);
  const b = signIn(d, tgV(tg({ auth_date: Math.floor(NOW / 1000) - 10 })), { now: NOW });
  assert.deepEqual(b, { account: a.account, created: false });
  assert.equal(displayName(d, a.account), "@ann_xmr");
  assert.equal(identitiesOf(d, a.account).telegram.handle, "ann_xmr");
});

test("a wallet links to the Telegram-rooted account, and then signs into the same account", () => {
  const d = openMemory();
  const { account } = signIn(d, tgV(tg()), { now: NOW });
  const w = Keypair.generate().publicKey.toBase58();
  const r = link(d, account, sol(w), { now: NOW });
  assert.equal(r.linked, true);
  assert.ok(!("gained" in r), "linking pays out nothing");
  assert.equal(accountOf(d, "solana", w), account);
  assert.equal(signIn(d, sol(w), { now: NOW }).account, account, "wallet sign-in lands on the Telegram account");
  assert.equal(resolveAccount(d, w), account, "a wallet address opens the account's profile");
  assert.equal(identitiesOf(d, account).solana.address, w);
});

test("a wallet-rooted account can add Telegram, and the display name becomes the handle", () => {
  const d = openMemory();
  const w = Keypair.generate().publicKey.toBase58();
  const { account } = signIn(d, sol(w), { now: NOW });
  assert.equal(displayName(d, account), `${w.slice(0, 4)}…${w.slice(-4)}`);
  link(d, account, tgV(tg()), { now: NOW });
  assert.equal(displayName(d, account), "@ann_xmr");
});

test("an identity that is another profile's only sign-in cannot be taken; one with a spare can move", () => {
  const d = openMemory();
  const w = Keypair.generate().publicKey.toBase58();
  const walletAcc = signIn(d, sol(w), { now: NOW }).account;
  const tgAcc = signIn(d, tgV(tg()), { now: NOW }).account;
  assert.throws(() => link(d, tgAcc, sol(w), { now: NOW }), (e) => e.status === 409 && /own profile/.test(e.message));
  assert.equal(accountOf(d, "solana", w), walletAcc, "nothing moved");
  // Give the wallet account a second way in; now the wallet may move with a fresh proof.
  link(d, walletAcc, { source: "xmrpad", subject: "ab".repeat(32), handle: null, proof: "sig:x1" }, { now: NOW });
  const r = link(d, tgAcc, sol(w), { now: NOW });
  assert.equal(r.moved, true);
  assert.equal(accountOf(d, "solana", w), tgAcc);
});

test("proofs are single-use, for sign-in and for linking", () => {
  const d = openMemory();
  const login = tg();
  signIn(d, tgV(login), { now: NOW });
  assert.throws(() => signIn(d, tgV(login), { now: NOW }), /already used/);
  const { account } = signIn(d, tgV(tg({ auth_date: Math.floor(NOW / 1000) - 3 })), { now: NOW });
  assert.throws(() => link(d, account, tgV(login), { now: NOW }), /already used/, "re-proving with a spent login fails even on its own account");
});

test("a second X account replaces the first on the same profile; the first can link elsewhere", () => {
  const d = openMemory();
  const { account } = signIn(d, tgV(tg()), { now: NOW });
  assert.equal(link(d, account, xV(42, "alice"), { now: NOW }).linked, true);
  const swap = link(d, account, xV(77, "bob"), { now: NOW });
  assert.equal(swap.replaced, true);
  assert.equal(identitiesOf(d, account).x.handle, "bob");
  const other = signIn(d, sol(), { now: NOW }).account;
  assert.equal(link(d, other, xV(42, "alice"), { now: NOW }).linked, true);
  assert.equal(identitiesOf(d, other).x.handle, "alice");
});

test("the last way to sign in cannot be unlinked; X always can", () => {
  const d = openMemory();
  const { account } = signIn(d, tgV(tg()), { now: NOW });
  link(d, account, xV(1, "a"), { now: NOW });
  assert.throws(() => unlink(d, account, "telegram"), (e) => e.status === 409);
  assert.equal(unlink(d, account, "x").unlinked, true);
  link(d, account, sol(), { now: NOW });
  assert.equal(unlink(d, account, "telegram").unlinked, true, "the wallet still signs in");
  assert.throws(() => unlink(d, account, "solana"), (e) => e.status === 409);
});

test("X codes are per account, unambiguous, and expire", () => {
  const d = openMemory();
  const { account } = signIn(d, sol(), { now: NOW });
  assert.throws(() => liveXCode(d, account, { now: NOW }), /Get a code first/);
  const { code } = issueXCode(d, account, { now: NOW });
  assert.equal(liveXCode(d, account, { now: NOW }), code);
  assert.throws(() => liveXCode(d, account, { now: NOW + 25 * 3600_000 }), /expired/);
  for (let i = 0; i < 50; i++) assert.match(newCode(), /^MCHAN-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/);
});

/* ---------- source: Telegram ---------- */

test("Telegram: the documented hash check", () => {
  const login = tg();
  assert.ok(telegramHashOk(login, BOT));
  assert.ok(!telegramHashOk(login, "999:other-bot"));
  assert.ok(!telegramHashOk({ ...login, username: "someone_else" }, BOT));
  assert.ok(!telegramHashOk({ ...login, hash: "00".repeat(32) }, BOT));
  assert.ok(!telegramHashOk({ ...login, hash: "zz" }, BOT));
  assert.ok(!telegramHashOk(login, ""));
});

test("Telegram refusals: stale, future, tampered, extra fields, no token", () => {
  const v = (p, opts = {}) => () => verifyTelegramLogin(p, { now: NOW, botToken: BOT, ...opts });
  assert.throws(v(tg({ auth_date: Math.floor(NOW / 1000) - TG_AUTH_MAX_AGE_S - 1 })), /too old/);
  assert.throws(v(tg({ auth_date: Math.floor(NOW / 1000) + 3600 })), /future/);
  assert.throws(v({ ...tg(), username: "x_evil" }), /could not be verified/);
  assert.throws(v(tg({ is_admin: 1 })), /unexpected fields/);
  assert.throws(v(tg(), { botToken: "" }), /not set up/);
  assert.throws(v(null), /did not send/);
  assert.deepEqual(Object.keys(verifyTelegramLogin(tg(), { now: NOW, botToken: BOT })).sort(), ["handle", "proof", "subject"], "no name, no photo");
});

/* ---------- source: X ---------- */

function tweet({ id = "1846000000000000001", handle = "alice", authorId = "42", text, at = NOW - 60_000 } = {}) {
  return { tweet: { id, text, created_timestamp: Math.floor(at / 1000), author: { id: authorId, screen_name: handle } } };
}
const fx = (body) => { const f = async (path) => { f.calls.push(path); return body; }; f.calls = []; return f; };

test("X: URL parsing accepts posts and profiles on x.com / twitter.com only", () => {
  assert.deepEqual(parseXUrl("https://x.com/alice/status/123"), { kind: "tweet", handle: "alice", id: "123" });
  assert.deepEqual(parseXUrl("https://mobile.twitter.com/Alice_1/status/99?s=20"), { kind: "tweet", handle: "Alice_1", id: "99" });
  assert.deepEqual(parseXUrl("https://www.x.com/alice"), { kind: "bio", handle: "alice" });
  for (const bad of ["http://x.com/alice/status/1", "https://evil.com/alice/status/1", "https://x.com.evil.com/a/status/1",
    "https://user:pw@x.com/alice/status/1", "https://x.com:8443/alice/status/1", "https://x.com/alice/status/abc",
    "https://x.com/alice/likes", "https://x.com/al%2Fice/status/1", "not a url", ""]) assert.throws(() => parseXUrl(bad), undefined, bad);
});

test("X: the fetch path is built only from validated parts; private addresses are refused", async () => {
  const f = fx(tweet({ text: "MCHAN-ABCDEFGH" }));
  await verifyXProof("https://x.com/alice/status/1846000000000000001?ref=https://169.254.169.254/", "MCHAN-ABCDEFGH", { now: NOW, fetch: f });
  assert.deepEqual(f.calls, ["/alice/status/1846000000000000001"]);
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "::ffff:10.0.0.1"]) assert.ok(isPrivateAddress(ip), ip);
  for (const ip of ["104.21.3.4", "2606:4700::1"]) assert.ok(!isPrivateAddress(ip), ip);
});

test("X: post and bio proofs, and every refusal", async () => {
  const code = "MCHAN-ABCDEFGH";
  const ok = await verifyXProof("https://x.com/alice/status/1846000000000000001", code, { now: NOW, fetch: fx(tweet({ text: `gm ${code.toLowerCase()}` })) });
  assert.deepEqual(ok, { subject: "42", handle: "alice", proof: "tweet:1846000000000000001" });
  const url = "https://x.com/alice/status/1846000000000000001";
  await assert.rejects(verifyXProof(url, code, { now: NOW, fetch: fx(tweet({ text: "no code" })) }), /not in that post/);
  await assert.rejects(verifyXProof(url, code, { now: NOW, fetch: fx(tweet({ text: code, at: NOW - X_TWEET_MAX_AGE_MS - 1 })) }), /older than 24 hours/);
  await assert.rejects(verifyXProof(url, code, { now: NOW, fetch: fx(tweet({ text: code, handle: "mallory" })) }), /not written by/);
  await assert.rejects(verifyXProof(url, code, { now: NOW, fetch: fx(tweet({ text: code, id: "9" })) }), /could not be read/);
  const user = (description) => ({ user: { id: "42", screen_name: "alice", description } });
  await assert.rejects(verifyXProof("https://x.com/alice", code, { now: NOW, fetch: fx(user("vibes")) }), /not in that bio/);
  assert.equal((await verifyXProof("https://x.com/alice", code, { now: NOW, fetch: fx(user(`xmr ${code}`)) })).subject, "42");
});

/* ---------- sources: keys ---------- */

test("Solana and xmrpad key sources verify a signature over the issued message", () => {
  const msg = "Sign in to Monerochanpad. This does not authorize spending. Nonce: 00";
  const kp = Keypair.generate();
  const sig = Buffer.from(ed25519.sign(Buffer.from(msg), kp.secretKey.slice(0, 32))).toString("base64");
  const s = verifySolana({ message: msg, signature: sig, wallet: kp.publicKey.toBase58(), expectedMessage: msg, commit: "c1" });
  assert.equal(s.subject, kp.publicKey.toBase58());
  assert.throws(() => verifySolana({ message: msg, signature: sig, wallet: Keypair.generate().publicKey.toBase58(), expectedMessage: msg, commit: "c1" }));

  const priv = ed25519.utils.randomPrivateKey();
  const pub = Buffer.from(ed25519.getPublicKey(priv)).toString("hex");
  const xs = Buffer.from(ed25519.sign(Buffer.from(msg), priv)).toString("hex");
  delete process.env.SOCIAL_XMRPAD_KEYS;
  assert.throws(() => verifyXmrpadKey({ message: msg, signature: xs, key: pub, expectedMessage: msg, commit: "c2" }), /not switched on/);
  process.env.SOCIAL_XMRPAD_KEYS = "1";
  try {
    assert.equal(verifyXmrpadKey({ message: msg, signature: xs, key: pub, expectedMessage: msg, commit: "c2" }).subject, pub);
    assert.throws(() => verifyXmrpadKey({ message: msg + "x", signature: xs, key: pub, expectedMessage: msg, commit: "c2" }), /not the message/);
    assert.throws(() => verifyXmrpadKey({ message: msg, signature: xs, key: "00".repeat(32), expectedMessage: msg, commit: "c2" }), /does not match/);
  } finally { delete process.env.SOCIAL_XMRPAD_KEYS; }
});
