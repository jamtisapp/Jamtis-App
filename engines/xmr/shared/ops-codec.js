// Byte layout of every signed operation. Loaded unchanged by both the server
// and the browser, so the two can never drift apart on the wire format.
//
//   header  magic "XPAD" (4) | version (1) | network (1) | opcode (1)
//   body    opcode specific
//   sig     ed25519 (64) over sha256(DOMAIN || header || body)
//
// The network byte is inside the signed region, so a stagenet op cannot be
// replayed against a mainnet book.

export const MAGIC = new Uint8Array([0x58, 0x50, 0x41, 0x44]) // "XPAD"
export const VERSION = 1
export const HEADER_LEN = 7
export const SIG_LEN = 64
export const SIG_DOMAIN = 'XPAD-SIG-V1'
export const SPEND_DOMAIN = 'XPAD-SPEND-V1'

// CLAIM was 3 until it gained a nonce and a mandatory expiry (red team M3).
// The old layout is refused by number rather than reinterpreted, so a claim
// signed under the old meaning can never be read as one with a different one.
export const OPCODE = {
  ORDER: 1,
  EXIT: 2,
  CLAIM: 4,
  LP_ADD: 5,
  LP_REMOVE: 6,
  CREATOR_CLAIM: 7,
  CREATOR_TRANSFER_OFFER: 8,
  CREATOR_TRANSFER_ACCEPT: 9,
  CREATOR_TRANSFER_CANCEL: 10,
  REFERRAL_BIND: 11,
  REFERRAL_CLAIM: 12,
  ROUTE_ORDER: 13,
  PAIR_SWAP: 14,
  PAIR_LP_ADD: 15,
  PAIR_LP_REMOVE: 16,
  // Backed characters (server/characters.js, docs/backed-characters.md).
  CHAR_COLLECTION: 17,
  CHAR_MINT: 18,
  CHAR_LIST: 19,
  CHAR_DELIST: 20,
  CHAR_BUY: 21,
  CHAR_REWARD_CLAIM: 22,
  CHAR_CREATOR_CLAIM: 23,
  // A market's creator replaces its published links (website, X, Telegram, GitHub).
  LINKS_UPDATE: 24,
  // In-app XMR balances and wallet-to-wallet transfers (docs/balances.md).
  // A book with balances off refuses them.
  BALANCE_DEPOSIT: 25,
  BALANCE_BUY: 26,
  BALANCE_SELL: 27,
  BALANCE_WITHDRAW: 28,
  TRANSFER: 29,
  // Pay a waiting market's create fee (and seed) from a balance, and
  // optionally the creator's first buy, in one step (docs/balances.md 2b).
  BALANCE_LAUNCH: 30,
  // The auto-compound slider of one pair position or one Liquid NFT
  // (server/autocompound.js, docs/auto-compound.md).
  AUTOCOMPOUND_SET: 31,
  // Terminal resting execution authorization and its revocation.
  TERMINAL_ORDER: 32,
  TERMINAL_CANCEL: 33,
}

export const TERMINAL_TRIGGER = Object.freeze({ LIMIT: 1, STOP_LOSS: 2, TAKE_PROFIT: 3 })
const TERMINAL_TRIGGERS = new Set(Object.values(TERMINAL_TRIGGER))

/**
 * What an AUTOCOMPOUND_SET names: a pair position (its lpRho), a Liquid NFT
 * (its characterId), or a launchpad pool position, a coin against XMR (its
 * lpRho; kind 3, added 2026-10-20 with the launchpad LP fee). Kinds 1 and 2
 * encode and decode exactly as before.
 */
export const AUTOCOMPOUND_TARGET = Object.freeze({ PAIR: 1, NFT: 2, POOL: 3 })
const AUTOCOMPOUND_KINDS = new Set(Object.values(AUTOCOMPOUND_TARGET))

/** The link fields LINKS_UPDATE carries, in their fixed wire order. */
export const LINKS_UPDATE_FIELDS = ['website', 'x', 'telegram', 'github']

/** Art kinds a collection names in CHAR_COLLECTION. */
export const CHAR_ART_KIND = { SHARED: 1, UPLOAD: 2 }

/** Most swaps one route may make (XMR->A, A->B, B->C). Mirrors config.js MAX_ROUTE_SWAPS. */
export const MAX_ROUTE_SWAPS = 3

/** The three ops of a creator-role handover (see encodeCreatorTransferBody). */
export const CREATOR_TRANSFER_OPCODES = [
  OPCODE.CREATOR_TRANSFER_OFFER,
  OPCODE.CREATOR_TRANSFER_ACCEPT,
  OPCODE.CREATOR_TRANSFER_CANCEL,
]
export const RETIRED_OPCODE = { CLAIM_V1: 3 }

/**
 * Where a trade was placed (docs/fees.md, "Terminal fee"). 'pad' is the
 * project page and every op signed before venues existed; 'terminal' is the
 * pro terminal, whose trades pay the terminal fee on top of the pad fee.
 *
 * Wire format: a pad trade is encoded exactly as before (no venue byte), so
 * every op ever signed decodes, verifies and digests byte-identically as
 * 'pad'. A terminal trade appends ONE byte, 0x01, after the last field of its
 * body. The byte is inside the signed body, so it can be neither stripped nor
 * added after signing. 0x00 is never written and is refused on decode: a pad
 * trade has exactly one encoding. Only VENUE_OPCODES may carry the byte.
 */
export const VENUE = Object.freeze({ PAD: 'pad', TERMINAL: 'terminal' })
export const VENUE_BYTE_TERMINAL = 1
export const VENUE_OPCODES = Object.freeze([OPCODE.ORDER, OPCODE.EXIT, OPCODE.BALANCE_BUY, OPCODE.BALANCE_SELL])

/** The trailing venue bytes an encoder appends: none for pad, [1] for terminal. */
function venueTail(venue) {
  const v = venue ?? VENUE.PAD
  if (v === VENUE.PAD) return new Uint8Array(0)
  if (v === VENUE.TERMINAL) return new Uint8Array([VENUE_BYTE_TERMINAL])
  throw new Error(`unknown trade venue ${JSON.stringify(venue)}: 'pad' or 'terminal'`)
}

/** Decode the optional venue byte at `base` (the body length without it). */
function readVenue(body, bodyLen, base, what) {
  if (bodyLen === base) return VENUE.PAD
  if (bodyLen !== base + 1) throw new Error(`${what} has the wrong length`)
  if (body[base] !== VENUE_BYTE_TERMINAL) throw new Error(`${what} carries an unknown venue byte ${body[base]}`)
  return VENUE.TERMINAL
}

export const hex = (bytes) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

export function unhex(s) {
  const clean = String(s).trim().toLowerCase()
  if (!/^[0-9a-f]*$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error('not a hex string')
  }
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function u64be(value) {
  let v = BigInt(value)
  if (v < 0n) throw new Error('u64 cannot be negative')
  if (v > 0xffffffffffffffffn) throw new Error('value does not fit in u64')
  const out = new Uint8Array(8)
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(v & 0xffn)
    v >>= 8n
  }
  return out
}

export const readU64be = (bytes, offset) => {
  let v = 0n
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(bytes[offset + i])
  return v
}

const enc = new TextEncoder()
const dec = new TextDecoder()

class Writer {
  constructor(len) {
    this.buf = new Uint8Array(len)
    this.off = 0
  }
  bytes(b) {
    if (b.length + this.off > this.buf.length) throw new Error('op body overflow')
    this.buf.set(b, this.off)
    this.off += b.length
    return this
  }
  u64(v) {
    return this.bytes(u64be(v))
  }
  str(s, what) {
    const b = enc.encode(s ?? '')
    if (b.length > 255) throw new Error(`${what} is longer than 255 bytes`)
    this.buf[this.off++] = b.length
    return this.bytes(b)
  }
}

const assertFixed = (b, len, what) => {
  if (!(b instanceof Uint8Array) || b.length !== len) {
    throw new Error(`${what} must be exactly ${len} bytes`)
  }
  return b
}

function header(opcode, network, bodyLen) {
  const out = new Uint8Array(HEADER_LEN + bodyLen + SIG_LEN)
  out.set(MAGIC, 0)
  out[4] = VERSION
  out[5] = network
  out[6] = opcode
  return out
}

/** Bytes an ed25519 key must sign, before hashing. */
export const signingPayload = (op, bodyLen) =>
  concat(enc.encode(SIG_DOMAIN), op.subarray(0, HEADER_LEN + bodyLen))

export function concat(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

/**
 * ORDER - a buy intent. The server answers with a Monero subaddress; paying it
 * is what actually places the order.
 *
 * body: assetId(32) buyerPk(32) rho(32) maxPricePerUnit(u64) refundTo(len+bytes)
 *       [venue(1) = 0x01 only for a terminal trade, see VENUE]
 */
export function encodeOrderBody({ assetId, buyerPk, rho, maxPricePerUnit, refundTo, venue }) {
  const refund = enc.encode(refundTo ?? '')
  if (refund.length > 255) throw new Error('refund address is longer than 255 bytes')
  const tail = venueTail(venue)
  const bodyLen = 32 + 32 + 32 + 8 + 1 + refund.length + tail.length
  const out = header(OPCODE.ORDER, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(assetId, 32, 'assetId'))
  w.bytes(assertFixed(buyerPk, 32, 'buyerPk'))
  w.bytes(assertFixed(rho, 32, 'rho'))
  w.u64(maxPricePerUnit)
  w.str(refundTo ?? '', 'refund address')
  w.bytes(tail)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * EXIT - a sell. Reveals the note's spend marker so the book can retire it.
 *
 * body: assetId(32) value(u64) ownerPk(32) rho(32) unitsToSell(u64)
 *       minProceeds(u64) spendMarker(32) notAfterHeight(u64) payoutTo(len+bytes)
 *       [venue(1) = 0x01 only for a terminal trade, see VENUE]
 */
export function encodeExitBody({
  assetId,
  value,
  ownerPk,
  rho,
  unitsToSell,
  minProceeds,
  spendMarker,
  notAfterHeight,
  payoutTo,
  venue,
}) {
  const payout = enc.encode(payoutTo ?? '')
  if (payout.length < 1) throw new Error('an exit must name where the Monero goes')
  if (payout.length > 255) throw new Error('payout address is longer than 255 bytes')
  if (BigInt(unitsToSell) > BigInt(value)) {
    throw new Error('an exit cannot sell more than the note holds')
  }
  const tail = venueTail(venue)
  const bodyLen = 32 + 8 + 32 + 32 + 8 + 8 + 32 + 8 + 1 + payout.length + tail.length
  const out = header(OPCODE.EXIT, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(assetId, 32, 'assetId'))
  w.u64(value)
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(rho, 32, 'rho'))
  w.u64(unitsToSell)
  w.u64(minProceeds)
  w.bytes(assertFixed(spendMarker, 32, 'spendMarker'))
  w.u64(notAfterHeight)
  w.str(payoutTo, 'payout address')
  w.bytes(tail)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * CLAIM - take accrued dividends.
 *
 * Signed like everything else, because the signature is what proves the claim
 * belongs to the key that earned it. `minProceeds` lets a holder refuse a claim
 * too small to be worth the network fee, rather than discovering that after it
 * has been settled.
 *
 * A claim names no note, so unlike an exit there was nothing for the book to
 * spend: one signature was a standing authorisation to pay that key's whole
 * entitlement to the address in it, for ever (red team M3). So a claim now
 * carries a random 32-byte `nonce`, which the book records as used, and a
 * `notAfterHeight` that is mandatory — zero ("never expires") is refused at
 * both encode and decode.
 *
 * body: assetId(32) ownerPk(32) nonce(32) minProceeds(u64) notAfterHeight(u64)
 *       payoutTo(len+bytes)
 */
export function encodeClaimBody(fields) {
  return encodeClaimLike(OPCODE.CLAIM, fields)
}

/**
 * CREATOR_CLAIM - a market's creator takes their fee balance.
 *
 * Exactly CLAIM's layout and rules (nonce, mandatory expiry, minProceeds,
 * payoutTo) under its own opcode, so a holder's dividend claim can never be
 * read as a creator claim or the other way round. `ownerPk` must be the key
 * the market published as identity.creator.pubkey; the book refuses any other.
 *
 * body: assetId(32) ownerPk(32) nonce(32) minProceeds(u64) notAfterHeight(u64)
 *       payoutTo(len+bytes)
 */
export function encodeCreatorClaimBody(fields) {
  return encodeClaimLike(OPCODE.CREATOR_CLAIM, fields)
}

function encodeClaimLike(opcode, { assetId, ownerPk, nonce, minProceeds, notAfterHeight, payoutTo }) {
  const payout = enc.encode(payoutTo ?? '')
  if (payout.length < 1) throw new Error('a claim must name where the Monero goes')
  if (payout.length > 255) throw new Error('payout address is longer than 255 bytes')
  if (notAfterHeight === undefined || notAfterHeight === null || BigInt(notAfterHeight) <= 0n) {
    throw new Error('a claim must carry an expiry height')
  }
  const bodyLen = 32 + 32 + 32 + 8 + 8 + 1 + payout.length
  const out = header(opcode, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(assetId, 32, 'assetId'))
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(minProceeds ?? 0)
  w.u64(notAfterHeight)
  w.str(payoutTo, 'payout address')
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * CREATOR_TRANSFER_OFFER / _ACCEPT / _CANCEL - hand a market's creator role
 * (who is paid creator earnings) to another key, in two signed steps.
 *
 *   OFFER   signed by the current creator; `subject` is the new creator's key.
 *   ACCEPT  signed by that new key; `subject` is the offer's id.
 *   CANCEL  signed by the current creator; `subject` is the offer's id.
 *
 * An offer's id is the 32-byte digest its signature covers
 * (sha256(SIG_DOMAIN || header || body)), so it is fixed before signing and
 * cannot be changed by re-encoding the signature. Every op carries a random
 * `nonce` and a mandatory `notAfterHeight`, like a claim; an offer's
 * notAfterHeight is also the last height at which it may be accepted.
 *
 * body: assetId(32) ownerPk(32) subject(32) nonce(32) notAfterHeight(u64)
 */
export function encodeCreatorTransferBody(opcode, { assetId, ownerPk, subject, nonce, notAfterHeight }) {
  if (!CREATOR_TRANSFER_OPCODES.includes(opcode)) throw new Error('not a creator transfer opcode')
  if (notAfterHeight === undefined || notAfterHeight === null || BigInt(notAfterHeight) <= 0n) {
    throw new Error('a creator transfer op must carry an expiry height')
  }
  const bodyLen = 32 * 4 + 8
  const out = header(opcode, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(assetId, 32, 'assetId'))
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(subject, 32, opcode === OPCODE.CREATOR_TRANSFER_OFFER ? 'newCreatorPk' : 'offerId'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(notAfterHeight)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

export const encodeCreatorTransferOfferBody = ({ newCreatorPk, ...rest }) =>
  encodeCreatorTransferBody(OPCODE.CREATOR_TRANSFER_OFFER, { ...rest, subject: newCreatorPk })
export const encodeCreatorTransferAcceptBody = ({ offerId, ...rest }) =>
  encodeCreatorTransferBody(OPCODE.CREATOR_TRANSFER_ACCEPT, { ...rest, subject: offerId })
export const encodeCreatorTransferCancelBody = ({ offerId, ...rest }) =>
  encodeCreatorTransferBody(OPCODE.CREATOR_TRANSFER_CANCEL, { ...rest, subject: offerId })

/**
 * REFERRAL_BIND - a key names the referrer it was referred by, once, for ever.
 *
 * Signed by the REFERRED key (`referredPk`), never by the referrer, so nobody
 * can bind someone else's key to their code. A random `nonce` and a mandatory
 * `notAfterHeight` keep a captured bind from being a standing authorisation.
 * The book accepts it only before the key's first trade, and never twice.
 *
 * body: referredPk(32) referrerPk(32) nonce(32) notAfterHeight(u64)
 */
export function encodeReferralBindBody({ referredPk, referrerPk, nonce, notAfterHeight }) {
  if (notAfterHeight === undefined || notAfterHeight === null || BigInt(notAfterHeight) <= 0n) {
    throw new Error('a referral binding must carry an expiry height')
  }
  const bodyLen = 32 * 3 + 8
  const out = header(OPCODE.REFERRAL_BIND, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(referredPk, 32, 'referredPk'))
  w.bytes(assertFixed(referrerPk, 32, 'referrerPk'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(notAfterHeight)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * REFERRAL_CLAIM - a referrer takes its XMR referral earnings, across every
 * market. CLAIM's rules (nonce, mandatory expiry, minProceeds, payoutTo)
 * without an assetId, under its own opcode.
 *
 * body: ownerPk(32) nonce(32) minProceeds(u64) notAfterHeight(u64) payoutTo(len+bytes)
 */
export function encodeReferralClaimBody({ ownerPk, nonce, minProceeds, notAfterHeight, payoutTo }) {
  const payout = enc.encode(payoutTo ?? '')
  if (payout.length < 1) throw new Error('a claim must name where the Monero goes')
  if (payout.length > 255) throw new Error('payout address is longer than 255 bytes')
  if (notAfterHeight === undefined || notAfterHeight === null || BigInt(notAfterHeight) <= 0n) {
    throw new Error('a claim must carry an expiry height')
  }
  const bodyLen = 32 + 32 + 8 + 8 + 1 + payout.length
  const out = header(OPCODE.REFERRAL_CLAIM, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(minProceeds ?? 0)
  w.u64(notAfterHeight)
  w.str(payoutTo, 'payout address')
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

const ZERO32 = new Uint8Array(32)

/**
 * LP_ADD - provide liquidity to a market's pool. Like an order, the server
 * answers with a subaddress and paying it is what places the deposit.
 *
 * Two shapes, one op:
 *   - two-sided: `noteValue > 0` names a whole note of the signer's, which is
 *     spent into the pool alongside the XMR at the pool's ratio.
 *   - XMR only ("zap"): `noteValue = 0`, `noteRho` and `spendMarker` all zero.
 *     The book swaps the right share of the XMR through the pool first.
 *
 * `lpRho` names the position, the way `rho` names a note. `minShares` is the
 * slippage floor: fewer shares than that and the deposit is refunded instead.
 * `notAfterHeight` is mandatory, like a claim's, so a signature is never a
 * standing authorisation.
 *
 * body: assetId(32) ownerPk(32) lpRho(32) noteRho(32) noteValue(u64)
 *       spendMarker(32) minShares(u64) notAfterHeight(u64) refundTo(len+bytes)
 */
export function encodeLpAddBody({
  assetId,
  ownerPk,
  lpRho,
  noteRho = null,
  noteValue = 0n,
  spendMarker = null,
  minShares = 0n,
  notAfterHeight,
  refundTo,
}) {
  const refund = enc.encode(refundTo ?? '')
  if (refund.length > 255) throw new Error('refund address is longer than 255 bytes')
  if (notAfterHeight === undefined || notAfterHeight === null || BigInt(notAfterHeight) <= 0n) {
    throw new Error('a liquidity deposit must carry an expiry height')
  }
  const twoSided = BigInt(noteValue) > 0n
  const bodyLen = 32 * 4 + 8 + 32 + 8 + 8 + 1 + refund.length
  const out = header(OPCODE.LP_ADD, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(assetId, 32, 'assetId'))
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(lpRho, 32, 'lpRho'))
  w.bytes(twoSided ? assertFixed(noteRho, 32, 'noteRho') : ZERO32)
  w.u64(noteValue)
  w.bytes(twoSided ? assertFixed(spendMarker, 32, 'spendMarker') : ZERO32)
  w.u64(minShares)
  w.u64(notAfterHeight)
  w.str(refundTo ?? '', 'refund address')
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * LP_REMOVE - withdraw some or all of a position's shares.
 *
 * The XMR side is paid to `payoutTo`. The token side becomes a fresh note
 * named `newRho`, owned by the signer, unless `zapOut` is 1, in which case the
 * book sells it into the pool and pays everything in XMR. `newRho` is recorded
 * either way and can be used once, which is what makes a replayed removal
 * worthless. `notAfterHeight` is mandatory.
 *
 * body: assetId(32) ownerPk(32) lpRho(32) shares(u64) newRho(32) minAtomic(u64)
 *       minUnits(u64) zapOut(u8) notAfterHeight(u64) payoutTo(len+bytes)
 */
export function encodeLpRemoveBody({
  assetId,
  ownerPk,
  lpRho,
  shares,
  newRho,
  minAtomic = 0n,
  minUnits = 0n,
  zapOut = false,
  notAfterHeight,
  payoutTo,
}) {
  const payout = enc.encode(payoutTo ?? '')
  if (payout.length < 1) throw new Error('a withdrawal must name where the Monero goes')
  if (payout.length > 255) throw new Error('payout address is longer than 255 bytes')
  if (BigInt(shares) <= 0n) throw new Error('a withdrawal must remove at least one share')
  if (notAfterHeight === undefined || notAfterHeight === null || BigInt(notAfterHeight) <= 0n) {
    throw new Error('a withdrawal must carry an expiry height')
  }
  const bodyLen = 32 * 3 + 8 + 32 + 8 + 8 + 1 + 8 + 1 + payout.length
  const out = header(OPCODE.LP_REMOVE, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(assetId, 32, 'assetId'))
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(lpRho, 32, 'lpRho'))
  w.u64(shares)
  w.bytes(assertFixed(newRho, 32, 'newRho'))
  w.u64(minAtomic)
  w.u64(minUnits)
  w.bytes(new Uint8Array([zapOut ? 1 : 0]))
  w.u64(notAfterHeight)
  w.str(payoutTo, 'payout address')
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

const needExpiry = (v, what) => {
  if (v === undefined || v === null || BigInt(v) <= 0n) throw new Error(`${what} must carry an expiry height`)
}

const assertPath = (assets, min, max, what) => {
  if (!Array.isArray(assets) || assets.length < min || assets.length > max) {
    throw new Error(`${what} must name between ${min} and ${max} coins`)
  }
  const seen = new Set()
  for (const a of assets) {
    assertFixed(a, 32, 'route assetId')
    const k = hex(a)
    if (seen.has(k)) throw new Error(`${what} names the same coin twice`)
    seen.add(k)
  }
}

/**
 * ROUTE_ORDER - buy through coin-coin pools with XMR (docs/pairs.md). Like an
 * ORDER, the book answers with a subaddress and paying it places the order.
 * `assets` is the coins the XMR passes through: [A] buys A in its XMR pool,
 * [A, B] then swaps A for B in the A-B pair, [A, B, C] once more for C. The
 * final coin becomes a note named `rho`. `minUnitsOut` is the one price limit
 * for the whole route: fewer final units than that and the XMR is refunded,
 * less only the network fee, to `refundTo`, which is mandatory.
 *
 * body: buyerPk(32) rho(32) minUnitsOut(u64) notAfterHeight(u64) n(u8)
 *       assets(n*32) refundTo(len+bytes)
 */
export function encodeRouteOrderBody({ buyerPk, rho, assets, minUnitsOut, notAfterHeight, refundTo }) {
  const refund = enc.encode(refundTo ?? '')
  if (refund.length < 1) throw new Error('a route order must carry a refund address')
  if (refund.length > 255) throw new Error('refund address is longer than 255 bytes')
  needExpiry(notAfterHeight, 'a route order')
  assertPath(assets, 1, MAX_ROUTE_SWAPS, 'a route order')
  const bodyLen = 32 + 32 + 8 + 8 + 1 + 32 * assets.length + 1 + refund.length
  const out = header(OPCODE.ROUTE_ORDER, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(buyerPk, 32, 'buyerPk'))
  w.bytes(assertFixed(rho, 32, 'rho'))
  w.u64(minUnitsOut ?? 0n)
  w.u64(notAfterHeight)
  w.bytes(new Uint8Array([assets.length]))
  for (const a of assets) w.bytes(a)
  w.str(refundTo, 'refund address')
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * PAIR_SWAP - swap a whole note of coin assets[0] along coin-coin pools into
 * the last coin of `assets` (2 to MAX_ROUTE_SWAPS + 1 coins). The note is
 * spent; the output becomes a note named `newRho`. `minUnitsOut` is the price
 * limit for the whole route; `notAfterHeight` is mandatory.
 *
 * body: ownerPk(32) noteRho(32) noteValue(u64) spendMarker(32) newRho(32)
 *       minUnitsOut(u64) notAfterHeight(u64) n(u8) assets(n*32)
 */
export function encodePairSwapBody({ ownerPk, noteRho, noteValue, spendMarker, newRho, minUnitsOut, notAfterHeight, assets }) {
  needExpiry(notAfterHeight, 'a pair swap')
  assertPath(assets, 2, MAX_ROUTE_SWAPS + 1, 'a pair swap')
  if (BigInt(noteValue) <= 0n) throw new Error('a pair swap must spend a note')
  const bodyLen = 32 + 32 + 8 + 32 + 32 + 8 + 8 + 1 + 32 * assets.length
  const out = header(OPCODE.PAIR_SWAP, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(noteRho, 32, 'noteRho'))
  w.u64(noteValue)
  w.bytes(assertFixed(spendMarker, 32, 'spendMarker'))
  w.bytes(assertFixed(newRho, 32, 'newRho'))
  w.u64(minUnitsOut ?? 0n)
  w.u64(notAfterHeight)
  w.bytes(new Uint8Array([assets.length]))
  for (const a of assets) w.bytes(a)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * PAIR_LP_ADD - put two whole notes, one of each coin of a pair, into the
 * pair's pool. `pairId` fixes which coin is A (the lower asset id). Units the
 * shares did not need come back as change notes with derived identifiers.
 * Synchronous: no XMR moves, so there is no subaddress.
 *
 * body: ownerPk(32) pairId(32) lpRho(32) noteRhoA(32) noteValueA(u64)
 *       spendMarkerA(32) noteRhoB(32) noteValueB(u64) spendMarkerB(32)
 *       minShares(u64) notAfterHeight(u64)
 */
export function encodePairLpAddBody({ ownerPk, pairId, lpRho, noteRhoA, noteValueA, spendMarkerA, noteRhoB, noteValueB, spendMarkerB, minShares = 0n, notAfterHeight }) {
  needExpiry(notAfterHeight, 'a pair liquidity deposit')
  if (BigInt(noteValueA) <= 0n || BigInt(noteValueB) <= 0n) throw new Error('a pair deposit needs a note of each coin')
  const bodyLen = 32 * 7 + 8 * 4
  const out = header(OPCODE.PAIR_LP_ADD, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(pairId, 32, 'pairId'))
  w.bytes(assertFixed(lpRho, 32, 'lpRho'))
  w.bytes(assertFixed(noteRhoA, 32, 'noteRhoA'))
  w.u64(noteValueA)
  w.bytes(assertFixed(spendMarkerA, 32, 'spendMarkerA'))
  w.bytes(assertFixed(noteRhoB, 32, 'noteRhoB'))
  w.u64(noteValueB)
  w.bytes(assertFixed(spendMarkerB, 32, 'spendMarkerB'))
  w.u64(minShares)
  w.u64(notAfterHeight)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * PAIR_LP_REMOVE - withdraw shares from a pair position. Both sides come back
 * as notes, `newRhoA` and `newRhoB`, each usable once (a replay finds them
 * taken). Floors per side; `notAfterHeight` is mandatory.
 *
 * body: ownerPk(32) pairId(32) lpRho(32) shares(u64) newRhoA(32) newRhoB(32)
 *       minUnitsA(u64) minUnitsB(u64) notAfterHeight(u64)
 */
export function encodePairLpRemoveBody({ ownerPk, pairId, lpRho, shares, newRhoA, newRhoB, minUnitsA = 0n, minUnitsB = 0n, notAfterHeight }) {
  needExpiry(notAfterHeight, 'a pair withdrawal')
  if (BigInt(shares) <= 0n) throw new Error('a withdrawal must remove at least one share')
  if (hex(assertFixed(newRhoA, 32, 'newRhoA')) === hex(assertFixed(newRhoB, 32, 'newRhoB'))) {
    throw new Error('the two new note identifiers must differ')
  }
  const bodyLen = 32 * 3 + 8 + 32 * 2 + 8 * 3
  const out = header(OPCODE.PAIR_LP_REMOVE, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(pairId, 32, 'pairId'))
  w.bytes(assertFixed(lpRho, 32, 'lpRho'))
  w.u64(shares)
  w.bytes(newRhoA)
  w.bytes(newRhoB)
  w.u64(minUnitsA)
  w.u64(minUnitsB)
  w.u64(notAfterHeight)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

// ---------------------------------------------------------------- characters
//
// Backed characters (docs/backed-characters.md). Every op carries a random
// 32-byte nonce and a mandatory notAfterHeight, so no signature is a standing
// authorisation. There is deliberately NO transfer op: a character changes
// hands only through CHAR_BUY, which always pays the locked resale fees.

/**
 * CHAR_COLLECTION - a creator key opens a collection with its terms locked.
 * `artHash` is sha256 of the canonical art descriptor sent beside the op.
 *
 * body: creatorPk(32) nonce(32) artHash(32) mintPrice(u64) supply(u64)
 *       royaltyBps(u64) collectorBps(u64) backingBps(u64) notAfterHeight(u64)
 *       artKind(u8) name(len+bytes) refundTo(len+bytes)
 */
export function encodeCharCollectionBody({
  creatorPk,
  nonce,
  artHash,
  mintPrice,
  supply,
  royaltyBps = 0n,
  collectorBps = 0n,
  backingBps = 0n,
  notAfterHeight,
  artKind = CHAR_ART_KIND.SHARED,
  name,
  refundTo,
}) {
  needExpiry(notAfterHeight, 'a collection op')
  if (artKind !== CHAR_ART_KIND.SHARED && artKind !== CHAR_ART_KIND.UPLOAD) throw new Error('unknown art kind')
  const n = enc.encode(name ?? '')
  const r = enc.encode(refundTo ?? '')
  if (n.length < 1 || n.length > 255) throw new Error('a collection name is 1 to 255 bytes')
  if (r.length < 1 || r.length > 255) throw new Error('a collection op must carry a refund address')
  const bodyLen = 32 * 3 + 8 * 6 + 1 + 1 + n.length + 1 + r.length
  const out = header(OPCODE.CHAR_COLLECTION, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(creatorPk, 32, 'creatorPk'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.bytes(assertFixed(artHash, 32, 'artHash'))
  w.u64(mintPrice)
  w.u64(supply)
  w.u64(royaltyBps)
  w.u64(collectorBps)
  w.u64(backingBps)
  w.u64(notAfterHeight)
  w.bytes(new Uint8Array([artKind]))
  w.str(name, 'collection name')
  w.str(refundTo, 'refund address')
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * CHAR_MINT / CHAR_BUY - a deposit-funded order, like ORDER: the book answers
 * with a subaddress and paying it places the order. `subject` is the
 * collection id (mint) or the listing id (buy). `maxPrice` is the price limit
 * in atomic XMR; the refund address is mandatory.
 *
 * body: buyerPk(32) subject(32) nonce(32) maxPrice(u64) notAfterHeight(u64)
 *       refundTo(len+bytes)
 */
function encodeCharOrderLike(opcode, { buyerPk, subject, nonce, maxPrice, notAfterHeight, refundTo }) {
  needExpiry(notAfterHeight, 'a character order')
  const r = enc.encode(refundTo ?? '')
  if (r.length < 1 || r.length > 255) throw new Error('a character order must carry a refund address')
  if (BigInt(maxPrice ?? 0n) <= 0n) throw new Error('a character order must carry a price limit')
  const bodyLen = 32 * 3 + 8 * 2 + 1 + r.length
  const out = header(opcode, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(buyerPk, 32, 'buyerPk'))
  w.bytes(assertFixed(subject, 32, opcode === OPCODE.CHAR_MINT ? 'collectionId' : 'listingId'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(maxPrice)
  w.u64(notAfterHeight)
  w.str(refundTo, 'refund address')
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}
export const encodeCharMintBody = ({ collectionId, ...rest }) => encodeCharOrderLike(OPCODE.CHAR_MINT, { ...rest, subject: collectionId })
export const encodeCharBuyBody = ({ listingId, ...rest }) => encodeCharOrderLike(OPCODE.CHAR_BUY, { ...rest, subject: listingId })

/**
 * CHAR_LIST - the owner offers a character at a fixed price. `expiresHeight`
 * 0 means the listing stays until delisted or sold. The listing's id is this
 * op's signed digest, so a replay names the same listing and is refused.
 *
 * body: ownerPk(32) characterId(32) nonce(32) price(u64) expiresHeight(u64)
 *       notAfterHeight(u64) payoutTo(len+bytes)
 */
export function encodeCharListBody({ ownerPk, characterId, nonce, price, expiresHeight = 0n, notAfterHeight, payoutTo, minPayout }) {
  needExpiry(notAfterHeight, 'a listing')
  const p = enc.encode(payoutTo ?? '')
  if (p.length < 1 || p.length > 255) throw new Error('a listing must name where the Monero goes')
  if (BigInt(price ?? 0n) <= 0n) throw new Error('a listing must carry a price')
  const bodyLen = 32 * 3 + 8 * 3 + 1 + p.length + (minPayout === undefined ? 0 : 8)
  const out = header(OPCODE.CHAR_LIST, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(characterId, 32, 'characterId'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(price)
  w.u64(expiresHeight)
  w.u64(notAfterHeight)
  w.str(payoutTo, 'payout address')
  if (minPayout !== undefined) w.u64(minPayout)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/** CHAR_DELIST - body: ownerPk(32) listingId(32) nonce(32) notAfterHeight(u64) */
export function encodeCharDelistBody({ ownerPk, listingId, nonce, notAfterHeight }) {
  needExpiry(notAfterHeight, 'a delisting')
  const bodyLen = 32 * 3 + 8
  const out = header(OPCODE.CHAR_DELIST, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(listingId, 32, 'listingId'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(notAfterHeight)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * CHAR_REWARD_CLAIM / CHAR_CREATOR_CLAIM - CLAIM's exact layout and rules
 * with the collection id in the assetId slot, under their own opcodes, so no
 * claim of one kind can be read as another.
 */
export const encodeCharRewardClaimBody = ({ collectionId, ...rest }) => encodeClaimLike(OPCODE.CHAR_REWARD_CLAIM, { ...rest, assetId: collectionId })
export const encodeCharCreatorClaimBody = ({ collectionId, ...rest }) => encodeClaimLike(OPCODE.CHAR_CREATOR_CLAIM, { ...rest, assetId: collectionId })

/**
 * LINKS_UPDATE - the market's current creator replaces its published links.
 * Every op carries the whole set: an empty string removes that link. The
 * strings are the canonical links themselves, so the signature covers
 * exactly what is stored and shown; the book refuses any value that is not
 * already in canonical form. Art is not in this op: art stays locked.
 *
 * body: assetId(32) ownerPk(32) nonce(32) notAfterHeight(u64)
 *       website(len+bytes) x(len+bytes) telegram(len+bytes) github(len+bytes)
 */
export function encodeLinksUpdateBody({ assetId, ownerPk, nonce, notAfterHeight, links = {} }) {
  needExpiry(notAfterHeight, 'a links update')
  const strs = LINKS_UPDATE_FIELDS.map((k) => enc.encode(links[k] ?? ''))
  for (const [i, s] of strs.entries()) if (s.length > 255) throw new Error(`the ${LINKS_UPDATE_FIELDS[i]} link is longer than 255 bytes`)
  const bodyLen = 32 * 3 + 8 + strs.reduce((n, s) => n + 1 + s.length, 0)
  const out = header(OPCODE.LINKS_UPDATE, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(assetId, 32, 'assetId'))
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(notAfterHeight)
  for (const k of LINKS_UPDATE_FIELDS) w.str(links[k] ?? '', `${k} link`)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * AUTOCOMPOUND_SET - the share (0-100%) of what one position earns that is
 * added back to it automatically. A fixed length, single-use nonce,
 * mandatory expiry.
 *
 * body: ownerPk(32) targetKind(1) target(32) pct(1) nonce(32) notAfterHeight(u64)
 */
export function encodeAutocompoundSetBody({ ownerPk, targetKind, target, pct, nonce, notAfterHeight }) {
  needExpiry(notAfterHeight, 'an auto-compound setting')
  if (!AUTOCOMPOUND_KINDS.has(targetKind)) throw new Error('an auto-compound setting names a pair position, a Liquid NFT or a launchpad pool position')
  if (!Number.isInteger(pct) || pct < 0 || pct > 100) throw new Error('the auto-compound share is a whole percent from 0 to 100')
  const bodyLen = 32 + 1 + 32 + 1 + 32 + 8
  const out = header(OPCODE.AUTOCOMPOUND_SET, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(new Uint8Array([targetKind]))
  w.bytes(assertFixed(target, 32, 'target'))
  w.bytes(new Uint8Array([pct]))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(notAfterHeight)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * A resting terminal order binds a complete signed execution op by SHA-256.
 * The server separately verifies that inner op, its owner/venue/limits/expiry.
 * body: owner(32), nonce(32), trigger kind(1), trigger price(u64),
 *       expiry(u64), signed execution hash(32).
 */
export function encodeTerminalOrderBody({ ownerPk, nonce, triggerKind, triggerPriceAtomic, notAfterHeight, executionHash }) {
  needExpiry(notAfterHeight, 'a terminal order')
  if (!TERMINAL_TRIGGERS.has(triggerKind)) throw new Error('unknown terminal trigger kind')
  if (BigInt(triggerPriceAtomic ?? 0n) <= 0n) throw new Error('a terminal order must carry a positive trigger price')
  const bodyLen = 113
  const out = header(OPCODE.TERMINAL_ORDER, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.bytes(new Uint8Array([triggerKind]))
  w.u64(triggerPriceAtomic)
  w.u64(notAfterHeight)
  w.bytes(assertFixed(executionHash, 32, 'executionHash'))
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/** Cancellation is owner-signed and names the exact resting order. */
export function encodeTerminalCancelBody({ ownerPk, orderId, nonce, notAfterHeight }) {
  needExpiry(notAfterHeight, 'a terminal cancellation')
  const bodyLen = 104
  const out = header(OPCODE.TERMINAL_CANCEL, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(orderId, 32, 'orderId'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(notAfterHeight)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/** Set once at startup by both sides so encoders do not each take a network arg. */
export const ORDER_NETWORK = { value: 2 }

export function setNetworkByte(byte) {
  if (!Number.isInteger(byte) || byte < 1 || byte > 4) {
    throw new Error(
      'network byte must be 1 (mainnet), 2 (stagenet), 3 (testnet) or 4 (regtest)',
    )
  }
  ORDER_NETWORK.value = byte
}

/** Parse and structurally validate an op. Does NOT check the signature. */
export function decodeOp(bytes, expectedNetwork) {
  if (!(bytes instanceof Uint8Array)) throw new Error('op must be bytes')
  if (bytes.length < HEADER_LEN + SIG_LEN) throw new Error('op is too short to be valid')
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== MAGIC[i]) throw new Error('not an XPAD op')
  }
  if (bytes[4] !== VERSION) throw new Error(`unsupported op version ${bytes[4]}`)
  const network = bytes[5]
  if (expectedNetwork !== undefined && network !== expectedNetwork) {
    throw new Error(
      `op is for network ${network} but this book settles on network ${expectedNetwork}`,
    )
  }
  const opcode = bytes[6]
  const bodyLen = bytes.length - HEADER_LEN - SIG_LEN
  const body = bytes.subarray(HEADER_LEN, HEADER_LEN + bodyLen)
  const signature = bytes.subarray(HEADER_LEN + bodyLen)

  let fields
  let signerPk
  if (opcode === OPCODE.ORDER) {
    if (bodyLen < 32 + 32 + 32 + 8 + 1) throw new Error('order body is truncated')
    const refundLen = body[104]
    if (bodyLen !== 105 + refundLen && bodyLen !== 106 + refundLen) throw new Error('order refund address length is wrong')
    fields = {
      assetId: body.slice(0, 32),
      buyerPk: body.slice(32, 64),
      rho: body.slice(64, 96),
      maxPricePerUnit: readU64be(body, 96),
      refundTo: dec.decode(body.subarray(105, 105 + refundLen)),
      venue: readVenue(body, bodyLen, 105 + refundLen, 'order body'),
    }
    signerPk = fields.buyerPk
  } else if (opcode === OPCODE.EXIT) {
    if (bodyLen < 161) throw new Error('exit body is truncated')
    const payoutLen = body[160]
    if (bodyLen !== 161 + payoutLen && bodyLen !== 162 + payoutLen) throw new Error('exit payout address length is wrong')
    if (payoutLen === 0) throw new Error('an exit must name where the Monero goes')
    fields = {
      assetId: body.slice(0, 32),
      value: readU64be(body, 32),
      ownerPk: body.slice(40, 72),
      rho: body.slice(72, 104),
      unitsToSell: readU64be(body, 104),
      minProceeds: readU64be(body, 112),
      spendMarker: body.slice(120, 152),
      notAfterHeight: readU64be(body, 152),
      payoutTo: dec.decode(body.subarray(161, 161 + payoutLen)),
      venue: readVenue(body, bodyLen, 161 + payoutLen, 'exit body'),
    }
    signerPk = fields.ownerPk
  } else if (
    opcode === OPCODE.CLAIM ||
    opcode === OPCODE.CREATOR_CLAIM ||
    opcode === OPCODE.CHAR_REWARD_CLAIM ||
    opcode === OPCODE.CHAR_CREATOR_CLAIM
  ) {
    if (bodyLen < 113) throw new Error('claim body is truncated')
    const payoutLen = body[112]
    if (bodyLen !== 113 + payoutLen) throw new Error('claim payout address length is wrong')
    if (payoutLen === 0) throw new Error('a claim must name where the Monero goes')
    fields = {
      assetId: body.slice(0, 32),
      ownerPk: body.slice(32, 64),
      nonce: body.slice(64, 96),
      minProceeds: readU64be(body, 96),
      notAfterHeight: readU64be(body, 104),
      payoutTo: dec.decode(body.subarray(113, 113 + payoutLen)),
    }
    if (fields.notAfterHeight === 0n) throw new Error('a claim must carry an expiry height')
    if (opcode === OPCODE.CHAR_REWARD_CLAIM || opcode === OPCODE.CHAR_CREATOR_CLAIM) fields.collectionId = fields.assetId
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.LP_ADD) {
    if (bodyLen < 185) throw new Error('liquidity deposit body is truncated')
    const refundLen = body[184]
    if (bodyLen !== 185 + refundLen) throw new Error('liquidity deposit refund address length is wrong')
    fields = {
      assetId: body.slice(0, 32),
      ownerPk: body.slice(32, 64),
      lpRho: body.slice(64, 96),
      noteRho: body.slice(96, 128),
      noteValue: readU64be(body, 128),
      spendMarker: body.slice(136, 168),
      minShares: readU64be(body, 168),
      notAfterHeight: readU64be(body, 176),
      refundTo: dec.decode(body.subarray(185, 185 + refundLen)),
    }
    if (fields.notAfterHeight === 0n) throw new Error('a liquidity deposit must carry an expiry height')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.LP_REMOVE) {
    if (bodyLen < 162) throw new Error('withdrawal body is truncated')
    const payoutLen = body[161]
    if (bodyLen !== 162 + payoutLen) throw new Error('withdrawal payout address length is wrong')
    if (payoutLen === 0) throw new Error('a withdrawal must name where the Monero goes')
    if (body[152] > 1) throw new Error('withdrawal zap flag must be 0 or 1')
    fields = {
      assetId: body.slice(0, 32),
      ownerPk: body.slice(32, 64),
      lpRho: body.slice(64, 96),
      shares: readU64be(body, 96),
      newRho: body.slice(104, 136),
      minAtomic: readU64be(body, 136),
      minUnits: readU64be(body, 144),
      zapOut: body[152] === 1,
      notAfterHeight: readU64be(body, 153),
      payoutTo: dec.decode(body.subarray(162, 162 + payoutLen)),
    }
    if (fields.shares === 0n) throw new Error('a withdrawal must remove at least one share')
    if (fields.notAfterHeight === 0n) throw new Error('a withdrawal must carry an expiry height')
    signerPk = fields.ownerPk
  } else if (CREATOR_TRANSFER_OPCODES.includes(opcode)) {
    if (bodyLen !== 136) throw new Error('creator transfer body has the wrong length')
    fields = {
      assetId: body.slice(0, 32),
      ownerPk: body.slice(32, 64),
      subject: body.slice(64, 96),
      nonce: body.slice(96, 128),
      notAfterHeight: readU64be(body, 128),
    }
    if (opcode === OPCODE.CREATOR_TRANSFER_OFFER) fields.newCreatorPk = fields.subject
    else fields.offerId = fields.subject
    if (fields.notAfterHeight === 0n) throw new Error('a creator transfer op must carry an expiry height')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.REFERRAL_BIND) {
    if (bodyLen !== 104) throw new Error('referral binding body has the wrong length')
    fields = {
      referredPk: body.slice(0, 32),
      referrerPk: body.slice(32, 64),
      nonce: body.slice(64, 96),
      notAfterHeight: readU64be(body, 96),
    }
    if (fields.notAfterHeight === 0n) throw new Error('a referral binding must carry an expiry height')
    signerPk = fields.referredPk
  } else if (opcode === OPCODE.REFERRAL_CLAIM) {
    if (bodyLen < 81) throw new Error('referral claim body is truncated')
    const payoutLen = body[80]
    if (bodyLen !== 81 + payoutLen) throw new Error('referral claim payout address length is wrong')
    if (payoutLen === 0) throw new Error('a claim must name where the Monero goes')
    fields = {
      ownerPk: body.slice(0, 32),
      nonce: body.slice(32, 64),
      minProceeds: readU64be(body, 64),
      notAfterHeight: readU64be(body, 72),
      payoutTo: dec.decode(body.subarray(81, 81 + payoutLen)),
    }
    if (fields.notAfterHeight === 0n) throw new Error('a claim must carry an expiry height')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.ROUTE_ORDER) {
    if (bodyLen < 82) throw new Error('route order body is truncated')
    const n = body[80]
    if (n < 1 || n > MAX_ROUTE_SWAPS) throw new Error(`a route order must name between 1 and ${MAX_ROUTE_SWAPS} coins`)
    const at = 81 + 32 * n
    if (bodyLen < at + 1) throw new Error('route order body is truncated')
    const refundLen = body[at]
    if (bodyLen !== at + 1 + refundLen) throw new Error('route order refund address length is wrong')
    if (refundLen === 0) throw new Error('a route order must carry a refund address')
    fields = {
      buyerPk: body.slice(0, 32),
      rho: body.slice(32, 64),
      minUnitsOut: readU64be(body, 64),
      notAfterHeight: readU64be(body, 72),
      assets: Array.from({ length: n }, (_, i) => body.slice(81 + 32 * i, 113 + 32 * i)),
      refundTo: dec.decode(body.subarray(at + 1, at + 1 + refundLen)),
    }
    if (fields.notAfterHeight === 0n) throw new Error('a route order must carry an expiry height')
    if (new Set(fields.assets.map(hex)).size !== n) throw new Error('a route order names the same coin twice')
    signerPk = fields.buyerPk
  } else if (opcode === OPCODE.PAIR_SWAP) {
    if (bodyLen < 153) throw new Error('pair swap body is truncated')
    const n = body[152]
    if (n < 2 || n > MAX_ROUTE_SWAPS + 1) throw new Error(`a pair swap must name between 2 and ${MAX_ROUTE_SWAPS + 1} coins`)
    if (bodyLen !== 153 + 32 * n) throw new Error('pair swap body has the wrong length')
    fields = {
      ownerPk: body.slice(0, 32),
      noteRho: body.slice(32, 64),
      noteValue: readU64be(body, 64),
      spendMarker: body.slice(72, 104),
      newRho: body.slice(104, 136),
      minUnitsOut: readU64be(body, 136),
      notAfterHeight: readU64be(body, 144),
      assets: Array.from({ length: n }, (_, i) => body.slice(153 + 32 * i, 185 + 32 * i)),
    }
    if (fields.notAfterHeight === 0n) throw new Error('a pair swap must carry an expiry height')
    if (fields.noteValue === 0n) throw new Error('a pair swap must spend a note')
    if (new Set(fields.assets.map(hex)).size !== n) throw new Error('a pair swap names the same coin twice')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.PAIR_LP_ADD) {
    if (bodyLen !== 256) throw new Error('pair deposit body has the wrong length')
    fields = {
      ownerPk: body.slice(0, 32),
      pairId: body.slice(32, 64),
      lpRho: body.slice(64, 96),
      noteRhoA: body.slice(96, 128),
      noteValueA: readU64be(body, 128),
      spendMarkerA: body.slice(136, 168),
      noteRhoB: body.slice(168, 200),
      noteValueB: readU64be(body, 200),
      spendMarkerB: body.slice(208, 240),
      minShares: readU64be(body, 240),
      notAfterHeight: readU64be(body, 248),
    }
    if (fields.notAfterHeight === 0n) throw new Error('a pair liquidity deposit must carry an expiry height')
    if (fields.noteValueA === 0n || fields.noteValueB === 0n) throw new Error('a pair deposit needs a note of each coin')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.PAIR_LP_REMOVE) {
    if (bodyLen !== 192) throw new Error('pair withdrawal body has the wrong length')
    fields = {
      ownerPk: body.slice(0, 32),
      pairId: body.slice(32, 64),
      lpRho: body.slice(64, 96),
      shares: readU64be(body, 96),
      newRhoA: body.slice(104, 136),
      newRhoB: body.slice(136, 168),
      minUnitsA: readU64be(body, 168),
      minUnitsB: readU64be(body, 176),
      notAfterHeight: readU64be(body, 184),
    }
    if (fields.shares === 0n) throw new Error('a withdrawal must remove at least one share')
    if (fields.notAfterHeight === 0n) throw new Error('a pair withdrawal must carry an expiry height')
    if (hex(fields.newRhoA) === hex(fields.newRhoB)) throw new Error('the two new note identifiers must differ')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.CHAR_COLLECTION) {
    const fixed = 32 * 3 + 8 * 6 + 1
    if (bodyLen < fixed + 2) throw new Error('collection body is truncated')
    const nameLen = body[fixed]
    const at = fixed + 1 + nameLen
    if (bodyLen < at + 1) throw new Error('collection body is truncated')
    const refundLen = body[at]
    if (bodyLen !== at + 1 + refundLen) throw new Error('collection refund address length is wrong')
    if (nameLen === 0) throw new Error('a collection needs a name')
    if (refundLen === 0) throw new Error('a collection op must carry a refund address')
    fields = {
      creatorPk: body.slice(0, 32),
      nonce: body.slice(32, 64),
      artHash: body.slice(64, 96),
      mintPrice: readU64be(body, 96),
      supply: readU64be(body, 104),
      royaltyBps: readU64be(body, 112),
      collectorBps: readU64be(body, 120),
      backingBps: readU64be(body, 128),
      notAfterHeight: readU64be(body, 136),
      artKind: body[144],
      name: dec.decode(body.subarray(fixed + 1, at)),
      refundTo: dec.decode(body.subarray(at + 1, at + 1 + refundLen)),
    }
    if (fields.notAfterHeight === 0n) throw new Error('a collection op must carry an expiry height')
    if (fields.artKind !== CHAR_ART_KIND.SHARED && fields.artKind !== CHAR_ART_KIND.UPLOAD) throw new Error('unknown art kind')
    signerPk = fields.creatorPk
  } else if (opcode === OPCODE.CHAR_MINT || opcode === OPCODE.CHAR_BUY) {
    if (bodyLen < 113) throw new Error('character order body is truncated')
    const refundLen = body[112]
    if (bodyLen !== 113 + refundLen) throw new Error('character order refund address length is wrong')
    if (refundLen === 0) throw new Error('a character order must carry a refund address')
    fields = {
      buyerPk: body.slice(0, 32),
      subject: body.slice(32, 64),
      nonce: body.slice(64, 96),
      maxPrice: readU64be(body, 96),
      notAfterHeight: readU64be(body, 104),
      refundTo: dec.decode(body.subarray(113, 113 + refundLen)),
    }
    if (opcode === OPCODE.CHAR_MINT) fields.collectionId = fields.subject
    else fields.listingId = fields.subject
    if (fields.notAfterHeight === 0n) throw new Error('a character order must carry an expiry height')
    if (fields.maxPrice === 0n) throw new Error('a character order must carry a price limit')
    signerPk = fields.buyerPk
  } else if (opcode === OPCODE.CHAR_LIST) {
    if (bodyLen < 121) throw new Error('listing body is truncated')
    const payoutLen = body[120]
    if (bodyLen !== 121 + payoutLen && bodyLen !== 129 + payoutLen) throw new Error('listing payout address length is wrong')
    if (payoutLen === 0) throw new Error('a listing must name where the Monero goes')
    fields = {
      ownerPk: body.slice(0, 32),
      characterId: body.slice(32, 64),
      nonce: body.slice(64, 96),
      price: readU64be(body, 96),
      expiresHeight: readU64be(body, 104),
      notAfterHeight: readU64be(body, 112),
      payoutTo: dec.decode(body.subarray(121, 121 + payoutLen)),
      ...(bodyLen === 129 + payoutLen ? { minPayout: readU64be(body, 121 + payoutLen) } : {}),
    }
    if (fields.notAfterHeight === 0n) throw new Error('a listing must carry an expiry height')
    if (fields.price === 0n) throw new Error('a listing must carry a price')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.CHAR_DELIST) {
    if (bodyLen !== 104) throw new Error('delisting body has the wrong length')
    fields = {
      ownerPk: body.slice(0, 32),
      listingId: body.slice(32, 64),
      nonce: body.slice(64, 96),
      notAfterHeight: readU64be(body, 96),
    }
    if (fields.notAfterHeight === 0n) throw new Error('a delisting must carry an expiry height')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.LINKS_UPDATE) {
    if (bodyLen < 104 + LINKS_UPDATE_FIELDS.length) throw new Error('links update body is truncated')
    const links = {}
    let at = 104
    for (const k of LINKS_UPDATE_FIELDS) {
      if (at >= bodyLen) throw new Error('links update body is truncated')
      const n = body[at]
      if (at + 1 + n > bodyLen) throw new Error(`links update ${k} length is wrong`)
      links[k] = dec.decode(body.subarray(at + 1, at + 1 + n))
      at += 1 + n
    }
    if (at !== bodyLen) throw new Error('links update body has trailing bytes')
    fields = {
      assetId: body.slice(0, 32),
      ownerPk: body.slice(32, 64),
      nonce: body.slice(64, 96),
      notAfterHeight: readU64be(body, 96),
      links,
    }
    if (fields.notAfterHeight === 0n) throw new Error('a links update must carry an expiry height')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.TERMINAL_ORDER) {
    if (bodyLen !== 113) throw new Error('terminal order body has the wrong length')
    fields = { ownerPk: body.slice(0, 32), nonce: body.slice(32, 64), triggerKind: body[64],
      triggerPriceAtomic: readU64be(body, 65), notAfterHeight: readU64be(body, 73), executionHash: body.slice(81, 113) }
    if (!TERMINAL_TRIGGERS.has(fields.triggerKind)) throw new Error('unknown terminal trigger kind')
    if (fields.triggerPriceAtomic === 0n) throw new Error('a terminal order must carry a positive trigger price')
    if (fields.notAfterHeight === 0n) throw new Error('a terminal order must carry an expiry height')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.TERMINAL_CANCEL) {
    if (bodyLen !== 104) throw new Error('terminal cancellation body has the wrong length')
    fields = { ownerPk: body.slice(0, 32), orderId: body.slice(32, 64), nonce: body.slice(64, 96), notAfterHeight: readU64be(body, 96) }
    if (fields.notAfterHeight === 0n) throw new Error('a terminal cancellation must carry an expiry height')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.AUTOCOMPOUND_SET) {
    if (bodyLen !== 106) throw new Error('auto-compound setting body has the wrong length')
    fields = {
      ownerPk: body.slice(0, 32),
      targetKind: body[32],
      target: body.slice(33, 65),
      pct: body[65],
      nonce: body.slice(66, 98),
      notAfterHeight: readU64be(body, 98),
    }
    if (!AUTOCOMPOUND_KINDS.has(fields.targetKind)) throw new Error('unknown auto-compound target kind')
    if (fields.pct > 100) throw new Error('the auto-compound share is at most 100%')
    if (fields.notAfterHeight === 0n) throw new Error('an auto-compound setting must carry an expiry height')
    signerPk = fields.ownerPk
  } else if (opcode === RETIRED_OPCODE.CLAIM_V1) {
    throw new Error(
      'this claim format is retired: it had no nonce and no expiry, so one signature paid out for ever. Sign a new claim.',
    )
  } else if (BALANCE_OPCODES.includes(opcode)) {
    ;({ fields, signerPk } = decodeBalanceBody(opcode, body, bodyLen))
  } else {
    throw new Error(`unknown opcode ${opcode}`)
  }

  return { opcode, network, bodyLen, body, signature, signerPk, fields, raw: bytes }
}

// ---------------------------------------------------------------- balances
//
// In-app XMR balances and wallet-to-wallet transfers (docs/balances.md). Every
// op below carries a mandatory expiry; the ones that name no note also carry
// a single-use nonce.
//
//   BALANCE_DEPOSIT   balancePk(32) nonce(32) notAfterHeight(u64) refundTo(len+bytes, optional)
//   BALANCE_BUY       balancePk(32) assetId(32) notePk(32) rho(32) spendAtomic(u64)
//                     maxPricePerUnit(u64, > 0) nonce(32) notAfterHeight(u64)
//   BALANCE_SELL      ownerPk(32) assetId(32) rho(32) value(u64) minProceeds(u64)
//                     spendMarker(32) balancePk(32) notAfterHeight(u64)
//   BALANCE_WITHDRAW  balancePk(32) nonce(32) amountAtomic(u64) minPayout(u64)
//                     notAfterHeight(u64) payoutTo(len+bytes, required)
//   TRANSFER          kind(1) flags(1) fromPk(32) toPk(32) subject(32) ref(32) newRef(32)
//                     amount(u64) nonce(32) notAfterHeight(u64) payerPk(32)
//                     recoveryTo(len+bytes) toSig(64) payerSig(64)
//   BALANCE_LAUNCH    balancePk(32) assetId(32) payAtomic(u64, the exact fee + seed due)
//                     notePk(32) rho(32) spendAtomic(u64, 0 = no first buy)
//                     maxPricePerUnit(u64, > 0 when spendAtomic > 0) nonce(32) notAfterHeight(u64)
//
// TRANSFER is signed three ways: the outer signature by fromPk (as every op),
// and inside the body a cosignature by toPk (the receiving key consents) and,
// when payerPk is not all zeros, by payerPk (the balance that pays a royalty).
// A cosignature covers sha256(COSIGN_DOMAIN || role || header || body up to
// the two cosignatures); the outer signature covers the cosignatures too.

export const BALANCE_OPCODES = [OPCODE.BALANCE_DEPOSIT, OPCODE.BALANCE_BUY, OPCODE.BALANCE_SELL, OPCODE.BALANCE_WITHDRAW, OPCODE.TRANSFER, OPCODE.BALANCE_LAUNCH]
export const TRANSFER_KIND = Object.freeze({ XMR: 1, NOTE: 2, LP: 3, NFT: 4 })
export const TRANSFER_FLAG = Object.freeze({ TO_OTHER: 1 })
export const COSIGN_DOMAIN = 'XPAD-COSIGN-V1'
export const COSIGN_ROLE = Object.freeze({ TO: 1, PAYER: 2 })
const isZero = (b) => b.every((x) => x === 0)

const needExpiryBal = (h, what) => {
  if (BigInt(h ?? 0n) === 0n) throw new Error(`${what} must carry an expiry height`)
}

export function encodeBalanceDepositBody({ balancePk, nonce, notAfterHeight, refundTo }) {
  needExpiryBal(notAfterHeight, 'a balance deposit')
  const refund = enc.encode(refundTo ?? '')
  if (refund.length > 255) throw new Error('refund address is longer than 255 bytes')
  const bodyLen = 32 + 32 + 8 + 1 + refund.length
  const out = header(OPCODE.BALANCE_DEPOSIT, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(balancePk, 32, 'balancePk'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(notAfterHeight)
  w.str(refundTo ?? '', 'refund address')
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

export function encodeBalanceBuyBody({ balancePk, assetId, notePk, rho, spendAtomic, maxPricePerUnit, nonce, notAfterHeight, venue }) {
  needExpiryBal(notAfterHeight, 'a balance buy')
  if (BigInt(maxPricePerUnit ?? 0n) === 0n) throw new Error('a balance buy must carry a price limit')
  if (BigInt(spendAtomic ?? 0n) === 0n) throw new Error('a balance buy must spend something')
  const tail = venueTail(venue)
  const bodyLen = 32 * 4 + 8 + 8 + 32 + 8 + tail.length
  const out = header(OPCODE.BALANCE_BUY, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(balancePk, 32, 'balancePk'))
  w.bytes(assertFixed(assetId, 32, 'assetId'))
  w.bytes(assertFixed(notePk, 32, 'notePk'))
  w.bytes(assertFixed(rho, 32, 'rho'))
  w.u64(spendAtomic)
  w.u64(maxPricePerUnit)
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(notAfterHeight)
  w.bytes(tail)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

export function encodeBalanceSellBody({ ownerPk, assetId, rho, value, minProceeds = 0n, spendMarker, balancePk, notAfterHeight, venue, terminalNonce }) {
  needExpiryBal(notAfterHeight, 'a balance sell')
  const tail = venueTail(venue)
  const intent = terminalNonce === undefined ? new Uint8Array(0) : assertFixed(terminalNonce,32,'terminalNonce')
  if (intent.length && venue !== 'terminal') throw new Error('a terminal execution nonce requires terminal venue')
  const bodyLen = 32 * 3 + 8 + 8 + 32 + 32 + 8 + tail.length + intent.length
  const out = header(OPCODE.BALANCE_SELL, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(ownerPk, 32, 'ownerPk'))
  w.bytes(assertFixed(assetId, 32, 'assetId'))
  w.bytes(assertFixed(rho, 32, 'rho'))
  w.u64(value)
  w.u64(minProceeds)
  w.bytes(assertFixed(spendMarker, 32, 'spendMarker'))
  w.bytes(assertFixed(balancePk, 32, 'balancePk'))
  w.u64(notAfterHeight)
  w.bytes(tail)
  w.bytes(intent)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

export function encodeBalanceWithdrawBody({ balancePk, nonce, amountAtomic, minPayout = 0n, notAfterHeight, payoutTo }) {
  needExpiryBal(notAfterHeight, 'a withdrawal')
  if (BigInt(amountAtomic ?? 0n) === 0n) throw new Error('a withdrawal must take something')
  const payout = enc.encode(payoutTo ?? '')
  if (payout.length < 1) throw new Error('a withdrawal must name where the Monero goes')
  if (payout.length > 255) throw new Error('payout address is longer than 255 bytes')
  const bodyLen = 32 + 32 + 8 + 8 + 8 + 1 + payout.length
  const out = header(OPCODE.BALANCE_WITHDRAW, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(balancePk, 32, 'balancePk'))
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(amountAtomic)
  w.u64(minPayout)
  w.u64(notAfterHeight)
  w.str(payoutTo, 'payout address')
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

export function encodeBalanceLaunchBody({ balancePk, assetId, payAtomic = 0n, notePk, rho, spendAtomic = 0n, maxPricePerUnit = 0n, nonce, notAfterHeight }) {
  needExpiryBal(notAfterHeight, 'a launch from a balance')
  if (BigInt(spendAtomic ?? 0n) > 0n && BigInt(maxPricePerUnit ?? 0n) === 0n) throw new Error('a first buy from a balance must carry a price limit')
  const bodyLen = 32 * 2 + 8 + 32 * 2 + 8 + 8 + 32 + 8
  const out = header(OPCODE.BALANCE_LAUNCH, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(assertFixed(balancePk, 32, 'balancePk'))
  w.bytes(assertFixed(assetId, 32, 'assetId'))
  w.u64(payAtomic)
  w.bytes(assertFixed(notePk, 32, 'notePk'))
  w.bytes(assertFixed(rho, 32, 'rho'))
  w.u64(spendAtomic)
  w.u64(maxPricePerUnit)
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(notAfterHeight)
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/**
 * TRANSFER, unsigned and without cosignatures. Fill the cosignatures with
 * setTransferCosig (each over transferCosignPayload), then sign the whole op
 * with the fromPk key like any other op.
 */
export function encodeTransferBody({ kind, toOther = false, fromPk, toPk, subject = ZERO32, ref = ZERO32, newRef = ZERO32, amount = 0n, nonce, notAfterHeight, payerPk = ZERO32, recoveryTo = '' }) {
  needExpiryBal(notAfterHeight, 'a transfer')
  if (!Object.values(TRANSFER_KIND).includes(kind)) throw new Error('unknown transfer kind')
  const rec = enc.encode(recoveryTo ?? '')
  if (rec.length > 255) throw new Error('recovery address is longer than 255 bytes')
  const bodyLen = 2 + 32 * 5 + 8 + 32 + 8 + 32 + 1 + rec.length + 128
  const out = header(OPCODE.TRANSFER, ORDER_NETWORK.value, bodyLen)
  const w = new Writer(bodyLen)
  w.bytes(new Uint8Array([kind, toOther ? TRANSFER_FLAG.TO_OTHER : 0]))
  w.bytes(assertFixed(fromPk, 32, 'fromPk'))
  w.bytes(assertFixed(toPk, 32, 'toPk'))
  w.bytes(assertFixed(subject, 32, 'subject'))
  w.bytes(assertFixed(ref, 32, 'ref'))
  w.bytes(assertFixed(newRef, 32, 'newRef'))
  w.u64(amount)
  w.bytes(assertFixed(nonce, 32, 'nonce'))
  w.u64(notAfterHeight)
  w.bytes(assertFixed(payerPk, 32, 'payerPk'))
  w.str(recoveryTo ?? '', 'recovery address')
  out.set(w.buf, HEADER_LEN)
  return { op: out, bodyLen }
}

/** The bytes a TRANSFER cosigner hashes (sha256) and signs. */
export function transferCosignPayload(op, bodyLen, role) {
  return concat(enc.encode(COSIGN_DOMAIN), new Uint8Array([role]), op.subarray(0, HEADER_LEN + bodyLen - 128))
}

/** Write one cosignature into an encoded TRANSFER. */
export function setTransferCosig(op, bodyLen, role, sig) {
  assertFixed(sig, 64, 'cosignature')
  const at = HEADER_LEN + bodyLen - 128 + (role === COSIGN_ROLE.TO ? 0 : 64)
  op.set(sig, at)
  return op
}

function decodeBalanceBody(opcode, body, bodyLen) {
  let fields
  let signerPk
  if (opcode === OPCODE.BALANCE_DEPOSIT) {
    if (bodyLen < 73) throw new Error('balance deposit body is truncated')
    const n = body[72]
    if (bodyLen !== 73 + n) throw new Error('balance deposit refund address length is wrong')
    fields = { balancePk: body.slice(0, 32), nonce: body.slice(32, 64), notAfterHeight: readU64be(body, 64), refundTo: dec.decode(body.subarray(73, 73 + n)) }
    signerPk = fields.balancePk
  } else if (opcode === OPCODE.BALANCE_BUY) {
    if (bodyLen !== 184 && bodyLen !== 185) throw new Error('balance buy body has the wrong length')
    fields = {
      balancePk: body.slice(0, 32),
      assetId: body.slice(32, 64),
      notePk: body.slice(64, 96),
      rho: body.slice(96, 128),
      spendAtomic: readU64be(body, 128),
      maxPricePerUnit: readU64be(body, 136),
      nonce: body.slice(144, 176),
      notAfterHeight: readU64be(body, 176),
      venue: readVenue(body, bodyLen, 184, 'balance buy body'),
    }
    if (fields.maxPricePerUnit === 0n) throw new Error('a balance buy must carry a price limit')
    if (fields.spendAtomic === 0n) throw new Error('a balance buy must spend something')
    signerPk = fields.balancePk
  } else if (opcode === OPCODE.BALANCE_SELL) {
    if (bodyLen !== 184 && bodyLen !== 185 && bodyLen !== 217) throw new Error('balance sell body has the wrong length')
    fields = {
      ownerPk: body.slice(0, 32),
      assetId: body.slice(32, 64),
      rho: body.slice(64, 96),
      value: readU64be(body, 96),
      minProceeds: readU64be(body, 104),
      spendMarker: body.slice(112, 144),
      balancePk: body.slice(144, 176),
      notAfterHeight: readU64be(body, 176),
      venue: readVenue(body, bodyLen === 217 ? 185 : bodyLen, 184, 'balance sell body'),
      ...(bodyLen === 217 ? { terminalNonce: body.slice(185,217) } : {}),
    }
    if (bodyLen === 217 && fields.venue !== 'terminal') throw new Error('a terminal execution nonce requires terminal venue')
    if (fields.value === 0n) throw new Error('a balance sell must spend a note')
    signerPk = fields.ownerPk
  } else if (opcode === OPCODE.BALANCE_WITHDRAW) {
    if (bodyLen < 89) throw new Error('withdrawal body is truncated')
    const n = body[88]
    if (bodyLen !== 89 + n) throw new Error('withdrawal payout address length is wrong')
    if (n === 0) throw new Error('a withdrawal must name where the Monero goes')
    fields = {
      balancePk: body.slice(0, 32),
      nonce: body.slice(32, 64),
      amountAtomic: readU64be(body, 64),
      minPayout: readU64be(body, 72),
      notAfterHeight: readU64be(body, 80),
      payoutTo: dec.decode(body.subarray(89, 89 + n)),
    }
    if (fields.amountAtomic === 0n) throw new Error('a withdrawal must take something')
    signerPk = fields.balancePk
  } else if (opcode === OPCODE.BALANCE_LAUNCH) {
    if (bodyLen !== 192) throw new Error('balance launch body has the wrong length')
    fields = {
      balancePk: body.slice(0, 32),
      assetId: body.slice(32, 64),
      payAtomic: readU64be(body, 64),
      notePk: body.slice(72, 104),
      rho: body.slice(104, 136),
      spendAtomic: readU64be(body, 136),
      maxPricePerUnit: readU64be(body, 144),
      nonce: body.slice(152, 184),
      notAfterHeight: readU64be(body, 184),
    }
    if (fields.spendAtomic > 0n && fields.maxPricePerUnit === 0n) throw new Error('a first buy from a balance must carry a price limit')
    signerPk = fields.balancePk
  } else {
    const fixed = 2 + 32 * 5 + 8 + 32 + 8 + 32
    if (bodyLen < fixed + 1 + 128) throw new Error('transfer body is truncated')
    const n = body[fixed]
    if (bodyLen !== fixed + 1 + n + 128) throw new Error('transfer recovery address length is wrong')
    const kind = body[0]
    const flags = body[1]
    if (!Object.values(TRANSFER_KIND).includes(kind)) throw new Error(`unknown transfer kind ${kind}`)
    if ((flags & ~TRANSFER_FLAG.TO_OTHER) !== 0) throw new Error('unknown transfer flags')
    const sigs = fixed + 1 + n
    fields = {
      kind,
      toOther: (flags & TRANSFER_FLAG.TO_OTHER) !== 0,
      fromPk: body.slice(2, 34),
      toPk: body.slice(34, 66),
      subject: body.slice(66, 98),
      ref: body.slice(98, 130),
      newRef: body.slice(130, 162),
      amount: readU64be(body, 162),
      nonce: body.slice(170, 202),
      notAfterHeight: readU64be(body, 202),
      payerPk: body.slice(210, 242),
      recoveryTo: dec.decode(body.subarray(fixed + 1, fixed + 1 + n)),
      toSig: body.slice(sigs, sigs + 64),
      payerSig: body.slice(sigs + 64, sigs + 128),
    }
    if (fields.notAfterHeight === 0n) throw new Error('a transfer must carry an expiry height')
    if (hex(fields.fromPk) === hex(fields.toPk)) throw new Error('a transfer must move to a different key')
    if (kind === TRANSFER_KIND.NFT ? fields.amount !== 0n : fields.amount === 0n) {
      throw new Error(kind === TRANSFER_KIND.NFT ? 'a character transfer carries no amount' : 'a transfer must move something')
    }
    if (kind === TRANSFER_KIND.XMR && !(isZero(fields.subject) && isZero(fields.ref) && isZero(fields.newRef))) {
      throw new Error('an XMR transfer names no asset, note or position')
    }
    if ((kind === TRANSFER_KIND.NOTE || kind === TRANSFER_KIND.LP) && (isZero(fields.ref) || isZero(fields.newRef) || hex(fields.ref) === hex(fields.newRef))) {
      throw new Error('a note or position transfer names the old identifier and a fresh new one')
    }
    if (isZero(fields.payerPk) !== isZero(fields.payerSig)) throw new Error('a payer cosignature needs a payer key, and only then')
    signerPk = fields.fromPk
  }
  if (fields.notAfterHeight === 0n) throw new Error('a balance op must carry an expiry height')
  return { fields, signerPk }
}
