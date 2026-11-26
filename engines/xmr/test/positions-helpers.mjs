// A book with something in every kind of position and claim, seeded through
// the ordinary sim flows (the same helpers the attack suite uses), for
// test/positions.test.js and test/protections-claim-all.test.mjs.
//
// One user with the browser's key set: a holder note key, an LP note key, a
// pair note key, the creator key, the referrer key and the NFT key.

import crypto from 'node:crypto'
import { boot, buy, graduate, keypair, lpAdd, makeMarket, signOp, FEES } from './attack/helpers.mjs'
import { makePair, pairLpAdd, unitSwap } from './attack/pair-helpers.mjs'
import { makeCollection, mint, resell } from './attack/characters-helpers.mjs'
import { protBoot } from './protections-helpers.mjs'
import {
  OPCODE,
  encodeCharCreatorClaimBody,
  encodeCharRewardClaimBody,
  encodeClaimBody,
  encodeCreatorClaimBody,
  encodeReferralBindBody,
  encodeReferralClaimBody,
  hex,
  unhex,
} from '../shared/ops-codec.js'

export const XMR = 1_000_000_000_000n
export const BOOK_OPTIONS = { pairPools: true, graduationReserveAtomic: 2n * XMR, backedCharacters: true }

export function bootWorld({ protections = false } = {}) {
  return protections ? protBoot({ book: BOOK_OPTIONS }) : boot(BOOK_OPTIONS)
}

/** `user` may be given (the screenshot server derives it from a browser seed). */
export async function seedWorld(env, { user = { holder: keypair(), lp: keypair(), pair: keypair(), creator: keypair(), referrer: keypair(), nft: keypair() } } = {}) {
  const bind = (k) =>
    env.book.submitReferralBind(
      signOp(encodeReferralBindBody({ referredPk: k.pub, referrerPk: user.referrer.pub, nonce: crypto.randomBytes(32), notAfterHeight: BigInt(env.wallet.blockHeight + 100) }), k.priv),
    )
  await bind(user.holder)

  // Coin A: creator fee split between the creator and holder rewards.
  const { assetId: A } = await makeMarket(env, {
    fees: { totalBuyBps: Number(FEES.buyBps + 300n), splits: { creator: 5_000, rewards: 5_000 } },
    identity: { creator: { pubkey: hex(user.creator.pub) } },
  })
  const held = await buy({ ...env, assetId: A, atomic: 2n * XMR, keys: user.holder })
  await graduate({ ...env, assetId: A })
  const heldAgain = await buy({ ...env, assetId: A, atomic: XMR, keys: user.holder })
  for (let i = 0; i < 3; i++) await buy({ ...env, assetId: A, atomic: 2n * XMR })

  // Launchpad pool position (XMR only).
  const lp = await lpAdd({ ...env, assetId: A, atomic: XMR, keys: user.lp })

  // Coin B and a pair A/B with the user's position, then swaps for LP fees.
  const { assetId: B } = await makeMarket(env)
  await graduate({ ...env, assetId: B })
  await buy({ ...env, assetId: B, atomic: 3n * XMR })
  const pair = await makePair(env, A, B)
  const nA = await buy({ ...env, assetId: A, atomic: XMR, keys: user.pair })
  const nB = await buy({ ...env, assetId: B, atomic: XMR, keys: user.pair })
  const noteOf = (n, assetId) => ({ assetId, keys: user.pair, rho: n.rho, units: n.units })
  const [na, nb] = A < B ? [noteOf(nA, A), noteOf(nB, B)] : [noteOf(nB, B), noteOf(nA, A)]
  const pairLp = await pairLpAdd(env, { pairId: pair.pairId, keys: user.pair, noteA: na, noteB: nb })
  const trader = keypair()
  const t = await buy({ ...env, assetId: A, atomic: XMR / 2n, keys: trader })
  await unitSwap(env, { keys: trader, note: { assetId: A, keys: trader, rho: t.rho, units: t.units }, assets: [A, B] })

  // Liquid NFTs: the user's NFT key opens a collection and holds one NFT; a
  // resale pays collector rewards to it and the creator part to the collection.
  const col = await makeCollection(env, { name: 'Night owls', creator: user.nft, supply: 5n, royaltyBps: 100n, collectorBps: 300n, backingBps: 5000n })
  const mine = await mint(env, { collectionId: col.collectionId, keys: user.nft })
  const other = await mint(env, { collectionId: col.collectionId })
  await resell(env, { seller: other.keys, characterId: other.characterId, price: XMR / 2n })
  // A second collection where the user's collector rewards stay under the floor.
  const small = await makeCollection(env, { name: 'Pebbles', supply: 5n, collectorBps: 100n })
  await mint(env, { collectionId: small.collectionId, keys: user.nft })
  const o2 = await mint(env, { collectionId: small.collectionId })
  await resell(env, { seller: o2.keys, characterId: o2.characterId, price: 2_000_000_000n })

  return { user, A, B, held, heldAgain, lp, pairId: pair.pairId, pairLp, col, mine, small }
}

export const keysOf = (user) => Object.values(user).map((k) => hex(k.pub))

const KEY_FOR_KIND = { 'holder-rewards': 'holder', 'creator-earnings': 'creator', referral: 'referrer', 'collector-rewards': 'nft', 'nft-creator': 'nft' }

/** One signed claim op for one claimable row of the positions read, as the browser builds it. */
export function claimOpFor(env, user, c, { payoutTo = 'SIM-claim-all', minProceeds = 0n } = {}) {
  const role = Object.entries(user).find(([, k]) => hex(k.pub) === c.key)?.[0] ?? KEY_FOR_KIND[c.kind]
  const k = user[role]
  const base = { ownerPk: k.pub, nonce: crypto.randomBytes(32), minProceeds, notAfterHeight: BigInt(env.wallet.blockHeight + 100), payoutTo }
  const encode = {
    'holder-rewards': () => encodeClaimBody({ ...base, assetId: unhex(c.assetId) }),
    'creator-earnings': () => encodeCreatorClaimBody({ ...base, assetId: unhex(c.assetId) }),
    referral: () => encodeReferralClaimBody(base),
    'collector-rewards': () => encodeCharRewardClaimBody({ ...base, collectionId: unhex(c.collectionId) }),
    'nft-creator': () => encodeCharCreatorClaimBody({ ...base, collectionId: unhex(c.collectionId) }),
  }[c.kind]
  return signOp(encode(), k.priv)
}

export const opHex = (op) => Buffer.from(op).toString('hex')

export { OPCODE, hex }
