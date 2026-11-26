// The social layer (server/social.mjs) through the real handleApi: off by default and
// indistinguishable from a missing route, then the whole loop with the switch on.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";

delete process.env.V2_SOCIAL_ENABLED;
delete process.env.TELEGRAM_BOT_TOKEN;
process.env.SESSION_SECRET = "social-route-test-secret-".padEnd(64, "s");
process.env.SOCIAL_DB = join(mkdtempSync(join(tmpdir(), "social-routes-")), "social.sqlite");
const { handleApi } = await import("../server/api.mjs");

const MINT = "87sezD3dkRJfmVtJfFivMKTjd4afSDahTjq664Yapump";
const wallet = Keypair.generate();
const W = wallet.publicKey.toBase58();
const sign = (text) => Buffer.from(ed25519.sign(Buffer.from(text, "utf8"), wallet.secretKey.slice(0, 32))).toString("base64");

let ip = 0;
async function call({ method = "GET", path, headers = {}, body = null }) {
  const chunks = body ? [Buffer.from(JSON.stringify(body))] : [];
  const out = { status: 0, json: null };
  const req = {
    method,
    headers: { host: "pad.test", ...(body ? { "content-type": "application/json" } : {}), ...headers },
    // A fresh address per call keeps the host's per-IP limits out of these tests.
    socket: { remoteAddress: `10.1.${(ip >> 8) & 255}.${ip++ & 255}` },
    on() {},
    [Symbol.asyncIterator]: async function* () { for (const c of chunks) yield c; },
  };
  const res = { writeHead(s) { out.status = s; }, end(t) { out.json = t ? JSON.parse(t) : null; }, write() {} };
  await handleApi(req, res, new URL(path, "http://pad.test"));
  return out;
}

const OFF_PATHS = [
  ["GET", "/api/social/status"], ["GET", "/api/session/challenge"],
  ["GET", "/api/chat/room/global"], ["POST", "/api/chat/post"],
  ["GET", "/api/leaders/launchers"],
];

test("switched off by default: every social route answers exactly like a missing route", async () => {
  for (const [method, path] of OFF_PATHS) {
    const missing = await call({ method, path: "/api/no-such-route", body: method === "POST" ? {} : null });
    const r = await call({ method, path, body: method === "POST" ? {} : null });
    assert.deepEqual(r, missing, `${method} ${path} must not reveal it exists`);
  }
});

test("only the exact value 1 switches it on", async () => {
  for (const v of ["true", "yes", "0", " 1"]) {
    process.env.V2_SOCIAL_ENABLED = v;
    assert.notEqual((await call({ path: "/api/social/status" })).status, 200, `V2_SOCIAL_ENABLED=${JSON.stringify(v)}`);
  }
  delete process.env.V2_SOCIAL_ENABLED;
});

test("switched on: sign in and chat; check-in and XP routes are gone", async () => {
  process.env.V2_SOCIAL_ENABLED = "1";
  try {
    const status = await call({ path: "/api/social/status" });
    assert.deepEqual(status.json, { enabled: true, sessions: true, telegramBot: null });

    const c = (await call({ path: "/api/session/challenge" })).json;
    assert.match(c.message, /does not authorize spending/i);
    const v = await call({ method: "POST", path: "/api/session/verify", body: { commit: c.commit, message: c.message, signature: sign(c.message), wallet: W } });
    assert.equal(v.status, 200, JSON.stringify(v.json));
    assert.match(v.json.account, /^acc_[0-9a-f]{16}$/, "a session is an account, never a wallet address");
    assert.equal(v.json.display, `${W.slice(0, 4)}…${W.slice(-4)}`);
    const auth = { authorization: `Bearer ${v.json.token}` };
    const ACC = v.json.account;

    // A replayed challenge is refused.
    const replay = await call({ method: "POST", path: "/api/session/verify", body: { commit: c.commit, message: c.message, signature: sign(c.message), wallet: W } });
    assert.notEqual(replay.status, 200);

    for (const [method, path] of [["POST", "/api/xp/checkin"], ["GET", "/api/xp/board"], ["GET", `/api/xp/me/${W}`]]) {
      const missing = await call({ method, path: "/api/no-such-route", headers: auth, body: method === "POST" ? {} : null });
      assert.deepEqual(await call({ method, path, headers: auth, body: method === "POST" ? {} : null }), missing, `${method} ${path} no longer exists`);
    }

    const post = await call({ method: "POST", path: "/api/chat/post", headers: auth, body: { room: "global", text: "gm from the test" } });
    assert.equal(post.status, 200, JSON.stringify(post.json));
    assert.ok(!("gained" in post.json), "chat pays out nothing");
    const coin = await call({ method: "POST", path: "/api/chat/post", headers: auth, body: { room: `coin:${MINT}`, text: "nice chart" } });
    assert.equal(coin.status, 200, JSON.stringify(coin.json));

    const promo = await call({ method: "POST", path: "/api/chat/post", headers: auth, body: { room: "global", text: "free airdrop at https://scam.example claim now" } });
    assert.notEqual(promo.status, 200, "links and promos never post straight through");

    const room = await call({ path: `/api/chat/room/${MINT}` });
    assert.equal(room.status, 200);
    assert.ok(room.json.messages.some((m) => m.body === "nice chart"));
    assert.ok(!room.json.messages.some((m) => /scam\.example/.test(m.body || "")));
    const global = await call({ path: "/api/chat/room/global" });
    assert.ok(global.json.messages.some((m) => m.body === "gm from the test"));
    assert.ok(!global.json.messages.some((m) => m.body === "nice chart"), "coin rooms and the global room are separate");

    const me = await call({ path: "/api/account/me", headers: auth });
    assert.equal(me.json.identities.solana.address, W);
    assert.equal(me.json.account, ACC);
  } finally {
    delete process.env.V2_SOCIAL_ENABLED;
  }
});

test("switched on without SESSION_SECRET: signed routes refuse with 503, never run open", async () => {
  process.env.V2_SOCIAL_ENABLED = "1";
  const secret = process.env.SESSION_SECRET;
  delete process.env.SESSION_SECRET;
  try {
    assert.equal((await call({ path: "/api/session/challenge" })).status, 503);
    assert.equal((await call({ method: "POST", path: "/api/chat/post", body: { room: "global", text: "hi" } })).status, 503);
    assert.deepEqual((await call({ path: "/api/social/status" })).json, { enabled: true, sessions: false, telegramBot: null });
  } finally {
    process.env.SESSION_SECRET = secret;
    delete process.env.V2_SOCIAL_ENABLED;
  }
});

test("Telegram sign-in route: a Telegram-rooted account chats as @handle", async () => {
  const { createHash, createHmac } = await import("node:crypto");
  process.env.V2_SOCIAL_ENABLED = "1";
  process.env.TELEGRAM_BOT_TOKEN = "123456:route-test-token";
  process.env.TELEGRAM_LOGIN_BOT = "monerochan_test_bot";
  try {
    const fields = { id: 424242, first_name: "Ann", username: "ann_route", auth_date: Math.floor(Date.now() / 1000) - 5 };
    const check = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join("\n");
    const hash = createHmac("sha256", createHash("sha256").update(process.env.TELEGRAM_BOT_TOKEN).digest()).update(check).digest("hex");
    const status = await call({ path: "/api/social/status" });
    assert.equal(status.json.telegramBot, "monerochan_test_bot");
    const s = await call({ method: "POST", path: "/api/session/telegram", body: { login: { ...fields, hash } } });
    assert.equal(s.status, 200, JSON.stringify(s.json));
    assert.match(s.json.account, /^acc_/);
    assert.equal(s.json.identity, "telegram");
    const auth = { authorization: `Bearer ${s.json.token}` };
    const post = await call({ method: "POST", path: "/api/chat/post", headers: auth, body: { room: "global", text: "gm from telegram" } });
    assert.equal(post.status, 200, JSON.stringify(post.json));
    assert.equal(post.json.message.display, "@ann_route");
    // Link a wallet to it with a fresh signature; the wallet then signs into the same account.
    const c2 = (await call({ path: "/api/session/challenge" })).json;
    const linkW = await call({ method: "POST", path: "/api/account/link/solana", headers: auth, body: { commit: c2.commit, message: c2.message, signature: sign(c2.message), wallet: W } });
    assert.equal(linkW.status, 409, "this wallet is already the only way into its own profile");
    const other = Keypair.generate();
    const c3 = (await call({ path: "/api/session/challenge" })).json;
    const sig3 = Buffer.from(ed25519.sign(Buffer.from(c3.message), other.secretKey.slice(0, 32))).toString("base64");
    const linked = await call({ method: "POST", path: "/api/account/link/solana", headers: auth, body: { commit: c3.commit, message: c3.message, signature: sig3, wallet: other.publicKey.toBase58() } });
    assert.equal(linked.status, 200, JSON.stringify(linked.json));
    assert.equal(linked.json.identities.solana.address, other.publicKey.toBase58());
    const c4 = (await call({ path: "/api/session/challenge" })).json;
    const sig4 = Buffer.from(ed25519.sign(Buffer.from(c4.message), other.secretKey.slice(0, 32))).toString("base64");
    const back = await call({ method: "POST", path: "/api/session/verify", body: { commit: c4.commit, message: c4.message, signature: sig4, wallet: other.publicKey.toBase58() } });
    assert.equal(back.json.account, s.json.account, "the linked wallet signs into the Telegram-rooted account");
    assert.equal((await call({ method: "POST", path: "/api/account/unlink", headers: auth, body: { source: "telegram" } })).status, 200);
    assert.equal((await call({ method: "POST", path: "/api/account/unlink", headers: auth, body: { source: "solana" } })).status, 409, "the last way in stays");
    const replay = await call({ method: "POST", path: "/api/session/telegram", body: { login: { ...fields, hash } } });
    assert.equal(replay.status, 400);
    const small = await call({ path: "/api/chat/room/global?limit=1" });
    assert.equal(small.json.messages.length, 1);
  } finally {
    delete process.env.V2_SOCIAL_ENABLED; delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_LOGIN_BOT;
  }
});
