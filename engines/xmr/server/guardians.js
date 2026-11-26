// The escape hatch.
//
// Receipts prove what a holder owns. The liability root proves we cannot
// rewrite the set of things we owe. Neither of those moves a single piconero
// if this server disappears, because the reserve sits in a wallet only we can
// spend from.
//
// Closing that gap has two halves:
//
//   1. CUSTODY      the reserve lives in an M-of-N Monero multisig, so a
//                   threshold of guardians can spend it without us. That half
//                   is wallet operations, documented in docs/vault-ceremony.md.
//
//   2. KNOWING WHO TO PAY   <- this file
//
// The second half is the one everybody forgets. Handing guardians the keys to
// a wallet full of Monero is useless if they have no authoritative, verifiable
// list of who is owed what. They would be sitting on other people's money with
// no way to return it that anyone could later audit.
//
// A RECOVERY MANIFEST is that list: every outstanding position, every payout
// address, every Merkle proof, and the operator's signature over the whole
// thing — self-contained, verifiable offline, and usable by people who do not
// have this codebase, this database, or any reason to trust us.

import crypto from 'node:crypto'
import { hex, unhex } from '../shared/ops-codec.js'
import { publicKeyFromRaw } from './ops.js'
import { LEAF_VERSION, leafHashFor, buildTree, buildProof, verifyProof } from './receipts.js'

export const MANIFEST_DOMAIN = 'XPAD-RECOVERY-MANIFEST-V1'

const utf8 = (s) => Buffer.from(String(s ?? ''), 'utf8')

/**
 * Recovery pays a PRO-RATA SHARE OF WHAT ACTUALLY EXISTS, not the exit value
 * the curve would have quoted.
 *
 * This distinction matters enormously and is easy to get wrong. A market's
 * quoted exit value assumes holders leave one at a time along a curve; in a
 * recovery everybody leaves at once, and the reserve is simply divided. Paying
 * quoted exit values would overpay whoever claimed first and leave the last
 * holders with nothing — a bank run, administered by us, in code.
 *
 * Splitting the reserve by units held gives every holder the same fraction of
 * the same pot, regardless of when they show up.
 */
export function proRataShares({ reserveAtomic, holders }) {
  const reserve = BigInt(reserveAtomic)
  const totalUnits = holders.reduce((sum, h) => sum + BigInt(h.units), 0n)
  if (totalUnits === 0n) {
    return { shares: [], distributed: 0n, remainder: reserve, totalUnits: 0n }
  }

  let distributed = 0n
  const shares = holders.map((h) => {
    const units = BigInt(h.units)
    const share = (reserve * units) / totalUnits
    distributed += share
    return { ...h, units, shareAtomic: share }
  })

  // Integer division always leaves a remainder. It is never invented, never
  // dropped, and never handed to whoever happens to sort first: it stays
  // recorded so guardians can see it and decide in the open.
  return { shares, distributed, remainder: reserve - distributed, totalUnits }
}

/**
 * Version of the holder/provider split below. 2: providers take their slice of
 * the pool's XMR, and the residual is shared by units (notes and providers'
 * slices of the pool's units alike).
 */
export const RECOVERY_RULE = 2

/** How a manifest's `characters` section pays: each holder its character's backing. */
export const CHARACTER_RECOVERY_RULE = 'backing-to-holder-v1'

/**
 * How a manifest's `balances` section pays (docs/balances.md): each in-app
 * XMR balance in full, on top of every market reserve, like creator,
 * referral and character rows. Balances are XMR held 1:1, not exposed to any
 * curve or pool, so they are not divided with note holders. If what the
 * guardians can spend is short of the on-top total, balanceRecoveryShares
 * cuts every balance by the same fraction (pro-rata by amount owed).
 */
export const BALANCE_RECOVERY_RULE = 'balance-in-full-v1'
/** The liability-root asset of a balance leaf (server/balances.js BALANCE_ASSET). */
export const BALANCE_LEAF_ASSET = 'xmr-balance'

/** Pay balance rows from `availableAtomic`: in full when it covers them, else pro-rata. */
export function balanceRecoveryShares({ rows, availableAtomic }) {
  const owed = rows.reduce((t, r) => t + BigInt(r.shareAtomic ?? r.units), 0n)
  const available = BigInt(availableAtomic)
  if (available >= owed) {
    return { full: true, shares: rows.map((r) => ({ ...r, payAtomic: BigInt(r.shareAtomic ?? r.units) })), distributed: owed, remainder: available - owed }
  }
  const pr = proRataShares({ reserveAtomic: available, holders: rows.map((r) => ({ ...r, units: BigInt(r.shareAtomic ?? r.units) })) })
  return { full: false, shares: pr.shares.map((s) => ({ ...s, payAtomic: s.shareAtomic })), distributed: pr.distributed, remainder: pr.remainder }
}

/**
 * Split one XMR-pool position's leaf into its two claims.
 *
 * The leaf commits to `units = floor(2 * s * y / S)` (server/receipts.js): the
 * position's slice of the pool's units, doubled. Halving it gives that slice,
 * and marking the slice at x / y gives the slice of the pool's XMR. Both are
 * derived from the committed leaf and the signed pool figures alone, so anyone
 * can recompute them, and both round down, so neither can exceed what
 * removeShares would give (s * x / S and s * y / S).
 */
export function splitProvider({ units, reserveAtomic, poolUnits }) {
  const u = BigInt(units)
  const x = BigInt(reserveAtomic)
  const y = BigInt(poolUnits)
  return {
    poolAtomic: y > 0n ? (u * x) / (2n * y) : 0n,
    heldUnits: u / 2n,
  }
}

/**
 * Build a self-contained recovery manifest.
 *
 * Deliberately verbose. It repeats data that could be derived, because the
 * reader may have nothing but this file: no database, no server, no repository.
 */
export function buildManifest({
  network,
  operatorPk,
  markets,
  notes,
  addresses = new Map(),
  creators = new Map(),
  referrers = [],
  characterBalances = [],
  height = 0,
  reason = '',
}) {
  // One canonical leaf ordering shared with the liability root, so a proof
  // generated here verifies against a root published months earlier.
  const sorted = [...notes].sort((a, b) =>
    a.assetId === b.assetId
      ? a.ownerPk === b.ownerPk
        ? a.rho < b.rho
          ? -1
          : 1
        : a.ownerPk < b.ownerPk
          ? -1
          : 1
      : a.assetId < b.assetId
        ? -1
        : 1,
  )
  // Same leaf version as the roots being published now, so the manifest's
  // root can be matched against /api/liability-root.
  const leafHash = leafHashFor(LEAF_VERSION)
  const leaves = sorted.map((n) => leafHash(n))
  const { root, levels } = buildTree(leaves)

  const byAsset = new Map()
  for (const [index, note] of sorted.entries()) {
    if (!byAsset.has(note.assetId)) byAsset.set(note.assetId, [])
    byAsset.get(note.assetId).push({ ...note, index })
  }

  const assets = []
  let owedTotal = 0n
  let unpayable = 0

  for (const market of markets) {
    const holders = byAsset.get(market.assetId) ?? []
    const noteHolders = holders.filter((h) => !h.rho.startsWith('lp:'))
    const reserve = BigInt(market.reserveAtomic)
    const poolUnits = BigInt(market.poolUnits ?? 0n)

    // The reserve backs two kinds of claim at once (docs/recovery.md, "The
    // recovery manifest"). It is divided as if every provider withdrew first
    // and then everybody holding units shared what is left:
    //
    //   1. each provider takes its slice of the pool's XMR, exactly what a
    //      withdrawal would hand it now (splitProvider);
    //   2. what is left, the locked depth's XMR, is divided pro-rata by units
    //      between every note (pair positions included) and every provider's
    //      slice of the pool's units, so every unit is worth the same.
    //
    // The locked depth's units are nobody's and claim nothing. Paying a
    // provider's units at the pool price on top of a full pro-rata division
    // (the rule before this one) paid the reserve out twice.
    const lp = []
    let lpPool = 0n
    let lpHeld = 0n
    for (const h of holders.filter((h) => h.rho.startsWith('lp:') && BigInt(h.units) > 0n)) {
      const split = splitProvider({ units: h.units, reserveAtomic: reserve, poolUnits })
      lpPool += split.poolAtomic
      lpHeld += split.heldUnits
      lp.push({ h, split })
    }
    const noteUnits = noteHolders.reduce((t, h) => t + BigInt(h.units), 0n)
    const claimUnits = noteUnits + lpHeld
    const sharedAtomic = reserve - lpPool
    const unitShare = (units) => (claimUnits === 0n ? 0n : (sharedAtomic * BigInt(units)) / claimUnits)

    const shares = noteHolders.map((h) => ({ ...h, units: BigInt(h.units), shareAtomic: unitShare(h.units) }))
    const distributed = shares.reduce((t, s) => t + s.shareAtomic, 0n)
    const remainder = reserve - distributed
    const totalUnits = noteUnits

    const payouts = shares.map((s) => {
      const address = addresses.get(`${s.ownerPk}:${s.rho}`) ?? ''
      if (!address) unpayable++
      return {
        ownerPk: s.ownerPk,
        rho: s.rho,
        units: String(s.units),
        shareAtomic: String(s.shareAtomic),
        // The address the holder themselves nominated when they bought. We do
        // not choose it, and a holder who never gave one appears here with an
        // empty address rather than being quietly dropped.
        payoutAddress: address,
        leaf: hex(leaves[s.index]),
        proof: buildProof(levels, s.index),
      }
    })

    // Pool providers, from the same leaf set.
    let lpAtomic = 0n
    const providers = lp.map(({ h, split }) => {
      const lpRho = h.rho.slice(3)
      const address = addresses.get(`${h.ownerPk}:${lpRho}`) ?? ''
      if (!address) unpayable++
      const heldShare = unitShare(split.heldUnits)
      const atomic = split.poolAtomic + heldShare
      lpAtomic += atomic
      return {
        ownerPk: h.ownerPk,
        lpRho,
        // The leaf's own units figure, which is the position's claim.
        units: String(h.units),
        poolAtomic: String(split.poolAtomic),
        heldUnits: String(split.heldUnits),
        heldShareAtomic: String(heldShare),
        atomicOut: String(atomic),
        payoutAddress: address,
        leaf: hex(leaves[h.index]),
        proof: buildProof(levels, h.index),
      }
    })

    // The creator's unclaimed fee balance. It is not part of the reserve (it
    // was charged on top of the price, like the platform fee), so it is listed
    // and totalled separately and never checked against the reserve. The
    // address is the last one the creator claimed to; an empty one is shown,
    // not dropped, and the creator proves who they are by signing with ownerPk.
    //
    // After a creator-role handover more than one key can be owed (the old
    // key keeps what was credited before the handover took effect). The
    // first row is `creator`, as before; any others are `otherCreators`,
    // present only when there are some, so older manifests keep their shape
    // and their signatures.
    const c = creators.get(market.assetId)
    const rows = (Array.isArray(c) ? c : c ? [c] : [])
      .filter((r) => BigInt(r.owedAtomic) > 0n)
      .map((r) => ({ ownerPk: r.ownerPk, owedAtomic: String(r.owedAtomic), payoutAddress: r.payoutAddress ?? '' }))
    const creator = rows[0] ?? null
    const otherCreators = rows.slice(1)
    unpayable += rows.filter((r) => !r.payoutAddress).length
    const creatorAtomic = rows.reduce((t, r) => t + BigInt(r.owedAtomic), 0n)

    owedTotal += distributed + lpAtomic + creatorAtomic
    assets.push({
      assetId: market.assetId,
      symbol: market.symbol,
      name: market.name,
      reserveAtomic: String(market.reserveAtomic),
      escrowAtomic: String(market.escrowAtomic ?? 0n),
      poolUnits: String(poolUnits),
      totalUnits: String(totalUnits),
      // Note units plus the providers' slices of the pool's units: the
      // divisor of the residual.
      claimUnits: String(claimUnits),
      // The reserve less every provider's slice of the pool's XMR.
      sharedAtomic: String(sharedAtomic),
      holders: payouts.length,
      distributedAtomic: String(distributed),
      remainderAtomic: String(remainder),
      payouts,
      providers,
      providersAtomic: String(lpAtomic),
      providerCount: providers.length,
      // What is left after paying everyone: integer rounding, or the whole
      // residual when no unit is held anywhere. It belongs to nobody.
      undistributedAtomic: String(remainder - lpAtomic),
      creator,
      ...(otherCreators.length ? { otherCreators } : {}),
    })
  }

  // XMR referral balances (server/referral.js). Book-wide, not per market: a
  // referrer is owed one balance earned across every market. Like a creator
  // row it was carved out of the platform's cut, not the reserve, so it is
  // totalled on top. Present only when there are some, so manifests from
  // before referral payouts keep their shape and their signatures.
  const referrerRows = [...referrers]
    .filter((r) => BigInt(r.owedAtomic) > 0n)
    .map((r) => ({ referrerPk: r.referrerPk, owedAtomic: String(r.owedAtomic), payoutAddress: r.payoutAddress ?? '' }))
    .sort((a, b) => (a.referrerPk < b.referrerPk ? -1 : a.referrerPk > b.referrerPk ? 1 : 0))
  unpayable += referrerRows.filter((r) => !r.payoutAddress).length
  owedTotal += referrerRows.reduce((t, r) => t + BigInt(r.owedAtomic), 0n)

  // Backed characters (server/characters.js, docs/backed-characters.md).
  // Each character's leaf (rho `char:<characterId>`, amount = its locked
  // backing) is paid to its current holder: the backing of a collection is
  // divided pro-rata by each character's own backing, which is exactly that
  // backing. Backing is XMR held apart from every reserve, so it is totalled
  // on top. Creator royalties and mint shares, collector rewards and sale
  // proceeds not yet paid are balance rows, also on top. The section exists
  // only when there are characters, so older manifests keep their bytes.
  const charHolders = sorted.map((n, index) => ({ ...n, index })).filter((n) => String(n.rho).startsWith('char:'))
  const balanceRows = [...characterBalances]
    .filter((r) => BigInt(r.owedAtomic) > 0n)
    .map((r) => ({ kind: String(r.kind), collectionId: String(r.collectionId), ownerPk: String(r.ownerPk), owedAtomic: String(r.owedAtomic), payoutAddress: r.payoutAddress ?? '' }))
    .sort((a, b) => {
      const ka = `${a.collectionId}:${a.kind}:${a.ownerPk}`
      const kb = `${b.collectionId}:${b.kind}:${b.ownerPk}`
      return ka < kb ? -1 : ka > kb ? 1 : 0
    })
  let characters = null
  if (charHolders.length || balanceRows.length) {
    const byCollection = new Map()
    for (const h of charHolders) {
      if (!byCollection.has(h.assetId)) byCollection.set(h.assetId, [])
      byCollection.get(h.assetId).push(h)
    }
    const collections = [...byCollection.entries()].map(([collectionId, rows]) => {
      const holders = rows.map((h) => {
        const address = addresses.get(`${h.ownerPk}:${h.rho}`) ?? ''
        if (!address) unpayable++
        return {
          ownerPk: h.ownerPk,
          rho: h.rho,
          units: String(h.units),
          shareAtomic: String(h.units),
          payoutAddress: address,
          leaf: hex(leaves[h.index]),
          proof: buildProof(levels, h.index),
        }
      })
      const backing = holders.reduce((t, h) => t + BigInt(h.shareAtomic), 0n)
      owedTotal += backing
      return { collectionId, backingAtomic: String(backing), holders }
    })
    unpayable += balanceRows.filter((r) => !r.payoutAddress).length
    owedTotal += balanceRows.reduce((t, r) => t + BigInt(r.owedAtomic), 0n)
    characters = {
      rule: CHARACTER_RECOVERY_RULE,
      collections,
      balances: balanceRows,
      note: 'Each character holder is paid the character\'s locked backing. Balance rows (creator, collector, seller) are paid in full on top.',
    }
  }

  // In-app XMR balances (server/balances.js). Each leaf (asset
  // `xmr-balance`, rho `bal:<balancePk>`, amount in atomic XMR) is paid in
  // full on top of the reserves. Present only when there are some, so older
  // manifests keep their bytes.
  const balanceHolders = sorted.map((n, index) => ({ ...n, index })).filter((n) => n.assetId === BALANCE_LEAF_ASSET && String(n.rho).startsWith('bal:'))
  let balances = null
  if (balanceHolders.length) {
    const rows = balanceHolders.map((h) => {
      const address = addresses.get(`${h.ownerPk}:${h.rho}`) ?? ''
      if (!address) unpayable++
      return { ownerPk: h.ownerPk, rho: h.rho, units: String(h.units), shareAtomic: String(h.units), payoutAddress: address, leaf: hex(leaves[h.index]), proof: buildProof(levels, h.index) }
    })
    const total = rows.reduce((t, r) => t + BigInt(r.shareAtomic), 0n)
    owedTotal += total
    balances = {
      rule: BALANCE_RECOVERY_RULE,
      totalAtomic: String(total),
      rows,
      note: 'Each in-app balance is paid in full, on top of every market reserve. If the money the guardians can spend is short of everything owed on top of the reserves, every balance is cut by the same fraction (balanceRecoveryShares).',
    }
  }

  return {
    domain: MANIFEST_DOMAIN,
    network,
    operatorPk,
    height,
    generatedAt: Date.now(),
    reason,
    liabilityRoot: hex(root),
    // Which leaf encoding the proofs use. Absent on manifests from before V2,
    // which verify with V1 leaves.
    leafVersion: LEAF_VERSION,
    // Provider rows (and their addresses) are inside the signature.
    signsProviders: true,
    // How the reserve is split between holders and providers (RECOVERY_RULE).
    // Signed; a verifier recomputes every row under it. Absent on manifests
    // from before, which keep their bytes and their weaker checks.
    recoveryRule: RECOVERY_RULE,
    leafCount: leaves.length,
    totals: {
      assets: assets.length,
      holders: leaves.length,
      owedAtomic: String(owedTotal),
      payoutsWithoutAddress: unpayable,
    },
    assets,
    ...(referrerRows.length ? { referrers: referrerRows } : {}),
    ...(characters ? { characters } : {}),
    ...(balances ? { balances } : {}),
    instructions:
      'Each liquidity provider is paid its slice of the pool XMR (poolAtomic); the rest of that market reserve (sharedAtomic) is divided pro-rata by units between every note and every provider slice of the pool units (heldUnits), over claimUnits. Verify every proof against liabilityRoot before paying anything, and verify liabilityRoot against a root the operator published BEFORE this manifest was generated. A manifest that only agrees with itself proves nothing.',
  }
}

// ---------------------------------------------------------------- two copies
//
// The manifest exists in two forms built from ONE build (same generatedAt,
// height, root, rows), each signed by the operator key:
//
//   GUARDIAN COPY  real payout addresses. Operator-only route; this is what
//                  guardians pay from.
//   PUBLIC COPY    identical, except every payoutAddress is replaced by
//                  payoutAddressHash = sha256 over length-prefixed
//                  (ADDRESS_COMMITMENT_DOMAIN, network, row id, address).
//
// Why a row-bound hash and not an HMAC with a per-manifest secret: the owner
// wants anyone holding a real address to be able to check it against the
// public row, and an HMAC key only guardians hold would make that impossible
// for holders. Binding the network and the row id (asset, owner key, rho) into
// each hash means one address used by two pseudonymous keys gives two
// unrelated hashes, so the public copy does not link them; and a reader cannot
// precompute one table for every row. What it cannot hide: somebody who already
// has a candidate address can test it against a row. Monero addresses are not
// enumerable, so this only confirms what the tester already knew.

export const ADDRESS_COMMITMENT_DOMAIN = 'XPAD-PAYOUT-ADDRESS-V1'

const lpBytes = (s) => {
  const b = utf8(s)
  const len = Buffer.alloc(4)
  len.writeUInt32BE(b.length)
  return Buffer.concat([len, b])
}

/** The hash the public copy publishes for one row. '' stays '' (no address given). */
export function addressCommitment({ network, row, address }) {
  if (!address) return ''
  return crypto
    .createHash('sha256')
    .update(Buffer.concat([ADDRESS_COMMITMENT_DOMAIN, network, row, address].map(lpBytes)))
    .digest('hex')
}

/**
 * Every row that carries a payout address, with its row id:
 *   note:<assetId>:<ownerPk>:<rho>        holder payouts
 *   lp:<assetId>:<ownerPk>:<lpRho>        liquidity providers
 *   creator:<assetId>:<ownerPk>           creator and otherCreators rows
 *   referrer:<referrerPk>                 referral balances
 */
export function addressRows(manifest) {
  const out = []
  for (const a of manifest.assets ?? []) {
    for (const p of a.payouts ?? []) out.push({ row: `note:${a.assetId}:${p.ownerPk}:${p.rho}`, entry: p })
    for (const p of a.providers ?? []) out.push({ row: `lp:${a.assetId}:${p.ownerPk}:${p.lpRho}`, entry: p })
    for (const c of [a.creator, ...(a.otherCreators ?? [])]) if (c) out.push({ row: `creator:${a.assetId}:${c.ownerPk}`, entry: c })
  }
  for (const r of manifest.referrers ?? []) out.push({ row: `referrer:${r.referrerPk}`, entry: r })
  for (const c of manifest.characters?.collections ?? []) {
    for (const h of c.holders ?? []) out.push({ row: `char:${c.collectionId}:${h.ownerPk}:${h.rho}`, entry: h })
  }
  for (const b of manifest.characters?.balances ?? []) out.push({ row: `char-balance:${b.collectionId}:${b.kind}:${b.ownerPk}`, entry: b })
  for (const b of manifest.balances?.rows ?? []) out.push({ row: `balance:${b.ownerPk}`, entry: b })
  return out
}

const isHashed = (manifest) => manifest?.addressForm === 'hashed'

/**
 * The public copy of a guardian manifest (unsigned: sign it with
 * signManifest). Same structure; each payoutAddress becomes payoutAddressHash.
 */
export function publicManifest(guardianManifest) {
  if (isHashed(guardianManifest)) throw new Error('that manifest is already the public copy')
  const { signature, ...unsigned } = guardianManifest
  const copy = structuredClone(unsigned)
  for (const { row, entry } of addressRows(copy)) {
    entry.payoutAddressHash = addressCommitment({ network: copy.network, row, address: entry.payoutAddress })
    delete entry.payoutAddress
  }
  copy.addressForm = 'hashed'
  copy.addressCommitment = {
    domain: ADDRESS_COMMITMENT_DOMAIN,
    hash: 'sha256 of the length-prefixed fields: domain, network, row id, address (each a 4-byte big-endian length then UTF-8)',
    rowIds: ['note:<assetId>:<ownerPk>:<rho>', 'lp:<assetId>:<ownerPk>:<lpRho>', 'creator:<assetId>:<ownerPk>', 'referrer:<referrerPk>', ...(copy.balances ? ['balance:<balancePk>'] : [])],
    note: 'Payout addresses are published hashed. Guardians hold the signed copy with the real addresses and pay only from that. If you know your address, hash it with your row id and compare.',
  }
  return copy
}

/** Row ids in a public copy whose hash matches this address. */
export function rowsForAddress(manifest, address) {
  if (!isHashed(manifest)) throw new Error('rowsForAddress takes the public (hashed) copy')
  return addressRows(manifest)
    .filter(({ row, entry }) => entry.payoutAddressHash && entry.payoutAddressHash === addressCommitment({ network: manifest.network, row, address }))
    .map(({ row }) => row)
}

/**
 * Does this guardian copy hash to this public copy, row for row? Compares the
 * signed bytes, so every figure a guardian acts on must match too. Both
 * signatures are checked by verifyManifest; this checks they describe one plan.
 */
export function matchesPublic(guardianManifest, publicCopy) {
  if (isHashed(guardianManifest) || !isHashed(publicCopy)) return false
  const { signature, ...pub } = publicCopy
  return manifestBytes(publicManifest(guardianManifest)).equals(manifestBytes(pub))
}

/**
 * What recovery tooling pays: [{ row, address, atomic }]. Only from a verified
 * guardian copy; the public copy has no addresses to pay, and paying from an
 * unverified list is the failure this whole file exists to prevent.
 */
export function guardianPayouts(manifest, { expectedRoot = null } = {}) {
  if (isHashed(manifest)) throw new Error('this is the public copy: its addresses are hashed. Pay only from the signed guardian copy.')
  const check = verifyManifest(manifest, { expectedRoot })
  if (!check.ok) throw new Error(`the guardian copy does not verify: ${check.problems.join('; ')}`)
  return addressRows(manifest).map(({ row, entry }) => ({
    row,
    address: entry.payoutAddress,
    atomic: String(entry.shareAtomic ?? entry.atomicOut ?? entry.owedAtomic),
  }))
}

/** Canonical bytes of a manifest. Only fields a guardian would act on. */
export function manifestBytes(manifest) {
  const parts = []
  const push = (s) => {
    const b = utf8(s)
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    parts.push(len, b)
  }
  push(MANIFEST_DOMAIN)
  push(manifest.network)
  push(manifest.operatorPk)
  push(String(manifest.height))
  push(String(manifest.generatedAt))
  push(manifest.liabilityRoot)
  // Signed from V2 on, so the leaf version cannot be swapped under a valid
  // signature. Omitted for V1 manifests, whose signatures predate it.
  if (Number(manifest.leafVersion ?? 1) >= 2) push(`leafVersion:${manifest.leafVersion}`)
  if (manifest.signsProviders === true) push('signsProviders')
  // Signed from rule 2 on, with the pool figures and provider split each row
  // is recomputed from. Older manifests keep their bytes.
  const rule = Number(manifest.recoveryRule ?? 1)
  if (rule >= 2) push(`recoveryRule:${manifest.recoveryRule}`)
  // Signed only on the public copy, so a hashed manifest can never pass as a
  // guardian copy and guardian copies keep the bytes they always had.
  const hashed = isHashed(manifest)
  if (hashed) push('addressForm:hashed')
  const address = (row) => (hashed ? (row.payoutAddressHash ?? '') : row.payoutAddress)
  push(String(manifest.leafCount))
  for (const asset of manifest.assets) {
    push(asset.assetId)
    push(asset.reserveAtomic)
    push(asset.totalUnits)
    if (rule >= 2) {
      push(asset.poolUnits)
      push(asset.claimUnits)
      push(asset.sharedAtomic)
    }
    for (const p of asset.payouts) {
      push(p.ownerPk)
      push(p.rho)
      push(p.units)
      push(p.shareAtomic)
      push(address(p))
    }
    // Provider rows were not signed before, so a provider's address could be
    // swapped under a valid signature. Manifests that say so sign them; ones
    // from before keep their bytes, and removing the flag breaks the signature.
    if (manifest.signsProviders === true && asset.providers?.length) {
      push('providers')
      for (const p of asset.providers) {
        push(p.ownerPk)
        push(p.lpRho)
        push(p.units)
        if (rule >= 2) {
          push(p.poolAtomic)
          push(p.heldUnits)
          push(p.heldShareAtomic)
        }
        push(p.atomicOut)
        push(address(p))
      }
    }
    // Signed only when present, so manifests from before creator fees keep
    // their signatures.
    if (asset.creator) {
      push('creator')
      push(asset.creator.ownerPk)
      push(asset.creator.owedAtomic)
      push(address(asset.creator))
    }
    if (asset.otherCreators?.length) {
      push('otherCreators')
      for (const r of asset.otherCreators) {
        push(r.ownerPk)
        push(r.owedAtomic)
        push(address(r))
      }
    }
  }
  // Signed only when present, so manifests from before referral payouts keep
  // their signatures.
  if (manifest.referrers?.length) {
    push('referrers')
    for (const r of manifest.referrers) {
      push(r.referrerPk)
      push(r.owedAtomic)
      push(address(r))
    }
  }
  // Signed only when present, so manifests from before backed characters
  // keep their signatures.
  if (manifest.characters) {
    push('characters')
    push(manifest.characters.rule)
    for (const c of manifest.characters.collections ?? []) {
      push(c.collectionId)
      push(c.backingAtomic)
      for (const h of c.holders ?? []) {
        push(h.ownerPk)
        push(h.rho)
        push(h.units)
        push(h.shareAtomic)
        push(address(h))
      }
    }
    push('characterBalances')
    for (const b of manifest.characters.balances ?? []) {
      push(b.kind)
      push(b.collectionId)
      push(b.ownerPk)
      push(b.owedAtomic)
      push(address(b))
    }
  }
  // Signed only when present, so manifests from before balances keep their
  // signatures.
  if (manifest.balances) {
    push('balances')
    push(manifest.balances.rule)
    push(manifest.balances.totalAtomic)
    for (const b of manifest.balances.rows ?? []) {
      push(b.ownerPk)
      push(b.rho)
      push(b.units)
      push(b.shareAtomic)
      push(address(b))
    }
  }
  return Buffer.concat(parts)
}

export function signManifest(manifest, operatorKey) {
  return {
    ...manifest,
    signature: crypto.sign(null, manifestBytes(manifest), operatorKey.privateKey).toString('hex'),
  }
}

/**
 * Verify a manifest without trusting the party that handed it to you.
 *
 * Checks, in order of how badly each failure would hurt:
 *   1. arithmetic  — do the shares actually add up to what is claimed
 *   2. inclusion   — is every payout provably in the committed root
 *   3. signature   — did the operator sign this exact set of numbers
 *
 * Arithmetic comes first on purpose. A correctly signed manifest that pays out
 * more than the reserve holds is worse than an unsigned one, because it looks
 * authoritative right up until the money runs out.
 */
export function verifyManifest(manifest, { expectedRoot = null } = {}) {
  const problems = []

  if (manifest?.domain !== MANIFEST_DOMAIN) {
    return { ok: false, problems: ['this is not a recovery manifest'] }
  }

  // The public copy carries only hashes; a raw address in it is a leak, and
  // an unknown form is not something a guardian can act on.
  const hashed = isHashed(manifest)
  if (manifest.addressForm !== undefined && !hashed) problems.push(`unknown address form ${manifest.addressForm}`)
  for (const { entry } of addressRows(manifest)) {
    if (hashed && entry.payoutAddress !== undefined) problems.push('the public copy carries a raw payout address')
    if (hashed && !/^([0-9a-f]{64})?$/.test(String(entry.payoutAddressHash ?? ''))) problems.push('a payout address hash is malformed')
  }

  let holders = 0
  let owed = 0n
  let leafHash
  try {
    leafHash = leafHashFor(Number(manifest.leafVersion ?? 1))
  } catch (err) {
    return { ok: false, problems: [err.message] }
  }

  for (const asset of manifest.assets ?? []) {
    const reserve = BigInt(asset.reserveAtomic)
    let sum = 0n
    let units = 0n

    for (const p of asset.payouts ?? []) {
      sum += BigInt(p.shareAtomic)
      units += BigInt(p.units)
      holders++

      if (!verifyProof({ leaf: p.leaf, path: p.proof, root: manifest.liabilityRoot })) {
        problems.push(`${asset.symbol}: the proof for ${p.ownerPk.slice(0, 12)} does not verify`)
      }
      const expectedLeaf = hex(
        leafHash({ assetId: asset.assetId, ownerPk: p.ownerPk, rho: p.rho, units: p.units }),
      )
      if (expectedLeaf !== p.leaf) {
        problems.push(`${asset.symbol}: the leaf for ${p.ownerPk.slice(0, 12)} is not this payout`)
      }
    }

    // Providers are paid from the same reserve as the note holders. The sum of
    // both lists must fit inside the reserve, or the manifest is not payable.
    // Under rule 2 every row is also recomputed from the committed leaves and
    // the signed pool figures, so XMR cannot be moved between rows either.
    const rule = Number(manifest.recoveryRule ?? 1)
    if (rule > RECOVERY_RULE) problems.push(`unknown recovery rule ${manifest.recoveryRule}`)
    if (rule === 2) {
      try {
        const y = BigInt(asset.poolUnits)
        let lpPool = 0n
        let lpHeld = 0n
        const splits = (asset.providers ?? []).map((p) => {
          const s = splitProvider({ units: p.units, reserveAtomic: reserve, poolUnits: y })
          lpPool += s.poolAtomic
          lpHeld += s.heldUnits
          return s
        })
        const noteUnits = (asset.payouts ?? []).reduce((t, p) => t + BigInt(p.units), 0n)
        const claim = noteUnits + lpHeld
        const shared = reserve - lpPool
        const share = (u) => (claim === 0n ? 0n : (shared * BigInt(u)) / claim)
        if (BigInt(asset.claimUnits) !== claim) problems.push(`${asset.symbol}: the claim units do not match notes plus providers' pool units (${claim})`)
        if (BigInt(asset.sharedAtomic) !== shared) problems.push(`${asset.symbol}: the shared residual does not match the reserve less the providers' pool XMR (${shared})`)
        for (const p of asset.payouts ?? []) {
          if (BigInt(p.shareAtomic) !== share(p.units)) {
            problems.push(`${asset.symbol}: the payout for ${p.ownerPk.slice(0, 12)} is not its pro-rata share of the residual`)
          }
        }
        ;(asset.providers ?? []).forEach((p, i) => {
          const s = splits[i]
          const held = share(s.heldUnits)
          if (
            BigInt(p.poolAtomic) !== s.poolAtomic ||
            BigInt(p.heldUnits) !== s.heldUnits ||
            BigInt(p.heldShareAtomic) !== held ||
            BigInt(p.atomicOut) !== s.poolAtomic + held
          ) {
            problems.push(`${asset.symbol}: the split for provider ${p.ownerPk.slice(0, 12)} is not its pool slice plus its pro-rata share of the residual`)
          }
        })
      } catch {
        problems.push(`${asset.symbol}: the pool figures needed to recompute the split are missing or malformed`)
      }
    }
    let providerSum = 0n
    for (const p of asset.providers ?? []) {
      const atomic = BigInt(p.atomicOut)
      providerSum += atomic
      holders++

      if (!verifyProof({ leaf: p.leaf, path: p.proof, root: manifest.liabilityRoot })) {
        problems.push(`${asset.symbol}: the proof for provider ${p.ownerPk.slice(0, 12)} does not verify`)
      }
      const expectedLeaf = hex(
        leafHash({ assetId: asset.assetId, ownerPk: p.ownerPk, rho: `lp:${p.lpRho}`, units: p.units }),
      )
      if (expectedLeaf !== p.leaf) {
        problems.push(`${asset.symbol}: the leaf for provider ${p.ownerPk.slice(0, 12)} is not this position`)
      }
      if (!(hashed ? p.payoutAddressHash : p.payoutAddress)) {
        problems.push(`${asset.symbol}: provider ${p.ownerPk.slice(0, 12)} has no payout address`)
      }
    }
    if (asset.providersAtomic !== undefined && BigInt(asset.providersAtomic) !== providerSum) {
      problems.push(`${asset.symbol}: the provider total does not match the sum of its positions`)
    }

    if (sum + providerSum > reserve) {
      problems.push(
        `${asset.symbol}: payouts total ${sum + providerSum} but the reserve holds ${reserve} — this manifest would run out of money`,
      )
    }
    if (units !== BigInt(asset.totalUnits)) {
      problems.push(`${asset.symbol}: unit total does not match the sum of its payouts`)
    }
    const remainder = reserve - sum
    if (BigInt(asset.remainderAtomic) !== remainder) {
      problems.push(`${asset.symbol}: the stated remainder does not match reserve minus note payouts`)
    }
    if (asset.undistributedAtomic !== undefined) {
      const expected = remainder - providerSum
      if (BigInt(asset.undistributedAtomic) < 0n) {
        problems.push(`${asset.symbol}: the undistributed figure is negative, so more is promised than the reserve holds`)
      }
      if (BigInt(asset.undistributedAtomic) !== expected) {
        problems.push(
          `${asset.symbol}: the undistributed figure does not match remainder minus provider payouts (${expected}; ${asset.undistributedAtomic})`,
        )
      }
    }
    // The creator row is paid on top of the reserve, so it only adds to the
    // total owed; it must name a key and a positive amount.
    let creatorAtomic = 0n
    for (const row of [asset.creator, ...(asset.otherCreators ?? [])]) {
      if (!row) continue
      const atomic = BigInt(row.owedAtomic)
      creatorAtomic += atomic
      if (atomic <= 0n) problems.push(`${asset.symbol}: the creator row owes nothing`)
      if (!/^[0-9a-f]{64}$/.test(String(row.ownerPk ?? ''))) {
        problems.push(`${asset.symbol}: the creator row names no valid creator key`)
      }
    }
    owed += sum + providerSum + creatorAtomic
  }

  // Referral rows are paid on top of every reserve, like creator rows.
  for (const row of manifest.referrers ?? []) {
    const atomic = BigInt(row.owedAtomic)
    owed += atomic
    if (atomic <= 0n) problems.push('a referrer row owes nothing')
    if (!/^[0-9a-f]{64}$/.test(String(row.referrerPk ?? ''))) problems.push('a referrer row names no valid referrer key')
  }

  // Backed characters: every holder row is in the root, is that character's
  // leaf, and is paid exactly its backing; balance rows name a key and owe
  // something.
  if (manifest.characters) {
    if (manifest.characters.rule !== CHARACTER_RECOVERY_RULE) problems.push(`unknown character recovery rule ${manifest.characters.rule}`)
    for (const c of manifest.characters.collections ?? []) {
      let sum = 0n
      for (const h of c.holders ?? []) {
        holders++
        const share = BigInt(h.shareAtomic)
        sum += share
        if (!String(h.rho).startsWith('char:')) problems.push(`collection ${String(c.collectionId).slice(0, 12)}: a holder row is not a character`)
        if (share !== BigInt(h.units)) problems.push(`collection ${String(c.collectionId).slice(0, 12)}: a holder is not paid exactly its character's backing`)
        if (!verifyProof({ leaf: h.leaf, path: h.proof, root: manifest.liabilityRoot })) {
          problems.push(`collection ${String(c.collectionId).slice(0, 12)}: the proof for ${String(h.ownerPk).slice(0, 12)} does not verify`)
        }
        const expectedLeaf = hex(leafHash({ assetId: c.collectionId, ownerPk: h.ownerPk, rho: h.rho, units: h.units }))
        if (expectedLeaf !== h.leaf) problems.push(`collection ${String(c.collectionId).slice(0, 12)}: the leaf for ${String(h.ownerPk).slice(0, 12)} is not this character`)
      }
      if (sum !== BigInt(c.backingAtomic)) problems.push(`collection ${String(c.collectionId).slice(0, 12)}: the backing total does not match its holders`)
      owed += sum
    }
    for (const b of manifest.characters.balances ?? []) {
      const atomic = BigInt(b.owedAtomic)
      owed += atomic
      if (atomic <= 0n) problems.push('a character balance row owes nothing')
      if (!['creator', 'collector', 'seller', 'refund'].includes(b.kind)) problems.push(`a character balance row has an unknown kind ${b.kind}`)
      if (!/^[0-9a-f]{64}$/.test(String(b.ownerPk ?? ''))) problems.push('a character balance row names no valid key')
    }
  }

  // In-app balances: every row is in the root, is that balance's own leaf,
  // and is paid exactly what it is owed.
  if (manifest.balances) {
    if (manifest.balances.rule !== BALANCE_RECOVERY_RULE) problems.push(`unknown balance recovery rule ${manifest.balances.rule}`)
    let sum = 0n
    for (const b of manifest.balances.rows ?? []) {
      holders++
      const share = BigInt(b.shareAtomic)
      sum += share
      if (b.rho !== `bal:${b.ownerPk}`) problems.push(`balance ${String(b.ownerPk).slice(0, 12)}: the row is not a balance leaf`)
      if (share !== BigInt(b.units)) problems.push(`balance ${String(b.ownerPk).slice(0, 12)}: not paid exactly what it is owed`)
      if (!verifyProof({ leaf: b.leaf, path: b.proof, root: manifest.liabilityRoot })) problems.push(`balance ${String(b.ownerPk).slice(0, 12)}: the proof does not verify`)
      const expectedLeaf = hex(leafHash({ assetId: BALANCE_LEAF_ASSET, ownerPk: b.ownerPk, rho: b.rho, units: b.units }))
      if (expectedLeaf !== b.leaf) problems.push(`balance ${String(b.ownerPk).slice(0, 12)}: the leaf is not this balance`)
    }
    if (sum !== BigInt(manifest.balances.totalAtomic)) problems.push('the balance total does not match its rows')
    owed += sum
  }

  // Gold Rush was removed. A manifest still carrying its section came from an
  // older release and is recovered with that release, never paid here with
  // its rows silently dropped.
  if (manifest.gold) problems.push('this manifest carries a Gold Rush section; Gold Rush was removed from this release, so recover it with the release that produced it')

  if (holders !== Number(manifest.totals?.holders ?? -1)) {
    problems.push('the holder count does not match the payouts listed')
  }
  if (owed !== BigInt(manifest.totals?.owedAtomic ?? -1n)) {
    problems.push('the stated total owed does not match the sum of the payouts')
  }

  if (expectedRoot && expectedRoot !== manifest.liabilityRoot) {
    problems.push(
      'the liability root does not match the one published earlier — the set of holders may have been altered',
    )
  }

  let signatureValid = false
  if (manifest.signature) {
    try {
      const { signature, ...unsigned } = manifest
      signatureValid = crypto.verify(
        null,
        manifestBytes(unsigned),
        publicKeyFromRaw(unhex(manifest.operatorPk)),
        Buffer.from(signature, 'hex'),
      )
    } catch {
      signatureValid = false
    }
    if (!signatureValid) problems.push('the operator signature does not verify')
  } else {
    problems.push('this manifest is unsigned')
  }

  return {
    ok: problems.length === 0,
    signatureValid,
    holders,
    owedAtomic: owed,
    problems,
  }
}

/**
 * Guardian set configuration.
 *
 * Deliberately data, not policy. Who the guardians are, and whether they can be
 * trusted, is a human question this file cannot answer. What it can do is make
 * the arrangement explicit and checkable rather than a claim on a landing page.
 */
export function describeGuardians(config) {
  const guardians = config?.guardians ?? []
  const threshold = Number(config?.threshold ?? 0)
  const problems = []

  if (guardians.length < 2) problems.push('a single guardian is not a recovery plan')
  if (threshold < 2) problems.push('a threshold below two means one party can move the reserve alone')
  if (threshold > guardians.length) problems.push('the threshold cannot exceed the number of guardians')
  if (threshold === guardians.length && guardians.length > 2) {
    problems.push(
      'requiring every guardian means one unreachable guardian freezes the reserve permanently',
    )
  }

  return {
    threshold,
    total: guardians.length,
    scheme: `${threshold}-of-${guardians.length}`,
    guardians: guardians.map((g) => ({ label: g.label, contact: g.contact ?? '', pubkey: g.pubkey ?? '' })),
    operatorIsGuardian: guardians.some((g) => g.isOperator),
    problems,
    sound: problems.length === 0,
  }
}
