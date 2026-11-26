// Sign in (passkey, email, recovery key) and the ways to sign in.
//
// Whatever the way in, it ends with the same 32-byte recovery seed in this
// browser: unlocked here with the passkey, the PIN or the password, and never
// sent to the server (docs/accounts.md). The account itself is a key derived
// from that seed; signing in with it links none of the keys you trade with.

import * as AC from './account-crypto.js'
import { $, el, setStatus, seedHex, importSeed, loadNotes, loadPositions, hex, unhex, store, mountBanner } from './core.js'
import { post, get, me, accountCapabilities, signedOut, when, methodName, span } from './account-api.js'
import { accountMailUi } from './account-mail-ui.js'
import { confirmSheet, stepUp } from './second-factor.js'
import { PROTECT_KEY, prepareSecurityRequest, sendSecurityRequest } from './account-link.js'
import { accountKey, keyLogin, keyProof, pinSheet, passkeysWork, passkeyError, registerPasskey } from './passkey-create.js'

async function prepareMainBalance() {
  try {
    const { depositAddress } = await import('./balance.js')
    await depositAddress()
  } catch {
    // Funding may still be in a gated rehearsal. Wallet creates it later.
  }
}
import { drawQr } from './qr.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const ICONS = {
  name: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M4 21a8 8 0 0 1 16 0',
  passkey: 'M12 3a6 6 0 0 1 6 6v2 M6 11V9a6 6 0 0 1 2.5-4.9 M12 7a2 2 0 0 1 2 2v3c0 3.5-1 6.5-3 9 M10 9v3c0 2.5-.8 4.5-2 6 M16 13c0 3-.7 5.6-2 8',
  email: 'M3 6h18v12H3z M3 7l9 6 9-6',
  seed: 'M8 16a4 4 0 1 1 3.5-6H21v3h-2v2h-3v-2h-4.5A4 4 0 0 1 8 16z M7 12h.01',
}
function svg(name) {
  const s = document.createElementNS(SVG_NS, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) s.setAttribute(k, v)
  const p = document.createElementNS(SVG_NS, 'path')
  p.setAttribute('d', ICONS[name])
  s.append(p)
  return s
}

const put = (node, ...kids) => node.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false))
const show = (node, on = true) => {
  if (node) node.hidden = !on
}
const sections = ['#loading', '#off', '#choose', '#flow', '#signedin', '#ways', '#task']
const only = (...ids) => sections.forEach((s) => show($(s), ids.includes(s)))

const localItems = () => loadNotes().length + loadPositions().length
const seedBytes = () => unhex(seedHex())
const short = (h) => `${h.slice(0, 8)}…`
const plain = (err) => (err?.cancelled ? '' : String(err?.message ?? err))
let capabilities = { enabled: false, mailEnabled: false }
const mailUi = () => accountMailUi(capabilities.mailEnabled)

// ---------------------------------------------------------------- key helpers

/**
 * Make `seed` this browser's recovery key. If another key with projects is
 * here, say so first: the projects list on this device belongs to that key.
 */
async function adoptSeed(seed) {
  const next = hex(seed)
  if (next === seedHex()) return false
  const n = localItems()
  if (n > 0) {
    const ok = await confirmSheet({
      title: 'Replace the recovery key in this browser?',
      body: [
        `This browser holds a different recovery key, with ${n} coin ${n === 1 ? 'entry' : 'entries'} on this device.`,
        'Signing in puts your account’s key here instead. The old key is not deleted anywhere else, but this browser forgets it. Only continue if it is written down (Wallet page, “reveal”).',
      ],
      yes: 'Replace it',
      no: 'Keep the old key',
      danger: true,
    })
    if (!ok) throw Object.assign(new Error('Kept the recovery key that was here. You are signed in, but this browser still uses the old key.'), { kept: true })
  }
  importSeed(next)
  return true
}

/** If this account already has protections on, new notes from this browser are put under it from birth. */
async function syncProtectFlag(accountPk) {
  try {
    const st = await sendSecurityRequest(await prepareSecurityRequest('state'))
    const s = st.state ?? st
    if (s?.protected && s.links?.length) {
      const h = await (await fetch('/api/health')).json()
      store.set(PROTECT_KEY, JSON.stringify({ accountPk, network: h.data.network }))
    }
  } catch {
    /* protections off on this server, or unreachable: nothing to sync */
  }
}

async function finishSignIn(seed, accountPk, status) {
  const k = await AC.accountKeyFromSeed(seed)
  if (k.publicKeyHex !== accountPk) throw new Error('the unlocked key does not belong to this account; nothing was changed')
  try {
    await adoptSeed(seed)
  } catch (err) {
    if (!err.kept) throw err
    setStatus(status, 'warn', err.message)
    await renderSignedIn()
    return
  }
  await syncProtectFlag(accountPk)
  await renderSignedIn()
}

async function signInWithPasskey(status) {
  const o = await post('passkey/login/options', {})
  setStatus(status, 'info', 'Your device will ask for your face, fingerprint or screen lock…')
  const cred = await navigator.credentials.get({
    publicKey: {
      challenge: AC.fromB64u(o.challenge),
      rpId: o.rpId,
      timeout: o.timeout,
      userVerification: 'required',
      allowCredentials: [],
      extensions: { prf: { eval: { first: AC.fromB64u(o.prfSalt) } } },
    },
  })
  const r = await post('passkey/login', AC.assertionFields(cred))
  if (!r.pinRequired) {
    const out = cred.getClientExtensionResults?.()?.prf?.results?.first
    if (!out) throw new Error('your device did not unlock the key this time. Try again, or sign in another way.')
    const seed = await AC.unwrapSecret(await AC.prfWrapKey(out), r.wrappedKey, AC.wrapContext.passkey(r.accountPk, r.credentialId))
    return finishSignIn(seed, r.accountPk, status)
  }
  const pin = await pinSheet({ create: false })
  setStatus(status, 'info', 'Checking your PIN… (a second or two)')
  const { verifier } = await AC.derivePinKeys(pin, r.pinSalt, '', r.pinKdf)
  let s
  try {
    s = await post('passkey/pin', { pinTicket: r.pinTicket, pinVerifier: verifier })
  } catch (err) {
    if (err.extra?.attemptsLeft !== undefined) {
      throw new Error(`That PIN is not right. ${err.extra.attemptsLeft} ${err.extra.attemptsLeft === 1 ? 'try' : 'tries'} left. Tap “Sign in with passkey” to try again.`)
    }
    if (err.extra?.pinLocked) throw new Error(mailUi().pinLocked)
    throw err
  }
  const { wrapKey } = await AC.derivePinKeys(pin, r.pinSalt, s.pinShare, r.pinKdf)
  const seed = await AC.unwrapSecret(wrapKey, s.wrappedKey, AC.wrapContext.passkey(s.accountPk, s.credentialId))
  return finishSignIn(seed, s.accountPk, status)
}

// ---------------------------------------------------------------- recovery codes

function showCodes(codes, { title = 'Save your recovery codes', then }) {
  const task = $('#task')
  only('#signedin', '#ways', '#task')
  $('#taskhead').textContent = title
  const done = el('button', { class: 'primary ac-big', type: 'button', disabled: '', text: 'Done' })
  const box = el('input', { type: 'checkbox', id: 'ac-saved' })
  const copyBtn = el('button', { class: 'ac-ghost', type: 'button', text: 'Copy all' })
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'))
      copyBtn.textContent = 'Copied'
    } catch {
      copyBtn.textContent = 'Copy failed: write them down'
    }
  })
  box.addEventListener('change', () => (done.disabled = !box.checked))
  done.addEventListener('click', () => {
    put($('#taskbody'))
    show(task, false)
    then?.()
  })
  put($('#taskbody'), 
    el('p', { class: 'ac-lead' }, 'Each code gets you in once if you lose your passkey or authenticator app. ', el('b', { text: 'They are shown only now.' }), ' Keep them somewhere safe, not next to your password.'),
    el('ol', { class: 'ac-codes', 'aria-label': 'Recovery codes' }, codes.map((c) => el('li', { text: c }))),
    el('div', { class: 'ac-row' }, copyBtn),
    el('label', { class: 'ac-check', for: 'ac-saved' }, box, 'I saved them'),
    el('div', { class: 'ac-row' }, done),
  )
  show(task)
  $('#taskhead').focus()
}

// ---------------------------------------------------------------- sign-in chooser

const WAYS = {
  name: {
    title: 'Sign-in name',
    line: 'A private sign-in name and a password. Works on any device. No email.',
    say: 'Sign-in name: pick a private name and a password, like most sites. The name is only for signing in and is never shown to anyone.',
  },
  passkey: {
    title: 'Passkey',
    line: 'Your face, fingerprint or screen lock opens it. Nothing to remember.',
    say: 'Passkey: your phone or computer unlocks your account with your face, fingerprint or screen lock. No password, and fake sites cannot use it.',
  },
  email: {
    title: 'Email',
    get line() { return mailUi().chooserLine },
    get say() { return mailUi().chooserSay },
  },
  seed: {
    title: 'Recovery key',
    line: 'The 64-character key from your wallet page. Most private.',
    say: 'Recovery key: the key you wrote down. The server learns nothing about you, but if you lose it, nobody can help.',
  },
}

/** The shell's top-bar button follows the page: "Sign in" or "Account". */
function topLabel(signedIn) {
  const a = document.querySelector('.xp-signin')
  if (!a) return
  const label = signedIn ? 'Account' : 'Sign in'
  a.setAttribute('aria-label', label)
  const span = a.querySelector('span')
  if (span) span.textContent = label
}

function renderChoose() {
  only('#choose')
  topLabel(false)
  const existing = localItems() > 0
  const order = existing ? ['seed', 'name', 'passkey', 'email'] : ['name', 'passkey', 'email', 'seed']
  const list = $('.ac-choices')
  put(list, 
    ...order.map((way) => {
      const w = WAYS[way]
      const primary = existing ? way === 'seed' : way === 'name'
      const tag = way === 'name' && !existing ? el('em', { class: 'ac-tag', text: 'Simplest' }) : way === 'passkey' ? el('em', { class: 'ac-tag ac-tag-soft', text: 'Most secure' }) : way === 'seed' && existing ? el('em', { class: 'ac-tag', text: 'Already here' }) : null
      const b = el('button', { class: 'ac-choice', type: 'button', 'data-way': way, id: `way-${way}`, 'data-primary': primary ? '' : null }, svg(way), el('b', { text: w.title }), tag, el('span', { text: w.line }))
      b.addEventListener('click', () => openFlow(way))
      for (const ev of ['mouseenter', 'focus']) b.addEventListener(ev, () => ($('#say').textContent = w.say))
      return el('li', {}, b)
    }),
  )
  if (existing) $('#say').textContent = 'You already have a recovery key in this browser, so that is the quickest way in. A passkey is easier on other devices.'
}

function openFlow(way) {
  only('#flow')
  const body = $('#flowbody')
  const status = $('#flowstatus')
  setStatus(status, 'info', '')
  $('#flowhead').textContent = { name: 'Sign in', passkey: 'Sign in with a passkey', email: 'Sign in with email', seed: 'Sign in with your recovery key' }[way]
  put(body, ...{ name: nameFlow, passkey: passkeyFlow, email: emailFlow, seed: seedFlow }[way](status))
  $('#flowhead').focus()
}

function busyRun(buttons, status, fn) {
  return async () => {
    buttons.forEach((b) => (b.disabled = true))
    try {
      await fn()
    } catch (err) {
      const m = err?.name ? passkeyError(err) : plain(err)
      setStatus(status, m ? 'bad' : 'info', m)
    } finally {
      buttons.forEach((b) => (b.disabled = false))
    }
  }
}

function passkeyFlow(status) {
  const signIn = el('button', { class: 'primary ac-big', type: 'button', text: 'Sign in with passkey' })
  const create = el('button', { class: 'ac-ghost ac-big', type: 'button', text: 'Create a passkey' })
  if (!passkeysWork()) {
    signIn.disabled = true
    create.disabled = true
    setStatus(status, 'warn', 'This browser cannot use passkeys. Use email or your recovery key instead.')
  }
  const all = [signIn, create]
  signIn.addEventListener('click', busyRun(all, status, () => signInWithPasskey(status)))
  create.addEventListener(
    'click',
    busyRun(all, status, async () => {
      setStatus(status, 'info', 'Signing in with this browser’s recovery key first…')
      const account = await accountKey()
      await keyLogin(account)
      const m = await me()
      const r = await registerPasskey(account, m, status)
      await prepareMainBalance()
      setStatus(status, 'good', 'Passkey made. Next time, tap “Sign in with passkey” on any device that has it.')
      if (r.recoveryCodes) showCodes(r.recoveryCodes, { then: renderSignedIn })
      else await renderSignedIn()
    }),
  )
  return [
    el('p', { class: 'ac-lead', text: 'Already made a passkey for jamtis? Use it here.' }),
    signIn,
    el('h3', { text: 'No passkey yet?' }),
    el('p', { class: 'ac-lead', text: 'Make one now. It locks the recovery key that is already in this browser, so the passkey alone can bring it back on another device.' }),
    create,
  ]
}

// ---------------------------------------------------------------- sign-in name + password

const NAME_RE = /^[a-z0-9][a-z0-9._-]{2,23}$/i
const NAME_HELP = 'Private. Only used to sign in. Never shown to anyone. 3 to 24 letters, digits, dots, dashes or underscores.'
const MIN_PW = 10

function strengthText(pw) {
  if (!pw) return `At least ${MIN_PW} characters. A few random words work well.`
  if (pw.length < MIN_PW) return `Too short: ${MIN_PW - pw.length} more character${MIN_PW - pw.length === 1 ? '' : 's'}.`
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length
  if (pw.length >= 16 || (pw.length >= 12 && kinds >= 3)) return 'Strength: strong.'
  return 'Strength: OK. Longer is stronger.'
}

function waitText(err) {
  const min = Math.max(1, Math.ceil((err.extra?.retryAfterSec ?? 60) / 60))
  return `Too many tries, wait ${min} minute${min === 1 ? '' : 's'}.`
}

function nameInput(id, value = '') {
  const input = el('input', { id, autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', maxlength: '24', 'aria-describedby': `${id}-help`, value })
  return [el('label', { for: id, text: 'Sign-in name' }), input, el('p', { id: `${id}-help`, class: 'ac-help', text: NAME_HELP })]
}

function newPasswordInputs(prefix) {
  const pw = el('input', { id: `${prefix}-pw`, type: 'password', autocomplete: 'new-password', 'aria-describedby': `${prefix}-pwhint` })
  const pw2 = el('input', { id: `${prefix}-pw2`, type: 'password', autocomplete: 'new-password' })
  const hint = el('p', { id: `${prefix}-pwhint`, class: 'ac-help', 'aria-live': 'polite', text: strengthText('') })
  pw.addEventListener('input', () => (hint.textContent = strengthText(pw.value)))
  const nodes = [el('label', { for: `${prefix}-pw`, text: 'Password' }), pw, hint, el('label', { for: `${prefix}-pw2`, text: 'Confirm password' }), pw2]
  const check = () => {
    if (pw.value.length < MIN_PW) return `Use at least ${MIN_PW} characters for the password.`
    if (pw.value !== pw2.value) return 'Passwords don’t match.'
    return ''
  }
  const clear = () => {
    pw.value = ''
    pw2.value = ''
    hint.textContent = strengthText('')
  }
  return { pw, pw2, nodes, check, clear }
}

/** Lock this browser's seed with the password and save it under the sign-in name. */
async function saveSignInName(m, name, password, currentPassword, status) {
  const account = await accountKey()
  if (account.publicKeyHex !== m.accountPk) throw new Error('This browser holds a different recovery key than this account; sign out and sign in again first.')
  setStatus(status, 'info', 'Locking your key with the password… (a second or two)')
  let currentVerifier
  if (m.password) {
    if (!currentPassword || !m.passwordParams) throw new Error('Type your current password.')
    currentVerifier = (await AC.deriveLoginKeys(currentPassword, m.passwordParams.salt, m.passwordParams.kdf)).verifier
  }
  const salt = AC.newSalt()
  const k = await AC.deriveLoginKeys(password, salt, AC.KDF)
  const wrappedKey = await AC.wrapSecret(k.wrapKey, seedBytes(), AC.wrapContext.password(account.publicKeyHex))
  const proof = await keyProof(account)
  try {
    await stepUp(
      'login-name-set',
      m,
      (sf) => post('handle/setup', { handle: name, salt, kdf: { ...AC.KDF }, verifier: k.verifier, wrappedKey, keyProof: proof, ...(currentVerifier ? { currentVerifier } : {}), ...(sf ? { secondFactor: sf } : {}) }),
      'Changing how you sign in is a security change.',
    )
  } catch (err) {
    if (err.status === 409) throw new Error('That sign-in name is taken.')
    if (err.status === 429) throw new Error(waitText(err))
    if (err.extra?.currentPasswordRequired) throw new Error('Your current password is not right.')
    throw err
  }
}

/** Shown once, right after a sign-in name is made. */
function showNoResetWarning(then) {
  only('#signedin', '#ways', '#task')
  $('#taskhead').textContent = 'One more thing'
  const box = el('input', { type: 'checkbox', id: 'ac-noreset' })
  const done = el('button', { class: 'primary ac-big', type: 'button', disabled: '', text: 'Done' })
  box.addEventListener('change', () => (done.disabled = !box.checked))
  done.addEventListener('click', () => {
    put($('#taskbody'))
    show($('#task'), false)
    then?.()
  })
  put($('#taskbody'),
    el('p', { class: 'ac-lead' }, el('b', { text: 'We can’t reset your password. Save your recovery key too.' })),
    el('p', { class: 'ac-help' }, 'Your password locks your key in your browser, and we never see either. If you forget the password, only your recovery key gets you back in. ', el('a', { href: '/wallet.html', text: 'Show my recovery key' }), ' (Wallet page, “reveal”).'),
    el('label', { class: 'ac-check', for: 'ac-noreset' }, box, 'I understand'),
    el('div', { class: 'ac-row' }, done),
  )
  setStatus($('#taskstatus'), 'info', '')
  show($('#task'))
  $('#taskhead').focus()
}

function nameFlow(status) {
  // Sign in
  let derived = null
  const [inLabel, inName, inHelp] = nameInput('ac-in-name')
  const inPw = el('input', { id: 'ac-in-pw', type: 'password', autocomplete: 'current-password' })
  const code = el('input', { id: 'ac-in-code', autocomplete: 'one-time-code', spellcheck: 'false', maxlength: '14', 'aria-describedby': 'ac-in-code-help' })
  const codeWrap = el('div', { hidden: '' }, el('label', { for: 'ac-in-code', text: '6-digit code from your authenticator app' }), code, el('p', { id: 'ac-in-code-help', class: 'ac-help', text: 'Or one of your recovery codes (abcd-efgh-ijkl).' }))
  const goIn = el('button', { class: 'primary ac-big', type: 'submit', text: 'Sign in' })
  const toCreate = el('button', { class: 'ac-link', type: 'button', text: 'New here? Create an account' })
  for (const i of [inName, inPw]) i.addEventListener('input', () => (derived = null))
  const signInForm = el('form', { class: 'ac-form', novalidate: '' }, inLabel, inName, inHelp, el('label', { for: 'ac-in-pw', text: 'Password' }), inPw, codeWrap, el('div', { class: 'ac-row' }, goIn), el('div', { class: 'ac-row' }, toCreate))
  signInForm.addEventListener('submit', (e) => {
    e.preventDefault()
    busyRun([goIn], status, async () => {
      const name = inName.value.trim()
      if (!name || !inPw.value) return setStatus(status, 'warn', 'Type your sign-in name and password.')
      if (!NAME_RE.test(name)) return setStatus(status, 'bad', 'Wrong sign-in name or password.')
      const v = code.value.replace(/\s+/g, '')
      const factor = !v ? {} : /^\d{6}$/.test(v) ? { totp: v } : /^[a-z2-7]{4}-?[a-z2-7]{4}-?[a-z2-7]{4}$/i.test(v) ? { recoveryCode: v.toLowerCase() } : null
      if (!factor) return setStatus(status, 'warn', 'The code is 6 digits, or a recovery code like abcd-efgh-ijkl.')
      setStatus(status, 'info', 'Checking… this takes a second or two on purpose, so passwords are slow to guess.')
      if (!derived) {
        const p = await post('login/params', { handle: name })
        derived = await AC.deriveLoginKeys(inPw.value, p.salt, p.kdf)
      }
      let r
      try {
        r = await post('login/password', { handle: name, verifier: derived.verifier, ...factor })
      } catch (err) {
        if (err.status === 429) throw new Error(waitText(err))
        if (err.status === 401 && err.extra?.secondFactorRequired) {
          show(codeWrap)
          code.focus()
          return setStatus(status, 'info', 'Your account has an authenticator app. Type the 6-digit code it shows.')
        }
        if (err.status === 401) throw new Error(codeWrap.hidden ? 'Wrong sign-in name or password.' : 'Wrong sign-in name, password or code.')
        throw err
      }
      const seed = await AC.unwrapSecret(derived.wrapKey, r.wrappedKey, AC.wrapContext.password(r.accountPk))
      inPw.value = ''
      code.value = ''
      derived = null
      await finishSignIn(seed, r.accountPk, status)
    })()
  })

  // Create an account
  const [newLabel, newName, newHelp] = nameInput('ac-new-name')
  const avail = el('p', { class: 'ac-help', 'aria-live': 'polite' })
  const pws = newPasswordInputs('ac-new')
  const goNew = el('button', { class: 'primary ac-big', type: 'submit', text: 'Create account' })
  const toSignIn = el('button', { class: 'ac-link', type: 'button', text: 'Already have an account? Sign in' })
  let lastChecked = ''
  newName.addEventListener('blur', async () => {
    const name = newName.value.trim()
    if (!name || name.toLowerCase() === lastChecked) return
    lastChecked = name.toLowerCase()
    if (!NAME_RE.test(name)) return (avail.textContent = 'Use 3 to 24 letters, digits, dots, dashes or underscores, starting with a letter or digit.')
    try {
      const r = await post('handle/available', { handle: name })
      avail.textContent = r.available ? 'That name is free.' : 'That sign-in name is taken.'
    } catch {
      avail.textContent = ''
    }
  })
  const createForm = el(
    'form',
    { class: 'ac-form', novalidate: '', hidden: '' },
    newLabel, newName, newHelp, avail,
    ...pws.nodes,
    el('p', { class: 'ac-help' }, el('b', { text: 'We can’t reset your password.' }), ' Your recovery key (Wallet page) is the backup.'),
    el('div', { class: 'ac-row' }, goNew),
    el('div', { class: 'ac-row' }, toSignIn),
  )
  createForm.addEventListener('submit', (e) => {
    e.preventDefault()
    busyRun([goNew], status, async () => {
      const name = newName.value.trim()
      if (!NAME_RE.test(name)) return setStatus(status, 'warn', 'A sign-in name is 3 to 24 letters, digits, dots, dashes or underscores, starting with a letter or digit.')
      const problem = pws.check()
      if (problem) return setStatus(status, 'warn', problem)
      setStatus(status, 'info', 'Creating your account…')
      const account = await accountKey()
      await keyLogin(account)
      const m = await me()
      if (m.hasHandle) {
        pws.clear()
        return renderSignedIn('This browser already has an account with a sign-in name, and you are now signed in to it. You can change the name below.')
      }
      if (m.password) {
        pws.clear()
        return renderSignedIn('You are signed in. This account already has a password (from email sign-in): add a sign-in name below with that password.')
      }
      await saveSignInName(m, name, pws.pw.value, '', status)
      pws.clear()
      await prepareMainBalance()
      showNoResetWarning(() => renderSignedIn('Account created. Sign in on any device with your sign-in name and password.'))
    })()
  })

  const swap = (toNew) => {
    show(signInForm, !toNew)
    show(createForm, toNew)
    $('#flowhead').textContent = toNew ? 'Create an account' : 'Sign in'
    setStatus(status, 'info', '')
    ;(toNew ? newName : inName).focus()
  }
  toCreate.addEventListener('click', () => swap(true))
  toSignIn.addEventListener('click', () => swap(false))
  return [signInForm, createForm]
}

async function nameTask(m) {
  const change = m.hasHandle
  const { body, status } = openTask(change ? 'Change sign-in name or password' : 'Add a sign-in name')
  const [label, name, help] = nameInput('ac-set-name', m.handle ?? '')
  const current = m.password ? el('input', { id: 'ac-set-cur', type: 'password', autocomplete: 'current-password' }) : null
  const pws = newPasswordInputs('ac-set')
  const go = el('button', { class: 'primary', type: 'submit', text: 'Save' })
  const cancel = el('button', { class: 'ac-ghost', type: 'button', text: 'Cancel' })
  cancel.addEventListener('click', closeTask)
  const forgot = m.password ? el('button', { class: 'ac-link', type: 'button', text: 'Forgot your current password? Set a new one with this browser’s recovery key' }) : null
  forgot?.addEventListener(
    'click',
    busyRun([forgot], status, async () => {
      const problem = pws.check()
      if (problem) return setStatus(status, 'warn', `${problem} (Type the new password above first.)`)
      const account = await accountKey()
      if (account.publicKeyHex !== m.accountPk) throw new Error('This browser holds a different recovery key than this account; sign out and sign in again first.')
      setStatus(status, 'info', 'Locking your key with the new password… (a second or two)')
      const salt = AC.newSalt()
      const k = await AC.deriveLoginKeys(pws.pw.value, salt, AC.KDF)
      const wrappedKey = await AC.wrapSecret(k.wrapKey, seedBytes(), AC.wrapContext.password(account.publicKeyHex))
      const proof = await keyProof(account)
      await stepUp('password-change', m, (sf) => post('password/change', { salt, kdf: { ...AC.KDF }, verifier: k.verifier, wrappedKey, keyProof: proof, ...(sf ? { secondFactor: sf } : {}) }), 'Changing your password is a security change.')
      pws.clear()
      closeTask()
      await renderSignedIn('Password changed. Your sign-in name stays the same.')
    }),
  )
  const form = el(
    'form',
    { class: 'ac-form', novalidate: '' },
    label, name, help,
    current ? el('label', { for: 'ac-set-cur', text: 'Current password' }) : null,
    current,
    ...pws.nodes,
    el('div', { class: 'ac-row' }, go, cancel),
    forgot ? el('div', { class: 'ac-row' }, forgot) : null,
  )
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    busyRun([go], status, async () => {
      const n = name.value.trim()
      if (!NAME_RE.test(n)) return setStatus(status, 'warn', 'A sign-in name is 3 to 24 letters, digits, dots, dashes or underscores, starting with a letter or digit.')
      if (current && !current.value) return setStatus(status, 'warn', 'Type your current password.')
      const problem = pws.check()
      if (problem) return setStatus(status, 'warn', problem)
      await saveSignInName(m, n, pws.pw.value, current?.value ?? '', status)
      pws.clear()
      if (current) current.value = ''
      closeTask()
      if (change) await renderSignedIn('Saved. Use the new sign-in name and password from now on.')
      else showNoResetWarning(() => renderSignedIn('Sign-in name added.'))
    })()
  })
  put(body, form)
  $('#taskhead').focus()
}

function emailFlow(status) {
  const mail = mailUi()
  let recovery = false
  const email = el('input', { id: 'ac-email', type: 'email', autocomplete: 'username', inputmode: 'email', spellcheck: 'false', required: '' })
  const pw = el('input', { id: 'ac-pw', type: 'password', autocomplete: 'current-password', required: '' })
  const code = el('input', { id: 'ac-code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6', spellcheck: 'false', required: '' })
  const codeLabel = el('label', { for: 'ac-code', text: 'Code from your authenticator app' })
  const swap = el('button', { class: 'ac-link', type: 'button', text: 'Use a recovery code instead' })
  const go = el('button', { class: 'primary ac-big', type: 'submit', text: 'Sign in' })
  const unlock = el('button', { class: 'ac-link', type: 'button', text: mail.unlockText, disabled: mail.unlockDisabled ? '' : null })
  swap.addEventListener('click', () => {
    recovery = !recovery
    codeLabel.textContent = recovery ? 'One of your recovery codes' : 'Code from your authenticator app'
    swap.textContent = recovery ? 'Use the authenticator app instead' : 'Use a recovery code instead'
    code.setAttribute('maxlength', recovery ? '14' : '6')
    code.setAttribute('inputmode', recovery ? 'text' : 'numeric')
    code.value = ''
  })
  unlock.addEventListener(
    'click',
    busyRun([unlock], status, async () => {
      if (!email.value.trim()) {
        setStatus(status, 'warn', 'Type your email address first.')
        email.focus()
        return
      }
      const r = await post('recover/request', { email: email.value.trim() })
      setStatus(status, 'info', r.message)
    }),
  )
  const form = el(
    'form',
    { class: 'ac-form', novalidate: '' },
    el('label', { for: 'ac-email', text: 'Email' }),
    email,
    el('label', { for: 'ac-pw', text: 'Password' }),
    pw,
    codeLabel,
    code,
    el('div', { class: 'ac-row' }, swap),
    el('div', { class: 'ac-row' }, go),
    el('div', { class: 'ac-row' }, unlock),
    mail.unlockHelp ? el('p', { class: 'ac-help', text: mail.unlockHelp }) : null,
  )
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    busyRun([go], status, async () => {
      const v = code.value.replace(/\s+/g, '')
      if (!email.value.trim() || !pw.value) return setStatus(status, 'warn', 'Fill in your email and password.')
      if (recovery ? !/^[a-z2-7]{4}-?[a-z2-7]{4}-?[a-z2-7]{4}$/i.test(v) : !/^\d{6}$/.test(v)) {
        return setStatus(status, 'warn', recovery ? 'A recovery code looks like abcd-efgh-ijkl.' : 'Type the 6 digits from your authenticator app.')
      }
      setStatus(status, 'info', 'Unlocking… this takes a second or two on purpose, so passwords are slow to guess.')
      const p = await post('login/params', { email: email.value.trim() })
      const k = await AC.deriveLoginKeys(pw.value, p.salt, p.kdf)
      let r
      try {
        r = await post('login/password', { email: email.value.trim(), verifier: k.verifier, ...(recovery ? { recoveryCode: v.toLowerCase() } : { totp: v }) })
      } catch (err) {
        if (err.status === 429) throw new Error(`Too many tries. Wait ${err.extra?.retryAfterSec ? span(err.extra.retryAfterSec * 1000) : 'a while'} and try again, or use the unlock link.`)
        if (err.status === 401) throw new Error('That email, password or code is not right.')
        throw err
      }
      const seed = await AC.unwrapSecret(k.wrapKey, r.wrappedKey, AC.wrapContext.password(r.accountPk))
      pw.value = ''
      await finishSignIn(seed, r.accountPk, status)
    })()
  })
  return [
    el('p', { class: 'ac-lead', text: mail.signInLead }),
    form,
  ]
}

function seedFlow(status) {
  const n = localItems()
  const here = el('button', { class: 'primary ac-big', type: 'button', text: 'Sign in with this browser’s key' })
  const other = el('input', { id: 'ac-seed', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'ac-seed-help' })
  const useOther = el('button', { class: 'ac-ghost', type: 'button', text: 'Use this key' })
  const all = [here, useOther]
  const signIn = async () => {
    setStatus(status, 'info', 'Signing in…')
    const account = await accountKey()
    const r = await keyLogin(account)
    await syncProtectFlag(account.publicKeyHex)
    await renderSignedIn(r.created ? 'Your account was created. It is the same key you already had: nothing to remember.' : '')
  }
  here.addEventListener('click', busyRun(all, status, signIn))
  useOther.addEventListener(
    'click',
    busyRun(all, status, async () => {
      const clean = other.value.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(clean)) {
        setStatus(status, 'warn', 'A recovery key is 64 characters: digits 0-9 and letters a-f.')
        other.focus()
        return
      }
      try {
        await adoptSeed(unhex(clean))
      } catch (err) {
        if (err.kept) return setStatus(status, 'info', 'Kept the key that was here. Nothing changed.')
        throw err
      }
      other.value = ''
      await signIn()
    }),
  )
  return [
    el('p', { class: 'ac-lead' }, n > 0 ? `This browser has your recovery key, with ${n} coin ${n === 1 ? 'entry' : 'entries'}.` : 'This browser already has a recovery key (made for you on your first visit).', ' Signing in with it tells the server nothing about your trades: your account key is separate from the keys you trade with.'),
    here,
    el(
      'details',
      { class: 'xp-learn' },
      el('summary', { text: 'Use a different recovery key' }),
      el('label', { for: 'ac-seed', text: 'Your recovery key' }),
      other,
      el('p', { id: 'ac-seed-help', class: 'ac-help', text: '64 characters, from the paper you wrote it on.' }),
      el('div', { class: 'ac-row' }, useOther),
    ),
  ]
}

// ---------------------------------------------------------------- signed in

async function renderSignedIn(note = '') {
  const m = await me()
  if (!m) return renderChoose()
  only('#signedin', '#ways')
  topLabel(true)
  const local = await accountKey()
  const match = local.publicKeyHex === m.accountPk
  put($('#mesummary'), 
    el('p', {}, 'Signed in with your ', el('b', { text: methodName(m.session.method) }), '.'),
    el('p', { class: 'ac-help', text: `Account ${short(m.accountPk)} · this browser stays signed in until ${when(m.session.expiresAt)} unless you sign out or revoke it.` }),
    m.unreadAlerts ? el('p', {}, el('a', { href: '/security.html#alerts', text: `${m.unreadAlerts} new alert${m.unreadAlerts === 1 ? '' : 's'}` })) : null,
  )
  setStatus($('#mestatus'), match ? 'good' : 'warn', note || (match ? '' : 'This browser holds a different recovery key than this account. Sign out, then sign in again to bring the account’s key here.'))
  await renderWays(m)
}

function item(title, stateOn, stateText, detail, actions) {
  return el(
    'li',
    { class: 'ac-item' },
    el('div', {}, el('b', { text: title }), el('span', { class: 'ac-state', 'data-on': String(stateOn), text: stateText }), detail ? el('small', { text: detail }) : null),
    el('div', { class: 'ac-actions' }, actions),
  )
}

function button(text, cls, fn, status) {
  const b = el('button', { class: cls, type: 'button', text })
  b.addEventListener('click', busyRun([b], status, fn))
  return b
}

async function renderWays(m) {
  const status = $('#waystatus')
  const list = $('#waylist')
  let keys = []
  try {
    keys = await get('passkeys')
  } catch {
    /* listed as a count only */
  }
  const items = []

  items.push(
    item(
      'Sign-in name and password',
      m.hasHandle,
      m.hasHandle ? 'On' : 'Not set',
      m.hasHandle
        ? `Your sign-in name: ${m.handle ?? '(set)'}. Private: only you see it, here. It is not your public username.`
        : 'Sign in on any device with a private name and a password. No email needed.',
      [button(m.hasHandle ? 'Change' : 'Add a sign-in name', m.hasHandle ? 'ac-ghost' : 'primary', () => nameTask(m), status)],
    ),
  )

  items.push(
    item(
      'Passkeys',
      m.passkeys > 0,
      m.passkeys ? `${m.passkeys} added` : 'None yet',
      'Unlock with your face, fingerprint or screen lock. Add one on each device you use.',
      [
        button(m.passkeys ? 'Add another passkey' : 'Add a passkey', m.passkeys ? 'ac-ghost' : 'primary', async () => {
          if (!passkeysWork()) throw new Error('This browser cannot make passkeys.')
          const account = await accountKey()
          if (account.publicKeyHex !== m.accountPk) throw new Error('This browser holds a different recovery key than this account; a passkey made here would lock the wrong key.')
          const r = await registerPasskey(account, m, status)
          setStatus(status, 'good', 'Passkey added.')
          if (r.recoveryCodes) showCodes(r.recoveryCodes, { then: () => renderSignedIn() })
          else await renderSignedIn()
        }, status),
      ],
    ),
  )
  for (const k of keys) {
    items.push(
      item(
        k.label || 'Passkey',
        !k.pinLocked,
        k.pinLocked ? 'PIN locked' : k.unlock === 'prf' ? 'Unlocks by itself' : 'Unlocks with a PIN',
        `Added ${when(k.createdAt)}${k.lastUsedAt ? ` · last used ${when(k.lastUsedAt)}` : ''}`,
        [
          button('Remove', 'ac-ghost', async () => {
            const ok = await confirmSheet({ title: 'Remove this passkey?', body: ['It will no longer sign you in or confirm payouts.'], yes: 'Remove', danger: true })
            if (!ok) return
            await stepUp('passkey-remove', m, (sf) => post('passkey/remove', { id: k.id, ...(sf ? { secondFactor: sf } : {}) }))
            await renderSignedIn('Passkey removed.')
          }, status),
        ],
      ),
    )
  }

  items.push(
    item(
      'Authenticator app',
      m.totp,
      m.totp ? 'On' : 'Off',
      '6-digit codes from an app like Aegis, 2FAS or Google Authenticator. Needed for email sign-in.',
      m.totp
        ? [
            button('Turn off', 'ac-ghost', async () => {
              try {
                await stepUp('totp-disable', m, (sf) => post('totp/disable', { ...(sf ? { secondFactor: sf } : {}) }))
              } catch (err) {
                if (err.status === 409) throw new Error('Remove email sign-in first: it always needs the authenticator app.')
                throw err
              }
              await renderSignedIn('Authenticator app turned off.')
            }, status),
          ]
        : [button('Set up', 'primary', () => totpTask(m), status)],
    ),
  )

  if (m.secondFactor) {
    items.push(
      item(
        'Recovery codes',
        m.recoveryCodesLeft > 0,
        `${m.recoveryCodesLeft} left`,
        'One-time codes for when your passkey or app is lost.',
        [
          button('Make new codes', 'ac-ghost', async () => {
            const r = await stepUp('recovery-codes', m, (sf) => post('recovery-codes/regenerate', { ...(sf ? { secondFactor: sf } : {}) }), 'New codes replace all old ones. Confirm it is you.')
            showCodes(r.recoveryCodes, { title: 'Your new recovery codes', then: () => renderSignedIn() })
          }, status),
        ],
      ),
    )
  }

  const pending = m.email.pending
  const mail = mailUi()
  items.push(
    item(
      'Email sign-in',
      m.email.set,
      m.email.set ? 'On' : pending ? (pending.confirmed ? `Changes in ${span(pending.effectiveAt - Date.now())}` : 'Waiting for you to open the email') : mail.enrollmentState,
      m.email.set || pending ? 'Email, password and authenticator code. Your email is stored locked; it is never shown, not even to you.' : mail.enrollmentDetail,
      m.email.set || pending
        ? [
            pending
              ? button('Cancel the change', 'ac-ghost', async () => {
                  await post('email/cancel-pending', {})
                  await renderSignedIn('Email change cancelled.')
                }, status)
              : null,
            m.email.set
              ? button('Remove', 'ac-ghost', async () => {
                  const ok = await confirmSheet({ title: 'Remove email sign-in?', body: ['Your email, password and the locked copy of your key are deleted from the server.'], yes: 'Remove', danger: true })
                  if (!ok) return
                  await stepUp('email-remove', m, (sf) => post('email/remove', { ...(sf ? { secondFactor: sf } : {}) }))
                  await renderSignedIn('Email sign-in removed.')
                }, status)
              : null,
          ]
        : mail.enrollmentDisabled
          ? [el('button', { class: 'ac-ghost', type: 'button', disabled: '', text: mail.enrollmentButton })]
          : [button(mail.enrollmentButton, m.totp ? 'primary' : 'ac-ghost', () => emailTask(m), status)],
    ),
  )
  put(list, ...items)
}

function openTask(title) {
  show($('#task'))
  $('#taskhead').textContent = title
  setStatus($('#taskstatus'), 'info', '')
  return { body: $('#taskbody'), status: $('#taskstatus') }
}

function closeTask() {
  put($('#taskbody'))
  show($('#task'), false)
}

async function totpTask(m) {
  let s
  try {
    s = await post('totp/setup', {})
  } catch (err) {
    if (err.status === 409) return renderSignedIn('The authenticator app is already on.')
    throw err
  }
  const { body, status } = openTask('Set up your authenticator app')
  const qr = el('div', { class: 'ac-qr', role: 'img', 'aria-label': 'QR code to scan with your authenticator app' })
  drawQr(qr, s.otpauthUri)
  const code = el('input', { id: 'ac-totp', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6', spellcheck: 'false' })
  const on = el('button', { class: 'primary', type: 'submit', text: 'Turn on' })
  const cancel = el('button', { class: 'ac-ghost', type: 'button', text: 'Cancel' })
  cancel.addEventListener('click', closeTask)
  const form = el('form', { class: 'ac-form', novalidate: '' }, el('label', { for: 'ac-totp', text: '3. Type the 6-digit code it shows' }), code, el('div', { class: 'ac-row' }, on, cancel))
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    busyRun([on], status, async () => {
      const v = code.value.replace(/\s+/g, '')
      if (!/^\d{6}$/.test(v)) return setStatus(status, 'warn', 'Type the 6 digits your app shows.')
      let r
      try {
        r = await stepUp('totp-enable', m, (sf) => post('totp/enable', { code: v, ...(sf ? { secondFactor: sf } : {}) }), 'Turning on the app is a security change. Confirm with your passkey first.')
      } catch (err) {
        if (err.status === 400) throw new Error('That code is not right. Check the time on your phone, wait for a new code, and try again.')
        throw err
      }
      closeTask()
      if (r.recoveryCodes) showCodes(r.recoveryCodes, { then: () => renderSignedIn('Authenticator app is on.') })
      else await renderSignedIn('Authenticator app is on.')
    })()
  })
  put(body, 
    el('ol', { class: 'ac-steps' }, el('li', { text: 'Open an authenticator app (Aegis, 2FAS, Google Authenticator…).' }), el('li', { text: 'Scan this code, or type the key below.' })),
    el(
      'div',
      { class: 'ac-totp' },
      qr,
      el('div', {}, el('p', { class: 'ac-help', text: 'Key to type by hand:' }), el('code', { class: 'ac-secret', id: 'ac-secret', text: s.secret.replace(/(.{4})/g, '$1 ').trim() }), el('p', { class: 'ac-help', text: 'Time-based, 6 digits, every 30 seconds.' })),
    ),
    form,
  )
  $('#taskhead').focus()
}

async function emailTask(m) {
  const { body, status } = openTask('Set up email sign-in')
  if (!m.totp) {
    const setup = el('button', { class: 'primary', type: 'button', text: 'Set up the authenticator app' })
    setup.addEventListener('click', busyRun([setup], status, () => totpTask(m)))
    put(body, el('p', { class: 'ac-lead', text: 'Email sign-in always asks for an authenticator code too, so a stolen password alone is never enough. Set up the app first.' }), setup)
    return
  }
  const email = el('input', { id: 'ac-newemail', type: 'email', autocomplete: 'username', inputmode: 'email', spellcheck: 'false' })
  const pw = el('input', { id: 'ac-newpw', type: 'password', autocomplete: 'new-password', 'aria-describedby': 'ac-pwhelp' })
  const pw2 = el('input', { id: 'ac-newpw2', type: 'password', autocomplete: 'new-password' })
  const go = el('button', { class: 'primary', type: 'submit', text: 'Save and send the email' })
  const cancel = el('button', { class: 'ac-ghost', type: 'button', text: 'Cancel' })
  cancel.addEventListener('click', closeTask)
  const form = el(
    'form',
    { class: 'ac-form', novalidate: '' },
    el('label', { for: 'ac-newemail', text: 'Email (an alias is fine)' }),
    email,
    el('label', { for: 'ac-newpw', text: 'New password' }),
    pw,
    el('p', { id: 'ac-pwhelp', class: 'ac-help', text: 'At least 12 characters. Four or more random words, or one from a password manager. Your password locks your recovery key; a weak one can be guessed by whoever holds the server’s data.' }),
    el('label', { for: 'ac-newpw2', text: 'Type it again' }),
    pw2,
    el('div', { class: 'ac-row' }, go, cancel),
  )
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    busyRun([go], status, async () => {
      const addr = email.value.trim()
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return setStatus(status, 'warn', 'Type a full email address.')
      if (pw.value.length < 12) return setStatus(status, 'warn', 'Use at least 12 characters.')
      if (pw.value !== pw2.value) return setStatus(status, 'warn', 'The two passwords are not the same.')
      const account = await accountKey()
      if (account.publicKeyHex !== m.accountPk) throw new Error('This browser holds a different recovery key than this account; sign in again first.')
      setStatus(status, 'info', 'Locking your key with the password… (a second or two)')
      const salt = AC.newSalt()
      const k = await AC.deriveLoginKeys(pw.value, salt, AC.KDF)
      const wrappedKey = await AC.wrapSecret(k.wrapKey, seedBytes(), AC.wrapContext.password(account.publicKeyHex))
      const proof = await keyProof(account)
      try {
        await stepUp('email-set', m, (sf) => post('email/setup', { email: addr, salt, kdf: { ...AC.KDF }, verifier: k.verifier, wrappedKey, keyProof: proof, ...(sf ? { secondFactor: sf } : {}) }), 'Adding email sign-in is a security change.')
      } catch (err) {
        if (err.status === 503) throw new Error('This server cannot send email right now, so email sign-in cannot be added.')
        throw err
      }
      pw.value = ''
      pw2.value = ''
      closeTask()
      await renderSignedIn('Check your inbox: if that address can receive mail, a link is on its way. Open it to finish. Until then, nothing changes.')
    })()
  })
  put(body, form)
  $('#taskhead').focus()
}

// ---------------------------------------------------------------- email links

async function handleFragment() {
  const m = /^#(verify-email|cancel-email|unlock)=([A-Za-z0-9_-]{16,128})$/.exec(location.hash)
  if (!m) return
  history.replaceState(null, '', location.pathname)
  const status = $('#linkstatus')
  const [, kind, token] = m
  try {
    if (kind === 'verify-email') {
      const r = await post('email/verify', { token })
      setStatus(status, 'good', r.effectiveAt && r.effectiveAt > Date.now() + 60_000 ? `Email confirmed. Because it replaces your old one, it starts in ${span(r.effectiveAt - Date.now())}.` : 'Email confirmed. You can now sign in with email, password and your authenticator code.')
    } else if (kind === 'cancel-email') {
      await post('email/cancel', { token })
      setStatus(status, 'good', 'The email change was cancelled. If you did not ask for it, sign in and check the Security page.')
    } else {
      const r = await post('unlock', { token })
      setStatus(status, r.unlocked ? 'good' : 'warn', r.unlocked ? 'Unlocked. You can sign in again.' : 'This unlock link was already used or has expired.')
    }
  } catch (err) {
    setStatus(status, 'bad', `This link did not work: ${err.message}. Links work once and expire.`)
  }
}

// ---------------------------------------------------------------- start

$('#back').addEventListener('click', renderChoose)
$('#logout').addEventListener(
  'click',
  busyRun([$('#logout')], $('#mestatus'), async () => {
    await post('logout', {})
    signedOut()
    renderChoose()
    setStatus($('#flowstatus'), 'info', '')
  }),
)

async function start() {
  mountBanner()
  capabilities = await accountCapabilities()
  if (!capabilities.enabled) {
    only('#off')
    return
  }
  await handleFragment()
  const m = await me()
  if (m) await renderSignedIn()
  else renderChoose()
}

// A link opened in a tab that already shows this page only changes the hash.
addEventListener('hashchange', async () => {
  await handleFragment()
  const m = await me()
  if (m) await renderSignedIn()
})

start().catch((err) => {
  only('#choose')
  setStatus($('#linkstatus'), 'bad', `Something went wrong: ${err.message}`)
})
