/* Chat persistence. The room logic in server/chat.mjs stays pure and in memory;
   this file writes every change through to the social store (server/store.mjs), and loads a
   room's last CHAT_HISTORY messages the first time the room is touched after a
   restart. Without it, a redeploy would wipe every room and every moderation hold.
   The code, level and flair columns are legacy; nothing writes or reads them now. */
import { CHAT_HISTORY } from "../shared/chat.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_messages (
  id           TEXT PRIMARY KEY,
  room         TEXT NOT NULL,
  wallet       TEXT NOT NULL,
  display      TEXT,
  code         TEXT,
  level        INTEGER NOT NULL DEFAULT 1,
  flair        TEXT,
  body         TEXT,
  created_at   TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  deleted_body TEXT,
  deleted_at   TEXT,
  deleted_by   TEXT
);
CREATE INDEX IF NOT EXISTS chat_room_time ON chat_messages(room, created_at);
`;

export function ensureChatSchema(d) {
  d.exec(SCHEMA);
  return d;
}

export function saveMessage(d, m) {
  d.prepare(`INSERT OR REPLACE INTO chat_messages
    (id, room, wallet, display, body, created_at, deleted, deleted_body, deleted_at, deleted_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(m.id, m.room, m.wallet, m.display ?? null, m.body ?? null,
      m.createdAt, m.deleted ? 1 : 0, m.deletedBody ?? null, m.deletedAt ?? null, m.deletedBy ?? null);
}

/** The room's newest CHAT_HISTORY messages, oldest first, in the shape chat.mjs uses. */
export function loadMessages(d, room, limit = CHAT_HISTORY) {
  return d.prepare(`SELECT * FROM chat_messages WHERE room = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(room, limit)
    .reverse()
    .map((r) => ({
      id: r.id, room: r.room, wallet: r.wallet, display: r.display,
      body: r.body, createdAt: r.created_at, deleted: !!r.deleted, deletedBody: r.deleted_body,
      deletedAt: r.deleted_at, deletedBy: r.deleted_by, held: false,
    }));
}

export function saveHold(d, h) {
  d.prepare("INSERT OR REPLACE INTO holds (message, room, wallet, body, reason, at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(h.id, h.room, h.wallet, h.body, h.reason, h.at);
}

export function saveReport(d, { message, room, wallet, reason, at }) {
  d.prepare("INSERT INTO reports (message, room, wallet, reason, at) VALUES (?, ?, ?, ?, ?)")
    .run(message, room, wallet, reason, at);
}

/** Open moderation work: held posts and reports nobody has resolved yet. */
export function moderationQueue(d, room = null) {
  const where = room ? "WHERE resolved = 0 AND room = ?" : "WHERE resolved = 0";
  const args = room ? [room] : [];
  return {
    holds: d.prepare(`SELECT message AS id, room, wallet, body, reason, at FROM holds ${where} ORDER BY at`).all(...args),
    reports: d.prepare(`SELECT id, message, room, wallet, reason, at FROM reports ${where} ORDER BY at`).all(...args),
  };
}

/** Drops anything past CHAT_HISTORY in a room, so the table is bounded like the room. */
export function trimRoom(d, room, keep = CHAT_HISTORY) {
  d.prepare(`DELETE FROM chat_messages WHERE room = ? AND id NOT IN
    (SELECT id FROM chat_messages WHERE room = ? ORDER BY created_at DESC, id DESC LIMIT ?)`).run(room, room, keep);
}
