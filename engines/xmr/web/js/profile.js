// /u/@handle: a public profile, and "Edit profile" when it is yours.
// /u.html (no handle): your own profile, once signed in to chat.
//
// The page reads the card and nothing else: no wallet, balance, order or
// position call is made from here, and the card is drawn field by field
// (social-card.js), so nothing the server adds can appear by accident.

import { cardBody, fetchCard, h } from './social-card.js'
import { NO_ACCOUNT, api, hasAccount, isSignedIn, signIn } from './social-signin.js'

const box = document.getElementById('profile')
const actions = document.getElementById('actions')
const m = /^\/u\/(@[a-z0-9_]{3,20})$/.exec(location.pathname)
const key = m ? m[1] : null

const LINKS = [
  ['x', 'X username', 'x.com/'],
  ['tg', 'Telegram username', 't.me/'],
  ['gh', 'GitHub username', 'github.com/'],
]

function fail(message, ...more) {
  box.replaceChildren(h('p', { text: message }), ...more)
}

async function mine() {
  if (!isSignedIn()) return null
  try {
    const card = await api('/api/u/card')
    const me = await api('/api/u/me')
    return { ...card, k: me.k }
  } catch {
    return null
  }
}

async function render() {
  actions.replaceChildren()
  let card
  try {
    card = key ? await fetchCard(key) : await mine()
  } catch (e) {
    fail(e.message, h('p', {}, h('a', { href: '/' }, 'Back to the pad')))
    document.title = 'Profile · jamtis'
    return
  }
  if (!card) return signInPrompt()
  document.title = `@${card.handle} · jamtis`
  box.replaceChildren(await cardBody(card, { full: true }))
  const own = await mine()
  if (own && own.handle === card.handle) {
    actions.append(h('button', { type: 'button', class: 'primary', onclick: () => edit(own) }, 'Edit profile'))
  } else if (!isSignedIn() && hasAccount()) {
    actions.append(h('button', { type: 'button', onclick: () => doSignIn() }, 'Is this you? Sign in to edit'))
  }
}

function signInPrompt() {
  document.title = 'Your profile · jamtis'
  if (!hasAccount()) {
    fail(NO_ACCOUNT, h('p', {}, h('a', { class: 'xp-btn xp-btn-primary', href: '/wallet.html' }, 'Open Wallet')))
    return
  }
  box.replaceChildren(
    h('h1', { class: 'up-title', text: 'Your profile' }),
    h('p', { text: 'Sign in to see and edit your profile. Signing in is one signature in this browser; it moves no money and shows no balance.' }),
  )
  actions.append(h('button', { type: 'button', class: 'primary', onclick: () => doSignIn() }, 'Sign in'))
}

async function doSignIn() {
  try {
    await signIn()
    await render()
  } catch (e) {
    actions.replaceChildren(h('span', { class: 'up-err', role: 'alert', text: e.message }))
  }
}
addEventListener('xmrpad-social-session', () => render())

// ---------------------------------------------------------------- edit sheet

async function edit(card) {
  const err = h('p', { class: 'up-err', role: 'alert' })
  const field = (label, input, hint) => h('label', { class: 'up-field' }, h('span', { text: label }), input, hint ? h('small', { text: hint }) : null)
  const handle = h('input', { name: 'handle', value: card.handle, maxlength: '20', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none', inputmode: 'text' })
  const name = h('input', { name: 'name', value: card.name && !/^player-/.test(card.name) ? card.name : '', maxlength: '20', autocomplete: 'off' })
  const bio = h('textarea', { name: 'bio', rows: '3', maxlength: '160' })
  bio.value = card.bio || ''
  const linkInputs = LINKS.map(([k, label, prefix]) => {
    const now = String(card.links?.[k] || '')
    return [k, field(label, h('input', { name: k, value: now.startsWith(prefix) ? now.slice(prefix.length) : '', maxlength: '39', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none' }))]
  })

  const save = h('button', { type: 'submit', class: 'primary' }, 'Save')
  const cancel = h('button', { type: 'button' }, 'Cancel')
  const form = h('form', { class: 'up-form', novalidate: true },
    h('h2', { text: 'Edit profile' }),
    h('p', { class: 'small muted', text: 'Everyone can see these. Never put a seed, key or address here.' }),
    field('Handle', h('span', { class: 'up-at' }, h('span', { 'aria-hidden': 'true', text: '@' }), handle), '3 to 20 letters, numbers or underscores. Names that look like staff or another handle are refused.'),
    field('Display name', name, 'Up to 20 characters.'),
    field('Bio', bio, 'Up to 160 characters. No links here; use the fields below.'),
    ...linkInputs.map(([, f]) => f),
    err,
    h('div', { class: 'sc-row' }, save, cancel),
  )
  const d = h('dialog', { class: 'sc-dialog up-sheet', 'aria-label': 'Edit profile' }, form)
  document.body.append(d)
  d.addEventListener('close', () => d.remove())
  cancel.addEventListener('click', () => d.close())
  d.showModal()
  handle.focus()

  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    err.textContent = ''
    const want = handle.value.trim().replace(/^@/, '').toLowerCase()
    if (!/^[a-z0-9_]{3,20}$/.test(want)) {
      err.textContent = 'A handle is 3 to 20 letters, numbers or underscores.'
      handle.focus()
      return
    }
    const body = {
      bio: bio.value,
      links: Object.fromEntries(linkInputs.map(([k, f]) => [k, f.querySelector('input').value.trim().replace(/^@/, '')])),
    }
    if (want !== card.handle) body.handle = want
    const newName = name.value.trim()
    if (newName && newName !== card.name) body.name = newName
    save.disabled = true
    save.textContent = 'Saving…'
    try {
      const c = await api('/api/u/card', { method: 'POST', json: body })
      d.close()
      if (`@${c.handle}` !== key) location.replace(`/u/@${c.handle}`)
      else render()
    } catch (e2) {
      err.textContent = e2.message
    } finally {
      save.disabled = false
      save.textContent = 'Save'
    }
  })
}

render()
