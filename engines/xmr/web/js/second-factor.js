// Asking for the second factor: a passkey tap, a 6-digit authenticator code,
// or a recovery code. Used by the account and security pages, and by every
// payout or claim when the book answers "second factor required".
//
// The proof travels exactly as documented: for account changes as the
// `secondFactor` field, for payouts and security requests in the
// x-xmrpad-second-factor header (a code as is, a passkey answer as JSON),
// bound to the request's digest. Nothing is stored.

import { assertionFields, fromB64u } from './account-crypto.js'
import { SECOND_FACTOR_HEADER } from './account-link.js'
import { me, needsFactor, post } from './account-api.js'

export const HEADER = SECOND_FACTOR_HEADER

/** The header value for a factor object. */
export const factorHeader = (f) => f.totp ?? f.recoveryCode ?? JSON.stringify(f)

function ensureStyles() {
  if (document.querySelector('link[href="/account.css"]')) return
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = '/account.css'
  document.head.append(link)
}

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue
    if (k === 'class') node.className = v
    else if (k === 'text') node.textContent = v
    else node.setAttribute(k, v)
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c)
  return node
}

/** A passkey answer to a second-factor challenge for `digest` (op or request) or `action` (account change). */
export async function passkeyFactor({ digest = null, action = null }) {
  const o = await post('2fa/challenge', digest ? { digest } : { action })
  const cred = await navigator.credentials.get({
    publicKey: {
      challenge: fromB64u(o.challenge),
      rpId: o.rpId,
      timeout: o.timeout,
      userVerification: o.userVerification ?? 'preferred',
      allowCredentials: (o.allowCredentials ?? []).map((c) => ({ type: 'public-key', id: fromB64u(c.id) })),
    },
  })
  if (!cred) throw new Error('no passkey answered')
  const { credentialId, clientDataJSON, authenticatorData, signature } = assertionFields(cred)
  return { passkeyAssertion: { credentialId, clientDataJSON, authenticatorData, signature } }
}

/** True when a refusal is about the factor itself, so the user can try again. */
export const isFactorProblem = (err) =>
  err?.extra?.secondFactorRequired === true ||
  err?.status === 429 ||
  /second factor|second-factor|code is not right|already used for a different request/i.test(String(err?.message ?? ''))

/**
 * Ask for the second factor.
 *   title, reason: what this is for, in plain words.
 *   digest | action: what a passkey answer is bound to (passkey offered only
 *     when signed in with a passkey on the account and one of these is known).
 *   submit(factor): optional; called with { totp } | { recoveryCode } |
 *     { passkeyAssertion }. While it fails because of the factor, the sheet
 *     stays open with the reason; any other failure closes it and is thrown.
 * Resolves with submit's result (or the factor when there is no submit).
 * Rejects with Error('cancelled') when the user closes the sheet.
 */
export async function askFactor({ title = 'Confirm it is you', reason = '', digest = null, action = null, submit = null, account = undefined } = {}) {
  ensureStyles()
  let who = account
  if (who === undefined) {
    try {
      who = await me()
    } catch {
      who = null
    }
  }
  const canPasskey = Boolean(who?.passkeys > 0 && (digest || action) && globalThis.PublicKeyCredential)
  const canCode = who ? who.totp || who.recoveryCodesLeft > 0 : true

  let recovery = false
  const status = h('p', { class: 'ac-factor-status', role: 'alert', hidden: '' })
  const input = h('input', {
    id: 'ac-factor-code',
    inputmode: 'numeric',
    autocomplete: 'one-time-code',
    spellcheck: 'false',
    maxlength: '6',
    pattern: '[0-9]{6}',
    placeholder: '123 456',
    'aria-describedby': 'ac-factor-help',
  })
  const label = h('label', { for: 'ac-factor-code', text: 'Code from your authenticator app' })
  const help = h('p', { id: 'ac-factor-help', class: 'ac-help', text: 'Six digits. A new one appears every 30 seconds.' })
  const confirm = h('button', { class: 'primary', type: 'submit', text: 'Confirm' })
  const swap = h('button', { class: 'ac-link', type: 'button', text: 'Use a recovery code instead' })
  const passBtn = canPasskey ? h('button', { class: 'primary ac-big', type: 'button', text: 'Use my passkey' }) : null
  const cancel = h('button', { class: 'ac-ghost', type: 'button', text: 'Cancel' })
  const form = h(
    'form',
    { class: 'ac-factor-form', method: 'dialog', novalidate: '' },
    label,
    input,
    help,
    h('div', { class: 'ac-row' }, confirm, swap),
  )
  const dialog = h(
    'dialog',
    { class: 'xp-sheet ac-factor', 'aria-labelledby': 'ac-factor-title' },
    h('div', { class: 'xp-sheet-head' }, h('h2', { id: 'ac-factor-title', text: title }), cancel),
    reason ? h('p', { class: 'ac-lead', text: reason }) : null,
    passBtn,
    passBtn && canCode ? h('p', { class: 'ac-or', text: 'or' }) : null,
    canCode ? form : null,
    !canPasskey && !canCode ? h('p', { class: 'ac-help', text: 'This account has no authenticator app or recovery codes. Use a device with your passkey.' }) : null,
    status,
  )
  document.body.append(dialog)

  const say = (msg) => {
    status.textContent = msg ?? ''
    status.hidden = !msg
  }
  const busy = (on) => {
    for (const b of [confirm, passBtn, swap]) if (b) b.disabled = on
    input.disabled = on
  }

  swap.addEventListener('click', () => {
    recovery = !recovery
    label.textContent = recovery ? 'One of your recovery codes' : 'Code from your authenticator app'
    help.textContent = recovery ? 'Looks like abcd-efgh-ijkl. Each code works once.' : 'Six digits. A new one appears every 30 seconds.'
    swap.textContent = recovery ? 'Use the authenticator app instead' : 'Use a recovery code instead'
    input.setAttribute('inputmode', recovery ? 'text' : 'numeric')
    input.setAttribute('maxlength', recovery ? '14' : '6')
    input.setAttribute('placeholder', recovery ? 'abcd-efgh-ijkl' : '123 456')
    input.removeAttribute('pattern')
    if (!recovery) input.setAttribute('pattern', '[0-9]{6}')
    input.value = ''
    say('')
    input.focus()
  })

  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, v) => {
      if (settled) return
      settled = true
      dialog.close()
      dialog.remove()
      fn(v)
    }
    const attempt = async (factor) => {
      if (!submit) return finish(resolve, factor)
      busy(true)
      say('')
      try {
        finish(resolve, await submit(factor))
      } catch (err) {
        if (isFactorProblem(err)) {
          say(
            err?.status === 429
              ? 'Too many tries. Wait a minute, then try again.'
              : factor.passkeyAssertion
                ? 'The passkey answer was not accepted. Try again.'
                : 'That code was not accepted, or was already used. Wait for a new code and try again.',
          )
          busy(false)
          input.select()
        } else finish(reject, err)
      }
    }
    form?.addEventListener('submit', (e) => {
      e.preventDefault()
      const v = input.value.replace(/\s+/g, '')
      if (recovery ? !/^[a-z2-7]{4}-?[a-z2-7]{4}-?[a-z2-7]{4}$/i.test(v) : !/^\d{6}$/.test(v)) {
        say(recovery ? 'A recovery code is 12 letters and digits, like abcd-efgh-ijkl.' : 'Type the 6 digits your authenticator app shows.')
        input.focus()
        return
      }
      attempt(recovery ? { recoveryCode: v.toLowerCase() } : { totp: v })
    })
    passBtn?.addEventListener('click', async () => {
      busy(true)
      say('')
      let factor
      try {
        factor = await passkeyFactor({ digest, action })
      } catch (err) {
        busy(false)
        say(err?.name === 'NotAllowedError' ? 'The passkey request was closed. Try again, or type a code.' : `The passkey did not answer: ${err.message}`)
        return
      }
      attempt(factor)
    })
    cancel.addEventListener('click', () => finish(reject, Object.assign(new Error('cancelled'), { cancelled: true })))
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault()
      finish(reject, Object.assign(new Error('cancelled'), { cancelled: true }))
    })
    dialog.showModal()
    if (!canPasskey) input.focus()
  })
}

/**
 * An account change (docs/accounts.md "step-up"): sent as is while the
 * account has no second factor; otherwise, or when the server asks, the
 * factor is asked for and the change retried while the factor is the problem.
 * `send(secondFactor | undefined)`.
 */
export async function stepUp(action, account, send, reason = 'This is a security change, so your second factor is needed.') {
  if (!account?.secondFactor) {
    try {
      return await send(undefined)
    } catch (err) {
      if (!needsFactor(err)) throw err
    }
  }
  return askFactor({ action, account, reason, submit: (sf) => send(sf) })
}

/**
 * A yes/no sheet for steps that deserve a pause. `body` is a list of strings
 * (paragraphs). Resolves true or false.
 */
export function confirmSheet({ title, body = [], yes = 'Continue', no = 'Cancel', danger = false }) {
  ensureStyles()
  const yesBtn = h('button', { class: danger ? 'ac-danger ac-big' : 'primary ac-big', type: 'button', text: yes })
  const noBtn = h('button', { class: 'ac-ghost ac-big', type: 'button', text: no })
  const dialog = h(
    'dialog',
    { class: 'xp-sheet ac-factor', 'aria-labelledby': 'ac-confirm-title' },
    h('div', { class: 'xp-sheet-head' }, h('h2', { id: 'ac-confirm-title', text: title })),
    body.map((p) => h('p', { class: 'ac-lead', text: p })),
    h('div', { class: 'ac-row' }, yesBtn, noBtn),
  )
  document.body.append(dialog)
  return new Promise((resolve) => {
    const done = (v) => {
      dialog.close()
      dialog.remove()
      resolve(v)
    }
    yesBtn.addEventListener('click', () => done(true))
    noBtn.addEventListener('click', () => done(false))
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault()
      done(false)
    })
    dialog.showModal()
    noBtn.focus()
  })
}

/** Payout refusals from account protections, in plain words. Other messages pass through. */
export function explainRefusal(message) {
  const m = String(message ?? '')
  if (/account is frozen/.test(m)) {
    return 'Your account is frozen, so nothing can be paid out or spent. Unfreezing is on the Security page; it needs your second factor and waits 24 hours.'
  }
  if (/only pays out to addresses on its allowlist/.test(m)) {
    return 'This address is not on your allowed list, or it is still in its 48-hour wait. Check the Security page; new addresses can be used 48 hours after you add them.'
  }
  const lim = /daily withdrawal limit: (\d+) of (\d+) atomic left in the last 24 h, this payout is (\d+)/.exec(m)
  if (lim) {
    const x = (a) => fmtXmr(BigInt(a))
    return `This would go over your daily limit: ${x(lim[1])} XMR of ${x(lim[2])} XMR is left in the last 24 hours, and this payout is ${x(lim[3])} XMR. Try a smaller amount or wait.`
  }
  if (/daily withdrawal limit/.test(m)) return 'This would go over your daily payout limit. Try a smaller amount, or wait until earlier payouts are more than 24 hours old.'
  return m
}

function fmtXmr(atomic) {
  const whole = atomic / 1_000_000_000_000n
  const frac = (atomic % 1_000_000_000_000n).toString().padStart(12, '0').replace(/0+$/, '')
  return `${whole}${frac ? `.${frac}` : ''}`
}

/**
 * The book refused a payout or spend (HTTP 403). If it asks for the second
 * factor, ask, then send the same op again with the proof in the header via
 * `send(headerValue)`. Anything else becomes a plain-words error.
 */
export async function retryOp(message, send, ErrorClass = Error) {
  if (!/^second factor required/.test(String(message))) throw new ErrorClass(explainRefusal(message))
  const digest = /digest ([0-9a-f]{64})/.exec(message)?.[1] ?? null
  try {
    return await askFactor({
      title: 'Confirm this payout',
      reason: 'Your account asks for your second factor before money leaves it.',
      digest,
      submit: (f) => send(factorHeader(f)),
    })
  } catch (err) {
    if (err?.cancelled) throw new ErrorClass('Not sent: the second factor was not given, so nothing was paid out.')
    throw err instanceof ErrorClass ? new ErrorClass(explainRefusal(err.message)) : err
  }
}

/** Whether a refusal message comes from account protections (decides whether to load this module). */
export const PROTECTION_REFUSAL = /second factor|account is frozen|allowlist|daily withdrawal limit/
