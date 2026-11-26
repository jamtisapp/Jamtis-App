/**
 * Symbol clashes: the impersonation problem, handled by disclosure.
 *
 * The private chain already demonstrates the attack against ourselves: four
 * markets there share two symbols. A buyer who searches a ticker and picks the
 * wrong row sends real Monero to a market they did not mean to fund, and
 * nothing in the old flow would have told them another market by that name
 * existed at all.
 *
 * The policy has two layers, and the second reversed an earlier decision, so
 * the reasoning is recorded here rather than in the git history alone.
 *
 * Layer one, disclosure: every clash is visible at every point where money
 * moves. This never ranks claimants — being first to a ticker proves nothing
 * about being legitimate — it only states facts and lets the buyer check the
 * one thing that cannot be faked, the assetId.
 *
 * Layer two, exclusivity while alive (SYMBOL_EXCLUSIVE): a live market's
 * symbol cannot be re-registered, so a successful token cannot be vamped by a
 * same-ticker copy launched to siphon its momentum. The first version of this
 * file rejected exclusivity because it creates a squatting market — register
 * MOON for one creation fee, wait, sell it back. That cost is real and it was
 * accepted deliberately, with three bounds keeping it small: the claim dies
 * with the market rather than lasting forever, an unpaid claim expires after
 * CREATE_FEE_TTL_MS so holding a name always costs the fee, and the fee is
 * charged per name so a namespace lockout costs linearly. Disclosure remains
 * for what exclusivity cannot cover: dead markets' history, and operators who
 * switch exclusivity off.
 *
 * Clashes are matched on a skeleton, not on the raw string, because the
 * cheapest impersonation is a lookalike: MOON vs M0ON vs MO0N. The skeleton
 * folds characters that render alike in the fonts the terminal uses, so a
 * lookalike lands in the same bucket as its target and is disclosed alongside
 * it. The fold is deliberately small and fixed: symbols are already forced to
 * A-Z0-9 at creation, so the confusable set is tiny and enumerable, and a
 * larger Unicode-wide fold would be dead weight guarding entries that cannot
 * exist.
 */

/**
 * Fold the characters that render alike within A-Z0-9.
 *
 * Each group folds to one representative, arbitrarily but consistently: what
 * matters is that every spelling reaches the SAME skeleton, not which wins.
 *
 * The first version folded only five digits (0 1 2 5 8). Red team M4 showed
 * every other lookalike was accepted with no warning on any surface:
 * MU174CHAN, MQ174CHAN, MD174CHAN, MO174GHAN, MO174CKAN and MO174CHAM all
 * registered beside MO174CHAN. The groups below are the pairs that render
 * alike in the terminal's fonts at ticker size. 3/E stays apart on purpose,
 * because folding it would put unrelated tickers in one bucket.
 */
const CONFUSABLE_GROUPS = [
  ['O', 'D', 'Q', '0'],
  ['I', '1'],
  ['Z', '2'],
  ['S', '5'],
  ['B', '8'],
  ['C', 'G'],
  ['H', 'K'],
  ['M', 'N'],
  ['V', 'U', 'Y'],
]
const CONFUSABLE = Object.fromEntries(
  CONFUSABLE_GROUPS.flatMap(([rep, ...rest]) => rest.map((c) => [c, rep])),
)

/** The bucket a symbol lands in for clash detection. Not shown to users. */
export function skeleton(symbol) {
  return String(symbol ?? '')
    .trim()
    .toUpperCase()
    .replace(/./g, (c) => CONFUSABLE[c] ?? c)
}

/** Brand words only an owner key may launch under, in name or symbol, lookalikes included. */
const RESERVED_BRANDS = ['MOONERO'].map((w) => skeleton(w))

/** True when a coin name or symbol uses a reserved brand (M00NERO, Moon ero, …). */
export function usesReservedBrand(text) {
  const s = skeleton(String(text ?? '').replace(/[^A-Za-z0-9]/g, ''))
  return RESERVED_BRANDS.some((w) => s.includes(w))
}

/**
 * The shortest symbol for which a one-character difference counts as a clash.
 * MO174CHA is the ticker a hurried buyer types when MO174CHAN is cut off, so
 * one inserted, deleted or substituted character must be disclosed. Below
 * four characters nearly every ticker is one edit from another (BTC, ETC,
 * XTC), and a warning on everything is a warning nobody reads.
 */
export const EDIT_CLASH_MIN_LENGTH = 4

/** True when a and b differ by at most one insertion, deletion or substitution. */
export function withinOneEdit(a, b) {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1) return false
  const [s, l] = a.length <= b.length ? [a, b] : [b, a]
  let i = 0
  while (i < s.length && s[i] === l[i]) i++
  // Same length: skip one substituted character. Otherwise: skip one in l.
  return s.length === l.length ? s.slice(i + 1) === l.slice(i + 1) : s.slice(i) === l.slice(i + 1)
}

/** Every string one deletion away, plus itself. Two skeletons within one edit
 *  always share one of these, which makes lookup O(length) instead of O(markets). */
function deletionKeys(s) {
  const keys = new Set([s])
  for (let i = 0; i < s.length; i++) keys.add(s.slice(0, i) + s.slice(i + 1))
  return keys
}

/**
 * Index of every market by skeleton deletion keys, rebuilt only when the
 * database has changed. clashesFor runs once per market on a board render, so
 * scanning every market each call would be quadratic in the number of markets.
 */
const indexCache = new WeakMap()
function marketIndex(db) {
  const version = db.prepare('SELECT total_changes() AS n').get().n
  const cached = indexCache.get(db)
  if (cached && cached.version === version) return cached
  const rows = db
    .prepare('SELECT asset_id, symbol, name, status, created_at FROM markets ORDER BY created_at ASC')
    .all()
    .map((r) => ({ ...r, skel: skeleton(r.symbol) }))
  const byKey = new Map()
  for (const r of rows) {
    for (const k of deletionKeys(r.skel)) {
      if (!byKey.has(k)) byKey.set(k, [])
      byKey.get(k).push(r)
    }
  }
  const built = { version, byKey }
  indexCache.set(db, built)
  return built
}

/**
 * Every market whose symbol could be mistaken for this one, oldest first:
 * the same skeleton, or (for symbols of EDIT_CLASH_MIN_LENGTH or more) a
 * skeleton one edit away.
 *
 * Oldest first is presentation order, not a legitimacy ranking: age is the one
 * neutral fact a buyer can reason from ("the market I read about last week
 * cannot be the one created an hour ago").
 */
export function clashesFor(db, symbol, { excludeAssetId = null } = {}) {
  const target = skeleton(symbol)
  const { byKey } = marketIndex(db)
  const found = new Map()
  for (const k of deletionKeys(target)) {
    for (const r of byKey.get(k) ?? []) {
      if (found.has(r.asset_id) || r.asset_id === excludeAssetId) continue
      const same = r.skel === target
      const near =
        Math.min(r.skel.length, target.length) >= EDIT_CLASH_MIN_LENGTH && withinOneEdit(r.skel, target)
      if (same || near) found.set(r.asset_id, r)
    }
  }
  return [...found.values()]
    .sort((a, b) => a.created_at - b.created_at)
    .map((r) => ({
      assetId: r.asset_id,
      symbol: r.symbol,
      name: r.name,
      status: r.status,
      createdAt: r.created_at,
    }))
}

/**
 * The live market holding this symbol, if any: the one whose existence blocks
 * a new registration under SYMBOL_EXCLUSIVE.
 *
 * A market holds its symbol while it is alive. 'active' always holds.
 * 'awaiting_fee' holds only while younger than the TTL, because an unpaid
 * claim held forever would be a zero-cost squat. Everything else — refunded,
 * expired, failed — has released the name: the claim dies with the market.
 *
 * Oldest holder wins when several exist (possible where exclusivity was off
 * and is later turned on): consistent with disclosure order, and the only
 * deterministic choice that never re-ranks on a later read.
 */
export function blockingClaim(db, symbol, { excludeAssetId = null, ttlMs, nowMs = Date.now() } = {}) {
  const rows = db
    .prepare(
      `SELECT asset_id, symbol, name, status, created_at FROM markets
       WHERE symbol_skeleton = ? ORDER BY created_at ASC`,
    )
    .all(skeleton(symbol))
  for (const r of rows) {
    if (r.asset_id === excludeAssetId) continue
    const holds =
      r.status === 'active' ||
      (r.status === 'awaiting_fee' && nowMs - r.created_at < ttlMs)
    if (holds) {
      return {
        assetId: r.asset_id,
        symbol: r.symbol,
        name: r.name,
        status: r.status,
        createdAt: r.created_at,
      }
    }
  }
  return null
}

/**
 * The sentence shown wherever a clashing market is about to take money.
 * Written once so every surface says the same thing.
 */
export function clashWarning(symbol, clashes) {
  if (clashes.length === 0) return null
  const lookalike = clashes.some((c) => c.symbol !== String(symbol).trim().toUpperCase())
  return (
    `${clashes.length} other market${clashes.length === 1 ? '' : 's'} use` +
    `${clashes.length === 1 ? 's' : ''} ${lookalike ? 'this symbol or a lookalike of it' : 'this symbol'}. ` +
    `A symbol is not an identity. Verify the assetId before sending anything.`
  )
}
