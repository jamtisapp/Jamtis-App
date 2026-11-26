// Backed characters: collectibles with creator royalties, collector rewards
// (a share of trading fees) and locked backing. docs/backed-characters.md is
// the plain-words version; this header is the money logic in brief.
//
// A COLLECTION is opened by a creator key with a signed CHAR_COLLECTION op.
// Its terms are locked at creation, hashed into terms_hash and named in every
// receipt: mint price, supply, creator royalty, collector rewards and backing
// (each in bps), and the platform's 1%.
//
// A MINT is a deposit-funded order (CHAR_MINT) at exactly the mint price P:
//
//   backing   floor(P * backingBps / 10000)               locked to the character
//   creator   floor(P * (10000 - 100 - backingBps) / 10000) creator's balance
//   platform  P - backing - creator                         (>= 1%, gets the rounding)
//
// A RESALE is a listing (CHAR_LIST, fixed price S) bought by a deposit-funded
// order (CHAR_BUY) naming that listing. With T = 100 + royalty + collector
// (never above the signed characters.maxTotalBps, 500 now: the same 5% ceiling as
// every token trade; a collection created under the old 600 keeps it, terms.capBps):
//
//   royalty    floor(S * royaltyBps / 10000)    creator's balance
//   collector  floor(S * collectorBps / 10000)  split over every OTHER character
//   platform   floor(S * T / 10000) - royalty - collector   (gets the rounding)
//   seller     S - floor(S * T / 10000)          paid to the listing's address
//
// The collector part is divided equally over the collection's characters
// except the one being sold: per = floor(collector / (minted - 1)); the
// remainder (and the whole part when there is no other character) goes to the
// platform. Per-character accrual uses an accumulator (acc_atomic, a running
// sum of `per`, and each character's reward_debt), so a sale costs O(1): the
// sold character's accrual is settled to its seller first, then its debt is
// set to the new accumulator, which is what excludes it.
//
// BACKING is held as XMR in the book (kind 'xmr-locked'). No op can withdraw
// it: there is no code path that lowers a character's backing_atomic (the
// holder's auto-compound slider, server/autocompound.js, can only add to it
// from the character's own collector rewards), and a character changes owner
// only by a sale. It is a liability (liability root
// leaf `char:<characterId>`, liabilitiesAtomic, reserve proof, recovery
// manifest paying it to the holder). A pool-held backing ('pool-lp') is an
// open owner question and is not built.
//
// There is NO transfer op. The only way a character changes hands is a sale,
// and every sale pays the locked royalty and collector share.

import crypto from 'node:crypto'
import {
  BPS,
  CHARACTER_LIMITS,
  CHARACTER_MIN_PRICE_ATOMIC,
  CREATE_FEE_TTL_MS,
  ORDER_TTL_BLOCKS,
} from './config.js'
import { hex, opDigest } from './ops.js'
import { CHAR_ART_KIND, OPCODE, u64be, unhex } from '../shared/ops-codec.js'
import { now } from './db.js'
import { withLock } from './mutex.js'
import { transaction } from './outbox.js'
import { sniffType, stripMetadata } from './media.js'
import { signCharacterReceipt } from './receipts.js'

export const CHARACTER_DOMAIN = 'XPAD-CHARACTER-V1'
/** Prefix of every freeze reason the reorg handler writes (same as markets). */
export const CHAR_REORG_PREFIX = 'a chain reorganisation'
/** The longest a signed character op stays valid, like a claim's expiry. */
export const CHAR_OP_MAX_BLOCKS = 720
/** The longest a listing may run before it lapses (about 30 days). */
export const CHAR_LISTING_MAX_BLOCKS = 21_600
/** Largest uploaded art, in bytes (the logo limit). */
export const CHAR_ART_MAX_BYTES = 200_000
/** Payout ledger kind in the outbox for every character payment. */
export const CHAR_PAYOUT_KIND = 'character'

/**
 * How backing is held. Only 'xmr-locked' exists. 'pool-lp' is the interface
 * kept for the open owner question (docs/backed-characters.md): backing paired
 * in a pool. It is refused everywhere until it is designed and built.
 */
export const BACKING_KINDS = Object.freeze({
  'xmr-locked': { available: true },
  'pool-lp': { available: false },
})

/** Product name shown to users (owner wording, 17 Oct): a Liquid NFT is an NFT with locked liquidity backing. */
export const PRODUCT = Object.freeze({
  name: 'Liquid NFT',
  description: 'An NFT with locked liquidity backing.',
})

export const BACKING_STATEMENT =
  "This NFT's backing is a fixed amount of XMR held by the book and locked to this NFT forever. " +
  'Nobody can withdraw it: not the holder, not the creator, not the operator. It moves with the NFT when the NFT is sold. ' +
  'If this book is ever wound up, the recovery plan pays the backing to whoever holds the NFT then.'

export const VALUE_WARNING =
  'The backing does not set a price. An NFT sells for whatever a buyer will pay, which can be more or less than its backing, or nothing at all. ' +
  'The backing stays a fixed XMR amount: it does not grow and it is not paid out while the book runs.'

/** Prepared for the pool phase; not in force (backing is not in any pool). */
export const POOL_BACKING_WARNING_DRAFT =
  'If backing is ever held in a pool instead of as a fixed XMR amount, its value will move with the pool: when either side of the pool changes price, ' +
  'the pool rebalances and the backing can end up worth less than what was put in (impermanent loss). Backing is not held that way today.'

export const COLLECTOR_REWARDS_NOTE =
  'Collector rewards are a share of trading fees: on every resale in this collection, that share is divided equally over every other NFT in it, ' +
  'and each part accrues to whoever holds that NFT at the time. The NFT being sold earns nothing from its own sale.'

const big = (v) => BigInt(v ?? 0)
const HEX64 = /^[0-9a-f]{64}$/
const sha256hex = (...parts) => {
  const h = crypto.createHash('sha256')
  for (const p of parts) h.update(p)
  return h.digest('hex')
}
const newId = () => crypto.randomBytes(16).toString('hex')

/** One id per (collection, serial). */
export const characterIdFor = (collectionId, serial) =>
  sha256hex(Buffer.from(CHARACTER_DOMAIN, 'utf8'), Buffer.from(String(collectionId), 'hex'), Buffer.from(u64be(serial)))

/** JSON with every object's keys sorted, so two implementations hash the same bytes. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v)
}

// ---------------------------------------------------------------- fee math (pure)

/** Check a collection's terms against the bounds in force. Throws a plain Error. */
export function validateTerms({ mintPrice, supply, royaltyBps, collectorBps, backingBps }, limits = activeLimits()) {
  const P = big(mintPrice)
  const N = big(supply)
  const r = big(royaltyBps)
  const c = big(collectorBps)
  const b = big(backingBps)
  if (P < limits.minPriceAtomic) throw new Error(`the mint price must be at least ${limits.minPriceAtomic} atomic`)
  if (N < 1n || N > limits.maxSupply) throw new Error(`a collection holds 1 to ${limits.maxSupply} characters`)
  if (r > limits.maxRoyaltyBps) throw new Error(`the creator royalty is at most ${limits.maxRoyaltyBps} bps`)
  if (c > limits.maxCollectorBps) throw new Error(`collector rewards are at most ${limits.maxCollectorBps} bps`)
  if (limits.platformBps + r + c > limits.maxTotalBps) {
    throw new Error(
      `platform ${limits.platformBps} + royalty ${r} + collector rewards ${c} bps is above the ${limits.maxTotalBps} bps ceiling on every resale`,
    )
  }
  if (b > limits.maxBackingBps) throw new Error(`backing is at most ${limits.maxBackingBps} bps of the mint price`)
  if (limits.platformBps + b > BPS) throw new Error('backing and the platform part cannot exceed the mint price')
  return { mintPrice: P, supply: N, royaltyBps: r, collectorBps: c, backingBps: b }
}

/** Where a mint price goes. Exact: the three parts sum to the price. */
export function mintSplit(price, { platformBps, backingBps }) {
  const P = big(price)
  const backing = (P * big(backingBps)) / BPS
  const creator = (P * (BPS - big(platformBps) - big(backingBps))) / BPS
  return { priceAtomic: P, backingAtomic: backing, creatorAtomic: creator, platformAtomic: P - backing - creator }
}

/** Where a resale price goes. Exact; the fee never exceeds the locked total bps of the price. */
export function saleSplit(price, { platformBps, royaltyBps, collectorBps, capBps = CHARACTER_LIMITS.maxTotalBps }) {
  const S = big(price)
  const T = big(platformBps) + big(royaltyBps) + big(collectorBps)
  if (T > big(capBps)) throw new Error('these terms are above the resale ceiling')
  const royalty = (S * big(royaltyBps)) / BPS
  const collector = (S * big(collectorBps)) / BPS
  const total = (S * T) / BPS
  return {
    priceAtomic: S,
    totalFeeAtomic: total,
    royaltyAtomic: royalty,
    collectorAtomic: collector,
    platformAtomic: total - royalty - collector,
    sellerAtomic: S - total,
  }
}

/** Split a collector pool equally over `eligible` characters; the rest is dust. */
export function distributeCollector(pool, eligible) {
  const C = big(pool)
  const n = big(eligible)
  if (n <= 0n) return { perCharacter: 0n, distributed: 0n, dust: C }
  const per = C / n
  return { perCharacter: per, distributed: per * n, dust: C - per * n }
}

/** The locked terms document of a collection. Hashed into terms_hash. */
export function termsFor({ mintPrice, supply, royaltyBps, collectorBps, backingBps, platformBps = CHARACTER_LIMITS.platformBps, capBps = CHARACTER_LIMITS.maxTotalBps }) {
  return {
    version: '1',
    mintPriceAtomic: String(mintPrice),
    supply: String(supply),
    platformBps: String(platformBps),
    royaltyBps: String(royaltyBps),
    collectorBps: String(collectorBps),
    backingBps: String(backingBps),
    resaleTotalBps: String(big(platformBps) + big(royaltyBps) + big(collectorBps)),
    capBps: String(capBps),
    backingKind: 'xmr-locked',
    transfers: 'none',
    rounding: 'platform',
  }
}
export const termsHash = (terms) => sha256hex(canonicalJson(terms))

/** The bounds in force: from the active signed rules, else the constants. */
export function activeLimits(rules = null) {
  const c = rules?.characters
  const pick = (k, d) => (c && c[k] !== undefined ? BigInt(c[k]) : d)
  return {
    platformBps: pick('platformBps', CHARACTER_LIMITS.platformBps),
    maxTotalBps: pick('maxTotalBps', CHARACTER_LIMITS.maxTotalBps),
    maxRoyaltyBps: pick('maxRoyaltyBps', CHARACTER_LIMITS.maxRoyaltyBps),
    maxCollectorBps: pick('maxCollectorBps', CHARACTER_LIMITS.maxCollectorBps),
    maxBackingBps: pick('maxBackingBps', CHARACTER_LIMITS.maxBackingBps),
    maxSupply: pick('maxSupply', CHARACTER_LIMITS.maxSupply),
    minPriceAtomic: pick('minPriceAtomic', CHARACTER_MIN_PRICE_ATOMIC),
  }
}

// ---------------------------------------------------------------- art

/**
 * Validate and canonicalise an art descriptor: the uploaded image's sha256 and
 * type. It waits for an operator's signed approval before it is shown or
 * minted. Shared Moneritar character art was removed (owner decision
 * 2026-11-07): a new collection naming it is refused. A collection opened
 * with it before keeps its stored descriptor, terms and money unchanged.
 */
export function normaliseArt(art, imageBase64 = null) {
  if (!art || typeof art !== 'object') throw new Error('a collection needs art: {kind: "upload", ...}')
  if (art.kind === 'moneritar') throw new Error('shared character art (kind "moneritar") was removed; a collection\'s art is an uploaded image')
  if (art.kind === 'upload') {
    if (typeof imageBase64 !== 'string' || imageBase64.length === 0) throw new Error('uploaded art needs imageBase64')
    const bytes = Buffer.from(imageBase64, 'base64')
    if (bytes.length === 0 || bytes.length > CHAR_ART_MAX_BYTES) throw new Error(`uploaded art is 1 to ${CHAR_ART_MAX_BYTES} bytes`)
    const mime = sniffType(bytes)
    if (!mime || mime === 'markup') throw new Error('uploaded art must be a PNG, JPEG, WebP or GIF image')
    const descriptor = { kind: 'upload', mime, sha256: sha256hex(bytes) }
    // Keep the signed source digest stable; only sanitized bytes are stored or served.
    const clean = stripMetadata(bytes, mime).bytes
    return { kind: 'upload', descriptor, status: 'pending', image: { mime, b64: clean.toString('base64'), sha256: sha256hex(clean) } }
  }
  throw new Error('art.kind must be "upload"')
}
export const artHashOf = (descriptor) => sha256hex(canonicalJson(descriptor))

/** A collection name: plain text, same rule as a market name. */
function cleanName(name) {
  if (typeof name !== 'string') throw new Error('a collection name must be text')
  const n = name.trim()
  if (n.length < 1 || n.length > 40) throw new Error('a collection name is 1 to 40 characters')
  if (/[\u0000-\u001f\u007f-\u009f]/.test(n)) throw new Error('a collection name cannot contain control characters')
  if (/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(n)) throw new Error('a collection name cannot contain invisible or text-direction characters')
  if (/[<>]/.test(n)) throw new Error('a collection name cannot contain < or >')
  return n
}

// ---------------------------------------------------------------- schema

export function ensureCharacterSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS char_collections (
      collection_id   TEXT PRIMARY KEY,
      creator_pk      TEXT NOT NULL,
      name            TEXT NOT NULL,
      mint_price      TEXT NOT NULL,
      supply          INTEGER NOT NULL,
      minted          INTEGER NOT NULL DEFAULT 0,
      platform_bps    TEXT NOT NULL,
      royalty_bps     TEXT NOT NULL,
      collector_bps   TEXT NOT NULL,
      backing_bps     TEXT NOT NULL,
      backing_kind    TEXT NOT NULL DEFAULT 'xmr-locked',
      terms_json      TEXT NOT NULL,
      terms_hash      TEXT NOT NULL,
      art_kind        TEXT NOT NULL,
      art_json        TEXT NOT NULL,
      art_hash        TEXT NOT NULL,
      art_status      TEXT NOT NULL,
      art_reason      TEXT NOT NULL DEFAULT '',
      status          TEXT NOT NULL DEFAULT 'awaiting_fee',
      fee_required    TEXT NOT NULL DEFAULT '0',
      fee_paid        TEXT NOT NULL DEFAULT '0',
      fee_accounted   TEXT NOT NULL DEFAULT '0',
      fee_waived      INTEGER NOT NULL DEFAULT 0,
      fee_address     TEXT NOT NULL DEFAULT '',
      fee_addr_index  INTEGER NOT NULL DEFAULT -1,
      fee_txid        TEXT NOT NULL DEFAULT '',
      refund_to       TEXT NOT NULL,
      residue_atomic  TEXT NOT NULL DEFAULT '0',
      frozen          INTEGER NOT NULL DEFAULT 0,
      frozen_reason   TEXT NOT NULL DEFAULT '',
      acc_atomic      TEXT NOT NULL DEFAULT '0',
      platform_atomic TEXT NOT NULL DEFAULT '0',
      dust_atomic     TEXT NOT NULL DEFAULT '0',
      collector_atomic TEXT NOT NULL DEFAULT '0',
      creator_earned  TEXT NOT NULL DEFAULT '0',
      creator_claimed TEXT NOT NULL DEFAULT '0',
      creator_address TEXT NOT NULL DEFAULT '',
      volume_atomic   TEXT NOT NULL DEFAULT '0',
      op_hex          TEXT NOT NULL,
      created_height  INTEGER NOT NULL,
      created_at      INTEGER NOT NULL
    );

    -- One row per character: a unique asset owned by one key, with the
    -- backing locked to it. backing_atomic is written at mint and only ever
    -- added to after, by the holder's auto-compound slider (server/autocompound.js).
    CREATE TABLE IF NOT EXISTS char_characters (
      character_id   TEXT PRIMARY KEY,
      collection_id  TEXT NOT NULL REFERENCES char_collections(collection_id),
      serial         INTEGER NOT NULL,
      owner_pk       TEXT NOT NULL,
      backing_atomic TEXT NOT NULL,
      reward_debt    TEXT NOT NULL,
      order_id       TEXT NOT NULL,
      created_height INTEGER NOT NULL,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL,
      UNIQUE (collection_id, serial)
    );
    CREATE INDEX IF NOT EXISTS char_characters_owner ON char_characters(owner_pk);

    -- Collector rewards settled to a key (from characters it held).
    CREATE TABLE IF NOT EXISTS char_reward_balances (
      owner_pk       TEXT NOT NULL,
      collection_id  TEXT NOT NULL,
      earned_atomic  TEXT NOT NULL DEFAULT '0',
      claimed_atomic TEXT NOT NULL DEFAULT '0',
      address        TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (owner_pk, collection_id)
    );

    -- Mint and buy orders: a subaddress each, like an ORDER.
    CREATE TABLE IF NOT EXISTS char_orders (
      id              TEXT PRIMARY KEY,
      kind            TEXT NOT NULL,
      collection_id   TEXT NOT NULL,
      listing_id      TEXT NOT NULL DEFAULT '',
      character_id    TEXT NOT NULL DEFAULT '',
      buyer_pk        TEXT NOT NULL,
      nonce           TEXT NOT NULL,
      max_price       TEXT NOT NULL,
      refund_to       TEXT NOT NULL,
      account_index   INTEGER NOT NULL,
      address_index   INTEGER NOT NULL,
      subaddress      TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'awaiting_payment',
      reason          TEXT NOT NULL DEFAULT '',
      created_height  INTEGER NOT NULL,
      expires_height  INTEGER NOT NULL,
      received_atomic TEXT NOT NULL DEFAULT '0',
      txid            TEXT NOT NULL DEFAULT '',
      spent_atomic    TEXT NOT NULL DEFAULT '0',
      change_atomic   TEXT NOT NULL DEFAULT '0',
      refund_atomic   TEXT NOT NULL DEFAULT '0',
      residue_atomic  TEXT NOT NULL DEFAULT '0',
      fill_height     INTEGER NOT NULL DEFAULT 0,
      op_hex          TEXT NOT NULL,
      created_at      INTEGER NOT NULL,
      filled_at       INTEGER,
      UNIQUE (buyer_pk, nonce)
    );
    CREATE INDEX IF NOT EXISTS char_orders_status ON char_orders(status);

    CREATE TABLE IF NOT EXISTS char_listings (
      listing_id     TEXT PRIMARY KEY,
      character_id   TEXT NOT NULL,
      collection_id  TEXT NOT NULL,
      seller_pk      TEXT NOT NULL,
      price          TEXT NOT NULL,
      payout_to      TEXT NOT NULL,
      expires_height INTEGER NOT NULL DEFAULT 0,
      status         TEXT NOT NULL DEFAULT 'active',
      closed_reason  TEXT NOT NULL DEFAULT '',
      op_hex         TEXT NOT NULL,
      created_height INTEGER NOT NULL,
      created_at     INTEGER NOT NULL,
      closed_at      INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS char_listing_live ON char_listings(character_id) WHERE status = 'active';

    CREATE TABLE IF NOT EXISTS char_sales (
      id                    TEXT PRIMARY KEY,
      listing_id            TEXT NOT NULL UNIQUE,
      order_id              TEXT NOT NULL,
      character_id          TEXT NOT NULL,
      collection_id         TEXT NOT NULL,
      seller_pk             TEXT NOT NULL,
      buyer_pk              TEXT NOT NULL,
      price                 TEXT NOT NULL,
      platform_atomic       TEXT NOT NULL,
      royalty_atomic        TEXT NOT NULL,
      collector_atomic      TEXT NOT NULL,
      collector_distributed TEXT NOT NULL,
      collector_dust        TEXT NOT NULL,
      seller_atomic         TEXT NOT NULL,
      exit_fee_atomic       TEXT NOT NULL,
      payout_atomic         TEXT NOT NULL,
      payout_to             TEXT NOT NULL,
      payout_status         TEXT NOT NULL,
      txid                  TEXT NOT NULL DEFAULT '',
      height                INTEGER NOT NULL,
      created_at            INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS char_claims (
      id            TEXT PRIMARY KEY,
      kind          TEXT NOT NULL,
      collection_id TEXT NOT NULL,
      owner_pk      TEXT NOT NULL,
      amount        TEXT NOT NULL,
      address       TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'queued',
      txid          TEXT NOT NULL DEFAULT '',
      height        INTEGER NOT NULL,
      created_at    INTEGER NOT NULL
    );

    -- Single-use nonces of non-order ops (create, list, delist, claims).
    CREATE TABLE IF NOT EXISTS char_nonces (
      owner_pk   TEXT NOT NULL,
      opcode     INTEGER NOT NULL,
      nonce      TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (owner_pk, opcode, nonce)
    );

    -- Every fill with its height: the reorg check and the claim hold read it.
    CREATE TABLE IF NOT EXISTS char_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      collection_id TEXT NOT NULL,
      kind          TEXT NOT NULL,
      ref           TEXT NOT NULL,
      height        INTEGER NOT NULL,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS char_events_height ON char_events(height);

    CREATE TABLE IF NOT EXISTS char_receipts (
      id            TEXT PRIMARY KEY,
      kind          TEXT NOT NULL,
      owner_pk      TEXT NOT NULL,
      collection_id TEXT NOT NULL,
      ref           TEXT NOT NULL,
      body          TEXT NOT NULL,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS char_receipts_owner ON char_receipts(owner_pk, created_at);

    -- Uploaded art, held until an operator approves it. Base64 text, so the
    -- ops log hashes it like every other column.
    CREATE TABLE IF NOT EXISTS char_art (
      collection_id TEXT PRIMARY KEY,
      mime          TEXT NOT NULL,
      sha256        TEXT NOT NULL,
      b64           TEXT NOT NULL
    );
  `)
}

export const hasCharacterSchema = (db) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'char_collections'").get())

const sumCol = (db, sql, ...params) => db.prepare(sql).all(...params).reduce((t, r) => t + BigInt(Object.values(r)[0] ?? 0), 0n)

const toCollection = (r) =>
  r && {
    collectionId: r.collection_id,
    creatorPk: r.creator_pk,
    name: r.name,
    mintPrice: BigInt(r.mint_price),
    supply: Number(r.supply),
    minted: Number(r.minted),
    platformBps: BigInt(r.platform_bps),
    royaltyBps: BigInt(r.royalty_bps),
    collectorBps: BigInt(r.collector_bps),
    backingBps: BigInt(r.backing_bps),
    backingKind: r.backing_kind,
    terms: JSON.parse(r.terms_json),
    termsHash: r.terms_hash,
    artKind: r.art_kind,
    art: JSON.parse(r.art_json),
    artHash: r.art_hash,
    artStatus: r.art_status,
    artReason: r.art_reason,
    status: r.status,
    feeRequired: BigInt(r.fee_required),
    feePaid: BigInt(r.fee_paid),
    feeWaived: r.fee_waived === 1,
    feeAddrIndex: r.fee_addr_index,
    refundTo: r.refund_to,
    residueAtomic: BigInt(r.residue_atomic),
    frozen: r.frozen === 1,
    frozenReason: r.frozen_reason,
    accAtomic: BigInt(r.acc_atomic),
    platformAtomic: BigInt(r.platform_atomic),
    dustAtomic: BigInt(r.dust_atomic),
    collectorAtomic: BigInt(r.collector_atomic),
    creatorEarned: BigInt(r.creator_earned),
    creatorClaimed: BigInt(r.creator_claimed),
    creatorAddress: r.creator_address,
    volumeAtomic: BigInt(r.volume_atomic),
    createdHeight: r.created_height,
    createdAt: r.created_at,
  }

const toCharacter = (r) =>
  r && {
    characterId: r.character_id,
    collectionId: r.collection_id,
    serial: Number(r.serial),
    ownerPk: r.owner_pk,
    backingAtomic: BigInt(r.backing_atomic),
    rewardDebt: BigInt(r.reward_debt),
    orderId: r.order_id,
    createdHeight: r.created_height,
  }

const toListing = (r) =>
  r && {
    listingId: r.listing_id,
    characterId: r.character_id,
    collectionId: r.collection_id,
    sellerPk: r.seller_pk,
    priceAtomic: BigInt(r.price),
    expiresHeight: Number(r.expires_height),
    status: r.status,
    closedReason: r.closed_reason,
    createdHeight: r.created_height,
  }

const toOrder = (r) =>
  r && {
    id: r.id,
    kind: r.kind,
    collectionId: r.collection_id,
    listingId: r.listing_id,
    characterId: r.character_id,
    buyerPk: r.buyer_pk,
    maxPrice: BigInt(r.max_price),
    refundTo: r.refund_to,
    addressIndex: r.address_index,
    subaddress: r.subaddress,
    status: r.status,
    reason: r.reason,
    createdHeight: r.created_height,
    expiresHeight: r.expires_height,
    receivedAtomic: BigInt(r.received_atomic),
    txid: r.txid,
    spentAtomic: BigInt(r.spent_atomic),
    changeAtomic: BigInt(r.change_atomic),
    refundAtomic: BigInt(r.refund_atomic),
    residueAtomic: BigInt(r.residue_atomic),
    fillHeight: r.fill_height,
  }

/**
 * The book's character venue. Holds no state of its own: everything is rows
 * in the book's database, written under per-collection locks, paid through
 * the book's outbox (`hooks`).
 */
export class CharacterBook {
  constructor(book, hooks) {
    this.book = book
    this.db = book.db
    this.h = hooks
    this.E = hooks.HttpError
  }

  get schema() {
    if (this._schema) return true
    this._schema = hasCharacterSchema(this.db)
    return this._schema
  }

  /** Configured on, and in force under the active signed rules. */
  get enabled() {
    return Boolean(this.book.backedCharacters) && this.book.activeRules?.characters?.mode === 'on'
  }

  #assertEnabled() {
    if (!this.book.backedCharacters) throw new this.E(404, 'backed characters are not enabled on this book')
    if (this.book.activeRules?.characters?.mode !== 'on') {
      const pending = this.book.rules.pending?.()
      const at = pending?.rules?.characters?.mode === 'on' ? ` They take effect at ${new Date(pending.effectiveAt).toISOString()}.` : ''
      throw new this.E(409, `backed characters are announced in the signed rules but not yet in force.${at}`)
    }
  }

  /** Reads work on a book that has character rows even with the flag now off. */
  assertReadable() {
    if (!this.book.backedCharacters && !this.schema) throw new this.E(404, 'backed characters are not enabled on this book')
  }

  limits() {
    return activeLimits(this.book.activeRules)
  }

  #fail(status, err) {
    if (err instanceof this.E) return err
    return new this.E(status, String(err?.message ?? err))
  }

  #verify(opBytes, opcode, what) {
    const parsed = this.h.verifyOp(opBytes)
    if (parsed.opcode !== opcode) throw new this.E(400, `that is not a ${what} op`)
    this.book.safety.allowlist.assertOp(parsed)
    return parsed
  }

  async #height() {
    return Number(await this.book.wallet.height())
  }

  #checkExpiry(notAfterHeight, height, what) {
    if (BigInt(height) > BigInt(notAfterHeight)) throw new this.E(409, `this ${what} expired at height ${notAfterHeight}; the chain is at ${height}`)
    if (BigInt(notAfterHeight) > BigInt(height) + BigInt(CHAR_OP_MAX_BLOCKS)) {
      throw new this.E(400, `a ${what} may be valid for at most ${CHAR_OP_MAX_BLOCKS} blocks; sign one with an earlier expiry`)
    }
  }

  #useNonce(ownerPk, opcode, nonce) {
    try {
      this.db.prepare('INSERT INTO char_nonces (owner_pk, opcode, nonce, created_at) VALUES (?, ?, ?, ?)').run(ownerPk, opcode, nonce, now())
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err.message ?? err))) throw new this.E(409, 'this op was already used; sign a fresh one')
      throw err
    }
  }

  #event(collectionId, kind, ref, height) {
    this.db.prepare('INSERT INTO char_events (collection_id, kind, ref, height, created_at) VALUES (?, ?, ?, ?, ?)').run(collectionId, kind, ref, height, now())
  }

  #receipt(kind, ownerPk, collectionId, ref, fields) {
    const receipt = signCharacterReceipt(
      {
        kind,
        receiptVersion: '1',
        network: String(this.book.activeRules?.network ?? ''),
        rulesVersion: String(this.book.rulesVersion ?? ''),
        issuedAt: String(now()),
        ...fields,
      },
      this.book.receipts.key,
    )
    this.db
      .prepare('INSERT INTO char_receipts (id, kind, owner_pk, collection_id, ref, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(newId(), kind, ownerPk, collectionId, ref, JSON.stringify(receipt), now())
    return receipt
  }

  // ---------------------------------------------------------------- reads

  collection(collectionId) {
    if (!this.schema) return null
    return toCollection(this.db.prepare('SELECT * FROM char_collections WHERE collection_id = ?').get(String(collectionId).toLowerCase())) ?? null
  }

  character(characterId) {
    if (!this.schema) return null
    return toCharacter(this.db.prepare('SELECT * FROM char_characters WHERE character_id = ?').get(String(characterId).toLowerCase())) ?? null
  }

  listing(listingId) {
    if (!this.schema) return null
    return toListing(this.db.prepare('SELECT * FROM char_listings WHERE listing_id = ?').get(String(listingId).toLowerCase())) ?? null
  }

  activeListingFor(characterId) {
    return toListing(this.db.prepare("SELECT * FROM char_listings WHERE character_id = ? AND status = 'active'").get(characterId)) ?? null
  }

  feeView(c) {
    const mint = mintSplit(c.mintPrice, { platformBps: c.platformBps, backingBps: c.backingBps })
    return {
      mint: {
        priceAtomic: c.mintPrice,
        platformBps: c.platformBps,
        backingBps: c.backingBps,
        creatorBps: BPS - c.platformBps - c.backingBps,
        platformAtomic: mint.platformAtomic,
        backingAtomic: mint.backingAtomic,
        creatorAtomic: mint.creatorAtomic,
      },
      resale: {
        platformBps: c.platformBps,
        creatorRoyaltyBps: c.royaltyBps,
        collectorRewardsBps: c.collectorBps,
        totalBps: c.platformBps + c.royaltyBps + c.collectorBps,
        ceilingBps: BigInt(c.terms.capBps),
      },
      note:
        'These terms were locked when the collection was created and never change. Every resale pays the platform 1%, the creator royalty and collector rewards ' +
        '(a share of trading fees, split over every other NFT in the collection); the seller gets the rest. Rounding goes to the platform.',
    }
  }

  collectionView(c) {
    return {
      product: PRODUCT,
      collectionId: c.collectionId,
      name: c.name,
      creatorPk: c.creatorPk,
      status: c.status,
      supply: c.supply,
      minted: c.minted,
      remaining: c.supply - c.minted,
      mintPriceAtomic: c.mintPrice,
      terms: c.terms,
      termsHash: c.termsHash,
      fees: this.feeView(c),
      backing: {
        kind: c.backingKind,
        perCharacterAtomic: mintSplit(c.mintPrice, c).backingAtomic,
        totalAtomic: sumCol(this.db, 'SELECT backing_atomic FROM char_characters WHERE collection_id = ?', c.collectionId),
        lockedForever: true,
        statement: BACKING_STATEMENT,
        warning: VALUE_WARNING,
      },
      collectorRewards: { note: COLLECTOR_REWARDS_NOTE },
      art: {
        kind: c.artKind,
        status: c.artStatus,
        ...(c.artStatus === 'rejected' ? { reason: c.artReason } : {}),
        ...(c.artKind === 'moneritar' ? { descriptor: c.art } : c.artStatus === 'approved' ? { url: `/api/collection/${c.collectionId}/art`, sha256: sha256hex(this.art(c.collectionId).bytes) } : {}),
        artHash: c.artHash,
      },
      frozen: c.frozen,
      frozenReason: c.frozenReason,
      createdHeight: c.createdHeight,
      transfers: 'none: a character changes hands only by a sale, and every sale pays the royalty and collector rewards',
    }
  }

  list() {
    this.assertReadable()
    if (!this.schema) return []
    return this.db
      .prepare('SELECT * FROM char_collections ORDER BY created_at')
      .all()
      .map((r) => this.collectionView(toCollection(r)))
  }

  publicCollection(collectionId) {
    this.assertReadable()
    const c = this.collection(collectionId)
    if (!c) throw new this.E(404, 'no such collection')
    const listings = this.db
      .prepare("SELECT * FROM char_listings WHERE collection_id = ? AND status = 'active' ORDER BY created_at")
      .all(c.collectionId)
      .map((r) => this.listingView(toListing(r)))
    const characters = this.db
      .prepare('SELECT * FROM char_characters WHERE collection_id = ? ORDER BY serial')
      .all(c.collectionId)
      .map((r) => ({ characterId: r.character_id, serial: Number(r.serial), ownerPk: r.owner_pk, backingAtomic: BigInt(r.backing_atomic) }))
    return { ...this.collectionView(c), characters, listings }
  }

  listingView(l) {
    return {
      listingId: l.listingId,
      characterId: l.characterId,
      collectionId: l.collectionId,
      sellerPk: l.sellerPk,
      priceAtomic: l.priceAtomic,
      expiresHeight: l.expiresHeight,
      status: l.status,
      ...(l.closedReason ? { closedReason: l.closedReason } : {}),
    }
  }

  /** The uploaded art bytes, only once approved. */
  art(collectionId) {
    this.assertReadable()
    const c = this.collection(collectionId)
    if (!c) throw new this.E(404, 'no such collection')
    if (c.artKind !== 'upload') throw new this.E(404, 'this collection uses shared character art; see art.descriptor')
    if (c.artStatus !== 'approved') throw new this.E(404, 'this art is waiting for moderation and is not shown until an operator approves it')
    const row = this.db.prepare('SELECT mime, b64 FROM char_art WHERE collection_id = ?').get(c.collectionId)
    if (!row) throw new this.E(404, 'no art stored')
    // Also protect images restored from older snapshots. Never rewrite signed history.
    return { mime: row.mime, bytes: stripMetadata(Buffer.from(row.b64, 'base64'), row.mime).bytes }
  }

  characterView(characterId) {
    this.assertReadable()
    const ch = this.character(characterId)
    if (!ch) throw new this.E(404, 'no such character')
    const c = this.collection(ch.collectionId)
    const listing = this.activeListingFor(ch.characterId)
    return {
      product: PRODUCT,
      characterId: ch.characterId,
      collectionId: ch.collectionId,
      collectionName: c.name,
      serial: ch.serial,
      ownerPk: ch.ownerPk,
      backingAtomic: ch.backingAtomic,
      backing: {
        kind: c.backingKind,
        atomic: ch.backingAtomic,
        lockedForever: true,
        statement: BACKING_STATEMENT,
        warning: VALUE_WARNING,
        poolPhaseWarning: POOL_BACKING_WARNING_DRAFT,
      },
      collectorRewardsAccruedAtomic: c.accAtomic - ch.rewardDebt,
      listing: listing ? this.listingView(listing) : null,
      fees: this.feeView(c),
      frozen: c.frozen,
      leaf: { assetId: ch.collectionId, rho: `char:${ch.characterId}`, units: String(ch.backingAtomic) },
      transfers: 'none: a character changes hands only by a sale, and every sale pays the royalty and collector rewards',
    }
  }

  /** What a key holds and can claim, across collections. */
  holdings(ownerPk) {
    this.assertReadable()
    const pk = String(ownerPk).toLowerCase()
    if (!this.schema) return { ownerPk: pk, characters: [], collectorRewards: [] }
    const characters = this.db
      .prepare('SELECT * FROM char_characters WHERE owner_pk = ? ORDER BY collection_id, serial')
      .all(pk)
      .map((r) => ({ characterId: r.character_id, collectionId: r.collection_id, serial: Number(r.serial), backingAtomic: BigInt(r.backing_atomic) }))
    const ids = new Set([
      ...characters.map((c) => c.collectionId),
      ...this.db.prepare('SELECT collection_id FROM char_reward_balances WHERE owner_pk = ?').all(pk).map((r) => r.collection_id),
    ])
    const collectorRewards = [...ids].sort().map((id) => ({ collectionId: id, claimableAtomic: this.claimable(pk, id) }))
    const creator = this.db
      .prepare('SELECT collection_id, creator_earned, creator_claimed FROM char_collections WHERE creator_pk = ?')
      .all(pk)
      .map((r) => ({ collectionId: r.collection_id, owedAtomic: BigInt(r.creator_earned) - BigInt(r.creator_claimed) }))
    return { ownerPk: pk, characters, collectorRewards, creatorBalances: creator, note: COLLECTOR_REWARDS_NOTE }
  }

  /** Collector rewards a key can claim in a collection: settled balance plus live accrual. */
  claimable(ownerPk, collectionId) {
    const c = this.collection(collectionId)
    if (!c) return 0n
    const bal = this.db.prepare('SELECT earned_atomic, claimed_atomic FROM char_reward_balances WHERE owner_pk = ? AND collection_id = ?').get(ownerPk, c.collectionId)
    let total = bal ? BigInt(bal.earned_atomic) - BigInt(bal.claimed_atomic) : 0n
    for (const r of this.db.prepare('SELECT reward_debt FROM char_characters WHERE owner_pk = ? AND collection_id = ?').all(ownerPk, c.collectionId)) {
      total += c.accAtomic - BigInt(r.reward_debt)
    }
    return total
  }

  receiptsOf(ownerPk) {
    this.assertReadable()
    if (!this.schema) return []
    return this.db
      .prepare('SELECT body FROM char_receipts WHERE owner_pk = ? ORDER BY created_at, rowid')
      .all(String(ownerPk).toLowerCase())
      .map((r) => JSON.parse(r.body))
  }

  proof(characterId) {
    this.assertReadable()
    const ch = this.character(characterId)
    if (!ch) throw new this.E(404, 'no such character')
    const p = this.book.receipts.proofFor(ch.ownerPk, `char:${ch.characterId}`, ch.collectionId)
    if (!p) throw new this.E(404, 'this character is not in the liability set yet')
    return { characterId: ch.characterId, ownerPk: ch.ownerPk, ...p, explain: 'This character and its backing are a leaf of the published liability root.' }
  }

  // ---------------------------------------------------------------- creation

  async createCollection({ op, art, imageBase64 = null }) {
    this.#assertEnabled()
    this.h.assertMoneyIn()
    let opBytes
    try {
      opBytes = typeof op === 'string' ? unhex(op) : op
    } catch {
      throw new this.E(400, 'op must be a hex string')
    }
    const parsed = this.#verify(opBytes, OPCODE.CHAR_COLLECTION, 'collection')
    const f = parsed.fields
    const creatorPk = hex(f.creatorPk)
    const height = await this.#height()
    this.#checkExpiry(f.notAfterHeight, height, 'collection op')
    let name
    let terms
    let artN
    try {
      name = cleanName(f.name)
      terms = validateTerms(f, this.limits())
      artN = normaliseArt(art, imageBase64)
    } catch (err) {
      throw this.#fail(400, err)
    }
    if (f.artKind !== CHAR_ART_KIND.UPLOAD) throw new this.E(400, 'the art kind in the op does not match the art sent')
    const artHash = artHashOf(artN.descriptor)
    if (artHash !== hex(f.artHash)) throw new this.E(400, 'the art does not match the artHash the creator signed')
    const check = await this.h.vetAddress(f.refundTo)
    if (!check.ok) throw new this.E(400, `refund address rejected: ${check.reason}`)

    // The create fee, exactly as for a market: the active rules' fee, waived
    // for owner keys and the signed waiver list. The op is signed by the
    // creator key, which is the proof of holding it that a market's waiver
    // signature provides.
    const waived = this.book.ownerKeys.has(creatorPk) || this.book.createFeeWaivers.has(creatorPk)
    const fee = waived ? 0n : BigInt(this.book.createFeeAtomic)
    const collectionId = hex(opDigest(parsed.raw, parsed.bodyLen))
    if (this.collection(collectionId)) throw new this.E(409, 'this collection op was already used')
    const lockedTerms = termsFor({ ...terms, platformBps: this.limits().platformBps, capBps: this.limits().maxTotalBps })
    const sub = fee > 0n ? await this.book.wallet.createSubaddress(`collection-${collectionId.slice(0, 8)}`) : null
    try {
      transaction(this.db, () => {
        this.#useNonce(creatorPk, OPCODE.CHAR_COLLECTION, hex(f.nonce))
        this.db
          .prepare(
            `INSERT INTO char_collections (collection_id, creator_pk, name, mint_price, supply, platform_bps, royalty_bps, collector_bps,
               backing_bps, terms_json, terms_hash, art_kind, art_json, art_hash, art_status, status, fee_required, fee_waived,
               fee_address, fee_addr_index, refund_to, op_hex, created_height, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            collectionId,
            creatorPk,
            name,
            String(terms.mintPrice),
            Number(terms.supply),
            lockedTerms.platformBps,
            String(terms.royaltyBps),
            String(terms.collectorBps),
            String(terms.backingBps),
            JSON.stringify(lockedTerms),
            termsHash(lockedTerms),
            artN.kind,
            JSON.stringify(artN.descriptor),
            artHash,
            artN.status,
            fee > 0n ? 'awaiting_fee' : 'active',
            String(fee),
            waived ? 1 : 0,
            sub?.address ?? '',
            sub?.addressIndex ?? -1,
            f.refundTo,
            hex(parsed.raw),
            height,
            now(),
          )
        if (artN.image) {
          this.db.prepare('INSERT INTO char_art (collection_id, mime, sha256, b64) VALUES (?, ?, ?, ?)').run(collectionId, artN.image.mime, artN.image.sha256, artN.image.b64)
        }
      })
    } catch (err) {
      throw this.#fail(409, err)
    }
    const c = this.collection(collectionId)
    return {
      ...this.collectionView(c),
      feeAtomic: fee,
      feeWaived: waived,
      ...(sub
        ? {
            payTo: sub.address,
            feeAddrIndex: sub.addressIndex,
            uri: this.h.moneroUri(sub.address, fee),
            expiresAt: now() + CREATE_FEE_TTL_MS,
            note: 'Pay the create fee to this address. The collection opens when it confirms.',
          }
        : { note: 'No create fee: this creator key is on the owner or waiver list. The collection is open.' }),
      ...(artN.status === 'pending' ? { artNote: 'Uploaded art waits for moderation: it is not shown and nothing can be minted until an operator approves it.' } : {}),
    }
  }

  /** Settle create fees on the tick: open, expire, and refund extra or late money. */
  async settleFees() {
    if (!this.schema) return []
    const rows = this.db.prepare("SELECT * FROM char_collections WHERE fee_addr_index >= 0 AND status IN ('awaiting_fee', 'active', 'expired')").all()
    const out = []
    if (rows.length === 0) return out
    const exitFee = this.book.exitFeeQuote().atomic
    for (const r of rows) {
      const transfers = await this.book.wallet.incomingFor(r.fee_addr_index)
      const settled = transfers.filter((t) => t.confirmations >= this.book.depositConfirmations)
      const paid = settled.reduce((t, x) => t + BigInt(x.amount), 0n)
      const accounted = BigInt(r.fee_accounted)
      if (paid <= accounted && r.status !== 'awaiting_fee') continue
      const intents = []
      transaction(this.db, () => {
        const fresh = this.db.prepare('SELECT * FROM char_collections WHERE collection_id = ?').get(r.collection_id)
        if (fresh.status !== r.status || fresh.fee_accounted !== r.fee_accounted) return
        const required = BigInt(fresh.fee_required)
        let status = fresh.status
        let keep = BigInt(fresh.fee_paid)
        let give = 0n
        if (status === 'awaiting_fee') {
          if (paid >= required) {
            status = 'active'
            keep = required
            give = paid - required
          } else if (now() - fresh.created_at >= CREATE_FEE_TTL_MS) {
            status = 'expired'
            keep = 0n
            give = paid
          } else return
        } else {
          give = paid - accounted
        }
        if (give > 0n) {
          const payable = give - exitFee
          if (payable > 0n) {
            intents.push(this.book.outbox.enqueue({ kind: CHAR_PAYOUT_KIND, ref: `fee-refund:${fresh.collection_id}:${paid}`, address: fresh.refund_to, amountAtomic: payable }))
          } else {
            this.db.prepare('UPDATE char_collections SET residue_atomic = ? WHERE collection_id = ?').run(String(BigInt(fresh.residue_atomic) + give), fresh.collection_id)
          }
        }
        this.db
          .prepare('UPDATE char_collections SET status = ?, fee_paid = ?, fee_accounted = ?, fee_txid = ? WHERE collection_id = ?')
          .run(status, String(keep), String(paid), settled.map((t) => t.txid).join(','), fresh.collection_id)
        out.push({ collectionId: fresh.collection_id, status, keptAtomic: keep, returnedAtomic: give })
      })
      for (const i of intents) await this.h.payIntent(i)
    }
    return out
  }

  // ---------------------------------------------------------------- orders (mint, buy)

  #assertTradeable(c, what) {
    if (!c) throw new this.E(404, 'no such collection')
    if (c.status !== 'active') throw new this.E(409, `this collection is ${c.status.replace('_', ' ')} and cannot ${what} yet`)
    if (c.frozen) throw new this.E(409, `this collection is frozen: ${c.frozenReason}`)
  }

  async #placeOrder(parsed, kind) {
    const f = parsed.fields
    const buyerPk = hex(f.buyerPk)
    const height = await this.#height()
    this.#checkExpiry(f.notAfterHeight, height, 'character order')
    let collectionId
    let listingId = ''
    if (kind === 'mint') {
      const c = this.collection(hex(f.collectionId))
      this.#assertTradeable(c, 'mint')
      if (c.artStatus !== 'approved') {
        throw new this.E(409, c.artStatus === 'rejected' ? `this collection's art was rejected: ${c.artReason}` : "this collection's art is waiting for moderation; minting opens once an operator approves it")
      }
      if (c.minted >= c.supply) throw new this.E(409, 'this collection is sold out')
      if (f.maxPrice < c.mintPrice) throw new this.E(400, `the mint price is ${c.mintPrice} atomic; the order's limit is ${f.maxPrice}`)
      collectionId = c.collectionId
    } else {
      const l = this.listing(hex(f.listingId))
      if (!l || l.status !== 'active') throw new this.E(404, 'no active listing with that id')
      if (l.expiresHeight > 0 && height > l.expiresHeight) throw new this.E(409, 'that listing has expired')
      const c = this.collection(l.collectionId)
      this.#assertTradeable(c, 'trade')
      const ch = this.character(l.characterId)
      if (ch.ownerPk === buyerPk || l.sellerPk === buyerPk) throw new this.E(409, 'a key cannot buy its own character')
      if (f.maxPrice < l.priceAtomic) throw new this.E(400, `the listing price is ${l.priceAtomic} atomic; the order's limit is ${f.maxPrice}`)
      collectionId = c.collectionId
      listingId = l.listingId
    }
    const check = await this.h.vetAddress(f.refundTo)
    if (!check.ok) throw new this.E(400, `refund address rejected: ${check.reason}`)
    this.h.assertMoneyIn()
    const sub = await this.book.wallet.createSubaddress(`char-${kind}-${collectionId.slice(0, 8)}`)
    const orderId = newId()
    try {
      this.db
        .prepare(
          `INSERT INTO char_orders (id, kind, collection_id, listing_id, buyer_pk, nonce, max_price, refund_to, account_index, address_index,
             subaddress, created_height, expires_height, op_hex, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(orderId, kind, collectionId, listingId, buyerPk, hex(f.nonce), String(f.maxPrice), f.refundTo, sub.accountIndex ?? 0, sub.addressIndex, sub.address, height, height + ORDER_TTL_BLOCKS, hex(parsed.raw), now())
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err.message ?? err))) throw new this.E(409, 'an order already exists for that nonce; sign a fresh one')
      throw err
    }
    const price = kind === 'mint' ? this.collection(collectionId).mintPrice : this.listing(listingId).priceAtomic
    return {
      orderId,
      kind,
      collectionId,
      ...(listingId ? { listingId } : {}),
      priceAtomic: price,
      payTo: sub.address,
      uri: this.h.moneroUri(sub.address, price),
      confirmationsRequired: this.book.depositConfirmations,
      expiresHeight: height + ORDER_TTL_BLOCKS,
      currentHeight: height,
      note:
        kind === 'mint'
          ? 'Send exactly the mint price to this address. Anything above it comes back as change. If the collection sells out, is frozen or stops minting before your payment confirms, the whole payment comes back to your refund address, less only the network fee.'
          : 'Send exactly the listing price to this address. Anything above it comes back as change. If the listing is delisted, sold or lapses before your payment confirms, the whole payment comes back to your refund address, less only the network fee.',
    }
  }

  async submitMint(opBytes) {
    const parsed = this.#verify(opBytes, OPCODE.CHAR_MINT, 'mint')
    this.#assertEnabled()
    return this.#placeOrder(parsed, 'mint')
  }

  async submitBuy(opBytes) {
    const parsed = this.#verify(opBytes, OPCODE.CHAR_BUY, 'character buy')
    this.#assertEnabled()
    return this.#placeOrder(parsed, 'buy')
  }

  orderStatus(orderId) {
    this.assertReadable()
    const r = this.schema ? this.db.prepare('SELECT * FROM char_orders WHERE id = ?').get(String(orderId)) : null
    if (!r) throw new this.E(404, 'no such character order')
    const o = toOrder(r)
    return { ...o, confirmationsRequired: this.book.depositConfirmations }
  }

  /** Settle every open and recently closed character order. Runs on the tick. */
  async settleOrders() {
    if (!this.schema) return []
    const height = await this.#height()
    const rows = this.db
      .prepare(
        `SELECT * FROM char_orders WHERE status = 'awaiting_payment'
           OR (status IN ('filled', 'refunding', 'refunded', 'refund_blocked') AND created_height > ?)
           OR (status = 'expired' AND expires_height > ?)`,
      )
      .all(height - 20_000, height - 10_000)
    const out = []
    for (const r of rows) {
      try {
        const res = await this.#settleOne(toOrder(r), height)
        if (res) out.push(res)
      } catch (err) {
        this.db.prepare('UPDATE char_orders SET reason = ? WHERE id = ?').run(String(err.message ?? err), r.id)
        out.push({ orderId: r.id, status: 'error', reason: String(err.message ?? err) })
      }
    }
    return out
  }

  async #settleOne(order, height) {
    const transfers = await this.book.wallet.incomingFor(order.addressIndex)
    const confirmed = transfers.filter((t) => t.confirmations >= this.book.depositConfirmations)
    const received = confirmed.reduce((t, x) => t + BigInt(x.amount), 0n)
    const pending = transfers.reduce((t, x) => t + BigInt(x.amount), 0n)
    const txid = confirmed.map((t) => t.txid).join(',')

    if (order.status !== 'awaiting_payment') {
      // Money that arrived after the order closed (or at an expired order's
      // subaddress) is never kept quietly and never fills anything: it goes
      // back, less the network fee, or is listed as owed when too small.
      const late = received - order.receivedAtomic
      if (late <= 0n) return null
      return this.#refundLate(order, received, late, txid)
    }

    if (received === 0n) {
      if (pending === 0n && height > order.expiresHeight) {
        this.db.prepare("UPDATE char_orders SET status = 'expired', reason = ? WHERE id = ? AND status = 'awaiting_payment'").run('no payment arrived before the order expired', order.id)
        return { orderId: order.id, status: 'expired' }
      }
      return pending > 0n ? { orderId: order.id, status: 'confirming' } : null
    }
    const held = this.book.safety.holdFills()
    if (held) return { orderId: order.id, status: 'confirming', halted: true, reason: held }

    const decided = await withLock(`char:${order.collectionId}`, async () => {
      const cur = this.db.prepare('SELECT status FROM char_orders WHERE id = ?').get(order.id)
      if (cur?.status !== 'awaiting_payment') return { skip: true }
      const d = this.#decide(order, received, txid, height)
      // A refund is marked here, under the same lock, so two settle passes
      // can never both decide to refund one deposit.
      if (d.refund) return { ...d, marked: this.#markRefund(order, received, txid, d.refund) }
      return d
    })
    if (decided.skip) return null
    if (decided.wait) return { orderId: order.id, status: 'confirming', frozen: true }
    if (decided.refund) {
      if (decided.marked) await this.h.payIntent(decided.marked)
      return { orderId: order.id, status: decided.marked ? 'refunding' : 'refund_blocked', reason: decided.refund, refundAtomic: decided.marked?.amountAtomic ?? 0n }
    }
    if (decided.intent) await this.h.payIntent(decided.intent)
    return decided.result
  }

  /** Synchronous: decide one settled order, and apply a fill. Inside the collection lock. */
  #decide(order, received, txid, height) {
    {
      const c = this.collection(order.collectionId)
      if (!this.enabled) return { refund: 'backed characters are switched off on this book' }
      if (!c || c.status !== 'active') return { refund: 'the collection is not open' }
      if (c.frozen) {
        // A reorg freeze means the wallet's own view is in doubt: refunding
        // against it could move money twice, so the deposit waits.
        if (String(c.frozenReason).startsWith(CHAR_REORG_PREFIX)) return { wait: true }
        return { refund: `the collection is frozen: ${c.frozenReason}` }
      }
      if (this.book.safety.overCap(received)) return { refund: `payment is above the per-order cap of ${this.book.safety.maxOrderAtomic} atomic` }
      if (order.kind === 'mint') {
        if (c.artStatus !== 'approved') return { refund: "the collection's art is not approved" }
        if (c.minted >= c.supply) return { refund: 'the collection sold out before this payment confirmed' }
        if (c.mintPrice > order.maxPrice) return { refund: `the mint price ${c.mintPrice} is above the order's limit ${order.maxPrice}` }
        if (received < c.mintPrice) return { refund: `the payment of ${received} is below the mint price of ${c.mintPrice}` }
        return transaction(this.db, () => this.#applyMint(c, order, received, txid, height))
      }
      const l = this.listing(order.listingId)
      if (!l || l.status !== 'active') return { refund: 'the listing was delisted, sold or lapsed before this payment confirmed' }
      if (l.expiresHeight > 0 && height > l.expiresHeight) {
        this.#closeListing(l.listingId, 'expired', 'the listing lapsed')
        return { refund: 'the listing lapsed before this payment confirmed' }
      }
      const ch = this.character(l.characterId)
      if (!ch || ch.ownerPk !== l.sellerPk) {
        this.#closeListing(l.listingId, 'closed', 'the seller no longer holds this character')
        return { refund: 'the seller no longer holds this character' }
      }
      if (ch.ownerPk === order.buyerPk) return { refund: 'a key cannot buy its own character' }
      if (l.priceAtomic > order.maxPrice) return { refund: `the listing price ${l.priceAtomic} is above the order's limit ${order.maxPrice}` }
      if (received < l.priceAtomic) return { refund: `the payment of ${received} is below the listing price of ${l.priceAtomic}` }
      const signed = this.h.verifyOp(Buffer.from(this.db.prepare('SELECT op_hex FROM char_listings WHERE listing_id = ?').get(l.listingId).op_hex,'hex')).fields
      if (this.book.withdrawals.bps > 0n || signed.minPayout > 0n) {
        const split = saleSplit(l.priceAtomic, { platformBps: c.platformBps, royaltyBps: c.royaltyBps, collectorBps: c.collectorBps, capBps: BigInt(c.terms.capBps) })
        if (!(signed.minPayout > 0n)) {
          this.#closeListing(l.listingId,'closed','the seller must relist with a signed minimum net payout')
          return { refund: 'this listing predates the required signed net payout floor; the seller must relist' }
        }
        const q = this.book.withdrawals.quote(split.sellerAtomic)
        if (!q.payable || q.payoutAtomic < signed.minPayout) return { refund: 'the seller proceeds after withdrawal and network fees are below the signed net payout floor' }
      }
      return transaction(this.db, () => this.#applySale(c, l, ch, order, received, txid, height))
    }
  }

  /** Full refund of a settled deposit, less only the network fee. Synchronous; gives the intent, or null. */
  #markRefund(order, received, txid, reason) {
    const exitFee = this.book.exitFeeQuote().atomic
    return transaction(this.db, () => {
      const payable = received - exitFee
      if (payable <= 0n) {
        this.db
          .prepare("UPDATE char_orders SET status = 'refund_blocked', received_atomic = ?, txid = ?, residue_atomic = ?, reason = ? WHERE id = ? AND status = 'awaiting_payment'")
          .run(String(received), txid, String(received), `${reason}; the amount is too small to return on chain and is listed as owed`, order.id)
        return null
      }
      const moved = this.db
        .prepare("UPDATE char_orders SET status = 'refunding', received_atomic = ?, txid = ?, refund_atomic = ?, reason = ? WHERE id = ? AND status = 'awaiting_payment'")
        .run(String(received), txid, String(received), reason, order.id)
      if (moved.changes !== 1) return null
      return this.book.outbox.enqueue({ kind: CHAR_PAYOUT_KIND, ref: `refund:${order.id}`, address: order.refundTo, amountAtomic: payable })
    })
  }

  async #refundLate(order, received, late, txid) {
    const exitFee = this.book.exitFeeQuote().atomic
    const intent = transaction(this.db, () => {
      const fresh = this.db.prepare('SELECT received_atomic, refund_atomic, residue_atomic FROM char_orders WHERE id = ?').get(order.id)
      if (BigInt(fresh.received_atomic) !== order.receivedAtomic) return null
      const payable = late - exitFee
      if (payable > 0n) {
        this.db
          .prepare('UPDATE char_orders SET received_atomic = ?, refund_atomic = ?, txid = ?, reason = ? WHERE id = ?')
          .run(String(received), String(BigInt(fresh.refund_atomic) + late), txid, `${late} atomic arrived after the order closed; returned less the network fee`, order.id)
        return this.book.outbox.enqueue({ kind: CHAR_PAYOUT_KIND, ref: `late:${order.id}:${received}`, address: order.refundTo, amountAtomic: payable })
      }
      this.db
        .prepare('UPDATE char_orders SET received_atomic = ?, residue_atomic = ?, txid = ?, reason = ? WHERE id = ?')
        .run(String(received), String(BigInt(fresh.residue_atomic) + late), txid, `${late} atomic arrived after the order closed and is listed as owed`, order.id)
      return null
    })
    if (intent) await this.h.payIntent(intent)
    return { orderId: order.id, status: 'late_money', lateAtomic: late }
  }

  /** Buyer change: paid in full when worth sending, else listed as owed. */
  #change(order, change) {
    if (change <= 0n) return { intent: null, changePaid: 0n, residue: 0n }
    if (change > this.book.exitFeeQuote().atomic) {
      return { intent: this.book.outbox.enqueue({ kind: CHAR_PAYOUT_KIND, ref: `change:${order.id}`, address: order.refundTo, amountAtomic: change }), changePaid: change, residue: 0n }
    }
    return { intent: null, changePaid: 0n, residue: change }
  }

  /** Synchronous, inside the caller's transaction and lock. */
  #applyMint(c, order, received, txid, height) {
    const split = mintSplit(c.mintPrice, { platformBps: c.platformBps, backingBps: c.backingBps })
    const serial = c.minted + 1
    const characterId = characterIdFor(c.collectionId, serial)
    const moved = this.db
      .prepare('UPDATE char_collections SET minted = ?, platform_atomic = ?, creator_earned = ?, volume_atomic = ? WHERE collection_id = ? AND minted = ?')
      .run(
        serial,
        String(c.platformAtomic + split.platformAtomic),
        String(c.creatorEarned + split.creatorAtomic),
        String(c.volumeAtomic + c.mintPrice),
        c.collectionId,
        c.minted,
      )
    if (moved.changes !== 1) throw new Error('the collection changed while this mint settled')
    // A new character earns nothing from sales before it existed.
    this.db
      .prepare(
        `INSERT INTO char_characters (character_id, collection_id, serial, owner_pk, backing_atomic, reward_debt, order_id, created_height, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(characterId, c.collectionId, serial, order.buyerPk, String(split.backingAtomic), String(c.accAtomic), order.id, height, now(), now())
    const ch = this.#change(order, received - c.mintPrice)
    this.db
      .prepare(
        `UPDATE char_orders SET status = 'filled', character_id = ?, received_atomic = ?, txid = ?, spent_atomic = ?, change_atomic = ?,
           residue_atomic = ?, fill_height = ?, filled_at = ?, reason = '' WHERE id = ?`,
      )
      .run(characterId, String(received), txid, String(c.mintPrice), String(ch.changePaid), String(ch.residue), height, now(), order.id)
    this.#event(c.collectionId, 'mint', order.id, height)
    const receipt = this.#receipt('character-mint', order.buyerPk, c.collectionId, order.id, {
      collectionId: c.collectionId,
      characterId,
      serial: String(serial),
      ownerPk: order.buyerPk,
      orderId: order.id,
      paidTxid: txid,
      height: String(height),
      priceAtomic: String(c.mintPrice),
      receivedAtomic: String(received),
      changeAtomic: String(ch.changePaid),
      platformBps: String(c.platformBps),
      backingBps: String(c.backingBps),
      platformAtomic: String(split.platformAtomic),
      backingAtomic: String(split.backingAtomic),
      creatorAtomic: String(split.creatorAtomic),
      backingKind: c.backingKind,
      backingLocked: 'forever',
      termsHash: c.termsHash,
      artHash: c.artHash,
    })
    return {
      intent: ch.intent,
      result: { orderId: order.id, status: 'filled', kind: 'mint', characterId, serial, backingAtomic: split.backingAtomic, receipt },
    }
  }

  #closeListing(listingId, status, reason) {
    this.db.prepare("UPDATE char_listings SET status = ?, closed_reason = ?, closed_at = ? WHERE listing_id = ? AND status = 'active'").run(status, reason, now(), listingId)
  }

  /** Move a character's live accrual into its holder's balance. */
  #settleAccrual(c, ch) {
    const delta = c.accAtomic - ch.rewardDebt
    if (delta > 0n) {
      this.db
        .prepare("INSERT OR IGNORE INTO char_reward_balances (owner_pk, collection_id, earned_atomic) VALUES (?, ?, '0')")
        .run(ch.ownerPk, c.collectionId)
      const bal = this.db.prepare('SELECT earned_atomic FROM char_reward_balances WHERE owner_pk = ? AND collection_id = ?').get(ch.ownerPk, c.collectionId)
      this.db
        .prepare('UPDATE char_reward_balances SET earned_atomic = ? WHERE owner_pk = ? AND collection_id = ?')
        .run(String(BigInt(bal.earned_atomic) + delta), ch.ownerPk, c.collectionId)
    }
    this.db.prepare('UPDATE char_characters SET reward_debt = ?, updated_at = ? WHERE character_id = ?').run(String(c.accAtomic), now(), ch.characterId)
    return delta
  }

  #applySale(c, l, ch, order, received, txid, height) {
    const split = saleSplit(l.priceAtomic, { platformBps: c.platformBps, royaltyBps: c.royaltyBps, collectorBps: c.collectorBps, capBps: BigInt(c.terms.capBps) })
    // 1. The seller keeps what their character accrued while they held it.
    this.#settleAccrual(c, ch)
    // 2. The collector share goes to every OTHER character in the collection.
    const dist = distributeCollector(split.collectorAtomic, BigInt(c.minted - 1))
    const acc = c.accAtomic + dist.perCharacter
    const moved = this.db
      .prepare(
        `UPDATE char_collections SET acc_atomic = ?, platform_atomic = ?, dust_atomic = ?, collector_atomic = ?, creator_earned = ?, volume_atomic = ?
         WHERE collection_id = ? AND acc_atomic = ?`,
      )
      .run(
        String(acc),
        String(c.platformAtomic + split.platformAtomic + dist.dust),
        String(c.dustAtomic + dist.dust),
        String(c.collectorAtomic + dist.distributed),
        String(c.creatorEarned + split.royaltyAtomic),
        String(c.volumeAtomic + l.priceAtomic),
        c.collectionId,
        String(c.accAtomic),
      )
    if (moved.changes !== 1) throw new Error('the collection changed while this sale settled')
    // 3. The character, with its backing, moves to the buyer, who earns
    //    nothing from this sale: its debt is the accumulator after it.
    const handed = this.db
      .prepare('UPDATE char_characters SET owner_pk = ?, reward_debt = ?, order_id = ?, updated_at = ? WHERE character_id = ? AND owner_pk = ?')
      .run(order.buyerPk, String(acc), order.id, now(), ch.characterId, l.sellerPk)
    if (handed.changes !== 1) throw new Error('the character changed hands while this sale settled')
    // The seller's auto-compound slider never binds the buyer (server/autocompound.js).
    this.book.autocompound?.onCharacterMoved(ch.characterId, order.buyerPk, `sale:${order.id}`)
    this.#closeListing(l.listingId, 'sold', '')
    // 4. The seller's part, less the network fee, is paid once the buyer's
    //    deposit is past reorg finality (releaseSales), never before.
    const exitFee = (() => {
      const q = this.book.exitFeeQuote().atomic
      return q < split.sellerAtomic ? q : split.sellerAtomic
    })()
    const withdrawal = this.book.withdrawals.quote(split.sellerAtomic, { networkFeeAtomic: exitFee })
    const payout = withdrawal.payoutAtomic
    const saleId = newId()
    const payoutTo = this.db.prepare('SELECT payout_to FROM char_listings WHERE listing_id = ?').get(l.listingId).payout_to
    this.book.withdrawals.record({ kind: CHAR_PAYOUT_KIND, ref: `sale:${saleId}`, ownerPk: l.sellerPk,
      quote: withdrawal, height, opHex: this.db.prepare('SELECT op_hex FROM char_listings WHERE listing_id = ?').get(l.listingId).op_hex, address: payoutTo })
    this.db
      .prepare(
        `INSERT INTO char_sales (id, listing_id, order_id, character_id, collection_id, seller_pk, buyer_pk, price, platform_atomic, royalty_atomic,
           collector_atomic, collector_distributed, collector_dust, seller_atomic, exit_fee_atomic, payout_atomic, payout_to, payout_status, height, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        saleId,
        l.listingId,
        order.id,
        ch.characterId,
        c.collectionId,
        l.sellerPk,
        order.buyerPk,
        String(l.priceAtomic),
        String(split.platformAtomic),
        String(split.royaltyAtomic),
        String(split.collectorAtomic),
        String(dist.distributed),
        String(dist.dust),
        String(split.sellerAtomic),
        String(exitFee),
        String(payout),
        payoutTo,
        payout > 0n ? 'held' : 'none',
        height,
        now(),
      )
    const chg = this.#change(order, received - l.priceAtomic)
    this.db
      .prepare(
        `UPDATE char_orders SET status = 'filled', character_id = ?, received_atomic = ?, txid = ?, spent_atomic = ?, change_atomic = ?,
           residue_atomic = ?, fill_height = ?, filled_at = ?, reason = '' WHERE id = ?`,
      )
      .run(ch.characterId, String(received), txid, String(l.priceAtomic), String(chg.changePaid), String(chg.residue), height, now(), order.id)
    this.#event(c.collectionId, 'sale', saleId, height)
    const fields = {
      collectionId: c.collectionId,
      characterId: ch.characterId,
      listingId: l.listingId,
      saleId,
      sellerPk: l.sellerPk,
      buyerPk: order.buyerPk,
      orderId: order.id,
      paidTxid: txid,
      height: String(height),
      priceAtomic: String(l.priceAtomic),
      receivedAtomic: String(received),
      changeAtomic: String(chg.changePaid),
      platformBps: String(c.platformBps),
      royaltyBps: String(c.royaltyBps),
      collectorBps: String(c.collectorBps),
      platformAtomic: String(split.platformAtomic + dist.dust),
      royaltyAtomic: String(split.royaltyAtomic),
      collectorAtomic: String(split.collectorAtomic),
      collectorDistributedAtomic: String(dist.distributed),
      collectorDustAtomic: String(dist.dust),
      collectorEligibleCharacters: String(c.minted - 1),
      sellerAtomic: String(split.sellerAtomic),
      networkFeeAtomic: String(exitFee),
      sellerPayoutAtomic: String(payout),
      withdrawalFeeAtomic: String(withdrawal.withdrawalFeeAtomic),
      withdrawalBps: String(withdrawal.withdrawalBps),
      backingAtomic: String(ch.backingAtomic),
      backingMoves: 'with the character, to the buyer',
      termsHash: c.termsHash,
    }
    const receipt = this.#receipt('character-sale', order.buyerPk, c.collectionId, saleId, { ...fields, ownerPk: order.buyerPk, role: 'buyer' })
    this.#receipt('character-sale', l.sellerPk, c.collectionId, saleId, { ...fields, ownerPk: l.sellerPk, role: 'seller' })
    return {
      intent: chg.intent,
      result: { orderId: order.id, status: 'filled', kind: 'buy', characterId: ch.characterId, saleId, split: { ...split, collectorDistributedAtomic: dist.distributed, collectorDustAtomic: dist.dust }, receipt },
    }
  }

  /** True once every transfer behind an order is past reorg finality. */
  async #depositFinal(orderId) {
    const r = this.db.prepare('SELECT address_index, txid FROM char_orders WHERE id = ?').get(orderId)
    if (!r) return false
    const recorded = new Set(String(r.txid ?? '').split(',').filter(Boolean))
    const transfers = (await this.book.wallet.incomingFor(r.address_index)).filter((t) => recorded.has(t.txid))
    if (transfers.length === 0) return false
    return transfers.every((t) => Number(t.confirmations) >= this.book.exitFinality)
  }

  /** Pay held sale proceeds whose buyer deposit is now final. Runs on the tick. */
  async releaseSales() {
    if (!this.schema) return []
    const out = []
    for (const s of this.db.prepare("SELECT * FROM char_sales WHERE payout_status = 'held'").all()) {
      const c = this.collection(s.collection_id)
      if (c.frozen && String(c.frozenReason).startsWith(CHAR_REORG_PREFIX)) continue
      if (!(await this.#depositFinal(s.order_id))) continue
      const intent = transaction(this.db, () => {
        const moved = this.db.prepare("UPDATE char_sales SET payout_status = 'queued' WHERE id = ? AND payout_status = 'held'").run(s.id)
        if (moved.changes !== 1) return null
        // Owed to the seller whatever its settings (the buyer has paid), but
        // recorded so a frozen seller's proceeds wait (server/protections.js).
        this.book.protections?.registerIncidental({ kind: CHAR_PAYOUT_KIND, ref: `sale:${s.id}`, accountPk: s.seller_pk, address: s.payout_to, amountAtomic: BigInt(s.payout_atomic) })
        return this.book.outbox.enqueue({ kind: CHAR_PAYOUT_KIND, ref: `sale:${s.id}`, address: s.payout_to, amountAtomic: BigInt(s.payout_atomic) })
      })
      if (intent) {
        await this.h.payIntent(intent)
        out.push({ saleId: s.id, status: 'queued', payoutAtomic: BigInt(s.payout_atomic) })
      }
    }
    return out
  }

  // ---------------------------------------------------------------- list / delist

  async submitList(opBytes, auth = {}) {
    const parsed = this.#verify(opBytes, OPCODE.CHAR_LIST, 'listing')
    this.book.withdrawals.assertMinimum(parsed.fields.minPayout ?? 0n)
    // A listing names where its sale pays: protected like a payout.
    const guard = (await this.book.protections?.guardOp(parsed, auth?.secondFactor ?? null)) ?? null
    this.#assertEnabled()
    const f = parsed.fields
    const ownerPk = hex(f.ownerPk)
    const characterId = hex(f.characterId)
    const listingId = hex(opDigest(parsed.raw, parsed.bodyLen))
    const height = await this.#height()
    this.#checkExpiry(f.notAfterHeight, height, 'listing op')
    const ch = this.character(characterId)
    if (!ch) throw new this.E(404, 'no such character')
    if (ch.ownerPk !== ownerPk) throw new this.E(403, 'only the key that holds a character can list it')
    const c = this.collection(ch.collectionId)
    this.#assertTradeable(c, 'trade')
    const floor = this.limits().minPriceAtomic
    if (f.price < floor) throw new this.E(400, `a listing price must be at least ${floor} atomic, so every sale pays its royalty and collector rewards`)
    if (this.book.withdrawals.bps > 0n || f.minPayout > 0n) {
      const split = saleSplit(f.price, { platformBps: c.platformBps, royaltyBps: c.royaltyBps, collectorBps: c.collectorBps, capBps: BigInt(c.terms.capBps) })
      this.book.withdrawals.assertPayable(this.book.withdrawals.quote(split.sellerAtomic), f.minPayout)
    }
    if (f.expiresHeight > 0n) {
      if (f.expiresHeight <= BigInt(height)) throw new this.E(400, 'a listing must expire after the current height, or be 0 for no expiry')
      if (f.expiresHeight > BigInt(height + CHAR_LISTING_MAX_BLOCKS)) throw new this.E(400, `a listing may run at most ${CHAR_LISTING_MAX_BLOCKS} blocks`)
    }
    const check = await this.h.vetAddress(f.payoutTo)
    if (!check.ok) throw new this.E(400, `payout address rejected: ${check.reason}`)
    // A character bought with a deposit that could still be reorganised away
    // must not be sold on: that is how a voided deposit becomes real money.
    if (!(await this.#depositFinal(ch.orderId))) {
      throw new this.E(409, `this character was paid for with a deposit that is not yet final (${this.book.exitFinality} confirmations); list it once it is`)
    }
    return withLock(`char:${c.collectionId}`, async () => {
      const fresh = this.character(characterId)
      if (fresh.ownerPk !== ownerPk) throw new this.E(403, 'only the key that holds a character can list it')
      if (this.collection(c.collectionId).frozen) throw new this.E(409, 'this collection is frozen')
      try {
        transaction(this.db, () => {
          this.#useNonce(ownerPk, OPCODE.CHAR_LIST, hex(f.nonce))
          this.book.protections?.commitListing(guard, f.payoutTo)
          this.db
            .prepare(
              `INSERT INTO char_listings (listing_id, character_id, collection_id, seller_pk, price, payout_to, expires_height, op_hex, created_height, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(listingId, characterId, c.collectionId, ownerPk, String(f.price), f.payoutTo, Number(f.expiresHeight), hex(parsed.raw), height, now())
        })
      } catch (err) {
        if (err instanceof this.E) throw err
        if (/UNIQUE|constraint/i.test(String(err.message ?? err))) {
          throw new this.E(409, 'this character is already listed (delist it first to change the price), or this listing op was already used')
        }
        throw err
      }
      const split = saleSplit(f.price, { platformBps: c.platformBps, royaltyBps: c.royaltyBps, collectorBps: c.collectorBps, capBps: BigInt(c.terms.capBps) })
      const withdrawal = this.book.withdrawals.quote(split.sellerAtomic)
      const receipt = this.#receipt('character-list', ownerPk, c.collectionId, listingId, {
        collectionId: c.collectionId,
        characterId,
        listingId,
        sellerPk: ownerPk,
        ownerPk,
        priceAtomic: String(f.price),
        expiresHeight: String(f.expiresHeight),
        height: String(height),
        sellerAtomicIfSold: String(split.sellerAtomic),
        minPayoutAtomic: String(f.minPayout ?? 0n),
        termsHash: c.termsHash,
      })
      return { listingId, characterId, priceAtomic: f.price, expiresHeight: f.expiresHeight, ifSold: { ...split, withdrawal }, receipt }
    })
  }

  async submitDelist(opBytes) {
    const parsed = this.#verify(opBytes, OPCODE.CHAR_DELIST, 'delisting')
    // Delisting is always allowed (even frozen, even with the flag now off):
    // taking an offer down never moves money.
    this.assertReadable()
    const f = parsed.fields
    const ownerPk = hex(f.ownerPk)
    const listingId = hex(f.listingId)
    const height = await this.#height()
    this.#checkExpiry(f.notAfterHeight, height, 'delisting op')
    const l = this.listing(listingId)
    if (!l) throw new this.E(404, 'no such listing')
    if (l.sellerPk !== ownerPk) throw new this.E(403, 'only the seller can delist')
    return withLock(`char:${l.collectionId}`, async () => {
      const fresh = this.listing(listingId)
      if (fresh.status !== 'active') throw new this.E(409, `this listing is already ${fresh.status}`)
      transaction(this.db, () => {
        this.#useNonce(ownerPk, OPCODE.CHAR_DELIST, hex(f.nonce))
        this.#closeListing(listingId, 'delisted', 'delisted by the seller')
      })
      const receipt = this.#receipt('character-delist', ownerPk, l.collectionId, listingId, {
        collectionId: l.collectionId,
        characterId: l.characterId,
        listingId,
        ownerPk,
        height: String(height),
      })
      return { listingId, status: 'delisted', receipt, note: 'Any payment that arrives for this listing now comes back to its refund address, less only the network fee.' }
    })
  }

  // ---------------------------------------------------------------- claims

  /** Refuse while money behind this collection's recent fills could still be reorganised away. */
  async #assertClaimable(c, height) {
    if (c.frozen && String(c.frozenReason).startsWith(CHAR_REORG_PREFIX)) {
      throw new this.E(409, `claims in this collection wait while a chain reorganisation is reviewed: ${c.frozenReason}`)
    }
    const gap = this.book.exitFinality - this.book.depositConfirmations
    const recent = this.db.prepare("SELECT MAX(height) AS h FROM char_events WHERE collection_id = ? AND kind IN ('mint', 'sale')").get(c.collectionId)?.h
    if (recent !== null && recent !== undefined && Number(recent) > height - gap) {
      throw new this.E(
        409,
        `this collection's latest mint or sale (height ${recent}) is not yet final (${this.book.exitFinality} confirmations); claims open again in up to ${Number(recent) + gap - height} blocks`,
      )
    }
  }

  async #claim(opBytes, opcode, kind, auth = {}) {
    const parsed = this.#verify(opBytes, opcode, kind === 'collector' ? 'collector rewards claim' : 'creator claim')
    this.book.withdrawals.assertMinimum(parsed.fields.minProceeds)
    // Account protections (server/protections.js); null with the flag off.
    const guard = (await this.book.protections?.guardOp(parsed, auth?.secondFactor ?? null)) ?? null
    // Claims keep working on a frozen collection and with the flag off:
    // money owed is never trapped.
    this.assertReadable()
    this.book.safety.assertMoneyOut()
    const f = parsed.fields
    const ownerPk = hex(f.ownerPk)
    const c = this.collection(hex(f.collectionId))
    if (!c) throw new this.E(404, 'no such collection')
    if (kind === 'creator' && c.creatorPk !== ownerPk) throw new this.E(403, "only the collection's creator key can claim its creator balance")
    const height = await this.#height()
    this.#checkExpiry(f.notAfterHeight, height, 'claim')
    const payout = await this.h.vetAddress(f.payoutTo)
    if (!payout.ok) throw new this.E(400, `payout address rejected: ${payout.reason}`)
    await this.#assertClaimable(c, height)
    // The live exit fee is a hard floor (a claim worth less than the network
    // fee to send it is a loss dressed as a payment); minProceeds can only
    // lift it higher.
    const exitFee = this.book.exitFeeQuote().atomic
    const floor = f.minProceeds > exitFee ? f.minProceeds : exitFee
    const claimId = newId()
    const intent = await withLock(`char:${c.collectionId}`, async () => {
      const cur = this.collection(c.collectionId)
      return transaction(this.db, () => {
        this.#useNonce(ownerPk, opcode, hex(f.nonce))
        let amount
        if (kind === 'collector') {
          for (const r of this.db.prepare('SELECT * FROM char_characters WHERE owner_pk = ? AND collection_id = ?').all(ownerPk, cur.collectionId)) {
            this.#settleAccrual(cur, toCharacter(r))
          }
          const bal = this.db.prepare('SELECT earned_atomic, claimed_atomic FROM char_reward_balances WHERE owner_pk = ? AND collection_id = ?').get(ownerPk, cur.collectionId)
          amount = bal ? BigInt(bal.earned_atomic) - BigInt(bal.claimed_atomic) : 0n
          if (amount <= 0n) throw new this.E(409, 'there are no collector rewards to claim in this collection')
          if (amount < floor) throw new this.E(409, `claimable ${amount} is below the ${floor} floor, which exists so a claim is never worth less than the network fee to send it`)
          this.db
            .prepare('UPDATE char_reward_balances SET claimed_atomic = ?, address = ? WHERE owner_pk = ? AND collection_id = ?')
            .run(String(BigInt(bal.claimed_atomic) + amount), f.payoutTo, ownerPk, cur.collectionId)
        } else {
          amount = cur.creatorEarned - cur.creatorClaimed
          if (amount <= 0n) throw new this.E(409, 'there is no creator balance to claim in this collection')
          if (amount < floor) throw new this.E(409, `the creator balance ${amount} is below the ${floor} floor, which exists so a claim is never worth less than the network fee to send it`)
          const moved = this.db
            .prepare('UPDATE char_collections SET creator_claimed = ?, creator_address = ? WHERE collection_id = ? AND creator_claimed = ?')
            .run(String(cur.creatorClaimed + amount), f.payoutTo, cur.collectionId, String(cur.creatorClaimed))
          if (moved.changes !== 1) throw new this.E(409, 'the balance changed; try again')
        }
        const withdrawal = this.book.withdrawals.assertPayable(this.book.withdrawals.quote(amount, { legacyNetworkCharged: false }), f.minProceeds)
        this.book.withdrawals.record({ kind: CHAR_PAYOUT_KIND, ref: `claim:${claimId}`, ownerPk, quote: withdrawal, height, opHex: hex(parsed.raw), address: f.payoutTo })
        this.db
          .prepare('INSERT INTO char_claims (id, kind, collection_id, owner_pk, amount, address, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(claimId, kind, cur.collectionId, ownerPk, String(amount), f.payoutTo, height, now())
        this.#event(cur.collectionId, kind === 'collector' ? 'claim' : 'creator-claim', claimId, height)
        this.#receipt(kind === 'collector' ? 'character-collector-claim' : 'character-creator-claim', ownerPk, cur.collectionId, claimId, {
          collectionId: cur.collectionId,
          ownerPk,
          claimId,
          amountAtomic: String(amount),
          payoutAtomic: String(withdrawal.payoutAtomic),
          networkFeeAtomic: String(withdrawal.networkFeeAtomic),
          withdrawalFeeAtomic: String(withdrawal.withdrawalFeeAtomic),
          height: String(height),
        })
        this.book.protections?.commitPayout(guard, { kind: CHAR_PAYOUT_KIND, ref: `claim:${claimId}`, address: f.payoutTo, amountAtomic: withdrawal.payoutAtomic })
        return this.book.outbox.enqueue({ kind: CHAR_PAYOUT_KIND, ref: `claim:${claimId}`, address: f.payoutTo, amountAtomic: withdrawal.payoutAtomic })
      })
    })
    const result = await this.h.payIntent(intent)
    return {
      claimId,
      kind,
      amountAtomic: intent.amountAtomic,
      withdrawalReceipt: this.book.withdrawals.receipt(CHAR_PAYOUT_KIND, `claim:${claimId}`),
      status: result.status === 'sent' ? 'paid' : 'queued',
      ...(result.txid ? { txid: result.txid } : {}),
      receipt: this.receiptsOf(ownerPk).find((r) => r.claimId === claimId) ?? null,
      note: result.status === 'sent' ? '' : 'The payout is queued and retried automatically; your balance was already debited and the payout is owed until it is sent.',
    }
  }

  submitRewardClaim(opBytes, auth = {}) {
    return this.#claim(opBytes, OPCODE.CHAR_REWARD_CLAIM, 'collector', auth)
  }

  submitCreatorClaim(opBytes, auth = {}) {
    return this.#claim(opBytes, OPCODE.CHAR_CREATOR_CLAIM, 'creator', auth)
  }

  // ---------------------------------------------------------------- operator actions

  /** Freeze, unfreeze, approve or reject art. Signature already verified and spent. */
  applyOpsAction({ action, assetId, reason }) {
    const c = this.collection(assetId)
    if (!c) return null
    if (action === 'freeze') {
      this.db.prepare('UPDATE char_collections SET frozen = 1, frozen_reason = ? WHERE collection_id = ?').run(`by the operator: ${reason}`, c.collectionId)
      return { collectionId: c.collectionId, frozen: true, reason }
    }
    if (action === 'unfreeze') {
      if (!c.frozen) return { collectionId: c.collectionId, frozen: false, note: 'this collection was not frozen' }
      this.db.prepare("UPDATE char_collections SET frozen = 0, frozen_reason = '' WHERE collection_id = ?").run(c.collectionId)
      return { collectionId: c.collectionId, frozen: false, previousReason: c.frozenReason }
    }
    if (action === 'char-art-approve' || action === 'char-art-reject') {
      if (c.artKind !== 'upload') throw new this.E(409, 'only uploaded art is moderated; shared character art is curated')
      if (c.minted > 0) throw new this.E(409, 'art cannot be re-moderated once characters are minted')
      const status = action === 'char-art-approve' ? 'approved' : 'rejected'
      this.db.prepare('UPDATE char_collections SET art_status = ?, art_reason = ? WHERE collection_id = ?').run(status, status === 'rejected' ? reason : '', c.collectionId)
      return { collectionId: c.collectionId, artStatus: status, reason }
    }
    throw new this.E(400, `${action} does not apply to a collection`)
  }

  // ---------------------------------------------------------------- payouts

  /** Apply a payout outcome for kind 'character'. A refusal stays queued and is retried. */
  applyPayoutResult(ref, r) {
    const [what, id] = String(ref).split(':')
    if (r.status === 'sent') {
      if (what === 'refund') this.db.prepare("UPDATE char_orders SET status = 'refunded', txid = txid || '->' || ? WHERE id = ? AND status = 'refunding'").run(r.txid, id)
      else if (what === 'sale') this.db.prepare("UPDATE char_sales SET payout_status = 'paid', txid = ? WHERE id = ?").run(r.txid, id)
      else if (what === 'claim') this.db.prepare("UPDATE char_claims SET status = 'paid', txid = ? WHERE id = ?").run(r.txid, id)
    } else if (r.status === 'uncertain' && what === 'claim') {
      this.db.prepare("UPDATE char_claims SET status = 'uncertain' WHERE id = ? AND status = 'queued'").run(id)
    }
  }

  // ---------------------------------------------------------------- liabilities

  /**
   * Everything the character venue owes, apart from payouts already queued
   * in the outbox (the book counts those under kind 'character').
   */
  liabilityParts() {
    if (!this.schema) return { backingAtomic: 0n, creatorAtomic: 0n, collectorAtomic: 0n, sellerHeldAtomic: 0n, residueAtomic: 0n, totalAtomic: 0n }
    const backing = sumCol(this.db, 'SELECT backing_atomic FROM char_characters')
    let creator = 0n
    let accrued = 0n
    let residue = 0n
    for (const r of this.db.prepare('SELECT collection_id, creator_earned, creator_claimed, acc_atomic, residue_atomic FROM char_collections').all()) {
      creator += BigInt(r.creator_earned) - BigInt(r.creator_claimed)
      residue += BigInt(r.residue_atomic)
      for (const ch of this.db.prepare('SELECT reward_debt FROM char_characters WHERE collection_id = ?').all(r.collection_id)) {
        accrued += BigInt(r.acc_atomic) - BigInt(ch.reward_debt)
      }
    }
    let balances = 0n
    for (const b of this.db.prepare('SELECT earned_atomic, claimed_atomic FROM char_reward_balances').all()) balances += BigInt(b.earned_atomic) - BigInt(b.claimed_atomic)
    const sellerHeld = sumCol(this.db, "SELECT payout_atomic FROM char_sales WHERE payout_status = 'held'")
    residue += sumCol(this.db, 'SELECT residue_atomic FROM char_orders')
    const collector = balances + accrued
    return {
      backingAtomic: backing,
      creatorAtomic: creator,
      collectorAtomic: collector,
      sellerHeldAtomic: sellerHeld,
      residueAtomic: residue,
      totalAtomic: backing + creator + collector + sellerHeld + residue,
    }
  }

  liabilitiesAtomic() {
    return this.liabilityParts().totalAtomic
  }

  /**
   * The price a transfer's royalty is charged on: the character's last sale
   * price, or its mint price if it never sold (docs/balances.md section 5).
   */
  lastPriceFor(characterId) {
    const ch = this.character(characterId)
    if (!ch) return null
    const sale = this.db.prepare('SELECT price FROM char_sales WHERE character_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(ch.characterId)
    if (sale) return BigInt(sale.price)
    return this.collection(ch.collectionId)?.mintPrice ?? null
  }

  /**
   * A wallet-to-wallet character transfer (server/balances.js TRANSFER kind
   * NFT). Not a sale, so no platform or collector part: the royalty the
   * caller computed (royaltyBps of lastPriceFor, or 0 when both keys are
   * under the same protected account) goes to the creator, paid by the
   * caller from an in-app balance in the same transaction. The sender keeps
   * what its character accrued; the backing moves with the character, which
   * is the only way locked backing ever moves. Synchronous; the caller holds
   * the transaction.
   */
  transferBetweenKeys({ characterId, fromPk, toPk, royaltyAtomic }) {
    const ch = this.character(characterId)
    if (!ch) throw new this.E(404, 'no such character')
    if (ch.ownerPk !== fromPk) throw new this.E(403, 'that character is not held by the key that signed this transfer')
    const c = this.collection(ch.collectionId)
    if (c.frozen) throw new this.E(409, `this collection is frozen: ${c.frozenReason}`)
    if (this.activeListingFor(ch.characterId)) throw new this.E(409, 'this character is listed for sale; delist it before moving it')
    const royalty = BigInt(royaltyAtomic)
    this.#settleAccrual(c, ch)
    if (royalty > 0n) {
      const moved = this.db
        .prepare('UPDATE char_collections SET creator_earned = ? WHERE collection_id = ? AND creator_earned = ?')
        .run(String(c.creatorEarned + royalty), c.collectionId, String(c.creatorEarned))
      if (moved.changes !== 1) throw new Error('the collection changed while this transfer settled')
    }
    const handed = this.db
      .prepare('UPDATE char_characters SET owner_pk = ?, reward_debt = ?, updated_at = ? WHERE character_id = ? AND owner_pk = ?')
      .run(toPk, String(c.accAtomic), now(), ch.characterId, fromPk)
    if (handed.changes !== 1) throw new Error('the character changed hands while this transfer settled')
    this.book.autocompound?.onCharacterMoved(ch.characterId, toPk, `transfer:${newId()}`)
    return { collectionId: c.collectionId, characterId: ch.characterId, royaltyAtomic: royalty, backingAtomic: ch.backingAtomic }
  }

  /** Payout address of a character's holder: the refund address of the order that delivered it. */
  addressFor(characterId) {
    if (!this.schema) return ''
    const r = this.db.prepare('SELECT o.refund_to FROM char_characters c JOIN char_orders o ON o.id = c.order_id WHERE c.character_id = ?').get(characterId)
    return r?.refund_to ?? ''
  }

  /** Balance rows for the recovery manifest (guardians.js characterBalances). */
  manifestBalances() {
    if (!this.schema) return []
    const rows = []
    for (const r of this.db.prepare('SELECT * FROM char_collections').all()) {
      const owed = BigInt(r.creator_earned) - BigInt(r.creator_claimed)
      if (owed > 0n) rows.push({ kind: 'creator', collectionId: r.collection_id, ownerPk: r.creator_pk, owedAtomic: owed, payoutAddress: r.creator_address || r.refund_to })
      if (BigInt(r.residue_atomic) > 0n) rows.push({ kind: 'refund', collectionId: r.collection_id, ownerPk: r.creator_pk, owedAtomic: BigInt(r.residue_atomic), payoutAddress: r.refund_to })
    }
    const collector = new Map()
    const add = (pk, cid, v, address = '') => {
      const k = `${pk}|${cid}`
      const cur = collector.get(k) ?? { owed: 0n, address: '' }
      cur.owed += v
      if (address && !cur.address) cur.address = address
      collector.set(k, cur)
    }
    for (const b of this.db.prepare('SELECT * FROM char_reward_balances').all()) add(b.owner_pk, b.collection_id, BigInt(b.earned_atomic) - BigInt(b.claimed_atomic), b.address)
    for (const ch of this.db.prepare('SELECT c.owner_pk, c.collection_id, c.reward_debt, c.character_id, k.acc_atomic FROM char_characters c JOIN char_collections k ON k.collection_id = c.collection_id').all()) {
      add(ch.owner_pk, ch.collection_id, BigInt(ch.acc_atomic) - BigInt(ch.reward_debt), this.addressFor(ch.character_id))
    }
    for (const [k, v] of collector) {
      const [ownerPk, collectionId] = k.split('|')
      if (v.owed > 0n) rows.push({ kind: 'collector', collectionId, ownerPk, owedAtomic: v.owed, payoutAddress: v.address })
    }
    const seller = new Map()
    for (const s of this.db.prepare("SELECT * FROM char_sales WHERE payout_status = 'held'").all()) {
      const k = `${s.seller_pk}|${s.collection_id}`
      const cur = seller.get(k) ?? { owed: 0n, address: s.payout_to }
      cur.owed += BigInt(s.payout_atomic)
      seller.set(k, cur)
    }
    for (const [k, v] of seller) {
      const [ownerPk, collectionId] = k.split('|')
      rows.push({ kind: 'seller', collectionId, ownerPk, owedAtomic: v.owed, payoutAddress: v.address })
    }
    const refunds = new Map()
    for (const o of this.db.prepare("SELECT * FROM char_orders WHERE residue_atomic != '0'").all()) {
      const k = `${o.buyer_pk}|${o.collection_id}`
      const cur = refunds.get(k) ?? { owed: 0n, address: o.refund_to }
      cur.owed += BigInt(o.residue_atomic)
      refunds.set(k, cur)
    }
    for (const [k, v] of refunds) {
      const [ownerPk, collectionId] = k.split('|')
      rows.push({ kind: 'refund', collectionId, ownerPk, owedAtomic: v.owed, payoutAddress: v.address })
    }
    return rows
  }

  // ---------------------------------------------------------------- reorg, tick

  /**
   * A chain reorganisation: freeze every collection with a fill at or above
   * `since`, re-verify the deposits behind those fills, and thaw only those
   * whose deposits all held (and only when the wallet saw the new chain).
   */
  async onReorg({ since, depth, walletCurrent }) {
    if (!this.schema) return []
    const ids = this.db.prepare("SELECT DISTINCT collection_id FROM char_events WHERE height >= ? AND kind IN ('mint', 'sale')").all(since).map((r) => r.collection_id)
    const frozen = []
    for (const id of ids) {
      this.db.prepare('UPDATE char_collections SET frozen = 1, frozen_reason = ? WHERE collection_id = ?').run(`${CHAR_REORG_PREFIX} of depth ${depth} touched this collection's fills; deposits are being re-verified`, id)
      let voided = 0
      for (const o of this.db.prepare("SELECT * FROM char_orders WHERE collection_id = ? AND status = 'filled' AND fill_height >= ?").all(id, since)) {
        const confirmed = (await this.book.wallet.incomingFor(o.address_index))
          .filter((t) => t.confirmations >= this.book.depositConfirmations)
          .reduce((t, x) => t + BigInt(x.amount), 0n)
        if (confirmed < BigInt(o.received_atomic)) voided++
      }
      if (voided === 0 && walletCurrent) {
        this.db.prepare("UPDATE char_collections SET frozen = 0, frozen_reason = '' WHERE collection_id = ?").run(id)
      } else {
        this.db
          .prepare('UPDATE char_collections SET frozen_reason = ? WHERE collection_id = ?')
          .run(`${CHAR_REORG_PREFIX} of depth ${depth} ${walletCurrent ? `voided ${voided} deposit(s) behind this collection's fills` : 'touched this collection and the wallet could not be refreshed'}; frozen pending operator review`, id)
        frozen.push({ collectionId: id, voided: walletCurrent ? voided : 'unverified' })
      }
    }
    return frozen
  }

  /** Lapse expired listings. */
  expireListings(height) {
    if (!this.schema) return 0
    return this.db
      .prepare("UPDATE char_listings SET status = 'expired', closed_reason = 'the listing lapsed', closed_at = ? WHERE status = 'active' AND expires_height > 0 AND expires_height < ?")
      .run(now(), height).changes
  }

  async tick() {
    if (!this.schema) return null
    const fees = await this.settleFees()
    const orders = await this.settleOrders()
    const sales = await this.releaseSales()
    const expired = this.expireListings(await this.#height())
    return { fees, orders, sales, expiredListings: expired }
  }
}
