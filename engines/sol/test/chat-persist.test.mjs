import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import { openMemory } from "../server/store.mjs";
import { ensureChatSchema, saveMessage, loadMessages, saveHold, saveReport, moderationQueue, trimRoom } from "../server/chat-store.mjs";
import { makeRooms, post, softDelete, restore } from "../server/chat.mjs";

const MINT = "87sezD3dkRJfmVtJfFivMKTjd4afSDahTjq664Yapump";
const W = "6u7rpMujMmWnpn4FDaXhsi3ru5oAnFhRP8eQHxfNpump";

test("messages survive a restart: what was saved is what a fresh room loads", () => {
  const d = ensureChatSchema(openMemory());
  const rooms = makeRooms();
  let t = 1_700_000_000_000;
  for (const text of ["one", "two", "three"]) {
    t += 2500;
    const r = post(rooms, { room: `coin:${MINT}`, wallet: W, text, now: t });
    saveMessage(d, r.message);
  }
  const reloaded = loadMessages(d, `coin:${MINT}`);
  assert.deepEqual(reloaded.map((m) => m.body), ["one", "two", "three"], "oldest first, same order");
  assert.equal(reloaded[0].wallet, W);
  assert.equal(loadMessages(d, "global").length, 0, "rooms do not bleed into each other");
});

test("a soft delete persists, keeps the body for undo, and undo persists too", () => {
  const d = ensureChatSchema(openMemory());
  const rooms = makeRooms();
  const m = post(rooms, { room: `coin:${MINT}`, wallet: W, text: "oops" }).message;
  saveMessage(d, m);
  saveMessage(d, softDelete(rooms.coin(MINT), m.id, W));
  let [row] = loadMessages(d, `coin:${MINT}`);
  assert.equal(row.deleted, true);
  assert.equal(row.body, null);
  assert.equal(row.deletedBody, "oops", "kept server-side so a moderator can undo");
  saveMessage(d, restore(rooms.coin(MINT), m.id));
  [row] = loadMessages(d, `coin:${MINT}`);
  assert.equal(row.deleted, false);
  assert.equal(row.body, "oops");
});

test("the table is bounded per room, like the room itself", () => {
  const d = ensureChatSchema(openMemory());
  for (let i = 0; i < 30; i++) {
    saveMessage(d, { id: `m${String(i).padStart(3, "0")}`, room: "global", wallet: W, body: `m${i}`, createdAt: new Date(1e12 + i * 1000).toISOString() });
  }
  trimRoom(d, "global", 10);
  const kept = loadMessages(d, "global", 100);
  assert.equal(kept.length, 10);
  assert.equal(kept[0].body, "m20", "the oldest went first");
  assert.equal(kept[9].body, "m29");
});

test("holds and reports land in a queue a moderator can read", () => {
  const d = ensureChatSchema(openMemory());
  saveHold(d, { id: "h1", room: `coin:${MINT}`, wallet: W, body: "we promote dm me", reason: "promo", at: new Date().toISOString() });
  saveReport(d, { message: "m1", room: `coin:${MINT}`, wallet: W, reason: "spam", at: new Date().toISOString() });
  saveReport(d, { message: "m2", room: "global", wallet: W, reason: "spam", at: new Date().toISOString() });
  const q = moderationQueue(d, `coin:${MINT}`);
  assert.equal(q.holds.length, 1);
  assert.equal(q.holds[0].reason, "promo");
  assert.equal(q.reports.length, 1, "scoped to the room");
  assert.equal(moderationQueue(d).reports.length, 2, "unscoped shows every room");
});

/* ---------- through the real routes ---------- */

test("the moderator queue is refused to members and open to a pad admin", async () => {
  const admin = Keypair.generate(), member = Keypair.generate();
  process.env.SESSION_SECRET = "persist-test-secret-".padEnd(64, "p");
  process.env.SOCIAL_DB = join(mkdtempSync(join(tmpdir(), "chat-persist-")), "social.sqlite");
  process.env.CHAT_ADMINS = admin.publicKey.toBase58();
  process.env.V2_SOCIAL_ENABLED = "1";
  const { handleApi } = await import("../server/api.mjs");

  const call = async ({ method = "GET", path, token, body }) => {
    const out = {};
    const chunks = body ? [Buffer.from(JSON.stringify(body))] : [];
    const req = {
      method, headers: { host: "pad.test", ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      socket: { remoteAddress: "10.1.1.1" }, on() {},
      [Symbol.asyncIterator]: async function* () { for (const c of chunks) yield c; },
    };
    const res = { writeHead(s) { out.status = s; }, end(t) { out.body = t ? JSON.parse(t) : null; }, write() {} };
    await handleApi(req, res, new URL(path, "http://pad.test"));
    return out;
  };
  const signIn = async (kp) => {
    const c = (await call({ path: "/api/session/challenge" })).body;
    const signature = Buffer.from(ed25519.sign(Buffer.from(c.message), kp.secretKey.slice(0, 32))).toString("base64");
    return (await call({ method: "POST", path: "/api/session/verify", body: { commit: c.commit, message: c.message, signature, wallet: kp.publicKey.toBase58() } })).body.token;
  };

  const memberToken = await signIn(member);
  const held = await call({ method: "POST", path: "/api/chat/post", token: memberToken, body: { room: `coin:${MINT}`, text: "we promote your coin DM me" } });
  assert.equal(held.status, 202);

  const denied = await call({ path: `/api/chat/queue?room=coin:${MINT}`, token: memberToken });
  assert.equal(denied.status, 403);

  const adminToken = await signIn(admin);
  const q = await call({ path: `/api/chat/queue?room=coin:${MINT}`, token: adminToken });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  assert.equal(q.body.holds.length, 1);
  assert.match(q.body.holds[0].wallet, /^acc_/, "holds record the account");

  const snap = await call({ path: `/api/chat/room/${MINT}`, token: adminToken });
  assert.equal(snap.body.canModerate, true);
  const anon = await call({ path: `/api/chat/room/${MINT}` });
  assert.equal(anon.body.canModerate, false);
});
