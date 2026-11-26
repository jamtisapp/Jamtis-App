// A project's links on its page: the links shown now, when they last changed,
// the public history of every change, and, for the browser holding the
// creator role, a form to replace them (signed LINKS_UPDATE).
//
// Every link is shown as its full address with the real host in bold, opens
// in a new tab with no referrer, and sits under a note that following it
// leaves xmrpad. A link that is not in canonical form is shown as plain text,
// never as a link.

import { $, api, buildLinksUpdate, creatorPublicKey, el, setStatus } from './core.js'
import { LINK_FIELDS, LinkError, canonicalLinks, isCanonical } from '/shared/links.js'
import { LABELS, changedLine, historyLines, hostOf } from './links-view.js'

const assetId = new URLSearchParams(location.search).get('asset')
const section = $('#projectlinks')
const body = $('#projectlinksbody')

/** How far ahead the signed change may expire; the book refuses more than 720 blocks. */
const EXPIRY_BLOCKS = 60

async function refresh() {
  if (!assetId || !section) return
  let view
  try {
    view = await api.tokenLinks(assetId)
  } catch {
    return
  }
  let mine = ''
  let active = ''
  try {
    const roles = await api.creatorTransfers(assetId)
    active = roles.activeCreatorPk
    if (active) mine = await creatorPublicKey()
  } catch {
    mine = ''
  }
  render(view, mine && mine === active)
}

function linkItem(field, url) {
  const host = hostOf(url)
  return el(
    'li',
    {},
    el('span', { class: 'muted', text: `${LABELS[field]}: ` }),
    isCanonical(field, url)
      ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer nofollow', referrerpolicy: 'no-referrer', text: url.replace(/^https:\/\//, '') })
      : el('code', { text: url }),
    host ? el('b', { text: ` (${host})` }) : null,
  )
}

function render(view, isCreator) {
  section.hidden = false
  const out = []
  const shown = LINK_FIELDS.filter((k) => view.links?.[k])
  if (shown.length) {
    out.push(el('ul', { class: 'xp-links' }, shown.map((k) => linkItem(k, view.links[k]))))
    out.push(
      el('p', {
        class: 'muted',
        text: 'These links leave jamtis. They open in a new tab, and that site sees your IP address unless you use Tor. jamtis does not check what they say.',
      }),
    )
  } else {
    out.push(el('p', { class: 'muted', text: 'This coin has published no links.' }))
  }
  const changed = changedLine(view)
  out.push(el('p', { class: changed.recent ? 'warnbox' : 'muted', text: changed.text }))

  const lines = historyLines(view)
  if (lines.length) {
    out.push(
      el(
        'details',
        { class: 'xp-learn', open: changed.recent ? '' : null },
        el('summary', { text: `Change history (${lines.length})` }),
        el('ul', {}, lines.map((l) => el('li', {}, l.text, ' ', el('code', { title: 'the signed change, verifiable by anyone', text: l.opDigest.slice(0, 12) })))),
      ),
    )
  }
  if (isCreator) out.push(editor(view))
  body.replaceChildren(...out)
}

function editor(view) {
  const wrap = el('details', { class: 'xp-learn' }, el('summary', { text: 'Change these links (you hold the creator role)' }))
  const inputs = {}
  for (const k of LINK_FIELDS) {
    const id = `linkedit-${k}`
    inputs[k] = el('input', { id, autocomplete: 'off', inputmode: 'url', maxlength: '300', value: view.links?.[k] ?? '' })
    wrap.append(el('label', { for: id, text: LABELS[k] }), inputs[k])
  }
  const status = el('p', { class: 'status', hidden: true })
  const go = el('button', { type: 'button', class: 'primary', text: 'Review the change' })
  const confirmBox = el('div', { hidden: true })
  go.addEventListener('click', () => {
    let next
    try {
      next = canonicalLinks(Object.fromEntries(LINK_FIELDS.map((k) => [k, inputs[k].value])))
    } catch (err) {
      setStatus(status, 'bad', err instanceof LinkError ? err.message : String(err.message ?? err))
      inputs[err.field]?.focus()
      return
    }
    setStatus(status, 'info', '')
    const diff = LINK_FIELDS.filter((k) => (view.links?.[k] ?? '') !== (next[k] ?? ''))
    if (!diff.length) {
      setStatus(status, 'bad', 'Nothing changed.')
      return
    }
    const yes = el('button', { type: 'button', class: 'primary', text: 'Yes, sign and publish' })
    const no = el('button', { type: 'button', text: 'Cancel' })
    confirmBox.replaceChildren(
      el(
        'div',
        { class: 'warnbox' },
        el('p', { text: 'This change is public and permanent in the history, and the page will say the links changed. You can change links at most 3 times a day.' }),
        el('ul', {}, diff.map((k) => el('li', { text: `${LABELS[k]}: ${view.links?.[k] || '(none)'} → ${next[k] || '(removed)'}` }))),
      ),
      el('div', { class: 'buttons' }, yes, no),
    )
    confirmBox.hidden = false
    go.disabled = true
    no.addEventListener('click', () => {
      confirmBox.hidden = true
      go.disabled = false
    })
    yes.addEventListener('click', async () => {
      yes.disabled = true
      no.disabled = true
      setStatus(status, 'info', 'Signing and sending…')
      try {
        const health = await api.health()
        const op = await buildLinksUpdate({ assetId, links: next, notAfterHeight: BigInt(health.wallet.height) + BigInt(EXPIRY_BLOCKS) })
        await api.submitLinksUpdate(op)
        setStatus(status, 'good', 'Published.')
        setTimeout(refresh, 800)
      } catch (err) {
        setStatus(status, 'bad', err.message)
        confirmBox.hidden = true
        go.disabled = false
      }
    })
  })
  wrap.append(el('div', { class: 'buttons' }, go), confirmBox, status)
  return wrap
}

refresh()
