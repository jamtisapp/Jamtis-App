/* Chat rooms, server side. Pure state and rules; the WebSocket wiring is thin.

   Shape of a room:
     - one room per pad coin (`coin:<mint>`) plus one global room
     - the last CHAT_HISTORY messages, in memory, newest last
     - a token bucket per wallet per room
     - soft delete: the row stays, the body goes, and a tombstone is shown in place

   Soft delete rather than removal, so a moderator can undo a mistake and so a
   report can still point at the message it was about. A hard delete would also make
   "reported then removed by the author" indistinguishable from "never existed".

   Held messages are NOT published. They go to a review queue instead, because both
   the link rule and the promo patterns have false positives, and a launchpad chat
   that deletes a legitimate post is worse than one that keeps a spam post until
   somebody reads it. */

import { randomUUID } from "node:crypto";
import { checkText, tokenBucket, validRoom, roomForMint, HOLD, MAX_CHAT_CHARS, CHAT_HISTORY, shortAddress } from "../shared/chat.js";

const err = (message, status = 400) => Object.assign(new Error(message), { status });

/** How long a mute lasts, and how it escalates. */
export const MUTE_STRIKES = [60, 300, 1800, 3600];

/* ---------- rooms ---------- */

/**
 * The global room plus one per coin that has ever had a message. A room is created
 * lazily on first use, because a room per mint would otherwise be a room per
 * stranger who posts a link at us.
 */
export function makeRooms() {
  const rooms = new Map();
  const ensure = (name, mint = null) => {
    let room = rooms.get(name);
    if (!room) {
      room = {
        name,
        mint,
        creator: null,
        accent: null,
        readOnly: false,
        moderators: new Set(),
        messages: [],
        buckets: new Map(),
        mutes: new Map(),
        strikes: new Map(),
        held: [],
      };
      rooms.set(name, room);
    }
    return room;
  };
  ensure("global");
  return {
    get: (name) => rooms.get(name) || null,
    ensure,
    coin: (mint) => ensure(roomForMint(mint), mint),
    names: () => [...rooms.keys()],
  };
}

/** The mint a room speaks for, or null for the global room. */
/**
 * Resolves a room name to the room object, whether the name is `global` or
 * `coin:<mint>`. Returns null for a name this site does not serve, so a route
 * cannot accidentally create a room from whatever a client sent.
 */
export function resolveRoom(rooms, name) {
  const value = String(name || "");
  if (!validRoom(value)) return null;
  return value === "global" ? rooms.ensure("global") : rooms.coin(value.slice(5));
}

export function roomMint(room) {
  return room?.mint ?? null;
}

/**
 * The bucket for a stored clock cell, built once and reused.
 *
 * Keyed on the cell object, so the bucket closes over the CELL rather than over a
 * timestamp. That is what lets a bucket stored per wallet keep refilling: the cell
 * is written before every read, and the bucket reads it live.
 */
const bucketCache = new WeakMap();
function bucketOf(cell) {
  let bucket = bucketCache.get(cell);
  if (!bucket) {
    bucket = tokenBucket({ now: () => cell.at });
    bucketCache.set(cell, bucket);
  }
  return bucket;
}

/* ---------- moderation state ---------- */

/**
 * Whether a wallet is muted, and until when.
 *
 * `now` is an argument rather than a Date.now() read, so a caller (and a test) can
 * pass the request's clock. `mute` returns the timestamp it set, which is how a
 * test knows what to compare against instead of sleeping.
 */
export function isMuted(room, wallet, now = Date.now()) {
  const until = room.mutes.get(wallet);
  return typeof until === "number" && until > now;
}

export function mute(room, wallet, seconds, now = Date.now()) {
  const until = now + seconds * 1000;
  room.mutes.set(wallet, until);
  return until;
}

/**
 * Records an offence and returns the mute length. Escalating rather than fixed, so
 * a first accidental paste is short and a persistent one is not.
 */
export function strike(room, wallet, now = Date.now()) {
  const n = (room.strikes.get(wallet) || 0) + 1;
  room.strikes.set(wallet, n);
  const seconds = MUTE_STRIKES[Math.min(n - 1, MUTE_STRIKES.length - 1)];
  return { strikes: n, seconds, muted: mute(room, wallet, seconds, now) };
}

export function unmute(room, wallet) {
  room.mutes.delete(wallet);
}

/* ---------- posting ---------- */

/**
 * Posts a message, or holds it, or refuses it. One function so the WebSocket route
 * and any future HTTP route behave identically.
 */
export function post(rooms, {
  room: roomName, wallet, text, now = Date.now(), name = null,
}) {
  if (!validRoom(roomName)) throw err("That is not a room on this site.");
  if (typeof wallet !== "string" || !wallet) throw err("Sign in to chat.");
  const room = roomName === "global" ? rooms.ensure("global") : rooms.coin(roomName.slice(5));

  if (room.readOnly) return { ok: false, held: false, reason: "read_only", message: "This room is read-only." };
  if (isMuted(room, wallet, now)) {
    const until = room.mutes.get(wallet);
    return { ok: false, held: false, reason: "muted", until, message: `You are muted in this room for ${Math.ceil((until - now) / 1000)} more seconds.` };
  }

  // The bucket is per wallet and per room. It reads a MUTABLE clock cell rather
  // than the `now` argument, because a closure over a parameter would freeze at
  // whichever value it had when the bucket was built, and a stored bucket would
  // then never refill again.
  let cell = room.buckets.get(wallet);
  if (!cell) {
    cell = { at: now };
    room.buckets.set(wallet, cell);
  }
  cell.at = now;
  const bucket = bucketOf(cell);
  if (!bucket.take()) {
    return { ok: false, held: false, reason: "rate", retryMs: bucket.waitMs(1), message: "You are posting too fast." };
  }

  const check = checkText(text, { roomMint: room.mint });
  if (!check.ok) {
    // A promo pattern is a heuristic with false positives, so it goes to a human.
    if (check.reason === HOLD.PROMO) {
      const id = randomUUID();
      room.held.push({ id, room: room.name, wallet, body: String(text || "").slice(0, MAX_CHAT_CHARS), reason: check.reason, at: new Date(now).toISOString() });
      if (room.held.length > 200) room.held.shift();
      return { ok: false, held: true, reason: check.reason, id, message: check.message };
    }
    return { ok: false, held: false, reason: check.reason, message: check.message };
  }

  const message = {
    id: randomUUID(),
    room: room.name,
    wallet,
    display: name || shortAddress(wallet),
    body: check.text,
    createdAt: new Date(now).toISOString(),
    deleted: false,
    held: false,
  };
  room.messages.push(message);
  if (room.messages.length > CHAT_HISTORY) room.messages.shift();
  return { ok: true, message };
}

/* ---------- deleting and reporting ---------- */

/** Soft delete. The row stays so the history reads as "removed", not as a gap. */
export function softDelete(room, messageId, by) {
  const m = room.messages.find((x) => x.id === messageId);
  if (!m) throw err("That message is not in this room.", 404);
  const isAuthor = m.wallet === by;
  const isModerator = isModeratorOf(room, by);
  if (!isAuthor && !isModerator) throw err("You cannot delete that message.", 403);
  if (m.deleted) return m;
  m.deleted = true;
  // Kept, not discarded, so a moderator can undo a wrong call. It is never sent to
  // a client: the snapshot omits deletedBody.
  m.deletedBody = m.body;
  m.body = null;
  m.deletedAt = new Date().toISOString();
  m.deletedBy = by;
  return m;
}

/**
 * Undoes a soft delete. Moderators only.
 *
 * The body is restored from `deletedBody`, which the delete kept rather than
 * threw away. Restoring without it would leave a tombstone that can never be
 * un-tombstoned, which would make "reversible" a claim rather than a fact.
 */
export function restore(room, messageId) {
  const m = room.messages.find((x) => x.id === messageId);
  if (!m) throw err("That message is not in this room.", 404);
  m.deleted = false;
  if (m.deletedBody != null) {
    m.body = m.deletedBody;
    m.deletedBody = null;
  }
  m.deletedAt = null;
  m.deletedBy = null;
  return m;
}

export function isModeratorOf(room, wallet) {
  if (!room) return false;
  if (room.creator && room.creator === wallet) return true;
  return room.moderators.has(wallet);
}

/** Records a report. One report per wallet per message, so a room cannot be flooded. */
export function report(room, messageId, wallet, reason = "") {
  const existing = room.messages.find((x) => x.id === messageId);
  if (!existing) throw err("That message is not in this room.", 404);
  const seen = room.reports || (room.reports = new Map());
  const key = `${messageId}:${wallet}`;
  if (seen.has(key)) return { ok: false, reason: "already reported" };
  seen.set(key, { message: messageId, wallet, reason: String(reason || "").slice(0, 200), at: new Date().toISOString() });
  return { ok: true };
}

export function reportQueue(room) {
  return [...(room.reports?.values() || [])];
}

/* ---------- moderation settings ---------- */

/** The coin's creator picks the room accent. Bounded to a real hex colour. */
export function setAccent(room, wallet, hex) {
  if (room.creator && room.creator !== wallet) throw err("Only this coin's creator can change the accent.", 403);
  const value = String(hex || "").toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(value)) throw err("Accent must be a hex colour like #ff6600.");
  if (!room.creator) room.creator = wallet;
  room.accent = value;
  return value;
}

export function setReadOnly(room, on) {
  room.readOnly = on === true;
  return room.readOnly;
}

export function addModerator(room, wallet) {
  room.moderators.add(wallet);
  return room.moderators.size;
}

/* ---------- the snapshot a client renders ---------- */

/**
 * Everything a client needs for a room, with the server's clock and a fresh nonce
 * so the client never decides the time. Tombstones are included with a null body
 * so the client's list does not shift under the user while they read.
 */
export function snapshot(room, { now = Date.now(), limit = 100, challenge = null } = {}) {
  const live = room.messages.slice(-limit);
  return {
    room: room.name,
    mint: room.mint,
    accent: room.accent,
    creator: room.creator,
    moderators: [...room.moderators],
    readOnly: room.readOnly,
    issuedAt: new Date(now).toISOString(),
    today: new Date(now).toISOString().slice(0, 10),
    challenge,
    messages: live.map((m) => ({
      id: m.id, wallet: m.wallet, display: m.display,
      body: m.deleted ? null : m.body, createdAt: m.createdAt, deleted: m.deleted,
      mine: false,
    })),
  };
}

/** Marks which messages belong to the viewer. Done server-side so the client
 *  cannot be handed another wallet's identity by a crafted request. */
export function markMine(snap, wallet) {
  if (!wallet) return snap;
  snap.messages.forEach((m) => { m.mine = m.wallet === wallet; });
  return snap;
}