// Token identity: the banner, the logo, the socials, the description.
//
// On a transparent chain this is optional garnish — a block explorer shows the
// token whether or not anyone wrote a description. Here there IS no explorer,
// no chain to look it up on, and nothing about the token exists anywhere except
// what this file holds. Identity is not garnish; it is the entire public face
// of the asset.
//
// Which creates the obvious attack: launch with a serious-looking identity,
// collect buyers, then swap the logo and links for something else. So identity
// is CANONICALLY HASHED and that hash goes into every signed receipt. A buyer
// can prove what the token claimed to be at the moment they bought, and any
// later change is visible rather than silent.

import crypto from 'node:crypto'
import { LINK_FIELDS, canonicalLink } from '../shared/links.js'

export const IDENTITY_DOMAIN = 'XPAD-IDENTITY-V1'

/** Links we render. Anything else is dropped rather than shown unvalidated. */
export const LINK_KEYS = [
  'website',
  'x',
  'telegram',
  'discord',
  'github',
  'onion',
  'docs',
]

const LIMITS = {
  description: 600,
  tagline: 120,
  link: 300,
  image: 400,
  label: 40,
}

export class IdentityError extends Error {
  constructor(message) {
    super(message)
    this.status = 400
  }
}

const text = (value, max, what) => {
  const v = String(value ?? '').trim()
  if (v.length > max) throw new IdentityError(`${what} is longer than ${max} characters`)
  // Control characters would let a creator smuggle layout tricks into a name.
  if (/[\u0000-\u001f\u007f]/.test(v)) {
    throw new IdentityError(`${what} contains control characters`)
  }
  return v
}

/**
 * Only http(s) and .onion. No data:, no javascript:, no relative paths that
 * would resolve against our own origin and make our page look like the token's.
 */
export function safeLink(value, what) {
  const v = String(value ?? '').trim()
  if (!v) return ''
  if (v.length > LIMITS.link) throw new IdentityError(`${what} is too long`)
  if (/^https?:\/\/[^\s<>"'`]+$/i.test(v)) return v
  if (/^[a-z2-7]{16,56}\.onion(\/[^\s<>"'`]*)?$/i.test(v)) return v
  throw new IdentityError(`${what} must be an http, https or .onion address`)
}

/**
 * Images are referenced by URL and by a content hash.
 *
 * The hash is what makes an image honest: we render whatever the URL serves,
 * but the receipt commits to the hash of what it served AT LAUNCH. Swap the
 * file behind the URL later and the mismatch is detectable by anyone who kept
 * the original.
 */
function image(value, what) {
  if (!value) return null
  // Art this server stores (POST /api/media): named by the hash of its bytes,
  // so the name and the committed hash must agree.
  const own = /^\/media\/([0-9a-f]{64})\.(png|jpeg|webp|gif)$/.exec(String(value.url ?? '').trim())
  if (own) {
    const given = String(value.sha256 ?? '').trim().toLowerCase()
    if (given && given !== own[1]) throw new IdentityError(`${what} hash does not match its stored file`)
    return { url: own[0], sha256: own[1] }
  }
  const url = safeLink(value.url, `${what} url`)
  if (!url) return null
  const sha256 = String(value.sha256 ?? '').trim().toLowerCase()
  if (sha256 && !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new IdentityError(`${what} hash must be 64 hex characters`)
  }
  return { url, sha256 }
}

/**
 * Normalise whatever a creator submitted into the exact shape we store, render
 * and hash. Unknown fields are dropped, not preserved: anything we do not
 * validate is something we cannot safely display.
 */
export function normaliseIdentity(input = {}) {
  const out = {
    tagline: text(input.tagline, LIMITS.tagline, 'tagline'),
    description: text(input.description, LIMITS.description, 'description'),
    logo: image(input.logo, 'logo'),
    banner: image(input.banner, 'banner'),
    links: {},
    creator: {
      label: text(input.creator?.label, LIMITS.label, 'creator label'),
      // A creator may publish a key so later announcements can be signed by
      // the same hand that launched the token.
      pubkey: /^[0-9a-f]{64}$/i.test(String(input.creator?.pubkey ?? ''))
        ? String(input.creator.pubkey).toLowerCase()
        : '',
    },
  }

  for (const key of LINK_KEYS) {
    const value = input.links?.[key]
    if (value === undefined || value === null || value === '') continue
    // Website, X, Telegram and GitHub are held to the strict shared rules
    // (shared/links.js) and stored in their one canonical form. The hash
    // below is unchanged: the same key order, the same bytes for a link
    // that was already canonical.
    if (LINK_FIELDS.includes(key)) {
      try {
        const v = canonicalLink(key, value)
        if (v) out.links[key] = v
      } catch (err) {
        throw new IdentityError(err.message)
      }
      continue
    }
    out.links[key] = safeLink(value, key)
  }

  return out
}

/**
 * Canonical bytes for hashing. Fixed key order, length-prefixed values, so two
 * implementations cannot disagree about what was committed to, and no field can
 * be crafted to look like the next one.
 */
export function identityBytes(identity, fees = null, hooks = null) {
  const parts = []
  const push = (s) => {
    const b = Buffer.from(String(s ?? ''), 'utf8')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    parts.push(len, b)
  }

  push(IDENTITY_DOMAIN)
  push(identity.tagline)
  push(identity.description)
  push(identity.logo?.url)
  push(identity.logo?.sha256)
  push(identity.banner?.url)
  push(identity.banner?.sha256)
  for (const key of LINK_KEYS) {
    push(key)
    push(identity.links?.[key])
  }
  push(identity.creator?.label)
  push(identity.creator?.pubkey)

  // The fee schedule and the hook declaration are part of what a buyer is
  // agreeing to, so they belong inside the same commitment. A token that
  // quietly changes its fee split is exactly as dishonest as one that swaps
  // its logo.
  push('fees')
  if (fees) {
    for (const key of Object.keys(fees).sort()) {
      push(key)
      push(typeof fees[key] === 'object' ? JSON.stringify(sortObject(fees[key])) : fees[key])
    }
  }
  push('hooks')
  if (Array.isArray(hooks)) {
    for (const hook of hooks) {
      push(hook.point)
      push(hook.hook)
      push(JSON.stringify(sortObject(hook.config ?? {})))
    }
  }

  return Buffer.concat(parts)
}

const sortObject = (obj) =>
  Object.fromEntries(Object.entries(obj ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)))

/** The value that goes into every receipt's metadataHash field. */
export const identityHash = (identity, fees = null, hooks = null) =>
  crypto.createHash('sha256').update(identityBytes(identity, fees, hooks)).digest('hex')

/**
 * What a buyer should be told before paying, in a sentence rather than a
 * tooltip. Percentages, not basis points, because nobody thinks in bps.
 */
export function feeSentence(schedule, venues = null) {
  const pct = (value) => {
    const bps = BigInt(value)
    return `${(Number(bps) / 100).toFixed(bps % 100n === 0n ? 0 : bps % 10n === 0n ? 1 : 2)}%`
  }
  const declaredTotal = BigInt(schedule.totalBuyBps)
  const platform = BigInt(schedule.platformBps)
  const declaredCreator = declaredTotal - platform > 0n ? declaredTotal - platform : 0n
  // `venues` is what the engine actually charges (curve.js marketFees). When
  // it is given, the sentence states those figures, not the declaration.
  const creatorPortion = venues ? BigInt(venues.creatorBps) : declaredCreator
  const total = platform + creatorPortion
  // Any other stored name (an old `pool` split included) is paid to the
  // creator (curve.js splitCreatorFee), so it is described as the creator's.
  const parts = []
  if (creatorPortion > 0n) {
    let toCreator = 0n
    let toRewards = 0n
    for (const [name, bps] of Object.entries(schedule.splits ?? {})) {
      const share = (creatorPortion * BigInt(bps)) / 10_000n
      if (name === 'rewards') toRewards += share
      else toCreator += share
    }
    if (toCreator > 0n) parts.push(`${pct(toCreator)} to the creator`)
    if (toRewards > 0n) parts.push(`${pct(toRewards)} to holder rewards`)
  }
  // The LP cut (2026-10-15 build only; removed 2026-10-16, so only legacy
  // stagenet markets have one) is charged on pool trades only, so a market
  // that has one is described venue by venue. A market locked
  // without it (lpBps 0) keeps exactly the sentence it always had.
  const lp = venues ? BigInt(venues.lpBps ?? 0) : 0n
  const poolCreator = venues ? BigInt(venues.poolCreatorBps ?? venues.creatorBps) : creatorPortion
  const poolSplitParts = () => {
    if (poolCreator <= 0n) return []
    let toCreator = 0n
    let toRewards = 0n
    for (const [name, bps] of Object.entries(schedule.splits ?? {})) {
      const share = (poolCreator * BigInt(bps)) / 10_000n
      if (name === 'rewards') toRewards += share
      else toCreator += share
    }
    const out = []
    if (toCreator > 0n) out.push(`${pct(toCreator)} to the creator`)
    if (toRewards > 0n) out.push(`${pct(toRewards)} to holder rewards`)
    return out
  }
  const poolWords = () =>
    [`${pct(platform)} to the platform`, `${pct(lp)} that stays in the pool for its liquidity providers`, ...poolSplitParts()].join(', ')
  if (venues && lp > 0n && venues.poolOnly) {
    let out = `You pay ${pct(platform + lp + poolCreator)} on every buy and every sell: ${poolWords()}.`
    out += ' This is a pool launch, so every trade is a pool trade. A sell also pays the Monero network fee to send the proceeds.'
    if (poolCreator > 0n) out += ' The creator chose this split at launch and it can never be changed.'
    if (creatorPortion > poolCreator) out += ` The creator part is ${pct(poolCreator)} rather than the declared ${pct(creatorPortion)}, so that no trade pays more than .`
    return out
  }
  let out =
    creatorPortion <= 0n
      ? `You pay ${pct(total)} on every buy and every sell${lp > 0n ? ' on the curve' : ''}. All of it goes to the platform.`
      : `You pay ${pct(total)} on every buy and every sell${lp > 0n ? ' on the curve' : ''}. ${pct(platform)} to the platform${parts.length ? `, ${parts.join(', ')}` : ''}.`
  if (!venues) return out
  if (lp > 0n) {
    out +=
      ` After graduation, in the pool, you pay ${pct(platform + lp + poolCreator)}: ${poolWords()}. ` +
      'A sell also pays the Monero network fee to send the proceeds.'
    if (creatorPortion > poolCreator && poolCreator > 0n) {
      out += ` In the pool the creator part is ${pct(poolCreator)} rather than ${pct(creatorPortion)}, so that no trade pays more than .`
    }
  } else {
    out +=
      ' The same applies on the curve and, after graduation (or from the start on a pool launch), in the pool. ' +
      'A sell also pays the Monero network fee to send the proceeds.'
  }
  if (creatorPortion > 0n) out += ' The creator chose this split at launch and it can never be changed.'
  if (declaredCreator > creatorPortion) {
    out += ` The declared creator fee of ${pct(declaredCreator)} is ${
      creatorPortion === 0n ? 'not charged, because this market published no creator key to claim it with' : `capped at ${pct(creatorPortion)}`
    }.`
  }
  return out
}

/**
 * The only places a creator part can go (see curve.js SPLIT_NAMES). Kept as
 * its own list here so this file stays free of pricing imports.
 */
export const FEE_SPLIT_NAMES = ['creator', 'rewards']

/**
 * Validate a creator's fee schedule. Two invariants: the platform floor cannot
 * be undercut, and splits must account for every basis point of the creator's
 * portion. An unallocated remainder is money going somewhere nobody declared.
 */
export function validateFeeSchedule({ totalBuyBps, splits }, { platformBps, maxTotalBps }) {
  const total = BigInt(totalBuyBps ?? platformBps)
  if (total < BigInt(platformBps)) {
    throw new IdentityError(
      `the total buy fee cannot be below the platform fee of ${Number(platformBps) / 100}%`,
    )
  }
  if (total > BigInt(maxTotalBps)) {
    throw new IdentityError(
      `the total buy fee cannot exceed ${Number(maxTotalBps) / 100}%, which is the ceiling this book enforces`,
    )
  }
  const creatorPortion = total - BigInt(platformBps)
  const entries = Object.entries(splits ?? {})
  if (creatorPortion === 0n) {
    if (entries.length) throw new IdentityError('there is no creator fee to split')
    return { totalBuyBps: total, platformBps: BigInt(platformBps), creatorBps: 0n, splits: {} }
  }
  if (!entries.length) {
    throw new IdentityError('a creator fee must declare where it goes')
  }
  let sum = 0n
  const clean = {}
  for (const [name, bps] of entries) {
    if (!FEE_SPLIT_NAMES.includes(name)) {
      // Owner decision 2026-10-14: a creator part goes to the creator or to
      // holder rewards, nothing else. `pool` (fees parked for liquidity
      // providers) and `buyback` (the book buying and burning units) are not
      // built; liquidity is added by users after graduation.
      const why =
        name === 'buyback'
          ? 'the buyback split is not supported. '
          : name === 'pool'
            ? 'the pool split is not supported: liquidity is added by users after graduation, not from fees. '
            : `${name} is not a split this book can pay. `
      throw new IdentityError(`${why}A creator part may go only to creator (your balance) and rewards (holder rewards)`)
    }
    const v = BigInt(bps)
    if (v <= 0n) throw new IdentityError(`the ${name} split must be greater than zero`)
    sum += v
    clean[name] = v
  }
  if (sum !== 10_000n) {
    throw new IdentityError(
      `splits must sum to exactly 10000 basis points; yours sum to ${sum}`,
    )
  }
  return { totalBuyBps: total, platformBps: BigInt(platformBps), creatorBps: creatorPortion, splits: clean }
}
