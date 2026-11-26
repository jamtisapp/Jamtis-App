// Money protections (docs/account-protections.md): second factor on payouts,
// allowed addresses with a 48 h wait, a daily limit, freeze, waiting changes,
// plus sessions, alerts and the anti-phishing code (docs/accounts.md).
//
// Every protection change is a request signed here by the account key, which
// comes from the recovery key in this browser. Signing in is only needed for
// what lives with the sign-in (sessions, alerts, anti-phishing code, and the
// passkey or app that answers the second factor).

import { $, el, setStatus, seedHex, unhex, xmr, ATOMIC, mountBanner } from './core.js'
import { accountKeyFromSeed } from './account-crypto.js'
import { prepareSecurityRequest, sendSecurityRequest, turnOnLinking, protectionsOn, stopAutoLinking } from './account-link.js'
import { askFactor, confirmSheet, factorHeader, stepUp } from './second-factor.js'
import { get, post, me as getMe, when, span, alertText, methodName, signedOut } from './account-api.js'

let policy = null
let st = null
let m = null
let skew = 0
let accountPk = ''

const now = () => Date.now() + skew
const put = (node, ...kids) => node.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false))
const short = (h) => `${h.slice(0, 6)}…${h.slice(-4)}`

// ---------------------------------------------------------------- helpers

function busy(button, status, fn) {
  return async () => {
    if (button) button.disabled = true
    try {
      await fn()
    } catch (err) {
      if (!err?.cancelled) setStatus(status, 'bad', String(err?.message ?? err))
    } finally {
      if (button) button.disabled = false
    }
  }
}

function btn(text, cls, status, fn) {
  const b = el('button', { class: cls, type: 'button', text })
  b.addEventListener('click', busy(b, status, fn))
  return b
}

const needsFactor = (action) => {
  const f = policy.actions[action]?.factor
  return f === 'always' || (f === 'if-enabled' && st?.secondFactor)
}

/** Sign and send one protection change; asks for the second factor when the action needs it. */
async function act(action, params = {}, { title = 'Confirm it is you', reason = 'This change needs your second factor.' } = {}) {
  const prepared = await prepareSecurityRequest(action, params)
  const r = needsFactor(action)
    ? await askFactor({ title, reason, digest: prepared.digest, account: m, submit: (f) => sendSecurityRequest(prepared, factorHeader(f)) })
    : await sendSecurityRequest(prepared)
  if (r?.state) st = r.state
  render()
  renderAlerts().catch(() => {})
  return r
}

async function refreshState() {
  const r = await sendSecurityRequest(await prepareSecurityRequest('state'))
  st = r.state
  skew = st.now - Date.now()
}

function parseXmr(text) {
  const t = String(text).trim()
  if (!/^\d{1,12}(\.\d{1,12})?$/.test(t)) return null
  const [w, f = ''] = t.split('.')
  return BigInt(w) * ATOMIC + BigInt(f.padEnd(12, '0'))
}

const linked = () => (st?.links?.length ?? 0) > 0

function showCoverage(status, r) {
  const excluded = r.excludedWallets?.length ?? 0
  const failures = r.failed.length ? ` ${r.failed.length} keys failed and are not covered: ${r.failed.map(f => `${f.label}: ${f.error}`).join('; ')}. Refresh protected keys after restoring or fixing them.` : ''
  const separate = excluded ? ` ${excluded} separate imported account(s) are not covered; manage protections from each account’s own recovery key.` : ''
  setStatus(status, r.failed.length || excluded ? 'warn' : 'good', `${r.linked.length} known keys are under this account.${failures}${separate}`)
}

// ---------------------------------------------------------------- render

function render() {
  // A status describes the last change; a new state makes the old ones stale.
  for (const id of ['#freezestatus', '#protectstatus', '#twofastatus', '#allowstatus', '#limitstatus', '#pendingstatus', '#phishstatus']) setStatus($(id), 'info', '')
  renderFreeze()
  renderScore()
  renderProtect()
  renderTwoFa()
  renderAllow()
  renderLimit()
  renderPending()
  renderPhish()
}

function renderFreeze() {
  const box = $('#freezebox')
  const status = $('#freezestatus')
  box.dataset.frozen = String(st.frozen)
  const old = $('#freeze')
  const b = old.cloneNode(false)
  old.replaceWith(b)
  if (st.frozen) {
    const waiting = st.pending.find((p) => p.action === 'unfreeze')
    $('#freezehead').textContent = 'Your account is frozen'
    $('#freezetext').textContent = waiting
      ? `Unfreezes in ${span(waiting.effectiveAt - now())} unless you cancel it below.`
      : `Since ${when(st.frozenAt)}. No payout, claim or sale leaves it. Unfreezing needs your second factor and waits 24 hours.`
    b.textContent = waiting ? 'Unfreeze requested' : 'Ask to unfreeze'
    b.disabled = Boolean(waiting)
    b.addEventListener(
      'click',
      busy(b, status, async () => {
        await act('unfreeze', {}, { reason: 'Unfreezing waits 24 hours after this, and you can cancel it.' })
        setStatus(status, 'info', 'Unfreeze requested. It applies in 24 hours; cancel it below if it was not you.')
      }),
    )
  } else {
    $('#freezehead').textContent = 'I think I’m hacked'
    $('#freezetext').textContent = 'Freeze stops payouts, claims and sales from linked keys. Separate imported accounts need their own freeze. No code needed.'
    b.textContent = 'Freeze my account'
    b.addEventListener(
      'click',
      busy(b, status, async () => {
        const body = ['Nothing will leave your account until you unfreeze it. Unfreezing needs your second factor and waits 24 hours.']
        if (!linked()) body.push('Your trading keys are not under your account yet, so they will be put under it first. That tells the server which keys are yours (see Protections).')
        const ok = await confirmSheet({ title: 'Freeze your account now?', body, yes: 'Freeze now', danger: true })
        if (!ok) return
        let failed = ''
        {
          setStatus(status, 'info', 'Putting your keys under your account…')
          const r = await turnOnLinking()
          await refreshState()
          if (r.failed.length) failed = ` But ${r.failed.length} key(s) could not be put under your account, so they are not frozen: ${r.failed.map((f) => `${f.label}: ${f.error}`).join('; ')}`
          if (r.excludedWallets?.length) failed += ` ${r.excludedWallets.length} separate imported account(s) are not covered or frozen here; manage each with its own recovery key.`
        }
        await act('freeze')
        setStatus(status, failed ? 'warn' : 'good', `Linked keys frozen. Payouts already sent cannot be called back.${failed}`)
      }),
    )
  }
}

function renderScore() {
  const items = [
    { done: linked(), title: 'Linked keys protected', text: linked() ? `${st.links.length} keys linked. Separate imported accounts are not covered here.` : 'Your trading keys are not under your account yet.', href: '#protect' },
    { done: st.secondFactor, title: 'Second factor on payouts', text: st.secondFactor ? 'Every payout needs your passkey or a code.' : 'A stolen recovery key could take your money.', href: '#twofa' },
    { done: st.allowlist.enabled && st.allowlist.entries.length > 0, title: 'Allowed addresses set', text: st.allowlist.enabled ? `${st.allowlist.entries.length} address${st.allowlist.entries.length === 1 ? '' : 'es'} on the list.` : 'Payouts can go to any address.', href: '#allow' },
    { done: m ? m.antiPhishingSet : 'unknown', title: 'Anti-phishing code set', text: m ? (m.antiPhishingSet ? 'Real emails from us show it.' : 'Helps you spot fake emails.') : 'Sign in to check.', href: '#phish' },
    { done: st.limit.atomic !== null, title: 'Daily limit set', text: st.limit.atomic !== null ? `${xmr(st.limit.atomic)} XMR per 24 hours.` : 'No cap on how much can leave in a day.', href: '#limitbox' },
  ]
  const n = items.filter((i) => i.done === true).length
  const word = n <= 1 ? 'Not protected yet' : n <= 3 ? 'Partly protected' : n === 4 ? 'Almost there' : 'Well protected'
  $('#score').dataset.level = String(n)
  put($('#score'), 
    el('p', { class: 'ac-score-num', 'aria-label': `${n} of ${items.length} done` }, String(n), el('small', { text: ` / ${items.length}` })),
    el('div', { class: 'ac-meter', 'aria-hidden': 'true' }, items.map((_, i) => el('i', { 'data-on': i < n ? '' : null }))),
    el('p', { class: 'ac-score-word', text: word }),
  )
  put($('#checklist'), 
    ...items.map((i) => el('li', { 'data-done': String(i.done) }, el('div', {}, el('b', { text: i.title }), el('small', { text: i.text })), i.done === true ? null : el('a', { href: i.href, text: 'Fix' }))),
  )
}

function privacyBox() {
  return el(
    'div',
    { class: 'ac-privacybox' },
    el('p', {}, el('b', { text: 'What the server learns: ' }), 'which of your keys belong together. That means every buy and sale those keys made, the coins you launched, who you referred and your characters, all tied to one account.'),
    el('p', { text: 'It is kept in the book’s records and backups. Turning protections off later stops the checks but does not erase that the link existed.' }),
    el('p', { text: 'Without protections, the server cannot tell your keys apart, but nothing stops someone with your recovery key from taking your money.' }),
  )
}

async function renderProtect() {
  const body = $('#protectbody')
  const status = $('#protectstatus')
  if (!linked()) {
    put(body, 
      el('p', { class: 'ac-lead', text: 'Turn this on to put your keys under your account, so the second factor, allowed addresses, limit and freeze cover your money. New buys from this browser are covered from the start.' }),
      privacyBox(),
      el(
        'div',
        { class: 'ac-row' },
        btn('Turn on protections', 'primary ac-big', status, async () => {
          const ok = await confirmSheet({ title: 'Turn on protections?', body: ['The server will learn which of your keys belong together. This cannot be erased later.'], yes: 'Turn on' })
          if (!ok) return
          setStatus(status, 'info', 'Signing a link for each key this browser knows…')
          const r = await turnOnLinking()
          await refreshState()
          render()
          showCoverage(status, r)
        }),
      ),
    )
    return
  }
  const local = await protectionsOn()
  const here = local && local.accountPk === accountPk
  put(body, 
    el('p', {}, el('span', { class: 'ac-state', 'data-on': 'true', text: 'On' }), ` ${st.links.length} of your keys are under your account.`),
    el('p', { class: 'ac-help', text: here ? 'New buys from this browser are protected from the start.' : 'New buys from this browser are not protected yet.' }),
    el('p', { class: 'ac-help', text: 'Coverage includes known and hidden derived wallets. Separate imported accounts are not covered here. Refresh after restoring notes or wallets; any keys that fail remain unprotected.' }),
    el(
      'div',
      { class: 'ac-row' },
      here
        ? btn('Stop protecting new buys here', 'ac-ghost', status, async () => {
            await stopAutoLinking()
            setStatus(status, 'info', 'New buys from this browser will not be put under your account. Keys already protected stay protected.')
            renderProtect()
          })
        : btn('Protect this browser’s keys', 'primary', status, async () => {
            const r = await turnOnLinking()
            await refreshState()
            render()
            showCoverage(status, r)
          }),
      btn('Refresh protected keys', 'ac-ghost', status, async () => {
        const r = await turnOnLinking()
        await refreshState()
        render()
        showCoverage(status, r)
      }),
    ),
    el('details', { class: 'xp-learn' }, el('summary', { text: 'What the server learns' }), privacyBox()),
  )
}

function renderTwoFa() {
  const body = $('#twofabody')
  const status = $('#twofastatus')
  if (st.secondFactor) {
    const waiting = st.pending.find((p) => p.action === 'disable-2fa')
    put(body, 
      el('p', {}, el('span', { class: 'ac-state', 'data-on': 'true', text: 'On' }), ' Every payout, claim and sale asks for your passkey or a code.'),
      waiting
        ? el('p', { class: 'ac-help', text: `Turning off in ${span(waiting.effectiveAt - now())}. Cancel it under Waiting changes.` })
        : el(
            'div',
            { class: 'ac-row' },
            btn('Turn off (waits 24 h)', 'ac-ghost', status, async () => {
              await act('disable-2fa', {}, { reason: 'Turning this off waits 24 hours, and you can cancel it.' })
              setStatus(status, 'info', 'Requested. It turns off in 24 hours unless you cancel it.')
            }),
          ),
    )
    return
  }
  const parts = [el('p', { class: 'ac-lead', text: 'With this on, your recovery key alone is not enough to take money out: a thief would also need your passkey or authenticator app.' })]
  if (!m) {
    parts.push(el('p', {}, 'First ', el('a', { href: '/account.html', text: 'sign in' }), ' and add a passkey or an authenticator app.'))
  } else if (m.accountPk !== accountPk) {
    parts.push(el('p', { class: 'status status-warn', text: 'You are signed in to a different account than the recovery key in this browser. Sign in again from the Account page.' }))
  } else if (!m.secondFactor) {
    parts.push(el('p', {}, 'First ', el('a', { href: '/account.html', text: 'add a passkey or an authenticator app' }), ' to your account.'))
  } else {
    parts.push(
      el(
        'div',
        { class: 'ac-row' },
        btn('Require it for payouts', 'primary ac-big', status, async () => {
          await act('enable-2fa', {}, { title: 'Turn on the second factor', reason: 'Prove your passkey or app works; payouts will ask for it from now on.' })
          setStatus(status, 'good', 'On. Payouts now ask for your second factor.')
        }),
      ),
    )
    if (!linked()) parts.push(el('p', { class: 'ac-help', text: 'Also turn on Protections above, or this only covers the account key and none of your money.' }))
  }
  put(body, ...parts)
}

function renderAllow() {
  const body = $('#allowbody')
  const status = $('#allowstatus')
  const a = st.allowlist
  const waitingOff = st.pending.find((p) => p.action === 'allowlist-off')
  const input = el('input', { id: 'sec-addr', autocomplete: 'off', spellcheck: 'false', placeholder: 'your Monero address' })
  const add = el('button', { class: 'primary', type: 'submit', text: 'Add address' })
  const form = el('form', { class: 'ac-form', novalidate: '' }, el('label', { for: 'sec-addr', text: 'Add a payout address' }), input, el('p', { class: 'ac-help', text: 'It can be used 48 hours after you add it. That wait gives you time to notice and cancel if it was not you.' }), el('div', { class: 'ac-row' }, add))
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    busy(add, status, async () => {
      const v = input.value.trim()
      if (!v) return setStatus(status, 'warn', 'Paste a Monero address.')
      const r = await act('address-add', { address: v }, { reason: 'Adding a payout address needs your second factor.' })
      input.value = ''
      setStatus(status, 'good', r.note === 'already listed' ? 'That address is already on the list; its wait was not restarted.' : `Added. Usable in ${span(r.activeAt - now())}.`)
    })()
  })
  const entries = a.entries.map((e) => {
    const left = e.activeAt - now()
    return el(
      'li',
      { class: 'ac-item' },
      el(
        'div',
        {},
        el('b', { class: 'ac-mono', text: e.address }),
        left > 0 ? el('span', { class: 'ac-countdown', 'data-until': String(e.activeAt), text: `Usable in ${span(left)}` }) : el('span', { class: 'ac-ok', text: 'Ready to use' }),
        el('small', { text: `${e.kind === 'subaddress' ? 'Subaddress' : e.kind === 'integrated' ? 'Integrated address' : 'Address'} · added ${when(e.addedAt)}` }),
      ),
      el(
        'div',
        { class: 'ac-actions' },
        btn(left > 0 ? 'Cancel' : 'Remove', 'ac-ghost', status, async () => {
          await act('address-remove', { id: e.id })
          setStatus(status, 'info', 'Removed. Payouts can no longer go there.')
        }),
      ),
    )
  })
  put(body, 
    el('p', {}, el('span', { class: 'ac-state', 'data-on': String(a.enabled), text: a.enabled ? 'On' : 'Off' }), a.enabled ? ' Payouts only go to the addresses below, once their 48 h wait is over.' : ' Payouts can go to any address.'),
    el(
      'div',
      { class: 'ac-row' },
      a.enabled
        ? waitingOff
          ? el('p', { class: 'ac-help', text: `Turning off in ${span(waitingOff.effectiveAt - now())}. Cancel it under Waiting changes.` })
          : btn('Turn off (waits 24 h)', 'ac-ghost', status, async () => {
              await act('allowlist-off', {}, { reason: 'Turning the list off waits 24 hours, and you can cancel it.' })
              setStatus(status, 'info', 'Requested. It turns off in 24 hours unless you cancel it.')
            })
        : btn('Turn on', a.entries.length ? 'primary' : 'ac-ghost', status, async () => {
            if (!a.entries.length) {
              const ok = await confirmSheet({ title: 'Turn on with an empty list?', body: ['No payout can leave until an address you add has waited 48 hours. Add your address first if you need money out soon.'], yes: 'Turn on anyway' })
              if (!ok) return
            }
            await act('allowlist-on')
            setStatus(status, 'good', 'On. Only listed addresses can receive payouts.')
          }),
    ),
    a.entries.length ? el('ul', { class: 'ac-list' }, entries) : el('p', { class: 'ac-empty', text: 'No addresses yet.' }),
    form,
  )
}

function renderLimit() {
  const body = $('#limitbody')
  const status = $('#limitstatus')
  const l = st.limit
  const raise = st.pending.find((p) => p.action === 'limit-raise')
  const input = el('input', { id: 'sec-limit', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.5' })
  const set = el('button', { class: 'primary', type: 'submit', text: l.atomic === null ? 'Set limit' : 'Change limit' })
  const form = el('form', { class: 'ac-form', novalidate: '' }, el('label', { for: 'sec-limit', text: 'Most XMR that can leave in 24 hours' }), el('div', { class: 'ac-xmr' }, input, set), el('p', { class: 'ac-help', text: 'Lowering it works at once. Raising it waits 24 hours.' }))
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    busy(set, status, async () => {
      const atomic = parseXmr(input.value)
      if (atomic === null) return setStatus(status, 'warn', 'Type an amount in XMR, like 0.5.')
      const r = await act('limit-set', { atomic: String(atomic) }, { reason: 'Changing the limit needs your second factor.' })
      input.value = ''
      setStatus(status, r.pending ? 'info' : 'good', r.pending ? `Raising to ${xmr(atomic)} XMR in 24 hours. Until then the old limit stays.` : `Limit set to ${xmr(atomic)} XMR per 24 hours.`)
    })()
  })
  put(body, 
    l.atomic === null
      ? el('p', {}, el('span', { class: 'ac-state', 'data-on': 'false', text: 'No limit' }), ' Any amount can leave in a day.')
      : el('dl', { class: 'xp-facts' }, el('div', {}, el('dt', { text: 'Limit per 24 h' }), el('dd', { text: `${xmr(l.atomic)} XMR` })), el('div', {}, el('dt', { text: 'Paid out, last 24 h' }), el('dd', { text: `${xmr(l.usedAtomic)} XMR` })), el('div', {}, el('dt', { text: 'Left today' }), el('dd', { text: `${xmr(l.remainingAtomic)} XMR` }))),
    raise ? el('p', { class: 'ac-help', text: `${raise.params.atomic === '' ? 'Removing the limit' : `Raising to ${xmr(raise.params.atomic)} XMR`} in ${span(raise.effectiveAt - now())}.` }) : null,
    form,
    l.atomic !== null && !raise
      ? el(
          'div',
          { class: 'ac-row' },
          btn('Remove the limit (waits 24 h)', 'ac-ghost', status, async () => {
            await act('limit-clear', {}, { reason: 'Removing the limit waits 24 hours, and you can cancel it.' })
            setStatus(status, 'info', 'Requested. The limit goes away in 24 hours unless you cancel it.')
          }),
        )
      : null,
  )
}

function changeLabel(p) {
  switch (p.action) {
    case 'disable-2fa':
      return 'Turn off the second factor for payouts'
    case 'allowlist-off':
      return 'Turn off the allowed address list'
    case 'limit-raise':
      return p.params.atomic === '' ? 'Remove the daily limit' : `Raise the daily limit to ${xmr(p.params.atomic)} XMR`
    case 'unfreeze':
      return 'Unfreeze the account'
    case 'unlink':
      return `Take key ${short(p.params.key ?? '')} out of protections`
    default:
      return p.action
  }
}

function renderPending() {
  const status = $('#pendingstatus')
  const list = $('#pendinglist')
  if (!st.pending.length) {
    put(list, el('li', { class: 'ac-empty', text: 'Nothing waiting.' }))
    return
  }
  put(list, 
    ...st.pending.map((p) =>
      el(
        'li',
        { class: 'ac-item' },
        el('div', {}, el('b', { text: changeLabel(p) }), el('span', { class: 'ac-countdown', 'data-until': String(p.effectiveAt), text: `Applies in ${span(p.effectiveAt - now())}` }), el('small', { text: `Asked ${when(p.requestedAt)}` })),
        el(
          'div',
          { class: 'ac-actions' },
          btn('Cancel', 'primary', status, async () => {
            await act('cancel-change', { id: p.id })
            setStatus(status, 'good', 'Cancelled. Nothing changed.')
          }),
        ),
      ),
    ),
  )
}

function signInFirst(body, what) {
  put(body, el('p', { class: 'ac-lead' }, el('a', { href: '/account.html', text: 'Sign in' }), ` to ${what}.`))
}

function renderPhish() {
  const body = $('#phishbody')
  const status = $('#phishstatus')
  if (!m) return signInFirst(body, 'set an anti-phishing code')
  const input = el('input', { id: 'sec-phish', autocomplete: 'off', spellcheck: 'false', minlength: '3', maxlength: '32' })
  const save = el('button', { class: 'primary', type: 'submit', text: m.antiPhishingSet ? 'Replace code' : 'Save code' })
  const form = el('form', { class: 'ac-form', novalidate: '' }, el('label', { for: 'sec-phish', text: m.antiPhishingSet ? 'New code' : 'Your code' }), el('div', { class: 'ac-xmr' }, input, save))
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    busy(save, status, async () => {
      const code = input.value.trim()
      if (code.length < 3 || code.length > 32) return setStatus(status, 'warn', 'Use 3 to 32 characters.')
      await stepUp('anti-phishing', m, (sf) => post('anti-phishing', { code, ...(sf ? { secondFactor: sf } : {}) }))
      input.value = ''
      m = await getMe()
      render()
      setStatus(status, 'good', 'Saved. Every real email from us ends with it.')
    })()
  })
  put(body, 
    el('p', {}, el('span', { class: 'ac-state', 'data-on': String(m.antiPhishingSet), text: m.antiPhishingSet ? 'Set' : 'Not set' }), ' A word only you know. Every real email from us ends with it; an email without it is fake. It is never shown again here.'),
    form,
  )
}

async function renderSessions() {
  const body = $('#sessionsbody')
  const status = $('#sessionsstatus')
  if (!m) return signInFirst(body, 'see where you are signed in')
  const list = await get('sessions')
  put(body, 
    el(
      'ul',
      { class: 'ac-list' },
      list.map((s) =>
        el(
          'li',
          { class: 'ac-item' },
          el('div', {}, el('b', { text: `${methodName(s.method)}${s.current ? ' · this browser' : ''}` }), el('small', { text: `Signed in ${when(s.createdAt)} · last active ${when(s.lastSeenAt)}` })),
          el(
            'div',
            { class: 'ac-actions' },
            btn('Sign out', 'ac-ghost', status, async () => {
              await post('sessions/revoke', { id: s.id })
              if (s.current) return reload()
              renderSessions()
            }),
          ),
        ),
      ),
    ),
    el('p', { class: 'ac-help', text: 'We keep no IP addresses or device names, so sessions are told apart by how and when they signed in.' }),
    el(
      'div',
      { class: 'ac-row' },
      btn('Sign out everywhere', 'ac-danger', status, async () => {
        const ok = await confirmSheet({ title: 'Sign out everywhere?', body: ['Every device, this one too, is signed out. Your money and settings do not change.'], yes: 'Sign out everywhere', danger: true })
        if (!ok) return
        const r = await post('logout-all', {})
        signedOut()
        await reload()
        setStatus($('#sessionsstatus'), 'good', `Signed out of ${r.revoked} session${r.revoked === 1 ? '' : 's'}.`)
      }),
    ),
  )
}

async function renderAlerts() {
  const body = $('#alertsbody')
  const status = $('#alertsstatus')
  const rows = m ? await get('alerts?limit=50') : st.events.map((e) => ({ kind: e.kind, details: e.details, createdAt: e.at, read: true }))
  const row = (a) => el('li', { class: 'ac-item' }, el('div', {}, el(a.read ? 'span' : 'b', { text: alertText(a.kind, a.details) }), el('small', { text: when(a.createdAt) })))
  const FIRST = 6
  const list = rows.length
    ? [
        el('ul', { class: 'ac-list' }, rows.slice(0, FIRST).map(row)),
        rows.length > FIRST ? el('details', { class: 'xp-learn' }, el('summary', { text: `${rows.length - FIRST} older` }), el('ul', { class: 'ac-list' }, rows.slice(FIRST).map(row))) : null,
      ]
    : el('p', { class: 'ac-empty', text: 'No alerts yet.' })
  const unread = m ? rows.filter((a) => !a.read).length : 0
  put(body, 
    m ? null : el('p', { class: 'ac-help' }, 'Changes to your protections. ', el('a', { href: '/account.html', text: 'Sign in' }), ' to also see sign-ins and get alerts by email.'),
    list,
    unread
      ? el(
          'div',
          { class: 'ac-row' },
          btn('Mark all as read', 'ac-ghost', status, async () => {
            await post('alerts/read', {})
            renderAlerts()
          }),
        )
      : null,
  )
}

function tick() {
  for (const n of document.querySelectorAll('[data-until]')) {
    const left = Number(n.dataset.until) - now()
    n.textContent = n.textContent.replace(/in .*$/, `in ${span(left)}`)
  }
}

async function reload() {
  try {
    m = await getMe()
  } catch {
    m = null
  }
  await refreshState()
  render()
  await Promise.all([renderSessions(), renderAlerts()])
}

async function start() {
  mountBanner()
  const res = await fetch('/api/security/policy', { headers: { accept: 'application/json' } }).catch(() => null)
  const body = res?.ok ? await res.json().catch(() => null) : null
  if (!body?.data?.enabled) {
    $('#loading').hidden = true
    $('#off').hidden = false
    return
  }
  policy = body.data
  accountPk = (await accountKeyFromSeed(unhex(seedHex()))).publicKeyHex
  await reload()
  $('#loading').hidden = true
  $('#page').hidden = false
  if (location.hash) document.querySelector(location.hash)?.scrollIntoView()
  setInterval(() => {
    if (!document.hidden) tick()
  }, 30_000)
}

start().catch((err) => {
  $('#loading').textContent = `This page could not load your protections: ${err.message}`
})
