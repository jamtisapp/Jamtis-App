import crypto from 'node:crypto'

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const HANDLE = /^@[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/

function scopeKey(db, assetId) {
  const existing = db.prepare('SELECT scope_key FROM holder_alias_scopes WHERE asset_id = ?').get(assetId)
  if (existing?.scope_key) return Buffer.from(existing.scope_key, 'hex')
  const created = crypto.randomBytes(32)
  db.prepare('INSERT INTO holder_alias_scopes (asset_id, scope_key) VALUES (?, ?)').run(assetId, created.toString('hex'))
  return created
}

function base32(bytes, length = 12) {
  let value = 0
  let bits = 0
  let out = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5 && out.length < length) {
      bits -= 5
      out += ALPHABET[(value >>> bits) & 31]
      value &= (1 << bits) - 1
    }
    if (out.length === length) break
  }
  return out
}

/** Stable inside one project, unlinkable to aliases made with another scope. */
export function holderPseudonym(scope, assetId, ownerPk) {
  const digest = crypto.createHmac('sha256', scope)
    .update('xmrpad-holder-v1\0')
    .update(assetId)
    .update('\0')
    .update(ownerPk)
    .digest()
  return `Holder ${base32(digest)}`
}

function percent(units, supply) {
  if (supply <= 0n) return '0.0000'
  const scaled = (units * 1_000_000n) / supply
  return `${scaled / 10_000n}.${String(scaled % 10_000n).padStart(4, '0')}`
}

/**
 * Public identity hook for a future authenticated social link. The resolver is
 * trusted only when it explicitly confirms both authentication and opt-in;
 * every other result falls back to a project-scoped pseudonym. No resolver is
 * wired by default, so this cannot invent social linkage.
 */
function publicLabel({ alias, assetId, ownerPk, resolvePublicIdentity }) {
  const candidate = resolvePublicIdentity?.({ assetId, ownerPk })
  if (
    candidate?.authenticated === true &&
    candidate?.optedIn === true &&
    typeof candidate.handle === 'string' &&
    HANDLE.test(candidate.handle)
  ) {
    return { label: candidate.handle, identityType: 'public-handle' }
  }
  return { label: alias, identityType: 'pseudonym' }
}

/** Derive a paginated public holder view exclusively from live ledger notes. */
export function projectHolders(db, market, { limit = 50, offset = 0, resolvePublicIdentity = null } = {}) {
  const assetId = String(market.assetId)
  const supply = BigInt(market.supply)
  const key = scopeKey(db, assetId)
  const byOwner = new Map()

  for (const row of db.prepare('SELECT owner_pk, units FROM notes WHERE asset_id = ? AND spent = 0').all(assetId)) {
    const units = BigInt(row.units)
    if (units < 0n) throw new Error('holder ledger contains negative units')
    byOwner.set(row.owner_pk, (byOwner.get(row.owner_pk) ?? 0n) + units)
  }

  const rows = [...byOwner]
    .filter(([, units]) => units > 0n)
    .map(([ownerPk, units]) => {
      const alias = holderPseudonym(key, assetId, ownerPk)
      return { ...publicLabel({ alias, assetId, ownerPk, resolvePublicIdentity }), units }
    })
    .sort((a, b) => (a.units === b.units ? a.label.localeCompare(b.label) : a.units > b.units ? -1 : 1))

  const ledgerUnits = rows.reduce((sum, row) => sum + row.units, 0n)
  const top = rows[0] ?? null
  const topFive = rows.slice(0, 5)
  const topFiveUnits = topFive.reduce((sum, row) => sum + row.units, 0n)
  const pageRows = rows.slice(offset, offset + limit)
  const visible = (row) => ({
    label: row.label,
    identityType: row.identityType,
    units: String(row.units),
    supplyPercent: percent(row.units, supply),
  })

  return {
    assetId,
    empty: rows.length === 0,
    emptyMessage: rows.length === 0 ? 'No holders yet.' : null,
    holderCount: rows.length,
    supplyUnits: String(supply),
    ledgerUnits: String(ledgerUnits),
    supplyDifferenceUnits: String(supply - ledgerUnits),
    concentration: {
      denominator: 'project-supply',
      topHolder: top ? visible(top) : null,
      topFive: {
        holderCount: topFive.length,
        units: String(topFiveUnits),
        supplyPercent: percent(topFiveUnits, supply),
      },
    },
    holders: pageRows.map(visible),
    page: {
      limit,
      offset,
      returned: pageRows.length,
      pageUnits: String(pageRows.reduce((sum, row) => sum + row.units, 0n)),
      nextOffset: offset + pageRows.length < rows.length ? offset + pageRows.length : null,
    },
  }
}
