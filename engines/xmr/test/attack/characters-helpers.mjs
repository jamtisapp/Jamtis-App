// Shared harness for backed-character tests (server/characters.js). A book
// with characters switched on, against the simulated wallet; everything else
// is the ordinary attack-suite harness.

import crypto from 'node:crypto'
import { boot, keypair, signOp, DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES } from './helpers.mjs'
import {
  CHAR_ART_KIND,
  encodeCharBuyBody,
  encodeCharCollectionBody,
  encodeCharCreatorClaimBody,
  encodeCharDelistBody,
  encodeCharListBody,
  encodeCharMintBody,
  encodeCharRewardClaimBody,
  hex,
  unhex,
} from '../../shared/ops-codec.js'
import { artHashOf, normaliseArt } from '../../server/characters.js'

export const XMR = 1_000_000_000_000n
export const PRICE = 1_500_000_000n // 0.0015 XMR

export function bootChars(options = {}) {
  return boot({ backedCharacters: true, ...options })
}

// A valid image, not a magic prefix followed by random bytes: uploads are structurally checked.
import { plainPng } from '../media-fixtures.mjs'
export const PNG_B64 = plainPng().toString('base64')

/** The default collection art: an uploaded image (shared character art was removed). */
export function testArt() {
  return { kind: 'upload' }
}

const notAfter = (ctx, n = 500) => BigInt(ctx.wallet.blockHeight + n)

export function collectionOp(ctx, { creator, mintPrice = PRICE, supply = 20n, royaltyBps = 200n, collectorBps = 200n, backingBps = 5000n, name = 'Test set', art = testArt(), imageBase64 = art?.kind === 'upload' ? PNG_B64 : null, refundTo = 'SIM-col-refund', nonce = crypto.randomBytes(32), expiry }) {
  const descriptor = normaliseArt(art, imageBase64).descriptor
  return signOp(
    encodeCharCollectionBody({
      creatorPk: creator.pub,
      nonce,
      artHash: unhex(artHashOf(descriptor)),
      mintPrice,
      supply,
      royaltyBps,
      collectorBps,
      backingBps,
      notAfterHeight: expiry ?? notAfter(ctx),
      artKind: art.kind === 'upload' ? CHAR_ART_KIND.UPLOAD : CHAR_ART_KIND.SHARED,
      name,
      refundTo,
    }),
    creator.priv,
  )
}

/** Create a collection and pay its create fee, so it is open. */
export async function makeCollection(ctx, opts = {}) {
  const creator = opts.creator ?? keypair()
  const art = opts.art ?? testArt()
  const imageBase64 = opts.imageBase64 ?? (opts.art ? null : PNG_B64)
  const op = collectionOp(ctx, { ...opts, creator, art, imageBase64 })
  const created = await ctx.book.characters.createCollection({ op: hex(op), art, imageBase64 })
  // The default art stands in for the curated art it replaced: approved at
  // once, as an operator's signed approval would. Explicit art is left as sent.
  if (!opts.art) ctx.book.characters.applyOpsAction({ action: 'char-art-approve', assetId: created.collectionId, reason: 'test art' })
  if (opts.pay !== false && created.feeAddrIndex !== undefined) {
    ctx.wallet.pay(created.feeAddrIndex, created.feeAtomic)
    ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
    await ctx.book.tick()
  }
  return { ...created, creator, op }
}

async function settle(ctx, placed, atomic, { pay = true, finalise = true } = {}) {
  if (pay) ctx.wallet.pay(ctx.book.characters.orderStatus(placed.orderId).addressIndex, atomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  if (finalise) {
    ctx.wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
    await ctx.book.tick()
  }
  return ctx.book.characters.orderStatus(placed.orderId)
}

export function mintOp(ctx, { collectionId, keys, maxPrice = PRICE, refundTo = 'SIM-mint-refund', nonce = crypto.randomBytes(32), expiry }) {
  return signOp(encodeCharMintBody({ buyerPk: keys.pub, collectionId: unhex(collectionId), nonce, maxPrice, notAfterHeight: expiry ?? notAfter(ctx), refundTo }), keys.priv)
}

export async function mint(ctx, { collectionId, keys = keypair(), atomic = PRICE, maxPrice, refundTo, pay = true, finalise = true }) {
  const placed = await ctx.book.characters.submitMint(mintOp(ctx, { collectionId, keys, maxPrice: maxPrice ?? atomic, refundTo }))
  const order = await settle(ctx, placed, atomic, { pay, finalise })
  return { keys, placed, order, characterId: order.characterId }
}

export function listOp(ctx, { keys, characterId, price, expiresHeight = 0n, payoutTo = 'SIM-seller-payout', nonce = crypto.randomBytes(32), expiry }) {
  return signOp(encodeCharListBody({ ownerPk: keys.pub, characterId: unhex(characterId), nonce, price, expiresHeight, notAfterHeight: expiry ?? notAfter(ctx), payoutTo }), keys.priv)
}

export async function list(ctx, args) {
  return ctx.book.characters.submitList(listOp(ctx, args))
}

export function delistOp(ctx, { keys, listingId, nonce = crypto.randomBytes(32), expiry }) {
  return signOp(encodeCharDelistBody({ ownerPk: keys.pub, listingId: unhex(listingId), nonce, notAfterHeight: expiry ?? notAfter(ctx) }), keys.priv)
}

export function buyOp(ctx, { keys, listingId, maxPrice, refundTo = 'SIM-buy-refund', nonce = crypto.randomBytes(32), expiry }) {
  return signOp(encodeCharBuyBody({ buyerPk: keys.pub, listingId: unhex(listingId), nonce, maxPrice, notAfterHeight: expiry ?? notAfter(ctx), refundTo }), keys.priv)
}

export async function buy(ctx, { listingId, keys = keypair(), atomic, maxPrice, refundTo, pay = true, finalise = true }) {
  const placed = await ctx.book.characters.submitBuy(buyOp(ctx, { keys, listingId, maxPrice: maxPrice ?? atomic, refundTo }))
  const order = await settle(ctx, placed, atomic, { pay, finalise })
  return { keys, placed, order }
}

/** List and sell a character in one go. */
export async function resell(ctx, { seller, characterId, price, buyer = keypair(), atomic }) {
  const listed = await list(ctx, { keys: seller, characterId, price })
  const bought = await buy(ctx, { listingId: listed.listingId, keys: buyer, atomic: atomic ?? price })
  return { listed, ...bought, buyer }
}

export function claimOp(ctx, { keys, collectionId, kind = 'collector', minProceeds = 0n, payoutTo = 'SIM-claim', nonce = crypto.randomBytes(32), expiry }) {
  const enc = kind === 'creator' ? encodeCharCreatorClaimBody : encodeCharRewardClaimBody
  return signOp(enc({ ownerPk: keys.pub, collectionId: unhex(collectionId), nonce, minProceeds, notAfterHeight: expiry ?? notAfter(ctx), payoutTo }), keys.priv)
}

export async function claim(ctx, args) {
  const op = claimOp(ctx, args)
  return args.kind === 'creator' ? ctx.book.characters.submitCreatorClaim(op) : ctx.book.characters.submitRewardClaim(op)
}

/** Wallet balance, read the way the book reads it. */
export async function walletBalance(ctx) {
  return BigInt((await ctx.wallet.info()).balanceAtomic)
}

/**
 * Money the platform keeps on characters: mint and sale platform parts (with
 * rounding), create fees, and the network fee held back from every refund
 * and seller payout. Everything else in the wallet is owed.
 */
export function platformKept(db) {
  const sum = (sql) => db.prepare(sql).all().reduce((t, r) => t + BigInt(Object.values(r)[0] ?? 0), 0n)
  const intents = (pattern) => sum(`SELECT amount_atomic FROM payout_intents WHERE kind = 'character' AND ref LIKE '${pattern}'`)
  const out = {
    parts: sum('SELECT platform_atomic FROM char_collections'),
    createFees: sum('SELECT fee_paid FROM char_collections'),
    saleNetworkFees: sum('SELECT exit_fee_atomic FROM char_sales'),
    refundNetworkFees: sum('SELECT refund_atomic FROM char_orders') - intents('refund:%') - intents('late:%'),
    feeRefundNetworkFees:
      sum('SELECT fee_accounted FROM char_collections') - sum('SELECT fee_paid FROM char_collections') - sum('SELECT residue_atomic FROM char_collections') - intents('fee-refund:%'),
  }
  out.total = out.parts + out.createFees + out.saleNetworkFees + out.refundNetworkFees + out.feeRefundNetworkFees
  return out
}

/** The exact ledger identity: wallet balance = everything owed + everything the platform kept. */
export async function assertLedger(ctx, assert, label = '') {
  const balance = await walletBalance(ctx)
  const owed = ctx.book.liabilitiesAtomic()
  const kept = platformKept(ctx.db).total
  assert.equal(balance, owed + kept, `${label} wallet ${balance} != owed ${owed} + platform ${kept}`)
  assert.ok(balance >= owed, `${label} the wallet covers what is owed`)
}

export { keypair, hex, unhex, signOp, DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES }
