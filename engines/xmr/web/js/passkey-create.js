// Making a passkey for this browser's account, shared by the account page and
// the "Add funds" sheet (which creates the account in place before a first
// payment). Moved out of account.js unchanged; docs/accounts.md describes it.

import * as AC from './account-crypto.js'
import { el, setStatus, seedHex, unhex } from './core.js'
import { post } from './account-api.js'
import { stepUp } from './second-factor.js'

const seedBytes = () => unhex(seedHex())
const plain = (err) => (err?.cancelled ? '' : String(err?.message ?? err))

export const accountKey = () => AC.accountKeyFromSeed(seedBytes())

export async function keyLogin(account) {
  const ch = await post('key/challenge', { purpose: 'login' })
  const proof = await AC.signAccountProof(account.privateKey, 'login', ch.challenge)
  return post('key/login', { accountPk: account.publicKeyHex, ...proof })
}

export async function keyProof(account) {
  const ch = await post('key/challenge', { purpose: 'wrap' })
  return AC.signAccountProof(account.privateKey, 'wrap', ch.challenge)
}

// ---------------------------------------------------------------- PIN sheet

export function pinSheet({ create }) {
  const pin = el('input', { id: 'ac-pin', type: 'password', inputmode: 'numeric', autocomplete: create ? 'new-password' : 'current-password', minlength: '6', maxlength: '64', 'aria-describedby': 'ac-pin-help' })
  const again = create ? el('input', { id: 'ac-pin2', type: 'password', inputmode: 'numeric', autocomplete: 'new-password', maxlength: '64' }) : null
  const msg = el('p', { class: 'ac-factor-status', role: 'alert', hidden: '' })
  const ok = el('button', { class: 'primary', type: 'submit', text: create ? 'Save PIN' : 'Unlock' })
  const cancel = el('button', { class: 'ac-ghost', type: 'button', text: 'Cancel' })
  const form = el(
    'form',
    { method: 'dialog', novalidate: '' },
    el('label', { for: 'ac-pin', text: create ? 'Choose a PIN for this passkey' : 'Your passkey PIN' }),
    pin,
    el('p', {
      id: 'ac-pin-help',
      class: 'ac-help',
      text: create
        ? 'Your device cannot unlock the key by itself, so a PIN does it. At least 6 digits; longer is safer. 5 wrong tries lock it.'
        : 'The PIN you chose when you made this passkey. 5 wrong tries lock it.',
    }),
    create ? el('label', { for: 'ac-pin2', text: 'Type it again' }) : null,
    again,
    el('div', { class: 'ac-row' }, ok, cancel),
  )
  const dialog = el('dialog', { class: 'xp-sheet ac-factor', 'aria-labelledby': 'ac-pin-title' }, el('div', { class: 'xp-sheet-head' }, el('h2', { id: 'ac-pin-title', text: create ? 'Set a PIN' : 'Enter your PIN' })), form, msg)
  document.body.append(dialog)
  return new Promise((resolve, reject) => {
    const done = (fn, v) => {
      dialog.close()
      dialog.remove()
      fn(v)
    }
    form.addEventListener('submit', (e) => {
      e.preventDefault()
      const v = pin.value
      const bad = v.length < 6 ? 'At least 6 characters.' : create && v !== again.value ? 'The two PINs are not the same.' : ''
      if (bad) {
        msg.textContent = bad
        msg.hidden = false
        pin.focus()
        return
      }
      done(resolve, v)
    })
    const no = () => done(reject, Object.assign(new Error('cancelled'), { cancelled: true }))
    cancel.addEventListener('click', no)
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault()
      no()
    })
    dialog.showModal()
    pin.focus()
  })
}

// ---------------------------------------------------------------- passkeys

export const passkeysWork = () => Boolean(globalThis.PublicKeyCredential && navigator.credentials?.create)

export function passkeyError(err) {
  if (err?.name === 'NotAllowedError') return 'The passkey request was closed or timed out. Nothing changed.'
  if (err?.name === 'InvalidStateError') return 'This device already has a passkey for this account.'
  if (err?.name === 'SecurityError') return 'Passkeys only work on this site’s own address. Open it directly, not through another site.'
  return plain(err)
}

/** Create a passkey for the signed-in account; it locks this browser's recovery key. */
export async function registerPasskey(account, m, status, { allowPin = true } = {}) {
  const o = await post('passkey/register/options', {})
  setStatus(status, 'info', 'Your device will ask for your face, fingerprint or screen lock…')
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: AC.fromB64u(o.challenge),
      rp: o.rp,
      user: { id: AC.fromB64u(o.user.id), name: o.user.name, displayName: o.user.displayName },
      pubKeyCredParams: o.pubKeyCredParams,
      timeout: o.timeout,
      attestation: 'none',
      authenticatorSelection: o.authenticatorSelection,
      excludeCredentials: (o.excludeCredentials ?? []).map((c) => ({ type: 'public-key', id: AC.fromB64u(c.id) })),
      extensions: { prf: { eval: { first: AC.fromB64u(o.prfSalt) } } },
    },
  })
  const fields = AC.registrationFields(cred)
  const ext = cred.getClientExtensionResults?.()?.prf
  let prfOut = ext?.results?.first ?? null
  if (!prfOut && ext?.enabled) {
    // Some authenticators report PRF only on a get(); this one never leaves the page.
    const a = await navigator.credentials.get({
      publicKey: {
        challenge: AC.randomBytes(32),
        rpId: o.rp.id,
        allowCredentials: [{ type: 'public-key', id: cred.rawId }],
        userVerification: 'required',
        extensions: { prf: { eval: { first: AC.fromB64u(o.prfSalt) } } },
      },
    })
    prfOut = a.getClientExtensionResults?.()?.prf?.results?.first ?? null
  }
  const seed = seedBytes()
  const context = AC.wrapContext.passkey(account.publicKeyHex, fields.credentialId)
  const body = { ...fields, label: deviceLabel() }
  if (prfOut) {
    body.prf = true
    body.wrappedKey = await AC.wrapSecret(await AC.prfWrapKey(prfOut), seed, context)
  } else {
    // A PIN is stretched with Argon2, which only the sign-in page may run (its CSP).
    if (!allowPin) throw Object.assign(new Error('This device needs a PIN with its passkey, which is set on the Account page. Use a recovery key for now; you can add the passkey later.'), { needsPin: true })
    const pin = await pinSheet({ create: true })
    setStatus(status, 'info', 'Locking your key with the PIN… (a second or two)')
    const salt = AC.newSalt()
    const k = await AC.derivePinKeys(pin, salt, o.pinShare, o.pinKdf)
    body.prf = false
    body.wrappedKey = await AC.wrapSecret(k.wrapKey, seed, context)
    body.pin = { salt, kdf: o.pinKdf, verifier: k.verifier }
  }
  body.keyProof = await keyProof(account)
  return stepUp('passkey-add', m, (sf) => post('passkey/register', sf ? { ...body, secondFactor: sf } : body), 'Adding a passkey is a security change, so your second factor is needed.')
}

export function deviceLabel() {
  const ua = navigator.userAgent
  const os = /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'device'
  return `${os}, added ${new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`
}
