// The "Add funds with SOL" button and sheet on the home and wallet pages
// (docs/onramp.md, Phase 1). Nothing from changenow.io loads until the sheet
// is opened, and closing it removes the frame again.

import { $, health, store } from './core.js'
import { mountSolSwap } from './changenow-widget.js'
import { oneTapEnabled } from './sol-option.js'

// One SOL option at a time: when the book has a swap provider, the one-tap
// "Add funds with SOL" flow is offered and this card stays out of the way.
if (await oneTapEnabled()) {
  const card = document.getElementById('solswap')
  if (card) card.hidden = true
}

const SEED_KEY = 'xmrpad.seed.v1'
const openBtn = $('#solswap-open')
const sheet = $('#solswap-sheet')
const body = $('#solswap-body')
const onWallet = Boolean($('#balancecard'))

/** The wallet's balance deposit address, if this browser already has a wallet and got one. Never creates a wallet. */
async function context() {
  const h = await health()
  const out = { network: h.network, simulated: h.simulated, linkId: h.swapWidget?.linkId ?? null, balances: false, address: null, bal: null }
  try {
    const bal = await import('./balance.js')
    if (!(await bal.balancePolicy())) return out
    out.balances = true
    out.bal = bal
    if (!store.get(SEED_KEY)) return out
    const view = bal.lastBalance() ?? (await bal.readBalance())
    out.address = view?.deposits?.[view.deposits.length - 1]?.payTo ?? null
  } catch {
    /* no balance on this book or not reachable: the box still works without a prefilled address */
  }
  return out
}

let mounted = null
let unsubscribe = null
let keepFocus = false

async function render() {
  const ctx = await context()
  let missing = null
  if (!ctx.address && ctx.balances) {
    missing = onWallet
      ? {
          text: 'First get your deposit address. It stays yours, and every top-up goes to it. This box fills it in by itself once you have it.',
          action: {
            label: 'Get my deposit address',
            onClick: () => {
              keepFocus = true
              sheet.close()
              ctx.bal.openDeposit($('#balancecard'))
            },
          },
        }
      : { text: 'First get your deposit address in your wallet. It stays yours, and every top-up goes to it.', action: { label: 'Open my wallet', href: '/wallet.html' } }
  } else if (!ctx.address) {
    missing = { text: "To pay for an order, start a buy and use that order's payment address as the receiving address in the box." }
  }
  mounted?.destroy()
  mounted = mountSolSwap(body, { address: ctx.address, linkId: ctx.linkId, network: ctx.network, simulated: ctx.simulated, missing })
  if (ctx.bal && !ctx.address && !unsubscribe) {
    unsubscribe = ctx.bal.onBalance((view) => {
      if (!sheet.open || !view?.deposits?.length) return
      unsubscribe?.()
      unsubscribe = null
      render()
    })
  }
}

if (openBtn && sheet && body) {
  openBtn.addEventListener('click', async () => {
    sheet.showModal()
    body.replaceChildren(Object.assign(document.createElement('p'), { className: 'cn-small', textContent: 'Loading…' }))
    try {
      await render()
    } catch (err) {
      body.replaceChildren(Object.assign(document.createElement('p'), { className: 'status status-bad', textContent: `Could not open the swap box: ${err.message}` }))
    }
  })
  $('#solswap-close')?.addEventListener('click', () => sheet.close())
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) sheet.close()
  })
  sheet.addEventListener('close', () => {
    mounted?.destroy()
    mounted = null
    unsubscribe?.()
    unsubscribe = null
    if (!keepFocus) openBtn.focus()
    keepFocus = false
  })
}
