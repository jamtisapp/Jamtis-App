// Signed receipts and a published liability root.
//
// This is the part that answers "what if you disappear".
//
// Without it a buyer holds a Monero transaction proving they PAID us, and
// nothing at all proving what they GOT. The only record of the position is a
// row in a database they cannot see and we could delete. That asymmetry is the
// weakest point in a custodial ledger, and it is fixable in two moves:
//
//   1. RECEIPT        the operator signs a statement of what you own, tied to
//                     the real Monero transaction that paid for it. You keep
//                     it. It is portable, offline, and it outlives us.
//
//   2. LIABILITY ROOT every outstanding note is hashed into a Merkle tree and
//                     the root is published and signed. You get a proof your
//                     note is inside it. We cannot quietly inflate, shrink or
//                     rewrite the set of things we owe, because the root would
//                     change and the old one is already published.
//
// Neither makes this non-custodial. We still hold the Monero. What they remove
// is the ability to LIE about what is owed, which is the precondition for the
// multisig recovery layer to be worth anything: guardians paying people out
// need an authoritative, verifiable list of who is owed what.

import crypto from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { privateKeyFromSeed, publicKeyFromRaw, rawPublicKey } from './ops.js'
import { hex, unhex } from '../shared/ops-codec.js'
import { NETWORK } from './config.js'
import { referralReceiptFields } from './referral-v2.js'
import { assertNoRemovedFeatureState } from './removed-features.js'

export const RECEIPT_DOMAIN = 'XPAD-RECEIPT-V1'
export const ROOT_DOMAIN = 'XPAD-LIABILITY-ROOT-V1'
export const LEAF_DOMAIN = 'XPAD-LEAF-V1'
export const NODE_DOMAIN = 'XPAD-NODE-V1'
/** V2: length-prefixed leaves, and a root signed together with the root it
 *  follows, so history is a chain rather than a pile. */
export const LEAF_DOMAIN_V2 = 'XPAD-LEAF-V2'
export const ROOT_DOMAIN_V2 = 'XPAD-LIABILITY-ROOT-V2'
/** What every new root and proof is built with. */
export const LEAF_VERSION = 2
export const ROOT_VERSION = 2

const sha256 = (...parts) =>
  new Uint8Array(crypto.createHash('sha256').update(Buffer.concat(parts.map(Buffer.from))).digest())

const utf8 = (s) => Buffer.from(s, 'utf8')

/**
 * The operator's signing key. Generated once and kept out of git.
 *
 * This key signs statements of debt. It is NOT a spending key and must never
 * become one: if it is stolen, an attacker can forge receipts, but cannot move
 * a single piconero. Keeping those two powers in different keys is the whole
 * point of having a separate one.
 */
export function loadOperatorKey(path = process.env.XMRPAD_OPERATOR_KEY ?? 'data/operator.key') {
  if (!existsSync(path)) {
    // On mainnet a missing file is a mistake (a path typo, a lost mount), and
    // a fresh key would silently give the book a new identity that no
    // receipt, root or manifest already published can be checked against.
    if (NETWORK === 'mainnet') {
      throw new Error(`the operator key file ${path} does not exist; on mainnet the book never creates one (restore it from the offline copy, docs/deploy.md)`)
    }
    mkdirSync(dirname(path), { recursive: true })
    const seed = crypto.randomBytes(32)
    writeFileSync(path, hex(seed), { mode: 0o600 })
  }
  const seed = unhex(readFileSync(path, 'utf8').trim())
  const privateKey = privateKeyFromSeed(seed)
  return { privateKey, publicKey: rawPublicKey(crypto.createPublicKey(privateKey)) }
}

/** Splits as one canonical string: sorted `name=bps`, comma separated. */
export const canonicalSplits = (splits) =>
  Object.entries(splits ?? {})
    .map(([k, v]) => [String(k), String(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join(',')

/**
 * The fee fields a version-2 or version-3 receipt signs, in order. Version 3
 * (since the `pool` split was removed, 2026-10-14) has no poolShareAtomic: a
 * creator part goes only to the creator and holder rewards. Version 2
 * receipts already issued keep verifying over their own fields.
 */
export const receiptFeeFields = (r) => {
  const v3 = Number(r.receiptVersion) >= 3
  // Version 4 (2026-10-15, XMR referral payouts) also signs who was paid a
  // referral share of this trade's platform fee and how much: the share the
  // market locked at creation, the referrer key ('' for none) and the
  // amount. The platform kept platformFeeAtomic - referrerAtomic; the buyer
  // paid the same either way. Versions 2 and 3 keep verifying unchanged.
  const v4 = Number(r.receiptVersion) >= 4
  // Version 5 (2026-10-15, the 0.25% LP cut on pool trades) also signs the
  // market's locked LP rate and the LP cut this trade left in the pool (both
  // 0 on a curve trade and on every market created since the cut was
  // removed, 2026-10-16; the fields stay signed so a legacy market's 25 bps
  // stays provable and a receipt can never be stripped back to v4).
  const v5 = Number(r.receiptVersion) >= 5
  // Version 6 (2026-10-19, the terminal fee) also signs where the trade was
  // placed ('pad' or 'terminal', from the venue the buyer signed into the
  // op), the terminal fee rate and amount it paid on top of the pad fee, and
  // the referrer's share of that terminal fee. All '0' on a pad trade. A
  // terminal receipt relabelled as pad, or stripped back to v5, no longer
  // matches its signature.
  const v6 = Number(r.receiptVersion) >= 6
  // Version 7 (2026-10-20, the dynamic LP fee of launchpad pools) also signs
  // the two parts of the LP rate this pool trade paid: the base the market
  // locked and the variable part at that height (lpBps = base + variable,
  // lpFeeAtomic the XMR kept in the pool, both already signed since v5).
  // Issued only for a pool buy of a market with the dynamic fee; every other
  // receipt stays v6, and v1-v6 keep verifying over their own fields.
  const v7 = Number(r.receiptVersion) >= 7
  const v8 = Number(r.receiptVersion) >= 8
  return [
    v8 ? 'fees-v8' : v7 ? 'fees-v7' : v6 ? 'fees-v6' : v5 ? 'fees-v5' : v4 ? 'fees-v4' : v3 ? 'fees-v3' : 'fees-v2',
    String(r.receiptVersion),
    String(r.platformBps),
    String(r.creatorBps),
    canonicalSplits(r.splits),
    String(r.platformFeeAtomic),
    String(r.creatorFeeAtomic),
    String(r.creatorShareAtomic),
    String(r.holderRewardsAtomic),
    ...(v3 ? [] : [String(r.poolShareAtomic)]),
    ...(v4 ? [String(r.referralBps), String(r.referrerPk ?? ''), String(r.referrerAtomic)] : []),
    ...(v5 ? [String(r.lpBps), String(r.lpFeeAtomic)] : []),
    ...(v6 ? [String(r.orderVenue), String(r.terminalBps), String(r.terminalFeeAtomic), String(r.terminalReferrerAtomic)] : []),
    ...(v7 ? [String(r.baseFeeBps), String(r.variableFeeBps)] : []),
    ...(v8 ? [String(r.referralVersion), ...[1,2,3].flatMap(i => [String(r[`referralTier${i}Atomic`]), String(r[`terminalReferralTier${i}Atomic`])])] : []),
  ]
}

/**
 * Canonical bytes of a receipt. Field order is fixed and every value is a
 * string, so two implementations cannot disagree about what was signed.
 */
export function receiptBytes(r) {
  const fields = [
    RECEIPT_DOMAIN,
    r.assetId,
    r.symbol,
    r.ownerPk,
    r.rho,
    String(r.units),
    String(r.pricePerUnitAtomic),
    String(r.paidAtomic),
    r.paidTxid,
    String(r.height),
    String(r.issuedAt),
    r.venue,
    r.settlementMode,
    r.metadataHash ?? '',
  ]
  // Receipt version 2 also signs what the trade paid in fees, part by part.
  // A version-1 receipt (no receiptVersion) is signed over the fields above
  // only, so every receipt issued before this still verifies; stripping the
  // fee fields from a version-2 receipt changes the bytes and fails.
  if (Number(r.receiptVersion ?? 1) >= 2) fields.push(...receiptFeeFields(r))
  // The signed rules version the trade executed under (server/rules.js).
  // Signed whenever present; a receipt from before has no such field and its
  // bytes are unchanged, so it still verifies. Removing the field from a
  // receipt that has it changes the bytes and fails.
  if (r.rulesVersion !== undefined && r.rulesVersion !== null) fields.push('rules-v1', String(r.rulesVersion))
  // Length-prefixed so no field can be crafted to look like the next one.
  const parts = []
  for (const f of fields) {
    const b = utf8(String(f))
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    parts.push(len, b)
  }
  return Buffer.concat(parts)
}

export function signReceipt(receipt, operatorKey) {
  const bytes = receiptBytes(receipt)
  const signature = crypto.sign(null, bytes, operatorKey.privateKey)
  return {
    ...receipt,
    operatorPk: hex(operatorKey.publicKey),
    signature: signature.toString('hex'),
  }
}

/**
 * Verify a receipt against a claimed operator key. Deliberately standalone and
 * dependency-free so it can be lifted out of this repo and run by somebody who
 * does not trust this repo.
 */
export function verifyReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return { ok: false, reason: 'not a receipt' }
  for (const field of ['assetId', 'ownerPk', 'units', 'signature', 'operatorPk']) {
    if (receipt[field] === undefined || receipt[field] === null || receipt[field] === '') {
      return { ok: false, reason: `the receipt has no ${field}` }
    }
  }
  let ok = false
  try {
    ok = crypto.verify(
      null,
      receiptBytes(receipt),
      publicKeyFromRaw(unhex(receipt.operatorPk)),
      Buffer.from(receipt.signature, 'hex'),
    )
  } catch (err) {
    return { ok: false, reason: `the receipt could not be checked: ${err.message}` }
  }
  return ok
    ? { ok: true, operatorPk: receipt.operatorPk }
    : { ok: false, reason: 'the signature does not match the operator key named on the receipt' }
}

// ---------------------------------------------------------------- character receipts
//
// Backed characters (server/characters.js) issue their own receipts: mint,
// list, delist, sale and claim. One generic, flat format: every field except
// `signature` and `operatorPk`, sorted by name, each name and value
// length-prefixed, under their own domain. Adding, removing or changing any
// field changes the bytes, and a character receipt can never verify as a
// token receipt or the other way round (different domain).

export const CHAR_RECEIPT_DOMAIN = 'XPAD-CHAR-RECEIPT-V1'

export function characterReceiptBytes(r) {
  const parts = [lp(CHAR_RECEIPT_DOMAIN)]
  for (const k of Object.keys(r).filter((k) => k !== 'signature' && k !== 'operatorPk').sort()) {
    const v = r[k]
    if (v !== null && typeof v === 'object') throw new Error(`a character receipt field must be flat (${k})`)
    parts.push(lp(k), lp(v === undefined || v === null ? '' : String(v)))
  }
  return Buffer.concat(parts)
}

export function signCharacterReceipt(fields, operatorKey) {
  const body = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === 'bigint' ? String(v) : v]))
  const signature = crypto.sign(null, characterReceiptBytes(body), operatorKey.privateKey)
  return { ...body, operatorPk: hex(operatorKey.publicKey), signature: signature.toString('hex') }
}

export function verifyCharacterReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return { ok: false, reason: 'not a receipt' }
  if (!String(receipt.kind ?? '').startsWith('character-')) return { ok: false, reason: 'not a character receipt' }
  for (const field of ['signature', 'operatorPk']) {
    if (!receipt[field]) return { ok: false, reason: `the receipt has no ${field}` }
  }
  try {
    const ok = crypto.verify(null, characterReceiptBytes(receipt), publicKeyFromRaw(unhex(receipt.operatorPk)), Buffer.from(receipt.signature, 'hex'))
    return ok ? { ok: true, operatorPk: receipt.operatorPk } : { ok: false, reason: 'the signature does not match the operator key named on the receipt' }
  } catch (err) {
    return { ok: false, reason: `the receipt could not be checked: ${err.message}` }
  }
}

// ---------------------------------------------------------------- pair receipts
//
// Coin-coin pool swaps and route orders (server/pairs.js) issue their own
// receipt: what went in, what came out, and every hop's fee in parts,
// including the dynamic LP fee (base and variable bps actually charged, and
// the LP fee units left in the pool). Same flat, sorted, length-prefixed
// format as character receipts under its own domain, so a pair receipt can
// never verify as a token or character receipt, and token receipts (v1-v5)
// are untouched. Hop fields are flattened as `hop<i>.<name>`.

export const PAIR_RECEIPT_DOMAIN = 'XPAD-PAIR-RECEIPT-V1'

export function pairReceiptBytes(r) {
  const parts = [lp(PAIR_RECEIPT_DOMAIN)]
  for (const k of Object.keys(r).filter((k) => k !== 'signature' && k !== 'operatorPk').sort()) {
    const v = r[k]
    if (v !== null && typeof v === 'object') throw new Error(`a pair receipt field must be flat (${k})`)
    parts.push(lp(k), lp(v === undefined || v === null ? '' : String(v)))
  }
  return Buffer.concat(parts)
}

export function signPairReceipt(fields, operatorKey) {
  const body = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === 'bigint' ? String(v) : v]))
  const signature = crypto.sign(null, pairReceiptBytes(body), operatorKey.privateKey)
  return { ...body, operatorPk: hex(operatorKey.publicKey), signature: signature.toString('hex') }
}

export function verifyPairReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return { ok: false, reason: 'not a receipt' }
  // Pool positions' auto-compound receipts (launchpad pools, kind 'pool-*')
  // are signed under this same flat format and domain.
  const kind = String(receipt.kind ?? '')
  if (!kind.startsWith('pair-') && !kind.startsWith('pool-')) return { ok: false, reason: 'not a pair receipt' }
  for (const field of ['signature', 'operatorPk']) {
    if (!receipt[field]) return { ok: false, reason: `the receipt has no ${field}` }
  }
  try {
    const ok = crypto.verify(null, pairReceiptBytes(receipt), publicKeyFromRaw(unhex(receipt.operatorPk)), Buffer.from(receipt.signature, 'hex'))
    return ok ? { ok: true, operatorPk: receipt.operatorPk } : { ok: false, reason: 'the signature does not match the operator key named on the receipt' }
  } catch (err) {
    return { ok: false, reason: `the receipt could not be checked: ${err.message}` }
  }
}

// ---------------------------------------------------------------- merkle

/**
 * V1 leaf: the fields concatenated with no lengths. Ambiguous: rho "ab" with
 * units "12" hashes the same as rho "a" with units "b12" would, so two
 * different notes can share a leaf. Kept ONLY to verify roots and manifests
 * published before V2; nothing new is built with it.
 */
export const leafHashV1 = (note) =>
  sha256(
    utf8(LEAF_DOMAIN),
    utf8(note.assetId),
    utf8(note.ownerPk),
    utf8(note.rho),
    utf8(String(note.units)),
  )

/** 4-byte big-endian length, then the UTF-8 bytes: the scheme receipts,
 *  operator actions and manifests already use. */
const lp = (s) => {
  const b = utf8(String(s ?? ''))
  const len = Buffer.alloc(4)
  len.writeUInt32BE(b.length)
  return Buffer.concat([len, b])
}

/** V2 leaf: every field length-prefixed, so no field can bleed into the next. */
export const leafHashV2 = (note) =>
  sha256(lp(LEAF_DOMAIN_V2), lp(note.assetId), lp(note.ownerPk), lp(note.rho), lp(String(note.units)))

/** The leaf for a given version. Unknown versions are refused, not guessed. */
export const leafHashFor = (version = LEAF_VERSION) => {
  if (version === 1) return leafHashV1
  if (version === 2) return leafHashV2
  throw new Error(`unknown liability leaf version ${version}`)
}

/** A leaf commits to one outstanding note. Current version (V2). Called with
 *  one argument only, so `notes.map(leafHash)` stays correct. */
export const leafHash = (note) => leafHashV2(note)

/** Domain-separated from leaves so a leaf can never be replayed as a node. */
const nodeHash = (a, b) => sha256(utf8(NODE_DOMAIN), a, b)

/**
 * Build a Merkle tree over the leaves.
 *
 * An odd node is promoted rather than duplicated. Duplicating the last node is
 * the classic CVE-2012-2459 shape, where two different leaf sets produce the
 * same root; promotion avoids it.
 */
export function buildTree(leaves) {
  if (leaves.length === 0) return { root: new Uint8Array(32), levels: [[]] }
  let level = leaves.map((l) => l)
  const levels = [level]
  while (level.length > 1) {
    const next = []
    for (let i = 0; i < level.length; i += 2) {
      next.push(i + 1 < level.length ? nodeHash(level[i], level[i + 1]) : level[i])
    }
    level = next
    levels.push(level)
  }
  return { root: level[0], levels }
}

/** Sibling path proving a leaf is in the tree. */
export function buildProof(levels, index) {
  const path = []
  let idx = index
  for (let depth = 0; depth < levels.length - 1; depth++) {
    const level = levels[depth]
    const pairIndex = idx ^ 1
    if (pairIndex < level.length) {
      path.push({ side: idx % 2 === 0 ? 'right' : 'left', hash: hex(level[pairIndex]) })
    }
    idx = Math.floor(idx / 2)
  }
  return path
}

/** Recompute a root from a leaf and its path. Anyone can run this. */
export function verifyProof({ leaf, path, root }) {
  let current = leaf instanceof Uint8Array ? leaf : unhex(leaf)
  for (const step of path) {
    const sibling = unhex(step.hash)
    current = step.side === 'right' ? nodeHash(current, sibling) : nodeHash(sibling, current)
  }
  return hex(current) === (typeof root === 'string' ? root : hex(root))
}

// ---------------------------------------------------------------- storage

export function migrateReceipts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS receipts (
      id          TEXT PRIMARY KEY,
      asset_id    TEXT NOT NULL,
      owner_pk    TEXT NOT NULL,
      rho         TEXT NOT NULL,
      order_id    TEXT NOT NULL DEFAULT '',
      body        TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS receipts_owner ON receipts(owner_pk, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS receipts_note ON receipts(owner_pk, rho);

    CREATE TABLE IF NOT EXISTS liability_roots (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      root        TEXT NOT NULL,
      leaf_count  INTEGER NOT NULL,
      total_units TEXT NOT NULL,
      height      INTEGER NOT NULL,
      signature   TEXT NOT NULL,
      operator_pk TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS roots_time ON liability_roots(created_at DESC);
  `)
  // V2 columns. Rows from before carry version 1 and no predecessor, and are
  // verified with the V1 payload they were signed with.
  const cols = new Set(db.prepare('PRAGMA table_info(liability_roots)').all().map((c) => c.name))
  if (!cols.has('version')) db.exec('ALTER TABLE liability_roots ADD COLUMN version INTEGER NOT NULL DEFAULT 1')
  if (!cols.has('prev_root')) db.exec("ALTER TABLE liability_roots ADD COLUMN prev_root TEXT NOT NULL DEFAULT ''")
}

/** The bytes a V1 root was signed over: plain concatenation, kept for old rows. */
export function rootPayloadV1(record) {
  return Buffer.concat([
    utf8(ROOT_DOMAIN),
    utf8(record.root),
    utf8(String(record.leafCount)),
    utf8(String(record.totalUnits)),
    utf8(String(record.height)),
  ])
}

/**
 * The bytes a V2 root is signed over. Every field length-prefixed, and the
 * previous root inside the signature, so the operator cannot later present a
 * different history behind a root it already published: each root names the
 * one before it. The first V2 root names the last V1 root (or '' if none).
 */
export function rootPayloadV2(record) {
  return Buffer.concat(
    [ROOT_DOMAIN_V2, '2', record.root, String(record.leafCount), String(record.totalUnits), String(record.height), record.prevRoot ?? ''].map(
      (f) => {
        const b = utf8(String(f))
        const len = Buffer.alloc(4)
        len.writeUInt32BE(b.length)
        return Buffer.concat([len, b])
      },
    ),
  )
}

export const rootPayload = (record) =>
  Number(record.version ?? 1) >= 2 ? rootPayloadV2(record) : rootPayloadV1(record)

/**
 * Check a published history is one unbroken chain: every V2 root names the
 * root published immediately before it. `records` oldest first. Returns
 * { ok, breaks: [{ index, root, expectedPrev, prevRoot }] }.
 */
export function verifyRootChain(records) {
  const breaks = []
  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    if (Number(r.version ?? 1) < 2) continue
    const expectedPrev = i === 0 ? null : records[i - 1].root
    // The first record of a slice cannot be checked against what is not in it.
    if (expectedPrev !== null && r.prevRoot !== expectedPrev) {
      breaks.push({ index: i, root: r.root, expectedPrev, prevRoot: r.prevRoot })
    }
  }
  return { ok: breaks.length === 0, breaks }
}

export class Receipts {
  constructor(db, operatorKey = loadOperatorKey()) {
    this.db = db
    this.key = operatorKey
    migrateReceipts(db)
  }

  get operatorPk() {
    return hex(this.key.publicKey)
  }

  /** Issue and store the receipt for a filled buy. */
  issue({ market, order, units, pricePerUnitAtomic, paidAtomic, height, metadataHash = '', fees = null, rulesVersion = null }) {
    // What this trade paid, part by part. The split is the one fixed at
    // launch; the atomic amounts are the ones actually settled.
    const feeFields = fees
      ? {
          receiptVersion: fees.referral?.v2 ? 8 : fees.lpDynamic ? 7 : 6,
          platformBps: String(fees.platformBps),
          creatorBps: String(fees.creatorBps),
          splits: Object.fromEntries(Object.entries(fees.splits ?? {}).map(([k, v]) => [k, String(v)])),
          platformFeeAtomic: String(fees.platformFeeAtomic),
          creatorFeeAtomic: String(fees.creatorFeeAtomic),
          creatorShareAtomic: String(fees.parts?.creator ?? 0n),
          holderRewardsAtomic: String(fees.parts?.rewards ?? 0n),
          referralBps: String(fees.referral?.bps ?? 0n),
          referrerPk: String(fees.referral?.referrerPk ?? ''),
          referrerAtomic: String(fees.referral?.referrerAtomic ?? 0n),
          lpBps: String(fees.lpBps ?? 0n),
          lpFeeAtomic: String(fees.lpFeeAtomic ?? 0n),
          orderVenue: String(fees.orderVenue ?? 'pad'),
          terminalBps: String(fees.terminalBps ?? 0n),
          terminalFeeAtomic: String(fees.terminalFeeAtomic ?? 0n),
          terminalReferrerAtomic: String(fees.terminalReferral?.referrerAtomic ?? 0n),
          ...(fees.lpDynamic || fees.referral?.v2 ? { baseFeeBps: String(fees.baseFeeBps ?? 0n), variableFeeBps: String(fees.variableFeeBps ?? 0n) } : {}),
          ...referralReceiptFields(fees.referral, fees.terminalReferral),
        }
      : {}
    const receipt = signReceipt(
      {
        assetId: market.assetId,
        symbol: market.symbol,
        ownerPk: order.buyerPk,
        rho: order.rho,
        units: String(units),
        pricePerUnitAtomic: String(pricePerUnitAtomic),
        paidAtomic: String(paidAtomic),
        paidTxid: order.txid ?? '',
        height,
        issuedAt: Date.now(),
        venue: market.graduated ? 'pool' : 'curve',
        settlementMode: market.settlementMode,
        metadataHash,
        ...feeFields,
        ...(rulesVersion !== null && rulesVersion !== undefined ? { rulesVersion: String(rulesVersion) } : {}),
      },
      this.key,
    )
    this.db
      .prepare(
        `INSERT INTO receipts (id, asset_id, owner_pk, rho, order_id, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_pk, rho) DO UPDATE SET body = excluded.body`,
      )
      .run(
        crypto.randomBytes(12).toString('hex'),
        market.assetId,
        order.buyerPk,
        order.rho,
        order.id ?? '',
        JSON.stringify(receipt),
        Date.now(),
      )
    return receipt
  }

  forNote(ownerPk, rho) {
    const row = this.db
      .prepare('SELECT body FROM receipts WHERE owner_pk = ? AND rho = ?')
      .get(ownerPk, rho)
    return row ? JSON.parse(row.body) : null
  }

  forOwner(ownerPk) {
    return this.db
      .prepare('SELECT body FROM receipts WHERE owner_pk = ? ORDER BY created_at DESC')
      .all(ownerPk)
      .map((r) => JSON.parse(r.body))
  }

  /**
   * Every unspent note, in a fixed order so the root is reproducible.
   *
   * Liquidity positions are owed too, so each one appears as a leaf with rho
   * `lp:<lpRho>` and the units it is worth: its slice of the pool's units,
   * doubled, because a constant-product position holds equal value on each
   * side at the spot price. Without these leaves a recovery would pay note
   * holders out of XMR that providers put in. The depth the pool opened with
   * belongs to nobody and has no leaf.
   */
  outstandingNotes() {
    const notes = this.db
      .prepare(
        `SELECT asset_id AS assetId, owner_pk AS ownerPk, rho, units FROM notes
         WHERE spent = 0`,
      )
      .all()
    let positions = []
    try {
      positions = this.db
        .prepare(
          `SELECT p.asset_id AS assetId, p.owner_pk AS ownerPk, p.lp_rho AS lpRho, p.shares,
                  m.pool_units AS poolUnits, m.lp_shares AS totalShares
             FROM lp_positions p JOIN markets m ON m.asset_id = p.asset_id
            WHERE p.owner_pk != 'locked' AND p.shares != '0'`,
        )
        .all()
    } catch {
      positions = [] // a database from before liquidity positions existed
    }
    for (const p of positions) {
      const total = BigInt(p.totalShares)
      if (total === 0n) continue
      const units = (2n * BigInt(p.shares) * BigInt(p.poolUnits)) / total
      if (units === 0n) continue
      notes.push({ assetId: p.assetId, ownerPk: p.ownerPk, rho: `lp:${p.lpRho}`, units: String(units) })
    }
    // Coin-coin pool positions (server/pairs.js, docs/pairs.md). A pair holds
    // units only, so a position is owed its slice of EACH coin, in units: one
    // leaf per coin, rho `pair:<lpRho>`. At a recovery those units are paid
    // pro-rata from that coin's own reserve like any note, never valued at a
    // pair price, so moving a thin pair's price moves nothing a recovery pays.
    let pairPositions = []
    try {
      pairPositions = this.db
        .prepare(
          `SELECT p.owner_pk AS ownerPk, p.lp_rho AS lpRho, p.shares, q.asset_a AS assetA, q.asset_b AS assetB,
                  q.reserve_a AS reserveA, q.reserve_b AS reserveB, q.lp_shares AS totalShares
             FROM pair_positions p JOIN pairs q ON q.pair_id = p.pair_id
            WHERE p.owner_pk != 'locked' AND p.shares != '0'`,
        )
        .all()
    } catch {
      pairPositions = [] // a book that never enabled coin-coin pools has no pair tables
    }
    for (const p of pairPositions) {
      const total = BigInt(p.totalShares)
      if (total === 0n) continue
      for (const [assetId, reserve] of [
        [p.assetA, p.reserveA],
        [p.assetB, p.reserveB],
      ]) {
        const units = (BigInt(p.shares) * BigInt(reserve)) / total
        if (units > 0n) notes.push({ assetId, ownerPk: p.ownerPk, rho: `pair:${p.lpRho}`, units: String(units) })
      }
    }
    // Backed characters (server/characters.js). Each character is a unique
    // asset owed to its current owner, with rho `char:<characterId>`, the
    // collection id as its asset and its locked backing (atomic XMR) as its
    // amount. At a recovery that backing is paid to the holder.
    let characters = []
    try {
      characters = this.db
        .prepare('SELECT collection_id AS assetId, owner_pk AS ownerPk, character_id AS characterId, backing_atomic AS backing FROM char_characters')
        .all()
    } catch {
      characters = [] // a book that never enabled backed characters has no character tables
    }
    for (const c of characters) notes.push({ assetId: c.assetId, ownerPk: c.ownerPk, rho: `char:${c.characterId}`, units: String(c.backing) })
    // In-app XMR balances (server/balances.js, docs/balances.md): one leaf per
    // non-zero balance, asset `xmr-balance`, rho `bal:<balancePk>`, amount in
    // atomic XMR. At a recovery a balance is paid in full, on top of reserves.
    let balances = []
    try {
      balances = this.db.prepare("SELECT balance_pk AS ownerPk, atomic FROM bal_accounts WHERE atomic != '0'").all()
    } catch {
      balances = [] // a book that never enabled balances has no balance tables
    }
    for (const b of balances) notes.push({ assetId: 'xmr-balance', ownerPk: b.ownerPk, rho: `bal:${b.ownerPk}`, units: String(b.atomic) })
    // A removed feature's liabilities are never silently left out of the root.
    assertNoRemovedFeatureState(this.db, 'the liability root')
    const key = (n) => [n.assetId, n.ownerPk, n.rho]
    return notes.sort((a, b) => {
      const [ka, kb] = [key(a), key(b)]
      for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1
      return 0
    })
  }

  /**
   * Commit to everything currently owed. Publishing this is what stops the
   * total being quietly rewritten later.
   */
  publishRoot(height = 0) {
    const notes = this.outstandingNotes()
    const leaves = notes.map(leafHash)
    const { root } = buildTree(leaves)
    const totalUnits = notes.reduce((sum, n) => sum + BigInt(n.units), 0n)
    const rootHex = hex(root)
    // Chained: the signature covers the root published immediately before.
    const prev = this.db.prepare('SELECT root FROM liability_roots ORDER BY id DESC LIMIT 1').get()
    const record = {
      version: ROOT_VERSION,
      leafVersion: LEAF_VERSION,
      root: rootHex,
      leafCount: notes.length,
      totalUnits,
      height,
      prevRoot: prev?.root ?? '',
    }
    const signature = crypto.sign(null, rootPayloadV2(record), this.key.privateKey).toString('hex')

    this.db
      .prepare(
        `INSERT INTO liability_roots (root, leaf_count, total_units, height, signature, operator_pk, created_at, version, prev_root)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(rootHex, notes.length, String(totalUnits), height, signature, this.operatorPk, Date.now(), ROOT_VERSION, record.prevRoot)

    return { ...record, signature, operatorPk: this.operatorPk }
  }

  /**
   * Publish only if what is owed differs from the last published root. Exits,
   * LP withdrawals and claims change the liability set through the API,
   * between ticks, so "did this tick fill anything" misses them; comparing the
   * roots themselves cannot.
   */
  publishRootIfChanged(height = 0) {
    const { root } = buildTree(this.outstandingNotes().map(leafHash))
    const latest = this.latestRoot()
    if (latest && latest.root === hex(root)) return null
    return this.publishRoot(height)
  }

  #rowToRecord(row) {
    const version = Number(row.version ?? 1)
    return {
      version,
      // A V1 root was built over V1 leaves; every V2 root over V2 leaves.
      leafVersion: version >= 2 ? 2 : 1,
      root: row.root,
      leafCount: row.leaf_count,
      totalUnits: BigInt(row.total_units),
      height: row.height,
      prevRoot: row.prev_root ?? '',
      signature: row.signature,
      operatorPk: row.operator_pk,
      publishedAt: row.created_at,
    }
  }

  latestRoot() {
    const row = this.db
      .prepare('SELECT * FROM liability_roots ORDER BY id DESC LIMIT 1')
      .get()
    return row ? this.#rowToRecord(row) : null
  }

  rootHistory(limit = 50) {
    return this.db
      .prepare('SELECT * FROM liability_roots ORDER BY id DESC LIMIT ?')
      .all(Math.min(500, limit))
      .map((r) => ({
        root: r.root,
        leafCount: r.leaf_count,
        totalUnits: r.total_units,
        height: r.height,
        publishedAt: r.created_at,
        // Enough for anyone to re-verify each signature and the chain offline.
        version: Number(r.version ?? 1),
        prevRoot: r.prev_root ?? '',
        signature: r.signature,
        operatorPk: r.operator_pk,
      }))
  }

  /**
   * Every published root, oldest first, each signature checked and each V2
   * root checked to name its predecessor. A break means a root was removed,
   * inserted or reordered after publication.
   */
  verifyHistory() {
    const records = this.db.prepare('SELECT * FROM liability_roots ORDER BY id ASC').all().map((r) => this.#rowToRecord(r))
    const badSignatures = records.filter((r) => !this.verifyRootSignature(r)).map((r) => r.root)
    const chain = verifyRootChain(records)
    return { ok: chain.ok && badSignatures.length === 0, count: records.length, badSignatures, chainBreaks: chain.breaks }
  }

  /** Proof that one note is inside the published root. */
  proofFor(ownerPk, rho, assetId = null) {
    const notes = this.outstandingNotes()
    const index = notes.findIndex((n) => n.ownerPk === ownerPk && n.rho === rho && (assetId === null || n.assetId === assetId))
    if (index === -1) return null
    const leaves = notes.map(leafHash)
    const { root, levels } = buildTree(leaves)
    return {
      note: notes[index],
      leaf: hex(leaves[index]),
      leafVersion: LEAF_VERSION,
      index,
      path: buildProof(levels, index),
      root: hex(root),
      leafCount: notes.length,
    }
  }

  /** Verify the operator's signature over a published root, V1 or V2 by its
   *  `version` (absent = 1, for records from before versioning). */
  verifyRootSignature(record) {
    try {
      const payload = rootPayload(record)
      return crypto.verify(
        null,
        payload,
        publicKeyFromRaw(unhex(record.operatorPk)),
        Buffer.from(record.signature, 'hex'),
      )
    } catch {
      return false
    }
  }
}
