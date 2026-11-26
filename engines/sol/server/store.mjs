/* The social store: one SQLite file holding accounts, identities (server/social/identity.mjs)
   and coin chat (server/chat-store.mjs). node:sqlite ships with Node 24, so this costs no
   dependency.

   Storage is at SOCIAL_DB (XP_DB is still read, for databases created before the rename),
   default .data/social.sqlite. On a host that path must be on a mounted volume, or every
   deploy starts accounts and chat from empty. */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Resolved when the database is opened, not when this module is imported: a caller
// (or a test) that sets SOCIAL_DB after importing must still get its own file.
const dbPath = () => resolve(import.meta.dirname, "..", process.env.SOCIAL_DB || process.env.XP_DB || ".data/social.sqlite");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS holds (
  message  TEXT PRIMARY KEY,
  room     TEXT NOT NULL,
  wallet   TEXT,
  body     TEXT,
  reason   TEXT,
  at       TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS reports (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  message  TEXT NOT NULL,
  room     TEXT NOT NULL,
  wallet   TEXT,
  reason   TEXT,
  at       TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0
);
`;

let db = null;

export function open(path = dbPath()) {
  if (db) return db;
  mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  // WAL so a reader (a page render) never blocks the writer (a chat post).
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA);
  return db;
}

/** An in-memory database, for tests. Each call is isolated. */
export function openMemory() {
  const d = new DatabaseSync(":memory:");
  d.exec(SCHEMA);
  return d;
}
