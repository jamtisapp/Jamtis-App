// Handing a market's creator role to another key.
//
// The creator role is who is paid creator earnings (creator.js). A market
// publishes its first creator key at launch, inside the identity hash every
// receipt commits to, and that record never changes. The role can move on
// from it in two signed steps and a public wait:
//
//   1. OFFER   the current creator signs an offer naming the new key.
//   2. ACCEPT  the named key signs an acceptance of that exact offer, before
//              the offer's expiry height.
//   3. WAIT    CREATOR_TRANSFER_DELAY_MS (48h) in public. The current creator
//              may CANCEL, here or before the offer is accepted. Nobody else
//              can, the incoming key included.
//   4. The role moves when the wait ends. No op is needed for that: the
//      accept row says when, and every reader derives it from the rows.
//
// Earnings are split by time, not by who holds the role when a claim is made:
// every inflow credited (creator_inflows.created_at) before a handover's
// effectiveAt belongs to the key that held the role then, and stays claimable
// by that key afterwards; everything credited from effectiveAt on belongs to
// the new key. The fee terms and the split are untouched: they were fixed at
// launch and a handover changes only who is paid.
//
// Every offer, acceptance and cancellation is one row in an append-only table
// (triggers refuse UPDATE and DELETE, like rules_versions), with the signed op
// itself, so anyone can re-verify the history. The table is picked up by the
// operations log like every other (oplog.js adopts new tables on install).

import { CREATOR_TRANSFER_DELAY_MS } from './config.js'
import { CreatorError } from './creator.js'
import { CLAIM_MAX_EXPIRY_BLOCKS } from './dividends.js'
import { OPCODE, hex } from '../shared/ops-codec.js'

const KIND = {
  [OPCODE.CREATOR_TRANSFER_OFFER]: 'offer',
  [OPCODE.CREATOR_TRANSFER_ACCEPT]: 'accept',
  [OPCODE.CREATOR_TRANSFER_CANCEL]: 'cancel',
}

export function migrateCreatorTransfers(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_transfer_events (
      id               INTEGER PRIMARY KEY,
      asset_id         TEXT NOT NULL,
      kind             TEXT NOT NULL CHECK (kind IN ('offer', 'accept', 'cancel')),
      offer_id         TEXT NOT NULL,
      op_digest        TEXT NOT NULL UNIQUE,
      signer_pk        TEXT NOT NULL,
      nonce            TEXT NOT NULL,
      from_pk          TEXT NOT NULL,
      to_pk            TEXT NOT NULL,
      not_after_height INTEGER NOT NULL,
      height           INTEGER NOT NULL,
      effective_at     INTEGER NOT NULL DEFAULT 0,
      op_hex           TEXT NOT NULL,
      created_at       INTEGER NOT NULL,
      UNIQUE (signer_pk, nonce)
    );
    CREATE INDEX IF NOT EXISTS creator_transfer_events_asset ON creator_transfer_events(asset_id, id);
    CREATE INDEX IF NOT EXISTS creator_transfer_events_offer ON creator_transfer_events(offer_id);
    CREATE TRIGGER IF NOT EXISTS creator_transfer_events_no_update BEFORE UPDATE ON creator_transfer_events
      BEGIN SELECT RAISE(ABORT, 'creator transfer history is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS creator_transfer_events_no_delete BEFORE DELETE ON creator_transfer_events
      BEGIN SELECT RAISE(ABORT, 'creator transfer history is append-only'); END;
  `)
}

const rowView = (r) => ({
  id: r.id,
  kind: r.kind,
  offerId: r.offer_id,
  signerPk: r.signer_pk,
  fromPk: r.from_pk,
  toPk: r.to_pk,
  notAfterHeight: r.not_after_height,
  height: r.height,
  effectiveAt: r.effective_at || null,
  at: r.created_at,
  op: r.op_hex,
})

export class CreatorTransfers {
  constructor(db, { now = () => Date.now(), delayMs = CREATOR_TRANSFER_DELAY_MS } = {}) {
    this.db = db
    this.now = now
    this.delayMs = delayMs
    migrateCreatorTransfers(db)
  }

  events(assetId) {
    return this.db.prepare('SELECT * FROM creator_transfer_events WHERE asset_id = ? ORDER BY id').all(assetId)
  }

  /** Every offer with what happened to it, oldest first. */
  offers(assetId) {
    const byId = new Map()
    for (const r of this.events(assetId)) {
      if (r.kind === 'offer') byId.set(r.offer_id, { offer: r, accept: null, cancel: null })
      else if (byId.has(r.offer_id)) byId.get(r.offer_id)[r.kind] = r
    }
    return [...byId.values()]
  }

  /** open | pending | effective | cancelled | expired. Height is needed only to tell open from expired. */
  status(o, now = this.now(), height = null) {
    if (o.cancel) return 'cancelled'
    if (o.accept) return now >= o.accept.effective_at ? 'effective' : 'pending'
    if (height !== null && Number(height) > o.offer.not_after_height) return 'expired'
    return 'open'
  }

  /**
   * Who held the creator role when: [{ pk, from, to }] in ms, `to` null for
   * the holder now. Starts with the key published at launch.
   */
  epochs(assetId, publishedPk, now = this.now()) {
    const moves = this.offers(assetId)
      .filter((o) => this.status(o, now) === 'effective')
      .map((o) => o.accept)
      .sort((a, b) => a.effective_at - b.effective_at || a.id - b.id)
    const out = []
    let pk = publishedPk
    let from = 0
    for (const m of moves) {
      out.push({ pk, from, to: m.effective_at })
      pk = m.to_pk
      from = m.effective_at
    }
    out.push({ pk, from, to: null })
    return out
  }

  activeCreator(assetId, publishedPk, now = this.now()) {
    if (!publishedPk) return ''
    return this.epochs(assetId, publishedPk, now).at(-1).pk
  }

  /**
   * Admit one verified OFFER, ACCEPT or CANCEL op. Synchronous: call inside a
   * transaction. `digest` is the 32 bytes the op's signature covers (hex);
   * it is the offer's id and the replay key. Throws CreatorError.
   */
  apply({ parsed, assetId, publishedPk, height, digest }) {
    const kind = KIND[parsed.opcode]
    if (!kind) throw new CreatorError(400, 'that is not a creator transfer op')
    if (!publishedPk) {
      throw new CreatorError(409, 'this market published no creator key, so it has no creator role to hand over')
    }
    const f = parsed.fields
    const signer = hex(f.ownerPk)
    const nonce = hex(f.nonce)
    const now = this.now()
    const h = BigInt(height)

    const expiry = BigInt(f.notAfterHeight ?? 0)
    if (expiry <= 0n) throw new CreatorError(409, 'a creator transfer op must carry an expiry height')
    if (h > expiry) throw new CreatorError(409, `this op expired at height ${expiry}; the chain is at ${h}`)
    if (expiry - h > BigInt(CLAIM_MAX_EXPIRY_BLOCKS)) {
      throw new CreatorError(
        409,
        `a creator transfer op may expire at most ${CLAIM_MAX_EXPIRY_BLOCKS} blocks ahead; this one expires at ${expiry}, ${expiry - h} ahead of ${h}`,
      )
    }
    const used = this.db
      .prepare('SELECT 1 FROM creator_transfer_events WHERE op_digest = ? OR (signer_pk = ? AND nonce = ?)')
      .get(digest, signer, nonce)
    if (used) throw new CreatorError(409, 'this op has already been submitted; sign a new one')

    const active = this.activeCreator(assetId, publishedPk, now)
    const offers = this.offers(assetId)
    const insert = (row) =>
      this.db
        .prepare(
          `INSERT INTO creator_transfer_events
             (asset_id, kind, offer_id, op_digest, signer_pk, nonce, from_pk, to_pk, not_after_height, height, effective_at, op_hex, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          assetId,
          kind,
          row.offerId,
          digest,
          signer,
          nonce,
          row.fromPk,
          row.toPk,
          Number(expiry),
          Number(h),
          row.effectiveAt ?? 0,
          hex(parsed.raw),
          now,
        )

    if (kind === 'offer') {
      if (signer !== active) {
        throw new CreatorError(403, 'only the current creator key can offer the creator role; this offer is signed by another key')
      }
      const to = hex(f.newCreatorPk)
      if (to === signer) throw new CreatorError(400, 'an offer must name a different key from the current creator')
      if (/^0+$/.test(to)) throw new CreatorError(400, 'an offer must name the new creator key')
      const live = offers.find((o) => ['open', 'pending'].includes(this.status(o, now, h)))
      if (live) {
        throw new CreatorError(
          409,
          `this market already has ${this.status(live, now, h) === 'open' ? 'an open offer' : 'a pending handover'} (${live.offer.offer_id}); cancel it before making another`,
        )
      }
      insert({ offerId: digest, fromPk: signer, toPk: to })
      return { kind, offerId: digest, fromPk: signer, toPk: to, status: 'open', acceptBy: Number(expiry) }
    }

    const offerId = hex(f.offerId)
    const o = offers.find((x) => x.offer.offer_id === offerId)
    if (!o) throw new CreatorError(404, 'there is no such creator transfer offer for this market')
    const status = this.status(o, now, h)

    if (kind === 'accept') {
      if (signer !== o.offer.to_pk) {
        throw new CreatorError(403, 'this offer names a different key; only that key can accept it')
      }
      if (status === 'cancelled') throw new CreatorError(409, 'this offer was cancelled by the creator')
      if (status === 'pending' || status === 'effective') throw new CreatorError(409, 'this offer has already been accepted')
      if (status === 'expired') {
        throw new CreatorError(409, `this offer expired at height ${o.offer.not_after_height}; the chain is at ${h}`)
      }
      if (o.offer.from_pk !== active) {
        throw new CreatorError(409, 'the creator role has changed hands since this offer was made')
      }
      const effectiveAt = now + this.delayMs
      insert({ offerId, fromPk: o.offer.from_pk, toPk: o.offer.to_pk, effectiveAt })
      return { kind, offerId, fromPk: o.offer.from_pk, toPk: o.offer.to_pk, status: 'pending', effectiveAt }
    }

    // cancel
    if (signer !== active) {
      throw new CreatorError(403, 'only the current creator key can cancel a creator transfer')
    }
    if (status !== 'open' && status !== 'pending') {
      throw new CreatorError(409, `this offer cannot be cancelled: it is ${status}`)
    }
    insert({ offerId, fromPk: o.offer.from_pk, toPk: o.offer.to_pk })
    return { kind, offerId, fromPk: o.offer.from_pk, toPk: o.offer.to_pk, status: 'cancelled', was: status }
  }

  /** The public view: the role now, any open offer or pending handover, and the full history. */
  view(assetId, publishedPk, height) {
    const now = this.now()
    const transfers = this.offers(assetId).map((o) => ({
      offerId: o.offer.offer_id,
      fromPk: o.offer.from_pk,
      toPk: o.offer.to_pk,
      status: this.status(o, now, height),
      offeredAt: o.offer.created_at,
      acceptBy: o.offer.not_after_height,
      acceptedAt: o.accept?.created_at ?? null,
      effectiveAt: o.accept?.effective_at ?? null,
      cancelledAt: o.cancel?.created_at ?? null,
    }))
    const pending = transfers.find((t) => t.status === 'pending') ?? null
    const open = transfers.find((t) => t.status === 'open') ?? null
    return {
      assetId,
      originalCreatorPk: publishedPk,
      activeCreatorPk: this.activeCreator(assetId, publishedPk, now),
      delayMs: this.delayMs,
      now,
      height,
      pending: pending && { ...pending, msRemaining: Math.max(0, pending.effectiveAt - now) },
      openOffer: open,
      transfers,
      events: this.events(assetId).map(rowView),
      note:
        'The creator role (who is paid creator earnings) moves only when the current creator offers it, the named key accepts, ' +
        `and ${this.delayMs / 3_600_000}h then pass in public; the current creator can cancel until then. Earnings credited before ` +
        'a handover takes effect stay with the key that held the role and remain claimable by it. Fee terms never change.',
    }
  }
}
