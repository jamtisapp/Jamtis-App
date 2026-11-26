// Exact signed statement shared by the browser and book. No monetary authority.
export const REFERRAL_ALIAS_DOMAIN = 'XPAD-REFERRAL-ALIAS-V1'

export function canonicalReferralAlias(value) {
  if (typeof value !== 'string') throw new Error('Use 3–24 ASCII letters, numbers, hyphens or underscores.')
  const trimmed = value.trim()
  // Check before case folding: Unicode case folds must never become accepted ASCII.
  if (!/^[A-Za-z0-9_-]{3,24}$/.test(trimmed)) throw new Error('Use 3–24 ASCII letters, numbers, hyphens or underscores.')
  return trimmed.toLowerCase()
}

export function aliasMessage({ network, ownerPk, alias, nonce, notAfterHeight }) {
  if (typeof network !== 'string' || typeof ownerPk !== 'string' || typeof nonce !== 'string' || !['string', 'number'].includes(typeof notAfterHeight) || !/^[a-z]+$/.test(network) || !/^[0-9a-f]{64}$/.test(ownerPk) || !/^[0-9a-f]{64}$/.test(nonce) || !/^(0|[1-9][0-9]{0,9})$/.test(String(notAfterHeight))) {
    throw new Error('Invalid referral alias statement fields.')
  }
  return [REFERRAL_ALIAS_DOMAIN, network, ownerPk, canonicalReferralAlias(alias), nonce, String(notAfterHeight)].join('\n')
}
