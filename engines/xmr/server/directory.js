// The Monero resource directory.
//
// Seeded from Monerica (https://monerica.com), whose robots.txt allows crawling
// everything outside its admin routes. Every row keeps a link back to the entry
// it came from, because this is a mirror with community corrections on top, not
// original research.
//
// The problem being solved is staleness. A directory that nobody can correct
// rots, and a directory that anybody can overwrite gets poisoned. So:
//
//   - a crawled row is the base layer and is never edited in place
//   - anyone may submit a correction; it lands in `submissions` as pending
//   - an accepted submission becomes an override layer on top of the base row
//   - a robot probes every website on a schedule and records what it saw
//
// A field's displayed value is the newest accepted override, else the crawled
// value. Liveness is never a human claim: it is always the probe's own record.

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import crypto from 'node:crypto'

export const OVERRIDABLE_FIELDS = [
  'name',
  'website',
  'onion',
  'description',
  'category',
  'subcategory',
  'kyc_policy',
  'status',
  'founded',
]

export function openDirectory(path = 'data/directory.db') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS entries (
      slug            TEXT PRIMARY KEY,
      source          TEXT NOT NULL DEFAULT 'monerica',
      source_url      TEXT NOT NULL DEFAULT '',
      source_id       TEXT NOT NULL DEFAULT '',
      name            TEXT NOT NULL,
      website         TEXT NOT NULL DEFAULT '',
      onion           TEXT NOT NULL DEFAULT '',
      description     TEXT NOT NULL DEFAULT '',
      category        TEXT NOT NULL DEFAULT '',
      subcategory     TEXT NOT NULL DEFAULT '',
      kyc_policy      TEXT NOT NULL DEFAULT '',
      status          TEXT NOT NULL DEFAULT '',
      founded         TEXT NOT NULL DEFAULT '',
      source_added    TEXT NOT NULL DEFAULT '',
      source_updated  TEXT NOT NULL DEFAULT '',
      crawled_at      INTEGER NOT NULL,
      UNIQUE(slug)
    );
    CREATE INDEX IF NOT EXISTS entries_cat ON entries(category, subcategory);

    -- What a robot actually observed. Never written by a human.
    CREATE TABLE IF NOT EXISTS probes (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      slug        TEXT NOT NULL,
      url         TEXT NOT NULL,
      ok          INTEGER NOT NULL,
      verdict     TEXT NOT NULL DEFAULT 'down',
      http_status INTEGER,
      detail      TEXT NOT NULL DEFAULT '',
      ms          INTEGER NOT NULL DEFAULT 0,
      checked_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS probes_slug ON probes(slug, id DESC);

    -- Community corrections. Pending until reviewed; never silently applied.
    CREATE TABLE IF NOT EXISTS submissions (
      id           TEXT PRIMARY KEY,
      slug         TEXT NOT NULL,
      field        TEXT NOT NULL,
      old_value    TEXT NOT NULL DEFAULT '',
      new_value    TEXT NOT NULL,
      evidence_url TEXT NOT NULL DEFAULT '',
      note         TEXT NOT NULL DEFAULT '',
      submitter    TEXT NOT NULL DEFAULT '',
      status       TEXT NOT NULL DEFAULT 'pending',
      reviewer     TEXT NOT NULL DEFAULT '',
      review_note  TEXT NOT NULL DEFAULT '',
      created_at   INTEGER NOT NULL,
      reviewed_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS subs_slug ON submissions(slug, created_at DESC);
    CREATE INDEX IF NOT EXISTS subs_status ON submissions(status, created_at DESC);
  `)

  // Added after the first probes were already recorded: those rows predate the
  // three-way verdict and are backfilled rather than guessed at.
  const cols = db.prepare('PRAGMA table_info(probes)').all().map((c) => c.name)
  if (!cols.includes('verdict')) {
    db.exec("ALTER TABLE probes ADD COLUMN verdict TEXT NOT NULL DEFAULT 'down'")
    db.exec("UPDATE probes SET verdict = 'up' WHERE ok = 1")
    db.exec(
      "UPDATE probes SET verdict = 'blocked' WHERE ok = 0 AND http_status IN (401, 403, 405, 406, 429, 503)",
    )
  }
  return db
}

const now = () => Date.now()

export class Directory {
  constructor(db) {
    this.db = db
  }

  upsertEntry(e) {
    // Whatever the ingest path, never store a link we would not render. The
    // correction path always checked this; the crawl path did not, so a
    // javascript: href in a crawled listing reached an <a href> (red team M11).
    const link = (v) => (isSafeUrl(v) ? String(v).trim() : '')
    this.db
      .prepare(
        `INSERT INTO entries (slug, source, source_url, source_id, name, website, onion,
           description, category, subcategory, kyc_policy, status, founded, source_added,
           source_updated, crawled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           name = excluded.name, website = excluded.website, onion = excluded.onion,
           description = excluded.description, category = excluded.category,
           subcategory = excluded.subcategory, kyc_policy = excluded.kyc_policy,
           status = excluded.status, founded = excluded.founded,
           source_added = excluded.source_added, source_updated = excluded.source_updated,
           crawled_at = excluded.crawled_at`,
      )
      .run(
        e.slug,
        e.source ?? 'monerica',
        link(e.sourceUrl),
        String(e.sourceId ?? ''),
        e.name,
        link(e.website),
        link(e.onion),
        e.description ?? '',
        e.category ?? '',
        e.subcategory ?? '',
        e.kycPolicy ?? '',
        e.status ?? '',
        e.founded ?? '',
        e.sourceAdded ?? '',
        e.sourceUpdated ?? '',
        now(),
      )
  }

  /** Accepted overrides, newest per field, applied on top of the crawled row. */
  #overrides(slug) {
    const rows = this.db
      .prepare(
        // Ordering by timestamp alone is ambiguous: two corrections reviewed in
        // the same millisecond resolve arbitrarily, so "the newest accepted
        // correction wins" was true only by luck of the clock. rowid breaks the
        // tie by insertion order, which is the real sequence.
        `SELECT field, new_value, reviewed_at, evidence_url FROM submissions
         WHERE slug = ? AND status = 'accepted' ORDER BY reviewed_at ASC, rowid ASC`,
      )
      .all(slug)
    const out = new Map()
    for (const r of rows) out.set(r.field, r)
    return out
  }

  lastProbe(slug) {
    return (
      this.db
        .prepare('SELECT * FROM probes WHERE slug = ? ORDER BY id DESC LIMIT 1')
        .get(slug) ?? null
    )
  }

  decorate(row) {
    if (!row) return null
    const overrides = this.#overrides(row.slug)
    const entry = {
      slug: row.slug,
      source: row.source,
      // Filtered on read as well, for rows a pre-fix crawl already stored.
      sourceUrl: isSafeUrl(row.source_url) ? row.source_url : '',
      name: row.name,
      website: isSafeUrl(row.website) ? row.website : '',
      onion: isSafeUrl(row.onion) ? row.onion : '',
      description: row.description,
      category: row.category,
      subcategory: row.subcategory,
      kycPolicy: row.kyc_policy,
      status: row.status,
      founded: row.founded,
      sourceAdded: row.source_added,
      sourceUpdated: row.source_updated,
      crawledAt: row.crawled_at,
      correctedFields: [],
    }
    const map = {
      name: 'name',
      website: 'website',
      onion: 'onion',
      description: 'description',
      category: 'category',
      subcategory: 'subcategory',
      kyc_policy: 'kycPolicy',
      status: 'status',
      founded: 'founded',
    }
    for (const [field, o] of overrides) {
      const key = map[field]
      if (!key) continue
      // No submitter: who sent a correction is for the reviewer only.
      entry.correctedFields.push({
        field: key,
        was: entry[key],
        now: o.new_value,
        evidenceUrl: o.evidence_url,
        at: o.reviewed_at,
      })
      entry[key] = o.new_value
    }

    const probe = this.lastProbe(row.slug)
    entry.liveness = probe
      ? {
          ok: probe.ok === 1,
          verdict: probe.verdict ?? (probe.ok === 1 ? 'up' : 'down'),
          httpStatus: probe.http_status,
          detail: probe.detail,
          ms: probe.ms,
          checkedAt: probe.checked_at,
          url: probe.url,
        }
      : null
    entry.pendingCorrections = this.db
      .prepare("SELECT COUNT(*) AS n FROM submissions WHERE slug = ? AND status = 'pending'")
      .get(row.slug).n
    entry.staleness = staleness(entry)
    return entry
  }

  list({ q = '', category = '', onlyLive = false, onlyStale = false, limit = 60, offset = 0 } = {}) {
    const where = []
    const args = []
    if (q) {
      where.push('(name LIKE ? OR description LIKE ? OR website LIKE ? OR category LIKE ? OR subcategory LIKE ?)')
      for (let i = 0; i < 5; i++) args.push(`%${q}%`)
    }
    if (category) {
      where.push('(category = ? OR subcategory = ?)')
      args.push(category, category)
    }
    const sql = `SELECT * FROM entries ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY name COLLATE NOCASE LIMIT ? OFFSET ?`
    const rows = this.db.prepare(sql).all(...args, Math.min(200, limit), offset)
    let out = rows.map((r) => this.decorate(r))
    if (onlyLive) out = out.filter((e) => e.liveness?.ok)
    if (onlyStale) out = out.filter((e) => e.staleness.stale)
    return out
  }

  entry(slug) {
    const row = this.db.prepare('SELECT * FROM entries WHERE slug = ?').get(slug)
    return this.decorate(row)
  }

  categories() {
    return this.db
      .prepare(
        `SELECT category, subcategory, COUNT(*) AS n FROM entries
         WHERE category != '' GROUP BY category, subcategory ORDER BY category, subcategory`,
      )
      .all()
  }

  counts() {
    const total = this.db.prepare('SELECT COUNT(*) AS n FROM entries').get().n
    const probed = this.db.prepare('SELECT COUNT(DISTINCT slug) AS n FROM probes').get().n
    const pending = this.db
      .prepare("SELECT COUNT(*) AS n FROM submissions WHERE status = 'pending'")
      .get().n
    const accepted = this.db
      .prepare("SELECT COUNT(*) AS n FROM submissions WHERE status = 'accepted'")
      .get().n
    return { entries: total, probed, pendingCorrections: pending, acceptedCorrections: accepted }
  }

  // ---------- community corrections ----------

  submit({ slug, field, newValue, evidenceUrl = '', note = '', submitter = '' }) {
    const entry = this.entry(slug)
    if (!entry) throw new DirectoryError(404, 'no such directory entry')
    if (!OVERRIDABLE_FIELDS.includes(field)) {
      throw new DirectoryError(400, `${field} is not a field this directory accepts corrections for`)
    }
    const value = String(newValue ?? '').trim()
    if (!value) throw new DirectoryError(400, 'a correction needs a new value')
    if (value.length > 2000) throw new DirectoryError(400, 'that value is too long')
    for (const [label, url] of [
      ['the new value', field === 'website' || field === 'onion' ? value : ''],
      ['the evidence link', evidenceUrl],
    ]) {
      if (url && !isSafeUrl(url)) {
        throw new DirectoryError(400, `${label} must be an http, https or onion address`)
      }
    }
    const camel = { kyc_policy: 'kycPolicy' }[field] ?? field
    const id = crypto.randomBytes(12).toString('hex')
    this.db
      .prepare(
        `INSERT INTO submissions (id, slug, field, old_value, new_value, evidence_url, note,
           submitter, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        id,
        slug,
        field,
        String(entry[camel] ?? ''),
        value,
        String(evidenceUrl ?? '').trim(),
        String(note ?? '').slice(0, 1000),
        String(submitter ?? '').slice(0, 80),
        now(),
      )
    return { id, slug, field, status: 'pending' }
  }

  submissions({ status = 'pending', slug = '', limit = 100 } = {}) {
    const where = []
    const args = []
    if (status) {
      where.push('status = ?')
      args.push(status)
    }
    if (slug) {
      where.push('slug = ?')
      args.push(slug)
    }
    return this.db
      .prepare(
        `SELECT * FROM submissions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...args, Math.min(500, limit))
  }

  /**
   * What the public may see of the correction queue: accepted corrections
   * only, and only what was changed and on what evidence. Pending and
   * rejected ones, the submitter's name, their note and the reviewer's notes
   * stay with the operator (submissions(), behind the operator token).
   */
  publicCorrections({ slug = '', limit = 100 } = {}) {
    return this.submissions({ status: 'accepted', slug, limit }).map((r) => ({
      id: r.id,
      slug: r.slug,
      field: r.field,
      oldValue: r.old_value,
      newValue: r.new_value,
      evidenceUrl: r.evidence_url,
      status: r.status,
      reviewedAt: r.reviewed_at,
    }))
  }

  review({ id, decision, reviewer = '', reviewNote = '' }) {
    if (decision !== 'accepted' && decision !== 'rejected') {
      throw new DirectoryError(400, 'a review decision is either accepted or rejected')
    }
    const row = this.db.prepare('SELECT * FROM submissions WHERE id = ?').get(id)
    if (!row) throw new DirectoryError(404, 'no such submission')
    if (row.status !== 'pending') {
      throw new DirectoryError(409, `that submission was already ${row.status}`)
    }
    this.db
      .prepare(
        'UPDATE submissions SET status = ?, reviewer = ?, review_note = ?, reviewed_at = ? WHERE id = ?',
      )
      .run(decision, String(reviewer).slice(0, 80), String(reviewNote).slice(0, 1000), now(), id)
    return { id, status: decision }
  }

  // ---------- liveness ----------

  recordProbe({ slug, url, ok, verdict, httpStatus = null, detail = '', ms = 0 }) {
    this.db
      .prepare(
        'INSERT INTO probes (slug, url, ok, verdict, http_status, detail, ms, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(slug, url, ok ? 1 : 0, verdict ?? (ok ? 'up' : 'down'), httpStatus, detail, ms, now())
  }

  /** Entries whose website has not been checked recently, oldest first. */
  needProbing(limit = 25, maxAgeMs = 24 * 60 * 60 * 1000) {
    return this.db
      .prepare(
        `SELECT slug, website, last FROM (
           SELECT e.slug AS slug, e.website AS website,
                  (SELECT MAX(checked_at) FROM probes p WHERE p.slug = e.slug) AS last
           FROM entries e
           WHERE e.website != ''
         )
         WHERE last IS NULL OR last < ?
         ORDER BY last IS NOT NULL, last ASC
         LIMIT ?`,
      )
      .all(now() - maxAgeMs, limit)
  }
}

const DAY = 24 * 60 * 60 * 1000

/**
 * How much this row should be trusted. Deliberately conservative: a row nobody
 * has checked is "unknown", never "fine".
 */
export function staleness(entry, at = Date.now()) {
  const reasons = []
  const updated = Date.parse(entry.sourceUpdated || entry.sourceAdded || '')
  const ageDays = Number.isFinite(updated) ? Math.floor((at - updated) / DAY) : null
  if (ageDays === null) reasons.push('the source never published an update date')
  else if (ageDays > 365) reasons.push(`the source last updated this ${ageDays} days ago`)

  if (!entry.liveness) reasons.push('the website has never been checked from here')
  else {
    const probeAge = Math.floor((at - entry.liveness.checkedAt) / DAY)
    const verdict = entry.liveness.verdict ?? (entry.liveness.ok ? 'up' : 'down')
    if (verdict === 'down') {
      reasons.push(`the last check failed: ${entry.liveness.detail || entry.liveness.httpStatus}`)
    } else if (verdict === 'blocked') {
      // Not a failure of the site. Our own request was refused, so we know
      // nothing either way and must not imply the business is gone.
      reasons.push(`this site could not be checked from here: ${entry.liveness.detail}`)
    } else if (probeAge > 7) {
      reasons.push(`the last successful check was ${probeAge} days ago`)
    }
  }
  return {
    stale: reasons.length > 0,
    sourceAgeDays: ageDays,
    reasons,
  }
}

export function isSafeUrl(value) {
  const v = String(value ?? '').trim()
  if (/^https?:\/\/[^\s<>"']+$/i.test(v)) return true
  if (/^[a-z2-7]{16,56}\.onion(\/[^\s<>"']*)?$/i.test(v)) return true
  return false
}

export class DirectoryError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}
