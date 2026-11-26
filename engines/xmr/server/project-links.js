// A market's published links after launch: website, X, Telegram, GitHub.
//
// At launch the links go into the identity, and the identity hash goes into
// every receipt (identity.js). That record never changes. A project's links
// do have to change sometimes (a Telegram group is lost, a repo moves), so the
// creator may replace them later with a signed LINKS_UPDATE op, and the page
// shows the current set. A creator key that has been stolen is exactly what
// would swap a Telegram link for a scam one, so:
//
//   - only the key that holds the creator role NOW may sign it (after a
//     handover, the new creator; creator-transfer.js),
//   - account protections gate it like a spend (frozen: refused; second
//     factor: required when on; protections.js OP_CLASS),
//   - every change is one row in an append-only table, with the old set, the
//     new set, the time and the signed op, shown publicly on the project page
//     ("links changed 3 hours ago"),
//   - at most LINKS_UPDATE_MAX_PER_WINDOW changes per market per
//     LINKS_UPDATE_WINDOW_MS, so a hijacked key cannot churn the history.
//
// The art is not in the op and cannot be changed: it stays as launched.

import { CLAIM_MAX_EXPIRY_BLOCKS } from './dividends.js'
import { OPCODE, hex } from '../shared/ops-codec.js'
import { LINK_FIELDS, canonicalLink } from '../shared/links.js'

export const LINKS_UPDATE_MAX_PER_WINDOW = 3
export const LINKS_UPDATE_WINDOW_MS = 24 * 60 * 60 * 1000

export class LinksError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function migrateProjectLinks(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_link_events (
      id               INTEGER PRIMARY KEY,
      asset_id         TEXT NOT NULL,
      op_digest        TEXT NOT NULL UNIQUE,
      signer_pk        TEXT NOT NULL,
      nonce            TEXT NOT NULL,
      not_after_height INTEGER NOT NULL,
      height           INTEGER NOT NULL,
      old_json         TEXT NOT NULL,
      new_json         TEXT NOT NULL,
      op_hex           TEXT NOT NULL,
      created_at       INTEGER NOT NULL,
      UNIQUE (signer_pk, nonce)
    );
    CREATE INDEX IF NOT EXISTS market_link_events_asset ON market_link_events(asset_id, id);
    CREATE TRIGGER IF NOT EXISTS market_link_events_no_update BEFORE UPDATE ON market_link_events
      BEGIN SELECT RAISE(ABORT, 'link history is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS market_link_events_no_delete BEFORE DELETE ON market_link_events
      BEGIN SELECT RAISE(ABORT, 'link history is append-only'); END;
  `)
}

/** The editable links out of a launch identity, in field order. */
export function launchLinks(identity) {
  const out = {}
  for (const k of LINK_FIELDS) {
    const v = identity?.links?.[k]
    if (typeof v === 'string' && v) out[k] = v
  }
  return out
}

const same = (a, b) => LINK_FIELDS.every((k) => (a[k] ?? '') === (b[k] ?? ''))

export class ProjectLinks {
  constructor(db, { now = () => Date.now(), maxPerWindow = LINKS_UPDATE_MAX_PER_WINDOW, windowMs = LINKS_UPDATE_WINDOW_MS } = {}) {
    this.db = db
    this.now = now
    this.maxPerWindow = maxPerWindow
    this.windowMs = windowMs
    migrateProjectLinks(db)
  }

  events(assetId) {
    return this.db.prepare('SELECT * FROM market_link_events WHERE asset_id = ? ORDER BY id').all(assetId)
  }

  #last(assetId) {
    return this.db.prepare('SELECT new_json, created_at FROM market_link_events WHERE asset_id = ? ORDER BY id DESC LIMIT 1').get(assetId)
  }

  /** The links shown now: the newest change, or the launch links if none. */
  current(assetId, identity) {
    const last = this.#last(assetId)
    return last ? JSON.parse(last.new_json) : launchLinks(identity)
  }

  /** What every market read carries: current links and when they last changed. */
  summary(assetId, identity) {
    const last = this.#last(assetId)
    const changes = last ? this.db.prepare('SELECT COUNT(*) AS n FROM market_link_events WHERE asset_id = ?').get(assetId).n : 0
    return {
      links: last ? JSON.parse(last.new_json) : launchLinks(identity),
      linksChangedAt: last ? last.created_at : null,
      linksChanges: changes,
    }
  }

  /**
   * Admit one verified LINKS_UPDATE op. Synchronous: call inside a
   * transaction. `activeCreatorPk` is who holds the creator role now.
   */
  apply({ parsed, assetId, identity, activeCreatorPk, height, digest }) {
    if (parsed.opcode !== OPCODE.LINKS_UPDATE) throw new LinksError(400, 'that is not a links update op')
    if (!activeCreatorPk) {
      throw new LinksError(409, 'this market published no creator key, so nobody can change its links')
    }
    const f = parsed.fields
    const signer = hex(f.ownerPk)
    const nonce = hex(f.nonce)
    const now = this.now()
    const h = BigInt(height)
    const expiry = BigInt(f.notAfterHeight ?? 0)
    if (expiry <= 0n) throw new LinksError(409, 'a links update must carry an expiry height')
    if (h > expiry) throw new LinksError(409, `this op expired at height ${expiry}; the chain is at ${h}`)
    if (expiry - h > BigInt(CLAIM_MAX_EXPIRY_BLOCKS)) {
      throw new LinksError(409, `a links update may expire at most ${CLAIM_MAX_EXPIRY_BLOCKS} blocks ahead; this one expires ${expiry - h} ahead`)
    }
    const used = this.db.prepare('SELECT 1 FROM market_link_events WHERE op_digest = ? OR (signer_pk = ? AND nonce = ?)').get(digest, signer, nonce)
    if (used) throw new LinksError(409, 'this op has already been submitted; sign a new one')
    if (signer !== activeCreatorPk) {
      throw new LinksError(403, 'only the key that holds this market\u2019s creator role now can change its links')
    }

    // The signed strings must already be canonical: what was signed is what
    // is stored and shown, byte for byte.
    const next = {}
    for (const k of LINK_FIELDS) {
      const v = f.links?.[k] ?? ''
      if (!v) continue
      let c
      try {
        c = canonicalLink(k, v)
      } catch (err) {
        throw new LinksError(400, err.message)
      }
      if (c !== v) throw new LinksError(400, `the ${k} link must be signed in its canonical form: ${c}`)
      next[k] = c
    }
    const prev = this.current(assetId, identity)
    if (same(prev, next)) throw new LinksError(409, 'these are already the published links; nothing changed')

    const recent = this.db
      .prepare('SELECT COUNT(*) AS n FROM market_link_events WHERE asset_id = ? AND created_at > ?')
      .get(assetId, now - this.windowMs).n
    if (recent >= this.maxPerWindow) {
      throw new LinksError(
        429,
        `a market's links may change at most ${this.maxPerWindow} times in ${Math.round(this.windowMs / 3_600_000)} hours; try again later`,
      )
    }

    this.db
      .prepare(
        `INSERT INTO market_link_events
           (asset_id, op_digest, signer_pk, nonce, not_after_height, height, old_json, new_json, op_hex, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(assetId, digest, signer, nonce, Number(expiry), Number(h), JSON.stringify(prev), JSON.stringify(next), hex(parsed.raw), now)
    return { assetId, links: next, previous: prev, changedAt: now, opDigest: digest }
  }

  /** The public record: launch links, current links, every change with its signed op. */
  view(assetId, identity) {
    const events = this.events(assetId)
    const last = events.at(-1)
    return {
      assetId,
      launchLinks: launchLinks(identity),
      links: last ? JSON.parse(last.new_json) : launchLinks(identity),
      linksChangedAt: last ? last.created_at : null,
      linksChanges: events.length,
      maxChangesPerWindow: this.maxPerWindow,
      windowMs: this.windowMs,
      now: this.now(),
      linkHistory: events.map((r) => ({
        old: JSON.parse(r.old_json),
        new: JSON.parse(r.new_json),
        at: r.created_at,
        height: r.height,
        signerPk: r.signer_pk,
        opDigest: r.op_digest,
        op: r.op_hex,
      })),
      note:
        'Links are set at launch (inside the identity every receipt commits to, which never changes) and may be replaced later ' +
        'only by the key holding the creator role, signed, gated by its account protections, and listed here for ever. ' +
        'Check when they last changed before you trust them.',
    }
  }
}
