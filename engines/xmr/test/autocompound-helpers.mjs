// Shared harness for the auto-compound tests (server/autocompound.js,
// docs/auto-compound.md): a signed slider op, one cycle, and two seeded
// worlds (a pair with a provider and a collection with three NFTs).

import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { AUTOCOMPOUND_TARGET, encodeAutocompoundSetBody, hex, unhex } from '../shared/ops-codec.js'
import { buy, keypair, signOp } from './attack/helpers.mjs'
import { XMR, bootPairs, coin, makePair, pairLpAdd, unitSwap } from './attack/pair-helpers.mjs'
import { bootChars, makeCollection, mint, resell } from './attack/characters-helpers.mjs'
import { checkInvariants, summarize } from '../audit/invariants.mjs'

export { XMR, keypair, hex, unhex }

export function setOp(ctx, { keys, kind, target, pct, nonce = crypto.randomBytes(32), expiry }) {
  return signOp(
    encodeAutocompoundSetBody({
      ownerPk: keys.pub,
      targetKind: kind === 'nft' ? AUTOCOMPOUND_TARGET.NFT : AUTOCOMPOUND_TARGET.PAIR,
      target: unhex(target),
      pct,
      nonce,
      notAfterHeight: expiry ?? BigInt(ctx.wallet.blockHeight + 100),
    }),
    keys.priv,
  )
}

export const setAc = (ctx, args, auth = {}) => ctx.book.autocompound.submitSet(setOp(ctx, args), auth)

/** One block, then the auto-compound pass for it. */
export async function cycle(ctx) {
  ctx.wallet.mine(1)
  return ctx.book.autocompound.runCycle(ctx.wallet.blockHeight)
}

export function clean(ctx, label = '') {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], `${label} ${summarize(v)}`)
}

/** A collection of `n` NFTs, the first held by `holder`. */
export async function nftWorld({ options = {}, n = 3, collectorBps = 300n, ctx = null } = {}) {
  ctx ??= bootChars(options)
  const holder = keypair()
  const col = await makeCollection(ctx, { supply: 20n, royaltyBps: 100n, collectorBps, backingBps: 5000n })
  const nfts = [await mint(ctx, { collectionId: col.collectionId, keys: holder })]
  for (let i = 1; i < n; i++) nfts.push(await mint(ctx, { collectionId: col.collectionId }))
  return { ctx, col, holder, nfts, mine: nfts[0] }
}

/** Sell NFT `i` of the world on to a fresh key; every other NFT accrues. */
export async function saleOf(w, i, price = XMR / 2n) {
  const nft = w.nfts[i]
  const sold = await resell(w.ctx, { seller: nft.keys, characterId: nft.characterId, price })
  nft.keys = sold.buyer
  return sold
}

/** A pair A/B with one provider (`lpk`) and a trader that swaps to make LP fees. */
export async function pairWorld({ options = {}, atomic = 2n * XMR } = {}) {
  const ctx = bootPairs(options)
  const A0 = (await coin(ctx)).assetId
  const B0 = (await coin(ctx)).assetId
  const req = await makePair(ctx, A0, B0)
  const pairId = req.pairId
  const pair = ctx.book.pairs.get(pairId)
  const [A, B] = [pair.assetA, pair.assetB]
  const lpk = keypair()
  const provide = async (keys, xmr = atomic) => {
    const nA = await buy({ ...ctx, assetId: A, atomic: xmr, keys })
    const nB = await buy({ ...ctx, assetId: B, atomic: xmr, keys })
    return pairLpAdd(ctx, { pairId, keys, noteA: { assetId: A, keys, rho: nA.rho, units: nA.units }, noteB: { assetId: B, keys, rho: nB.rho, units: nB.units } })
  }
  const lp = await provide(lpk)
  /** A trader buys `xmr` of `from` and swaps it through the pair. */
  const swap = async (from = A, xmr = XMR / 4n) => {
    const t = keypair()
    const n = await buy({ ...ctx, assetId: from, atomic: xmr, keys: t })
    return unitSwap(ctx, { keys: t, note: { assetId: from, keys: t, rho: n.rho, units: n.units }, assets: [from, from === A ? B : A] })
  }
  return { ctx, pairId, A, B, lpk, lp, lpRho: hex(lp.lpRho), provide, swap }
}

export const positionRow = (ctx, ownerPk, lpRho) => ctx.db.prepare('SELECT * FROM pair_positions WHERE owner_pk = ? AND lp_rho = ?').get(ownerPk, lpRho)
export const charRow = (ctx, id) => ctx.db.prepare('SELECT * FROM char_characters WHERE character_id = ?').get(id)
