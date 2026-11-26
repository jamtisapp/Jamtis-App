import test from "node:test";
import assert from "node:assert/strict";
import {
  makeRooms, roomMint, isMuted, strike, unmute, post, softDelete, restore,
  isModeratorOf, report, reportQueue, setAccent, setReadOnly, addModerator,
  snapshot, markMine, MUTE_STRIKES,
} from "../server/chat.mjs";
import { HOLD, shortAddress, CHAT_HISTORY } from "../shared/chat.js";

const MINT = "87sezD3dkRJfmVtJfFivMKTjd4afSDahTjq664Yapump";
const MINT2 = "WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp";
const ALICE = "6u7rpMujMmWnpn4FDaXhsi3ru5oAnFhRP8eQHxfNpump";
const BOB = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1";
const CREATOR = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

const coin = (mint = MINT) => `coin:${mint}`;

/** A clock a test can move. */
function clock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; return t; }, set: (v) => { t = v; } };
}

/* ---------- rooms ---------- */

test("the global room exists from the start; coin rooms are made on demand", () => {
  const rooms = makeRooms();
  assert.ok(rooms.get("global"), "the global room is always there");
  assert.equal(rooms.get(coin()), null, "a coin room does not exist until someone posts");
  const room = rooms.coin(MINT);
  assert.ok(room);
  assert.equal(roomMint(room), MINT);
  assert.equal(roomMint(rooms.get("global")), null, "the global room owns no mint");
  // Asking twice returns the same room, not a fresh one.
  assert.equal(rooms.coin(MINT), room);
});

test("an unknown room name is refused rather than created", () => {
  const rooms = makeRooms();
  for (const bad of ["", "COIN:x", "coin:", "admin", null, "../../etc"]) {
    assert.throws(() => post(rooms, { room: bad, wallet: ALICE, text: "hi" }), (e) => e.status === 400, `should refuse ${bad}`);
  }
  assert.equal(rooms.names().length, 1, "no room was created by a bad name");
});

/* ---------- posting ---------- */

test("an ordinary message posts and appears in the snapshot", () => {
  const rooms = makeRooms();
  const r = post(rooms, { room: coin(), wallet: ALICE, text: "gm" });
  assert.equal(r.ok, true);
  assert.equal(r.message.body, "gm");
  assert.equal(r.message.display, shortAddress(ALICE));
  const snap = snapshot(rooms.coin(MINT));
  assert.equal(snap.messages.length, 1);
  assert.equal(snap.messages[0].body, "gm");
  assert.equal(snap.mint, MINT);
  assert.ok(snap.issuedAt, "the snapshot carries the server clock");
});

test("a coin room only allows its own mint, and the global room allows none", () => {
  const rooms = makeRooms();
  const bad = post(rooms, { room: coin(), wallet: ALICE, text: `ca ${MINT2}` });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, HOLD.FOREIGN_MINT);
  const own = post(rooms, { room: coin(), wallet: ALICE, text: `ca ${MINT}` });
  assert.equal(own.ok, true);
  const inGlobal = post(rooms, { room: "global", wallet: ALICE, text: `ca ${MINT}` });
  assert.equal(inGlobal.ok, false, "no address at all in the global room");
});

test("a signed-in display name reaches the message, and no rank or flair rides along", () => {
  const rooms = makeRooms();
  const r = post(rooms, { room: coin(), wallet: ALICE, text: "hello", name: "monk-chan" });
  assert.equal(r.message.display, "monk-chan");
  for (const k of ["level", "flair", "code"]) assert.ok(!(k in r.message), `no ${k} on a message`);
});

/* ---------- the rate limit ---------- */

test("five messages pass, the sixth is refused, and time restores it", () => {
  const rooms = makeRooms();
  const c = clock();
  for (let i = 0; i < 5; i++) {
    assert.equal(post(rooms, { room: coin(), wallet: ALICE, text: `m${i}`, now: c.now() }).ok, true, `message ${i + 1}`);
  }
  const blocked = post(rooms, { room: coin(), wallet: ALICE, text: "too fast", now: c.now() });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "rate");
  assert.ok(blocked.retryMs > 0, "the client is told how long to wait");
  c.advance(2000);
  assert.equal(post(rooms, { room: coin(), wallet: ALICE, text: "later", now: c.now() }).ok, true);
});

test("the rate limit is per wallet and per room, not global", () => {
  const rooms = makeRooms();
  const c = clock();
  for (let i = 0; i < 5; i++) post(rooms, { room: coin(), wallet: ALICE, text: `m${i}`, now: c.now() });
  // Another wallet in the same room is unaffected.
  assert.equal(post(rooms, { room: coin(), wallet: BOB, text: "hi", now: c.now() }).ok, true);
  // The same wallet in another room is unaffected.
  assert.equal(post(rooms, { room: coin(MINT2), wallet: ALICE, text: "hi", now: c.now() }).ok, true);
});

/* ---------- held for review ---------- */

test("a promo message is held, not published, and a moderator can see it", () => {
  const rooms = makeRooms();
  const c = clock();
  const r = post(rooms, { room: coin(), wallet: ALICE, text: "we promote your coin DM me", now: c.now() });
  assert.equal(r.ok, false);
  assert.equal(r.held, true, "held for a human, not deleted outright");
  assert.equal(r.reason, HOLD.PROMO);
  // It is NOT in the room, and the author got no message out.
  assert.equal(snapshot(rooms.coin(MINT)).messages.length, 0);
  assert.equal(rooms.coin(MINT).held.length, 1);
  assert.equal(rooms.coin(MINT).held[0].wallet, ALICE);
});

test("a refused message is not held, because the rule is not a judgement call", () => {
  const rooms = makeRooms();
  const c = clock();
  const link = post(rooms, { room: coin(), wallet: ALICE, text: "https://example.com", now: c.now() });
  assert.equal(link.ok, false);
  assert.equal(link.held, false, "a link is not a moderator's problem");
  assert.equal(rooms.coin(MINT).held.length, 0);
});

test("the hold queue is bounded so it cannot grow without limit", () => {
  const rooms = makeRooms();
  const c = clock();
  for (let i = 0; i < 250; i++) {
    c.advance(2100); // past the rate limit, so each post is really attempted
    post(rooms, { room: coin(), wallet: ALICE, text: `promote yours dm me ${i}`, now: c.now() });
  }
  assert.ok(rooms.coin(MINT).held.length <= 200, `held queue is ${rooms.coin(MINT).held.length}`);
});

/* ---------- mutes ---------- */

test("a mute blocks posting and lifts on its own", () => {
  const rooms = makeRooms();
  const c = clock();
  const room = rooms.coin(MINT);
  strike(room, ALICE, c.now());
  assert.equal(isMuted(room, ALICE, c.now()), true);
  const blocked = post(rooms, { room: coin(), wallet: ALICE, text: "hi", now: c.now() });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "muted");
  c.advance((MUTE_STRIKES[0] + 5) * 1000);
  assert.equal(isMuted(room, ALICE, c.now()), false, "the mute expired on the server clock");
  assert.equal(post(rooms, { room: coin(), wallet: ALICE, text: "hi", now: c.now() }).ok, true);
});

test("strikes escalate, and unmute clears it", () => {
  const rooms = makeRooms();
  const room = rooms.coin(MINT);
  const first = strike(room, ALICE);
  const second = strike(room, ALICE);
  const third = strike(room, ALICE);
  assert.ok(second.seconds > first.seconds, "each offence is longer");
  assert.ok(third.seconds > second.seconds);
  assert.equal(first.strikes, 1);
  unmute(room, ALICE);
  assert.equal(isMuted(room, ALICE, Date.now()), false);
});

/* ---------- read-only ---------- */

test("a delisted coin room goes read-only", () => {
  const rooms = makeRooms();
  const c = clock();
  rooms.coin(MINT);
  assert.equal(post(rooms, { room: coin(), wallet: ALICE, text: "hi", now: c.now() }).ok, true);
  setReadOnly(rooms.coin(MINT), true);
  const blocked = post(rooms, { room: coin(), wallet: ALICE, text: "hi again", now: c.now() });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "read_only");
  setReadOnly(rooms.coin(MINT), false);
  assert.equal(post(rooms, { room: coin(), wallet: ALICE, text: "back", now: c.now() }).ok, true);
});

/* ---------- soft delete ---------- */

test("an author can soft delete their own message, and a moderator either one", () => {
  const rooms = makeRooms();
  const mine = post(rooms, { room: coin(), wallet: ALICE, text: "oops" }).message;
  const theirs = post(rooms, { room: coin(), wallet: BOB, text: "someone else's" }).message;

  // ALICE deletes her own. Then she becomes a moderator so she can delete BOB's.
  softDelete(rooms.coin(MINT), mine.id, ALICE);
  addModerator(rooms.coin(MINT), ALICE);
  softDelete(rooms.coin(MINT), theirs.id, ALICE);
  const snap = snapshot(rooms.coin(MINT));
  assert.equal(snap.messages.length, 2, "the rows stay, so the history does not shift");
  assert.equal(snap.messages[0].body, null);
  assert.equal(snap.messages[0].deleted, true);
  assert.equal(snap.messages[1].body, null);
});

test("a stranger cannot delete someone else's message", () => {
  const rooms = makeRooms();
  const m = post(rooms, { room: coin(), wallet: ALICE, text: "mine" }).message;
  assert.throws(() => softDelete(rooms.coin(MINT), m.id, BOB), (e) => e.status === 403);
  assert.equal(rooms.coin(MINT).messages[0].deleted, false, "still there");
});

test("a delete can be undone, which a hard delete could never allow", () => {
  const rooms = makeRooms();
  const m = post(rooms, { room: coin(), wallet: ALICE, text: "keep this" }).message;
  softDelete(rooms.coin(MINT), m.id, ALICE);
  restore(rooms.coin(MINT), m.id);
  assert.equal(snapshot(rooms.coin(MINT)).messages[0].body, "keep this");
});

test("deleting a message that is not there is a 404, not a crash", () => {
  const rooms = makeRooms();
  rooms.coin(MINT);
  assert.throws(() => softDelete(rooms.coin(MINT), "nope", ALICE), (e) => e.status === 404);
});

/* ---------- moderators ---------- */

test("the creator and added moderators can moderate", () => {
  const rooms = makeRooms();
  const room = rooms.coin(MINT);
  setAccent(room, CREATOR, "#ff6600");
  assert.equal(room.creator, CREATOR);
  assert.equal(isModeratorOf(room, CREATOR), true);
  assert.equal(isModeratorOf(room, BOB), false);
  addModerator(room, BOB);
  assert.equal(isModeratorOf(room, BOB), true);
});

test("only the creator may set the accent, and only to a real hex colour", () => {
  const rooms = makeRooms();
  const room = rooms.coin(MINT);
  setAccent(room, CREATOR, "#FF6600");
  assert.equal(room.accent, "#ff6600", "normalised to lower case");
  assert.throws(() => setAccent(room, BOB, "#00ff00"), (e) => e.status === 403, "not the creator");
  for (const bad of ["red", "#fff", "#ff66000", "ff6600", "#gggggg", "", null]) {
    assert.throws(() => setAccent(room, CREATOR, bad), (e) => e.status === 400, `should refuse ${bad}`);
  }
});

/* ---------- reports ---------- */

test("a report is recorded once per reporter, and lists in a queue", () => {
  const rooms = makeRooms();
  const room = rooms.coin(MINT);
  const m = post(rooms, { room: coin(), wallet: ALICE, text: "hmm" }).message;
  assert.equal(report(room, m.id, BOB, "off topic").ok, true);
  assert.equal(report(room, m.id, BOB, "off topic").ok, false, "the same reporter does not pile on");
  assert.equal(report(room, m.id, CREATOR, "looks odd").ok, true, "a different reporter counts");
  const q = reportQueue(room);
  assert.equal(q.length, 2);
  assert.equal(q[0].message, m.id);
  assert.throws(() => report(room, "missing", BOB), (e) => e.status === 404);
});

/* ---------- the snapshot ---------- */

test("the snapshot never leaks moderation internals", () => {
  const rooms = makeRooms();
  const room = rooms.coin(MINT);
  post(rooms, { room: coin(), wallet: ALICE, text: "hi" });
  const s = snapshot(room);
  const text = JSON.stringify(s);
  assert.ok(!text.includes("total"), "no profile totals in the payload");
  assert.ok(!text.includes("strikes"), "no strike counters in the payload");
  assert.ok(!text.includes("mutes"), "no mute map in the payload");
  assert.ok(!s.messages[0].held, "no held flag on a published message");
});

test("markMine marks the viewer's own messages and nobody else's", () => {
  const rooms = makeRooms();
  const room = rooms.coin(MINT);
  post(rooms, { room: coin(), wallet: ALICE, text: "mine" });
  post(rooms, { room: coin(), wallet: BOB, text: "theirs" });
  const s = markMine(snapshot(room), ALICE);
  assert.deepEqual(s.messages.map((m) => m.mine), [true, false]);
  assert.deepEqual(markMine(snapshot(room), null).messages.map((m) => m.mine), [false, false], "anonymous sees none");
});

test("the room keeps its last 500 messages and drops the oldest", () => {
  const rooms = makeRooms();
  const c = clock();
  for (let i = 0; i < CHAT_HISTORY + 20; i++) {
    c.advance(2100);
    post(rooms, { room: coin(), wallet: ALICE, text: `m${i}`, now: c.now() });
  }
  const room = rooms.coin(MINT);
  assert.equal(room.messages.length, CHAT_HISTORY, "bounded");
  assert.equal(room.messages[0].body, "m20", "the oldest twenty fell off");
  assert.equal(room.messages[room.messages.length - 1].body, `m${CHAT_HISTORY + 19}`, "the newest is kept");
});

test("a refusal carries a status the route can turn into an HTTP code", () => {
  const rooms = makeRooms();
  try {
    post(rooms, { room: "nope", wallet: ALICE, text: "hi" });
    assert.fail("should have thrown");
  } catch (e) {
    assert.equal(e.status, 400);
    assert.ok(e.message, "and a message");
  }
});
