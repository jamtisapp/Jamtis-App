// Calls to /api/account/* (optional sign-in; docs/accounts.md). The session is
// an HttpOnly cookie this script never sees; state-changing calls also carry
// the per-session CSRF value, kept in memory only.

import { CSRF_HEADER } from './account-crypto.js'

export class AccountApiError extends Error {
  constructor(message, status, extra = {}) {
    super(message)
    this.status = status
    this.extra = extra
  }
}

let csrf = null

async function call(method, path, body) {
  const headers = { accept: 'application/json' }
  if (method === 'POST') {
    headers['content-type'] = 'application/json'
    if (csrf) headers[CSRF_HEADER] = csrf
  }
  let res
  try {
    res = await fetch(`/api/account/${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    })
  } catch (err) {
    throw new AccountApiError(`the server could not be reached (${err.message})`, 0)
  }
  let data = null
  try {
    data = await res.json()
  } catch {
    throw new AccountApiError(`the server answered HTTP ${res.status} without JSON`, res.status)
  }
  if (!res.ok || data?.success === false) {
    const { success: _s, error, ...extra } = data ?? {}
    throw new AccountApiError(error ?? `HTTP ${res.status}`, res.status, extra)
  }
  if (data.data?.csrf) csrf = data.data.csrf
  return data.data
}

export const get = (path) => call('GET', path)
export const post = (path, body) => call('POST', path, body)

/** Public sign-in capabilities. No mail transport details are exposed. */
export async function accountCapabilities() {
  try {
    const res = await fetch('/api/health', { headers: { accept: 'application/json' } })
    const body = await res.json()
    return {
      enabled: body?.data?.accounts?.enabled === true,
      mailEnabled: body?.data?.accounts?.mailEnabled === true,
    }
  } catch {
    return { enabled: false, mailEnabled: false }
  }
}

/** Backwards-compatible capability check used by account-aware pages. */
export async function accountsEnabled() {
  return (await accountCapabilities()).enabled
}

/** The signed-in account (GET me), or null when signed out. */
export async function me() {
  try {
    return await get('me')
  } catch (err) {
    if (err.status === 401 || err.status === 404) return null
    throw err
  }
}

export function signedOut() {
  csrf = null
}

/** A 403 that asks for the second factor (account changes). */
export const needsFactor = (err) => err instanceof AccountApiError && err.status === 403 && err.extra?.secondFactorRequired === true

/** Plain words for times: "2 h 14 min", "3 days". */
export function span(ms) {
  const m = Math.max(0, Math.ceil(ms / 60000))
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 72) return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`
  return `${Math.round(h / 24)} days`
}

export const when = (t) =>
  new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

const METHOD = { key: 'recovery key', passkey: 'passkey', 'passkey+pin': 'passkey and PIN', password: 'email and password', 'name+password': 'sign-in name and password' }
export const methodName = (m) => METHOD[m] ?? m

const ACTIONS = {
  'enable-2fa': 'second factor on payouts turned on',
  'disable-2fa': 'second factor on payouts off',
  'allowlist-on': 'allowed addresses turned on',
  'allowlist-off': 'allowed addresses off',
  'limit-set': 'daily limit set',
  'limit-raise': 'daily limit raised',
  'limit-clear': 'daily limit removed',
  freeze: 'account frozen',
  unfreeze: 'account unfrozen',
  unlink: 'key taken out of protections',
}
const action = (a) => ACTIONS[a] ?? String(a ?? '').replace(/-/g, ' ')

/** What an alert means, in a few words. Never shows more than the server sent. */
export function alertText(kind, raw = {}) {
  const d = { ...raw, action: raw?.action ? action(raw.action) : raw?.action }
  const map = {
    login: `Signed in with ${methodName(d.method)}`,
    'passkey-added': `Passkey added${d.passkey ? `: ${d.passkey}` : ''}`,
    'passkey-removed': `Passkey removed${d.passkey ? `: ${d.passkey}` : ''}`,
    'passkey-clone-suspected': 'A passkey was used that looks copied. If that was not you, freeze now.',
    'passkey-pin-locked': 'A passkey PIN was typed wrong too many times and is locked',
    'security-change': `Security change${d.change ? `: ${d.change}` : d.action ? `: ${d.action}` : ''}`,
    'recovery-code-used': `A recovery code was used${d.left !== undefined ? ` (${d.left} left)` : ''}`,
    'second-factor-locked': 'Too many wrong codes: second-factor checks are paused',
    'address-added': `Payout address added${d.address ? `: ${d.address}` : ''} (usable after 48 h)`,
    'address-removed': `Payout address removed${d.address ? `: ${d.address}` : ''}`,
    'change-requested': `Change requested${d.action ? `: ${d.action}` : ''} (waits before it applies)`,
    'change-applied': `Change applied${d.action ? `: ${d.action}` : ''}`,
    'change-cancelled': `Change cancelled${d.action ? `: ${d.action}` : ''}`,
    'withdrawal-requested': 'Payout requested',
    'withdrawal-sent': 'Payout sent',
    'key-linked': 'A key was put under your account',
    'email-changed': 'Email changed',
  }
  return map[kind] ?? kind.replace(/-/g, ' ')
}
