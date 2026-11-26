// The first-visit guide: three steps from no Monero to coins in hand.
// Dismissible; the choice is remembered in this browser, and
// a small "How it works" button brings it back.

import { el, store } from './core.js'

const KEY = 'xmrpad.guide.v1'
const hidden = () => {
  try {
    return store.get(KEY) === 'hidden'
  } catch {
    return false
  }
}
const remember = (v) => {
  try {
    if (v) store.set(KEY, 'hidden')
    else store.remove(KEY)
  } catch {
    /* private mode: the guide simply comes back next time */
  }
}

/**
 * @param host  an empty <section id="guide">
 * @param info  /api/health, or null when the book is unreachable
 */
export function mountGuide(host, info) {
  if (!host) return
  const test = !info || info.simulated || info.network === 'stagenet' || info.network === 'testnet'
  // Ten confirmations at Monero's two-minute blocks is "about 20 minutes".
  const minutes = Math.max(2, Number(info?.confirmationsRequired ?? 10) * 2)

  const steps = [
    {
      title: 'Get some XMR',
      text: test
        ? 'This is a practice book, so the XMR is free.'
        : 'Buy Monero on an exchange or from a friend, into any Monero wallet.',
      link: test ? ['/faucet.html', 'Get free test XMR'] : ['/wallet.html', 'Set up your key'],
    },
    {
      title: 'Pay from any wallet',
      text: 'Pick an amount. Copy the address we give you, or scan its QR code, and send.',
    },
    {
      title: `Your units land in about ${minutes} minutes`,
      text: 'Monero confirms your payment, then your units of the coin show up in Your holdings.',
    },
  ]

  const open = () => {
    remember(false)
    paint()
    host.querySelector('.xp-guide-close')?.focus()
  }
  const close = () => {
    remember(true)
    paint()
    host.querySelector('.xp-guide-reopen')?.focus()
  }

  function paint() {
    host.dataset.state = hidden() ? 'closed' : 'open'
    if (hidden()) {
      const again = el('button', { type: 'button', class: 'xp-guide-reopen', text: 'How it works' })
      again.addEventListener('click', open)
      host.replaceChildren(el('h2', { id: 'guide-title', class: 'sr-only', text: 'How it works' }), again)
      return
    }
    const dismiss = el('button', { type: 'button', class: 'xp-guide-close', text: 'Got it' })
    dismiss.setAttribute('aria-label', 'Got it, hide this guide')
    dismiss.addEventListener('click', close)
    host.replaceChildren(
      el(
        'div',
        { class: 'xp-guide-head' },
        el(
          'div',
          { class: 'xp-say' },
          el('h2', { id: 'guide-title', class: 'xp-say-bubble', text: 'New here? It takes three steps.' }),
        ),
        dismiss,
      ),
      el(
        'ol',
        { class: 'xp-guide-steps' },
        ...steps.map((s) =>
          el(
            'li',
            {},
            el('b', { text: s.title }),
            el('span', { text: s.text }),
            s.link ? el('a', { href: s.link[0], text: s.link[1] }) : null,
          ),
        ),
      ),
    )
  }
  paint()
}
