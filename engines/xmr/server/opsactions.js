/**
 * Operator actions over HTTP: freeze and unfreeze, signed and audited.
 *
 * Until now, thawing a market a reorg had frozen meant SQL against the live
 * database. That is not an escape hatch, it is a dare: no audit trail, no
 * replay protection, and one typo away from thawing the wrong market — or
 * unfreezing with the WHERE clause forgotten.
 *
 * Authentication reuses the receipts key, deliberately. The operator already
 * has exactly one signing identity, its public half is already published in
 * /api/health, and every receipt holder already trusts it. A second secret
 * would be a second thing to lose, and a password would be a secret the
 * server compares rather than a signature the server verifies — this way the
 * database never holds anything a thief could replay as authority.
 *
 * Replay is closed with single-use actions, not time windows alone. A signed
 * action names the asset, the action, a reason, and an expiry; its hash is
 * spent on use like a note's spend marker. An expired action is refused, a
 * reused action is refused, and both refusals name the cause. The action
 * record — who ordered what, when, why — is the audit trail, queryable at
 * /api/ops/actions, because an escape hatch nobody can review afterwards is
 * how "temporary operator powers" become permanent quiet ones.
 *
 * The signature covers a domain tag, action, assetId, reason and expiresMs as
 * length-prefixed canonical bytes. The reason is signed on purpose: it appears
 * verbatim on the frozen market's own token read, so it must not be forgeable
 * separately from the decision.
 *
 * The first version joined the fields with colons and no lengths, and red team
 * M6 showed `A` + `reorg: depth 5` and `A:reorg` + ` depth 5` were the same
 * bytes, so one signature verified under a different reason. Red team M7: no
 * ceiling on expiry (MAX_SAFE_INTEGER was accepted, a permanent freeze from one
 * leaked signature), no length limit on the reason, and a spend key with no
 * domain separation from the receipts this same key signs.
 */

import crypto from 'node:crypto'
import { hex, publicKeyFromRaw, sha256 } from './ops.js'

export function migrateOpsActions(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ops_actions (
      sig_hash   TEXT PRIMARY KEY,
      action     TEXT NOT NULL,
      asset_id   TEXT NOT NULL,
      reason     TEXT NOT NULL,
      expires_ms INTEGER NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `)
}

// vault-sync changes no state: it is the operator's signed statement that the
// vault's key holders exchanged multisig info (docs/vault-ceremony.md), and
// its applied_at is the "last multisig sync" date custody publishes.
// char-art-approve / char-art-reject moderate a character collection's
// uploaded art (server/characters.js): it is never shown or minted until
// approved. freeze / unfreeze also accept a collection id.
export const ACTIONS = new Set(['freeze', 'unfreeze', 'halt', 'resume', 'vault-sync', 'char-art-approve', 'char-art-reject'])

/** Book-wide actions name this instead of one asset. */
export const BOOK_WIDE = '*'
const BOOK_WIDE_ACTIONS = new Set(['halt', 'resume', 'vault-sync'])

/** First field of every signed action, so its bytes can never be a receipt's. */
export const OPS_DOMAIN = 'xmrpad-ops-v2'
/** Prefix of the single-use spend key, distinct from every signed payload. */
const SPEND_DOMAIN = 'xmrpad-ops-spend-v1'
/** The furthest ahead an action may expire. The CLI signs five minutes out. */
export const MAX_EXPIRY_MS = 60 * 60_000
/** Longest reason, in UTF-8 bytes. It is shown on a market's token read. */
export const MAX_REASON_BYTES = 280

/**
 * The exact bytes the operator signs. One shape, one order, no JSON: each
 * field is a 4-byte big-endian length then its UTF-8 bytes, the same scheme as
 * receipts, guardians and identity, so no field can be crafted to look like
 * the next one.
 */
export function actionBytes({ action, assetId, reason, expiresMs }) {
  const parts = []
  for (const f of [OPS_DOMAIN, action, assetId, reason, String(expiresMs)]) {
    const b = Buffer.from(String(f), 'utf8')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    parts.push(len, b)
  }
  return Buffer.concat(parts)
}

/** Shape checks shared by the server and the CLI, so the CLI refuses locally
 *  what the server would refuse after a round trip. Throws on the first fault. */
export function assertActionShape({ action, assetId, reason, expiresMs }, { nowMs = Date.now() } = {}) {
  if (!ACTIONS.has(action)) throw new Error(`unknown operator action: ${action}`)
  if (typeof assetId !== 'string' || assetId.length === 0) throw new Error('an action names one asset')
  // halt/resume act on the whole book and must say so in what is signed; a
  // freeze must name a real asset, never the wildcard.
  if (BOOK_WIDE_ACTIONS.has(action) !== (assetId === BOOK_WIDE)) {
    throw new Error(
      BOOK_WIDE_ACTIONS.has(action)
        ? `${action} acts on the whole book: sign it with assetId "${BOOK_WIDE}"`
        : `${action} acts on one market: "${BOOK_WIDE}" is not an asset`,
    )
  }
  if (typeof reason !== 'string' || reason.trim().length < 3) {
    // The reason lands on the market's own token read. "x" is not a reason,
    // and an audit trail of empty strings audits nothing.
    throw new Error('an operator action carries a reason of at least a few words')
  }
  if (Buffer.byteLength(reason, 'utf8') > MAX_REASON_BYTES) {
    throw new Error(`an operator action reason is at most ${MAX_REASON_BYTES} bytes`)
  }
  if (/[\u0000-\u001f\u007f]/.test(reason)) {
    throw new Error('an operator action reason cannot contain control characters')
  }
  const expires = Number(expiresMs)
  if (!Number.isSafeInteger(expires)) throw new Error('expiresMs must be a timestamp')
  if (expires < nowMs) throw new Error('this action has expired; sign a fresh one')
  if (expires - nowMs > MAX_EXPIRY_MS) {
    throw new Error(
      `an operator action may expire at most ${MAX_EXPIRY_MS / 60_000} minutes ahead; a long-lived signature is a standing power`,
    )
  }
  return expires
}

export class OpsActions {
  constructor(db, operatorPublicKeyRaw) {
    this.db = db
    this.operatorPk = operatorPublicKeyRaw
    migrateOpsActions(db)
  }

  /**
   * Verify and spend a signed action. Returns the parsed action or throws
   * with a reason the caller can surface verbatim.
   */
  consume({ action, assetId, reason, expiresMs, signatureHex }, { nowMs = Date.now() } = {}) {
    const expires = assertActionShape({ action, assetId, reason, expiresMs }, { nowMs })

    const bytes = actionBytes({ action, assetId, reason, expiresMs: expires })
    const signature = Buffer.from(String(signatureHex ?? ''), 'hex')
    const ok =
      signature.length > 0 &&
      crypto.verify(null, bytes, publicKeyFromRaw(this.operatorPk), signature)
    if (!ok) throw new Error('the signature does not verify against the operator key')

    // Spend it. The primary key makes replay a constraint violation, which
    // cannot be raced the way a SELECT-then-INSERT could. The key is the hash
    // of the signed PAYLOAD under its own domain, not of the signature: one
    // action is one spend whatever encoding of the signature arrives, and the
    // key can never coincide with a hash taken over a receipt.
    const sigHash = hex(sha256(Buffer.concat([Buffer.from(SPEND_DOMAIN, 'utf8'), bytes])))
    try {
      this.db
        .prepare(
          `INSERT INTO ops_actions (sig_hash, action, asset_id, reason, expires_ms, applied_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(sigHash, action, assetId, reason, expires, nowMs)
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err.message ?? err))) {
        throw new Error('this exact action was already used; sign a fresh one')
      }
      throw err
    }
    return { action, assetId, reason }
  }

  /** The audit trail, newest first. Public: authority that cannot be reviewed
   *  afterwards is how temporary powers become permanent quiet ones. */
  list(limit = 50) {
    return this.db
      // rowid breaks ties: two actions in the same millisecond would
      // otherwise list in arbitrary order, and an audit trail whose order
      // changes between reads is not an audit trail.
      .prepare('SELECT * FROM ops_actions ORDER BY applied_at DESC, rowid DESC LIMIT ?')
      .all(limit)
      .map((r) => ({
        action: r.action,
        assetId: r.asset_id,
        reason: r.reason,
        appliedAt: r.applied_at,
      }))
  }
}

