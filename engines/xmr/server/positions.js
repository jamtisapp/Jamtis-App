// Positions and "Claim all" (tasks/lp-ui-autocompound-wallets.md section 1,
// docs/positions.md).
//
// Read side: GET /api/positions?keys=<hex,hex,...> gathers, for the public
// keys a browser holds, everything those keys already show one by one on the
// public per-key reads (/api/lp/positions, /api/pair/positions,
// /api/characters, /api/rewards/holder-position, /api/creator,
// /api/referral/dashboard): pool positions, Liquid NFTs and what each key may
// claim, with the live exit-fee floor and whether the claim can go now. It
// adds no money logic and never returns an address, a link or an account.
//
// Write side: POST /api/claims/batch takes a list of signed claim ops (the
// same CLAIM, CREATOR_CLAIM, REFERRAL_CLAIM, CHAR_REWARD_CLAIM and
// CHAR_CREATOR_CLAIM ops the single routes take) and settles each through its
// own handler, so every rule of a single claim applies unchanged. What is new
// is ONE second-factor proof for the whole batch: it is bound to
// batchDigest = sha256("XPAD-CLAIM-BATCH-V1\n<network>\n" + sorted op digests),
// recorded in the protections proof ledger against that digest, and handed to
// each op's guard as an in-process token that only covers the ops it was
// made for (server/protections.js guardBatch).

import crypto from 'node:crypto'
import { HttpError } from './book.js'
import { NETWORK, NETWORK_BYTE } from './config.js'
import { poolLpFeeNow, poolLpFeeTermsFor, quoteSell, spotPrice } from './curve.js'
import { opDigest, verifyOp } from './ops.js'
import { OPCODE, hex } from '../shared/ops-codec.js'

export const BATCH_DOMAIN = 'XPAD-CLAIM-BATCH-V1'
/** Keys one positions read may name. A browser has one per order, plus four. */
export const MAX_KEYS = 64
/** Claim ops one batch may carry. */
export const MAX_BATCH = 32

/** The claim ops a batch may carry: every claim that pays an earned balance. */
export const CLAIM_BATCH_OPCODES = Object.freeze([
  OPCODE.CLAIM,
  OPCODE.CREATOR_CLAIM,
  OPCODE.REFERRAL_CLAIM,
  OPCODE.CHAR_REWARD_CLAIM,
  OPCODE.CHAR_CREATOR_CLAIM,
])

const KIND_OF = {
  [OPCODE.CLAIM]: 'holder-rewards',
  [OPCODE.CREATOR_CLAIM]: 'creator-earnings',
  [OPCODE.REFERRAL_CLAIM]: 'referral',
  [OPCODE.CHAR_REWARD_CLAIM]: 'collector-rewards',
  [OPCODE.CHAR_CREATOR_CLAIM]: 'nft-creator',
}

const HEX64 = /^[0-9a-f]{64}$/

/** The digest one second-factor proof for a whole batch is bound to. */
export function batchDigest(opDigestsHex, network = NETWORK) {
  const sorted = [...opDigestsHex].map((d) => String(d).toLowerCase()).sort()
  return crypto.createHash('sha256').update(`${BATCH_DOMAIN}\n${network}\n${sorted.join('\n')}`, 'utf8').digest('hex')
}

const sum = (rows, col) => rows.reduce((t, r) => t + BigInt(r[col] ?? 0), 0n)

// ---------------------------------------------------------------- reads

/** Keys from ?keys=, checked and de-duplicated. */
export function parseKeys(raw) {
  const keys = [...new Set(String(raw ?? '').toLowerCase().split(',').map((k) => k.trim()).filter(Boolean))]
  if (keys.length === 0) throw new HttpError(400, 'keys must list at least one 64-hex public key')
  if (keys.length > MAX_KEYS) throw new HttpError(400, `at most ${MAX_KEYS} keys per request`)
  for (const k of keys) if (!HEX64.test(k)) throw new HttpError(400, 'every key must be a 64-hex public key')
  return keys
}

function marketLabel(book, assetId) {
  const m = book.market(assetId)
  return { symbol: m?.symbol ?? '', name: m?.name ?? '' }
}

function marketStage(market) {
  if (market.status !== 'active') return { stage: String(market.status).replaceAll('_', ' '), sellable: false, reason: 'This project is not live.' }
  if (market.frozen) return { stage: 'paused', sellable: false, reason: 'Trading is paused for this project.' }
  if (market.settlementMode === 'escrow' && market.outcome === 'failed') return { stage: 'refunded', sellable: false, reason: 'This launch failed and buyers were refunded.' }
  if (market.settlementMode === 'escrow' && market.outcome !== 'succeeded') return { stage: 'escrow', sellable: false, reason: 'Holdings cannot be sold until this launch succeeds.' }
  return { stage: market.graduated ? 'pool' : 'bonding curve', sellable: true, reason: '' }
}

/** Conservative finality from book state. The sell handler still checks the wallet live. */
function noteFinality(book, row) {
  if (row.order_confirmations !== null && row.order_confirmations !== undefined) {
    const confirmations = Number(row.order_confirmations)
    return confirmations >= book.exitFinality ? { state: 'final', confirmations } : { state: 'waiting', confirmations }
  }
  if (String(row.order_id ?? '').startsWith('bal:') && book.balances) {
    try {
      const buy = book.db.prepare('SELECT deps FROM bal_buys WHERE id = ?').get(String(row.order_id).slice(4))
      if (!buy) return { state: 'review' }
      const deps = JSON.parse(buy.deps || '[]')
      if (deps.length === 0) return { state: 'final' }
      const credits = deps.map((d) => {
        const i = d.indexOf(':')
        return book.db.prepare('SELECT final, voided FROM bal_credits WHERE deposit_id = ? AND txid = ?').get(d.slice(0, i), d.slice(i + 1))
      })
      if (credits.some((c) => !c || c.voided)) return { state: 'review' }
      return credits.every((c) => c.final) ? { state: 'final' } : { state: 'waiting' }
    } catch {
      return { state: 'review' }
    }
  }
  return { state: 'review' }
}

function estimatedTerminalSell(book, market, notes) {
  let live = { ...market }
  let payoutAtomic = 0n
  for (const note of notes.slice().sort((a, b) => a.created_at - b.created_at)) {
    const q = quoteSell(live, BigInt(note.units), book.exitFeeQuote().atomic, {
      terminalBps: book.terminalBpsFor('terminal'),
      withdrawalBps: book.withdrawals.bps,
    })
    if (!q.payable) return null
    payoutAtomic += q.payoutAtomic
    live = {
      ...live,
      reserveAtomic: q.nextReserveAtomic,
      poolUnits: q.nextReserveUnits,
      sold: live.graduated ? live.sold : live.sold - BigInt(note.units),
    }
  }
  return { payoutAtomic, noteCount: notes.length, venue: 'terminal', quoted: true }
}

/** Project-token inventory, aggregated across all unspent notes of all supplied keys. */
function tokenHoldingsFor(book, keys) {
  const marks = keys.map(() => '?').join(',')
  const rows = book.db
    .prepare(`SELECT n.asset_id, n.units, n.order_id, n.created_at, o.confirmations AS order_confirmations
              FROM notes n LEFT JOIN orders o ON o.id = n.order_id
              WHERE n.spent = 0 AND n.owner_pk IN (${marks})
              ORDER BY n.created_at, n.id`)
    .all(...keys)
  const grouped = new Map()
  for (const row of rows) {
    const list = grouped.get(row.asset_id) ?? []
    list.push(row)
    grouped.set(row.asset_id, list)
  }
  const out = []
  for (const [assetId, notes] of grouped) {
    const market = book.market(assetId)
    if (!market) continue
    const units = sum(notes, 'units')
    const stage = marketStage(market)
    const states = notes.map((n) => noteFinality(book, n))
    const finalNotes = states.filter((s) => s.state === 'final').length
    const waitingNotes = states.filter((s) => s.state === 'waiting').length
    const reviewNotes = states.filter((s) => s.state === 'review').length
    const minKnownConfirmations = states.reduce((min, s) => Number.isFinite(s.confirmations) ? Math.min(min, s.confirmations) : min, Infinity)
    const allFinal = finalNotes === notes.length
    const circulating = market.graduated ? market.supply - market.poolUnits : market.sold
    const sellability = !stage.sellable
      ? { status: stage.stage, reason: stage.reason }
      : reviewNotes
        ? { status: 'review', reason: 'Finality cannot be verified from the latest book state; selling rechecks it live.' }
        : waitingNotes
          ? { status: 'waiting', reason: `Waiting for ${book.exitFinality} confirmations before selling.` }
          : { status: 'sellable', reason: 'All notes are final; selling rechecks finality and price.' }
    let estimatedSell = null
    if (stage.sellable && allFinal) {
      try {
        estimatedSell = estimatedTerminalSell(book, market, notes)
      } catch {
        estimatedSell = null
      }
    }
    out.push({
      assetId,
      symbol: market.symbol,
      name: market.name,
      // only art this server stores (/media/...) is ever drawn
      logo: typeof market.identity?.logo?.url === 'string' && market.identity.logo.url.startsWith('/media/') ? market.identity.logo.url : '',
      units,
      // units at the current spot price, before fees: a glance figure, not a quote
      spotValueAtomic: (() => {
        try {
          return units * spotPrice(market)
        } catch {
          return 0n
        }
      })(),
      noteCount: notes.length,
      shareOfCirculatingBps: circulating > 0n ? (units * 10_000n) / circulating : null,
      stage: stage.stage,
      finality: {
        status: allFinal ? 'final' : reviewNotes ? 'review' : 'waiting',
        finalNotes,
        waitingNotes,
        reviewNotes,
        requiredConfirmations: book.exitFinality,
        ...(minKnownConfirmations === Infinity ? {} : { minKnownConfirmations }),
      },
      sellability,
      ...(estimatedSell ? { estimatedSell } : {}),
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.assetId.localeCompare(b.assetId))
}

/**
 * Holder rewards a key may take in one market now: mirrors Book.submitClaim
 * (escrow outcome, pause, the hold on rewards from deposits not yet final,
 * the floor). Read only.
 */
function holderRewards(book, assetId, ownerPk, height, floor) {
  const claimable = book.dividends.claimable(assetId, ownerPk)
  if (claimable <= 0n) return null
  const market = book.market(assetId)
  const finalGap = book.exitFinality - book.depositConfirmations
  const firstUnfinal = book.db
    .prepare('SELECT per_unit_before, created_at FROM dividend_inflows WHERE asset_id = ? AND height > ? ORDER BY rowid ASC LIMIT 1')
    .get(assetId, height - finalGap)
  let held = 0n
  if (firstUnfinal) {
    const unspent = sum(book.db.prepare('SELECT units FROM notes WHERE asset_id = ? AND owner_pk = ? AND spent = 0').all(assetId, ownerPk), 'units')
    const exited = sum(book.db.prepare('SELECT units FROM exits WHERE asset_id = ? AND owner_pk = ? AND created_at >= ?').all(assetId, ownerPk, firstUnfinal.created_at), 'units')
    held = book.dividends.accrualBound({ assetId, perUnitSince: BigInt(firstUnfinal.per_unit_before), units: unspent + exited })
  }
  if (held > claimable) held = claimable
  const amount = claimable - held
  let reason = ''
  if (market?.settlementMode === 'escrow' && market.outcome !== 'succeeded') {
    reason = market.outcome === 'failed' ? 'this launch failed and every buyer was refunded' : 'this launch is still in escrow; it can be claimed once it succeeds'
  } else if (book.dividends.isPaused(assetId)) reason = 'claims in this project are paused'
  return { amountAtomic: reason ? 0n : amount, heldBackAtomic: reason ? claimable : held, reason }
}

function creatorEarnings(book, keySet, height) {
  const out = []
  const rows = book.db
    .prepare("SELECT asset_id FROM markets WHERE COALESCE(json_extract(identity_json, '$.creator.pubkey'), '') != ''")
    .all()
  for (const { asset_id: assetId } of rows) {
    const market = book.market(assetId)
    if (!market) continue
    for (const e of book.creatorEntitlements(market, height)) {
      if (!keySet.has(e.pk) || e.owedAtomic <= 0n) continue
      out.push({
        key: e.pk,
        assetId,
        amountAtomic: market.frozen ? 0n : e.claimableNowAtomic,
        heldBackAtomic: market.frozen ? e.owedAtomic : e.heldBackAtomic,
        reason: market.frozen ? `this project is frozen: ${market.frozenReason}` : '',
      })
    }
  }
  return out
}

/** Mirrors CharacterBook #assertClaimable: claims in a collection wait until its latest mint or sale is final. */
function collectionHold(book, c, height) {
  if (c.frozen && String(c.frozenReason).startsWith('a chain reorganisation')) return `claims in this collection wait while a chain reorganisation is reviewed`
  const gap = book.exitFinality - book.depositConfirmations
  const recent = book.db.prepare("SELECT MAX(height) AS h FROM char_events WHERE collection_id = ? AND kind IN ('mint', 'sale')").get(c.collectionId)?.h
  if (recent !== null && recent !== undefined && Number(recent) > height - gap) {
    return `the latest mint or sale in this collection is not final yet; claims open again in up to ${Number(recent) + gap - height} blocks`
  }
  return ''
}

function claimable(kind, key, ref, label, { amountAtomic, heldBackAtomic = 0n, reason = '' }, floor) {
  const now = !reason && amountAtomic >= floor && amountAtomic > 0n
  return {
    kind,
    key,
    ...ref,
    label,
    amountAtomic,
    heldBackAtomic,
    floorAtomic: floor,
    claimableNow: now,
    reason: reason || (now ? '' : amountAtomic > 0n ? 'worth less than the network fee to send it; it keeps adding up' : heldBackAtomic > 0n ? 'waiting for deposits to become final' : 'nothing to claim yet'),
  }
}

/**
 * Everything the given keys hold and may claim. Public: each part is already
 * served per key by the routes named at the top of this file.
 */
export async function positionsFor(book, keys) {
  const height = await book.wallet.height()
  const floor = book.exitFeeQuote().atomic
  const keySet = new Set(keys)
  const launchpadPools = []
  const pairPools = []
  const liquidNfts = []
  const claimables = []
  const tokenHoldings = tokenHoldingsFor(book, keys)
  const chars = book.characters?.schema ? book.characters : null

  for (const key of keys) {
    // Launchpad pools: one row per project, positions of the same key summed.
    const byAsset = new Map()
    for (const p of book.lpPositionsOf(key)) {
      const cur = byAsset.get(p.assetId) ?? { shares: 0n, valueAtomic: 0n, valueUnits: 0n, shareOfPoolBps: 0n, positions: 0, each: [] }
      cur.shares += p.shares
      cur.valueAtomic += p.valueAtomic
      cur.valueUnits += p.valueUnits
      cur.shareOfPoolBps += p.shareOfPoolBps
      cur.positions += 1
      cur.each.push(p)
      byAsset.set(p.assetId, cur)
    }
    for (const [assetId, v] of byAsset) {
      const ev = (kind) => book.db.prepare('SELECT atomic, units FROM lp_events WHERE asset_id = ? AND owner_pk = ? AND kind = ?').all(assetId, key, kind)
      const adds = ev('add')
      const removes = ev('remove')
      const market = book.market(assetId)
      // A market that locked the dynamic LP fee (owner decision 2026-10-20):
      // every position earns it, and each has its own auto-compound slider.
      const earns = Boolean(market && poolLpFeeTermsFor(market))
      launchpadPools.push({
        key,
        assetId,
        ...marketLabel(book, assetId),
        positions: v.positions,
        shares: v.shares,
        shareOfPoolBps: v.shareOfPoolBps,
        valueAtomic: v.valueAtomic,
        valueUnits: v.valueUnits,
        depositedAtomic: sum(adds, 'atomic'),
        depositedUnits: sum(adds, 'units'),
        withdrawnAtomic: sum(removes, 'atomic'),
        withdrawnUnits: sum(removes, 'units'),
        feeShare: earns ? 'lp-fee' : 'none',
        ...(earns
          ? {
              feesEarnedAtomic: v.each.reduce((t, p) => t + (p.lpFeesEarnedAtomic ?? 0n), 0n),
              lpFee: poolLpFeeNow(market),
              each: v.each.map((p) => ({
                lpRho: p.lpRho,
                shares: p.shares,
                valueAtomic: p.valueAtomic,
                valueUnits: p.valueUnits,
                feesEarnedAtomic: p.lpFeesEarnedAtomic ?? 0n,
                feesTracked: Boolean(p.lpFeesTracked),
                autoCompound: book.autocompound?.viewPool(key, p.lpRho) ?? null,
              })),
            }
          : {}),
        lock: market?.frozen ? 'paused' : 'withdrawable',
        note: earns
          ? 'LP fees earned so far, from past trades only, in XMR. They are already inside the position and come out with it. Nothing here is a rate or a forecast.'
          : 'No fee share: liquidity providers earn no fee share in launchpad pools; pools are seeded by the team.',
      })
    }

    for (const p of book.pairs?.positionsOf(key) ?? []) {
      const adds = book.pairs.schema
        ? book.db.prepare("SELECT units_in, units_out FROM pair_events WHERE pair_id = ? AND owner_pk = ? AND kind = 'add' AND ref = ?").all(p.pairId, key, p.lpRho)
        : []
      const a = marketLabel(book, p.assetA)
      const b = marketLabel(book, p.assetB)
      pairPools.push({
        key,
        pairId: p.pairId,
        assetA: p.assetA,
        assetB: p.assetB,
        symbolA: a.symbol,
        symbolB: b.symbol,
        shares: p.shares,
        shareOfPoolBps: p.shareOfPoolBps,
        unitsA: p.unitsA,
        unitsB: p.unitsB,
        depositedA: sum(adds, 'units_in'),
        depositedB: sum(adds, 'units_out'),
        feesEarnedA: p.lpFeesEarnedA,
        feesEarnedB: p.lpFeesEarnedB,
        // The auto-compound slider (server/autocompound.js): 100% unless set.
        autoCompound: book.autocompound?.viewPair(key, p.lpRho) ?? null,
        lpRho: p.lpRho,
        lock: 'withdrawable',
        note: 'Fees earned so far, from past swaps only, in units of each coin. They are already inside the position and come out with it.',
      })
    }

    // Holder rewards.
    for (const { asset_id: assetId } of book.db.prepare('SELECT asset_id FROM dividend_shares WHERE owner_pk = ?').all(key)) {
      const r = holderRewards(book, assetId, key, height, floor)
      if (!r) continue
      const m = marketLabel(book, assetId)
      claimables.push(claimable('holder-rewards', key, { assetId }, `Holder rewards in ${m.symbol || assetId.slice(0, 8)}`, r, floor))
    }

    // Referral XMR (one balance per referrer key, across every project).
    if (book.referrals.earnedAtomic(key) > 0n) {
      const d = await book.referralDashboard(key)
      if (d.owedAtomic > 0n) {
        claimables.push(claimable('referral', key, {}, 'Referral earnings', { amountAtomic: d.claimableAtomic, heldBackAtomic: d.heldBackAtomic }, floor))
      }
    }

    if (chars) {
      const h = chars.holdings(key)
      for (const ch of h.characters) {
        const c = chars.collection(ch.collectionId)
        liquidNfts.push({
          key,
          characterId: ch.characterId,
          collectionId: ch.collectionId,
          collectionName: c?.name ?? '',
          serial: ch.serial,
          backingAtomic: ch.backingAtomic,
          // The auto-compound slider (server/autocompound.js): 0% unless set.
          autoCompound: book.autocompound?.viewNft(ch.characterId, key) ?? null,
          lock: 'locked-forever',
          note: 'The backing is locked to this NFT forever: nobody can withdraw it. It moves with the NFT when the NFT is sold.',
        })
      }
      for (const r of h.collectorRewards) {
        if (r.claimableAtomic <= 0n) continue
        const c = chars.collection(r.collectionId)
        const reason = c ? collectionHold(book, c, height) : 'no such collection'
        claimables.push(claimable('collector-rewards', key, { collectionId: r.collectionId }, `Collector rewards in ${c?.name ?? 'a collection'}`, { amountAtomic: reason ? 0n : r.claimableAtomic, heldBackAtomic: reason ? r.claimableAtomic : 0n, reason }, floor))
      }
      for (const r of h.creatorBalances ?? []) {
        if (r.owedAtomic <= 0n) continue
        const c = chars.collection(r.collectionId)
        const reason = c ? collectionHold(book, c, height) : 'no such collection'
        claimables.push(claimable('nft-creator', key, { collectionId: r.collectionId }, `Creator balance of ${c?.name ?? 'a collection'}`, { amountAtomic: reason ? 0n : r.owedAtomic, heldBackAtomic: reason ? r.owedAtomic : 0n, reason }, floor))
      }
    }
  }

  for (const e of creatorEarnings(book, keySet, height)) {
    const m = marketLabel(book, e.assetId)
    claimables.push(claimable('creator-earnings', e.key, { assetId: e.assetId }, `Creator earnings of ${m.symbol || e.assetId.slice(0, 8)}`, e, floor))
  }

  for (const c of claimables) {
    const q = book.withdrawals.quote(c.amountAtomic, { legacyNetworkCharged: false })
    c.withdrawalQuote = { withdrawalBps: q.withdrawalBps, withdrawalFeeAtomic: q.withdrawalFeeAtomic,
      networkFeeAtomic: q.networkFeeAtomic, netAtomic: q.payoutAtomic }
    if (!q.payable && c.claimableNow) { c.claimableNow = false; c.reason = 'does not cover the platform withdrawal and network fees' }
  }
  const now = claimables.filter((c) => c.claimableNow)
  return {
    height,
    claimFloorAtomic: floor,
    finalityConfirmations: book.exitFinality,
    keyLimit: MAX_KEYS,
    tokenHoldings,
    launchpadPools,
    pairPools,
    liquidNfts,
    claimables,
    totals: {
      positionsValueAtomic: tokenHoldings.reduce((t, h) => t + (h.spotValueAtomic ?? 0n), 0n),
      referralAtomic: claimables.filter((c) => c.kind === 'referral').reduce((t, c) => t + c.amountAtomic, 0n),
      creatorAtomic: claimables.filter((c) => c.kind === 'creator-earnings' || c.kind === 'nft-creator').reduce((t, c) => t + c.amountAtomic, 0n),
      claimableNowAtomic: now.reduce((t, c) => t + c.amountAtomic, 0n),
      claimableNowCount: now.length,
      waitingCount: claimables.length - now.length,
    },
    note:
      'Amounts are what is owed now and what was earned in the past; nothing here is a forecast. ' +
      'A claim worth less than the network fee to send it waits (the floor) and keeps adding up.',
  }
}

/** What the read above says one claim op would take now, for the batch checks. */
async function quoteOp(book, parsed, height, floorNow) {
  const f = parsed.fields
  const key = hex(f.ownerPk)
  const minFloor = (exitFee) => (f.minProceeds > exitFee ? f.minProceeds : exitFee)
  const chars = book.characters?.schema ? book.characters : null
  switch (parsed.opcode) {
    case OPCODE.CLAIM: {
      const assetId = hex(f.assetId)
      if (!book.market(assetId)) return { key, ref: { assetId }, amountAtomic: 0n, reason: 'no such project' }
      const r = holderRewards(book, assetId, key, height, floorNow) ?? { amountAtomic: 0n, reason: 'nothing to claim yet' }
      return { key, ref: { assetId }, floor: f.minProceeds > 0n ? f.minProceeds : floorNow, ...r }
    }
    case OPCODE.CREATOR_CLAIM: {
      const assetId = hex(f.assetId)
      const e = creatorEarnings(book, new Set([key]), height).find((x) => x.assetId === assetId)
      return { key, ref: { assetId }, floor: f.minProceeds > 0n ? f.minProceeds : floorNow, ...(e ?? { amountAtomic: 0n, reason: 'no creator earnings for this key' }) }
    }
    case OPCODE.REFERRAL_CLAIM: {
      const d = await book.referralDashboard(key)
      return { key, ref: {}, floor: f.minProceeds > 0n ? f.minProceeds : floorNow, amountAtomic: d.claimableAtomic, reason: '' }
    }
    case OPCODE.CHAR_REWARD_CLAIM:
    case OPCODE.CHAR_CREATOR_CLAIM: {
      const collectionId = hex(f.collectionId)
      const ref = { collectionId }
      if (!chars) return { key, ref, amountAtomic: 0n, reason: 'Liquid NFTs are not on this book' }
      const c = chars.collection(collectionId)
      if (!c) return { key, ref, amountAtomic: 0n, reason: 'no such collection' }
      const amount = parsed.opcode === OPCODE.CHAR_REWARD_CLAIM ? chars.claimable(key, collectionId) : c.creatorPk === key ? c.creatorEarned - c.creatorClaimed : 0n
      return { key, ref, floor: minFloor(floorNow), amountAtomic: amount, reason: collectionHold(book, c, height) }
    }
    default:
      throw new HttpError(400, 'a claim batch carries claim ops only')
  }
}

// ---------------------------------------------------------------- claim all

const running = new Set()

function ensureBatchSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS claim_batches (
      batch_digest   TEXT PRIMARY KEY,
      factor_account TEXT NOT NULL DEFAULT '',
      status         TEXT NOT NULL,
      result_json    TEXT NOT NULL DEFAULT '[]',
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
  `)
}

const HANDLER = {
  [OPCODE.CLAIM]: (book, op, auth) => book.submitClaim(op, auth),
  [OPCODE.CREATOR_CLAIM]: (book, op, auth) => book.submitCreatorClaim(op, auth),
  [OPCODE.REFERRAL_CLAIM]: (book, op, auth) => book.submitReferralClaim(op, auth),
  [OPCODE.CHAR_REWARD_CLAIM]: (book, op, auth) => book.characters.submitRewardClaim(op, auth),
  [OPCODE.CHAR_CREATOR_CLAIM]: (book, op, auth) => book.characters.submitCreatorClaim(op, auth),
}

const toJson = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))

/**
 * Claim all. `body` = { ops: [hex, ...] }. Order of checks:
 *   1. every op decodes, is signed, is a claim, appears once
 *   2. a batch already settled answers with its recorded result and pays
 *      nothing again (the same second-factor proof must be shown when one
 *      was needed; anyone else's replay is refused)
 *   3. each op is quoted like the positions read: one that cannot be paid
 *      now (under the floor, money not final yet, nothing owed) is skipped
 *      and reported, never sent
 *   4. account protections over everything left, all or nothing: frozen,
 *      allowlist, the daily limit against the batch total, then ONE second
 *      factor bound to the batch digest
 *   5. each op settles through its own handler, one after another, each
 *      with its own result; an item that fails does not undo one already paid
 */
export async function submitClaimBatch(book, body, secondFactor = null) {
  const allowed = new Set(['ops'])
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'send { "ops": ["<op hex>", ...] }')
  for (const k of Object.keys(body)) if (!allowed.has(k)) throw new HttpError(400, `unknown field ${k}`)
  if (!Array.isArray(body.ops) || body.ops.length === 0) throw new HttpError(400, 'ops must list at least one signed claim op')
  if (body.ops.length > MAX_BATCH) throw new HttpError(400, `at most ${MAX_BATCH} claims per batch`)

  const items = body.ops.map((h, index) => {
    let bytes
    let parsed
    try {
      bytes = Buffer.from(String(h).trim(), 'hex')
      if (bytes.length === 0 || bytes.toString('hex') !== String(h).trim().toLowerCase()) throw new Error('not hex')
      parsed = verifyOp(bytes, NETWORK_BYTE)
    } catch (err) {
      throw new HttpError(400, `op ${index + 1}: ${String(err.message ?? err)}`)
    }
    if (!CLAIM_BATCH_OPCODES.includes(parsed.opcode)) throw new HttpError(400, `op ${index + 1} is not a claim op; a claim-all batch carries claims only`)
    if (hex(parsed.signerPk) !== hex(parsed.fields.ownerPk)) throw new HttpError(400, `op ${index + 1} is not signed by the key it claims for`)
    return { index, bytes, parsed, digest: hex(opDigest(parsed.raw, parsed.bodyLen)), kind: KIND_OF[parsed.opcode], key: hex(parsed.fields.ownerPk) }
  })
  if (new Set(items.map((i) => i.digest)).size !== items.length) throw new HttpError(400, 'the same op appears twice in this batch')
  const target = (i) => `${i.parsed.opcode}:${i.key}:${i.parsed.fields.assetId ? hex(i.parsed.fields.assetId) : i.parsed.fields.collectionId ? hex(i.parsed.fields.collectionId) : ''}`
  if (new Set(items.map(target)).size !== items.length) throw new HttpError(400, 'two ops in this batch claim the same balance')

  const digest = batchDigest(items.map((i) => i.digest), book.protections?.network ?? NETWORK)
  ensureBatchSchema(book.db)
  if (running.has(digest)) throw new HttpError(409, 'this batch is being paid right now; wait for its result')

  const prior = book.db.prepare('SELECT * FROM claim_batches WHERE batch_digest = ?').get(digest)
  if (prior && prior.status === 'done') {
    if (prior.factor_account && !book.protections?.proofUsedFor(prior.factor_account, secondFactor, digest)) {
      throw new HttpError(403, 'this batch was already submitted and is never paid twice; only the second-factor proof it was sent with can read its result again')
    }
    return { batchDigest: digest, replayed: true, results: JSON.parse(prior.result_json), note: 'This batch was already settled; nothing was paid again.' }
  }

  // 3. Quote each op; skip what cannot be paid now.
  const height = await book.wallet.height()
  const floorNow = book.exitFeeQuote().atomic
  const done = new Map(prior ? JSON.parse(prior.result_json).map((r) => [r.opDigest, r]) : [])
  const results = []
  const send = []
  for (const it of items) {
    const q = await quoteOp(book, it.parsed, height, floorNow)
    it.ref = q.ref
    const withdrawal = book.withdrawals.quote(q.amountAtomic > 0n ? q.amountAtomic : 0n, { legacyNetworkCharged: false })
    it.amountAtomic = withdrawal.payoutAtomic > 0n ? withdrawal.payoutAtomic : 0n
    const base = { index: it.index, opDigest: it.digest, kind: it.kind, key: it.key, ...q.ref }
    if (done.has(it.digest) && done.get(it.digest).status !== 'skipped') {
      results.push(done.get(it.digest))
      continue
    }
    if (q.reason || !withdrawal.payable || q.amountAtomic < (q.floor ?? floorNow) || withdrawal.payoutAtomic < it.parsed.fields.minProceeds) {
      results.push({
        ...base,
        status: 'skipped',
        amountAtomic: q.amountAtomic > 0n ? q.amountAtomic : 0n,
        floorAtomic: q.floor ?? floorNow,
        reason: q.reason || (q.amountAtomic > 0n ? 'below the floor: worth less than the network fee to send it' : 'nothing to claim'),
      })
      continue
    }
    send.push(it)
  }

  // 4. Protections over every op in the batch, all or nothing, exactly as the
  // single routes guard before they look at any state: a frozen account or an
  // unlisted address is refused even when nothing would be paid. The limit
  // counts what would be sent.
  let auth = { secondFactor: null }
  let factorAccount = prior?.factor_account ?? ''
  if (book.protections) {
    if (prior?.factor_account) {
      // A crash or refusal mid-way: the same proof, already in the ledger for this digest, carries on.
      if (!book.protections.proofUsedFor(prior.factor_account, secondFactor, digest)) {
        throw new HttpError(403, `second factor required: send a proof bound to this request's digest ${digest} in the x-xmrpad-second-factor header`)
      }
    }
    const sending = new Set(send)
    const token = await book.protections.guardBatch(
      items.map((i) => ({ parsed: i.parsed, amountAtomic: sending.has(i) ? i.amountAtomic : 0n })),
      secondFactor,
      digest,
      { alreadyVerified: Boolean(prior?.factor_account) },
    )
    factorAccount = token.accountPk ?? factorAccount
    auth = { secondFactor: token }
  }
  if (send.length === 0) {
    return { batchDigest: digest, replayed: Boolean(prior), results: results.sort((a, b) => a.index - b.index), totalPaidAtomic: 0n, note: 'Nothing in this batch can be paid now; nothing was sent.' }
  }

  // 5. Settle each op through its own handler.
  running.add(digest)
  try {
    const at = Date.now()
    book.db
      .prepare('INSERT INTO claim_batches (batch_digest, factor_account, status, result_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(batch_digest) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at')
      .run(digest, factorAccount, 'running', toJson(results), at, at)
    for (const it of send) {
      const base = { index: it.index, opDigest: it.digest, kind: it.kind, key: it.key, ...it.ref }
      try {
        const r = await HANDLER[it.parsed.opcode](book, it.bytes, auth)
        results.push({ ...base, status: r.status === 'paid' ? 'paid' : 'queued', amountAtomic: BigInt(r.amountAtomic ?? 0), claimId: r.claimId ?? '', ...(r.txid ? { txid: r.txid } : {}) })
      } catch (err) {
        const status = err.status === 502 ? 'unknown' : 'failed'
        results.push({ ...base, status, amountAtomic: 0n, reason: String(err.message ?? err), httpStatus: err.status ?? 500 })
      }
      book.db.prepare('UPDATE claim_batches SET result_json = ?, updated_at = ? WHERE batch_digest = ?').run(toJson(results), Date.now(), digest)
    }
    results.sort((a, b) => a.index - b.index)
    book.db.prepare("UPDATE claim_batches SET status = 'done', result_json = ?, updated_at = ? WHERE batch_digest = ?").run(toJson(results), Date.now(), digest)
  } finally {
    running.delete(digest)
  }
  const paid = results.filter((r) => r.status === 'paid' || r.status === 'queued')
  return {
    batchDigest: digest,
    replayed: false,
    results: JSON.parse(toJson(results)),
    totalPaidAtomic: paid.reduce((t, r) => t + BigInt(r.amountAtomic), 0n),
    note: 'Each claim settles on its own: one that fails does not undo one already paid, and nothing is ever paid twice.',
  }
}

/** The routes, for server/index.js. */
export async function positionsRoute(p, method, url, { book, readJson, secondFactor }) {
  if (p === '/api/positions' && method === 'GET') return positionsFor(book, parseKeys(url.searchParams.get('keys')))
  if (p === '/api/claims/batch' && method === 'POST') return submitClaimBatch(book, await readJson(), secondFactor)
  throw new HttpError(404, 'no such route')
}
