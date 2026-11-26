import crypto from 'node:crypto'
import { NETWORK } from './config.js'
import { publicKeyFromRaw } from './ops.js'
import { transaction } from './outbox.js'
import { skeleton } from './symbols.js'
import { aliasMessage, canonicalReferralAlias } from '../shared/referral-alias.js'

const UNAVAILABLE = 'That referral code is unavailable. Choose another, or keep your current permanent code.'
const error = (status, message) => Object.assign(new Error(message), { status })
// Reuse the symbol skeleton, removing only the two allowed separators. The fold
// is intentionally conservative; a confusing name can always keep its random code.
const codeSkeleton = value => skeleton(value.replace(/[-_]/g, ''))
const RESERVED = ['admin', 'administrator', 'support', 'staff', 'official', 'xmrpad', 'monero', 'moderator', 'moderation', 'system', 'security', 'wallet', 'operator', 'helpdesk', 'help', 'team', 'owner', 'dev', 'developer', 'founder', 'verified', 'service', 'contact', 'mod', 'ops', 'api', 'root', 'null', 'undefined', 'nazi', 'n4zi', 'hitler', 'nigger', 'nigga', 'kike', 'faggot'].map(codeSkeleton)

function eligible(alias) {
  const skel = codeSkeleton(alias)
  if (!/[a-z]/.test(alias) || /^[0-9a-f]+$/.test(alias) || /^xn--/.test(alias) || /^0x/.test(alias) || /^[45789][a-z0-9]{14,}$/.test(alias)) return false
  const segments = alias.split(/[-_]/).map(part => codeSkeleton(part.replace(/[0-9]+$/, '')))
  return !RESERVED.some(word => word.length >= 4 ? skel.includes(word) : skel === word || segments.includes(word))
}

export class ReferralAliases {
  constructor(db, { network = NETWORK } = {}) {
    this.db = db
    this.network = network
    db.exec(`
      CREATE TABLE IF NOT EXISTS referral_codes (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        owner_pk TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('generated', 'alias')),
        skeleton TEXT NOT NULL,
        nonce TEXT NOT NULL DEFAULT '',
        op_json TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS referral_codes_skeleton ON referral_codes(skeleton);
      CREATE UNIQUE INDEX IF NOT EXISTS referral_one_alias ON referral_codes(owner_pk) WHERE kind = 'alias';
      CREATE UNIQUE INDEX IF NOT EXISTS referral_alias_skeleton ON referral_codes(skeleton) WHERE kind = 'alias';
      CREATE UNIQUE INDEX IF NOT EXISTS referral_alias_nonce ON referral_codes(owner_pk, nonce) WHERE kind = 'alias';
      CREATE TRIGGER IF NOT EXISTS referral_codes_no_update BEFORE UPDATE ON referral_codes
        BEGIN SELECT RAISE(ABORT, 'referral codes are permanent'); END;
      CREATE TRIGGER IF NOT EXISTS referral_codes_no_delete BEFORE DELETE ON referral_codes
        BEGIN SELECT RAISE(ABORT, 'referral codes are permanent'); END;
      CREATE TRIGGER IF NOT EXISTS referrals_no_update BEFORE UPDATE ON referrals
        BEGIN SELECT RAISE(ABORT, 'referral codes are permanent'); END;
      CREATE TRIGGER IF NOT EXISTS referrals_no_delete BEFORE DELETE ON referrals
        BEGIN SELECT RAISE(ABORT, 'referral codes are permanent'); END;
    `)
    // Historical generated links are never renamed, including old skeleton clashes.
    const add = db.prepare("INSERT OR IGNORE INTO referral_codes (name, owner_pk, kind, skeleton, created_at) VALUES (?, ?, 'generated', ?, ?)")
    for (const row of db.prepare('SELECT code, owner_pk, created_at FROM referrals').all()) add.run(row.code, row.owner_pk, codeSkeleton(row.code), row.created_at)
  }

  generatedFor(ownerPk) {
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT code FROM referrals WHERE owner_pk = ? ORDER BY created_at, code LIMIT 1').get(ownerPk)
      if (row) return row.code
      for (let attempt = 0; attempt < 32; attempt++) {
        const code = crypto.randomBytes(5).toString('hex'), skel = codeSkeleton(code)
        if (this.db.prepare('SELECT 1 FROM referral_codes WHERE skeleton = ? OR name = ?').get(skel, code)) continue
        const at = Date.now()
        this.db.prepare('INSERT INTO referrals (code, owner_pk, created_at) VALUES (?, ?, ?)').run(code, ownerPk, at)
        this.db.prepare("INSERT INTO referral_codes (name, owner_pk, kind, skeleton, created_at) VALUES (?, ?, 'generated', ?, ?)").run(code, ownerPk, skel, at)
        return code
      }
      throw error(503, 'Could not allocate a referral code; try again shortly.')
    })
  }

  aliasFor(ownerPk) {
    return this.db.prepare("SELECT name FROM referral_codes WHERE owner_pk = ? AND kind = 'alias'").get(ownerPk)?.name ?? null
  }

  resolve(code) {
    if (typeof code !== 'string' || code.length > 64) return null
    return this.db.prepare('SELECT owner_pk FROM referral_codes WHERE name = ?').get(code.trim())?.owner_pk ?? null
  }

  available(value) {
    try {
      const alias = canonicalReferralAlias(value)
      return eligible(alias) && !this.db.prepare('SELECT 1 FROM referral_codes WHERE name = ? OR skeleton = ?').get(alias, codeSkeleton(alias))
    } catch { return false }
  }

  create(body, { height }) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw error(400, 'Invalid referral alias statement.')
    if (Object.keys(body).some(key => !['network', 'ownerPk', 'alias', 'nonce', 'notAfterHeight', 'signature'].includes(key))) throw error(400, 'Unknown referral alias statement field.')
    let message
    try { message = aliasMessage(body) } catch (err) { throw error(400, err.message) }
    if (body.network !== this.network) throw error(400, 'Wrong network for this referral alias statement.')
    if (typeof body.signature !== 'string' || !/^[0-9a-f]{128}$/.test(body.signature) || !crypto.verify(null, crypto.createHash('sha256').update(message).digest(), publicKeyFromRaw(Buffer.from(body.ownerPk, 'hex')), Buffer.from(body.signature, 'hex'))) {
      throw error(403, 'Invalid referral alias owner signature.')
    }
    const expiry = Number(body.notAfterHeight)
    if (!Number.isSafeInteger(height) || expiry < height || expiry > height + 500) throw error(409, 'The alias statement expired or exceeds the 500-block expiry limit; check the height and sign again.')
    const alias = canonicalReferralAlias(body.alias)
    return transaction(this.db, () => {
      if (this.aliasFor(body.ownerPk) || !this.available(alias)) throw error(409, UNAVAILABLE)
      // Every owner gets its random permanent fallback, even if it skipped the dashboard.
      const generatedCode = this.generatedFor(body.ownerPk)
      if (!this.available(alias)) throw error(409, UNAVAILABLE)
      this.db.prepare("INSERT INTO referral_codes (name, owner_pk, kind, skeleton, nonce, op_json, created_at) VALUES (?, ?, 'alias', ?, ?, ?, ?)").run(alias, body.ownerPk, codeSkeleton(alias), body.nonce, JSON.stringify({ network: body.network, ownerPk: body.ownerPk, alias, nonce: body.nonce, notAfterHeight: String(body.notAfterHeight), signature: body.signature }), Date.now())
      return { alias, generatedCode, permanent: true }
    })
  }
}
