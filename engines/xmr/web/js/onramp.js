// The on-ramp, browser side.
//
// A buyer who does not hold Monero picks the coin they do hold, and a swap desk
// pays the subaddress their signed order already owns. The order is unchanged by
// any of this, which is why none of the code here signs anything or touches the
// buy op: it only asks a third party to pay an address, and then reports how
// that is going.
//
// Two things this UI must never do, because the rest of the product is built on
// not doing them: present the swap estimate as a price, and present the swap
// desk as us. Both are stated on screen rather than in a tooltip.

import { $, api, copy, el, setStatus, xmr } from './core.js'

/** The buyer's journey, in the order it happens. The last step is ours. */
const LADDER = [
  { key: 'awaiting_deposit', label: 'You send your coin to the swap desk' },
  { key: 'confirming', label: 'It confirms on its own chain' },
  { key: 'exchanging', label: 'The desk exchanges it for Monero' },
  { key: 'delivered', label: 'The desk pays the Monero to your order address' },
  { key: 'filled', label: 'Your order fills at the price when it confirms' },
]

const TERMINAL = ['failed', 'refunded', 'expired']

let conf = null
let current = null
let poll = null

/**
 * Wire the payment-method chooser. Returns a small controller the trade page
 * uses; when the book has no on-ramp it returns a disabled one so the caller
 * needs no branch of its own.
 */
export async function mountOnramp(info) {
  const disabled = { enabled: false, usingSwap: () => false, start: async () => {}, stop }
  if (!info?.onramp?.enabled) return disabled
  try {
    conf = await api.onramp()
  } catch (err) {
    // A broken on-ramp must not break the ordinary Monero buy, so it simply
    // does not appear, with the reason said out loud rather than swallowed.
    setStatus($('#buystatus'), 'warn', `The on-ramp is unavailable: ${err.message}. You can still pay in XMR.`)
    return disabled
  }

  $('#payway').hidden = false
  $('#paywaynote').textContent = conf.simulated
    ? 'Simulated swap desk: no coin of any kind moves, and the rates below are fixed constants, not a market.'
    : `Swaps run through ${conf.providerName}. ${conf.xmrpadCut === undefined ? '' : `On-ramp fee from us: ${conf.xmrpadCut}`}`

  const select = $('#fromasset')
  select.replaceChildren(
    ...conf.assets.map((a) =>
      el('option', { value: a.asset }, `${a.asset} — ${a.name} on ${a.chain}`),
    ),
  )

  $('#swapriskslist').replaceChildren(...conf.risks.map((r) => el('li', { text: r })))
  $('#swapalt').textContent = conf.privateAlternative

  for (const radio of document.querySelectorAll('input[name="payway"]')) {
    radio.addEventListener('change', onPaywayChange)
  }
  select.addEventListener('change', () => {
    describeAsset()
    quote()
  })
  $('#fromamount').addEventListener('input', quote)
  $('#swapcopy').onclick = (e) => copy($('#swapaddr').textContent, e.currentTarget)
  describeAsset()

  return { enabled: true, usingSwap, start, stop, selection }
}

export const usingSwap = () =>
  document.querySelector('input[name="payway"]:checked')?.value === 'swap'

function onPaywayChange() {
  const swap = usingSwap()
  $('#swapbox').hidden = !swap
  $('#xmrbox').hidden = swap
  $('#buybtn').textContent = swap
    ? 'Get a swap address'
    : 'Get a payment address'
  if (swap) quote()
}

const asset = () => conf.assets.find((a) => a.asset === $('#fromasset').value) ?? conf.assets[0]

function describeAsset() {
  const a = asset()
  $('#fromamount').placeholder = a.minFromAmount
  $('#swaprefundlabel').textContent = `${a.asset} refund address on ${a.chain} (recommended)`
  $('#swaprefundnote').textContent =
    `Where the desk sends your ${a.asset} back if the swap fails. It is the desk that would refund you, not us. ` +
    (a.note ? a.note : '')
}

/** What the buyer's coin is expected to become. An estimate, labelled as one. */
async function quote() {
  const line = $('#swapquote')
  const amount = $('#fromamount').value.trim()
  if (!amount) {
    line.textContent = `Minimum ${asset().minFromAmount} ${asset().asset}, because a swap that lands under the minimum buy cannot fill.`
    return
  }
  line.textContent = 'quoting…'
  try {
    const q = await api.onrampQuote(asset().asset, amount)
    if (!q.acceptable) {
      line.textContent = q.refusal
      return
    }
    line.replaceChildren(
      el('span', {
        text:
          `About ${xmr(q.xmrAtomic)} XMR reaches your order. ` +
          `Spot on ${q.fromAmount} ${q.fromAsset} would be ${xmr(q.grossAtomic)}: the desk keeps ` +
          `${xmr(q.spreadAtomic)} and pays ${xmr(q.networkFeeAtomic)} in Monero network fees. ` +
          `We take ${xmr(q.xmrpadCutAtomic)} of it. ${q.estimateOnly}`,
      }),
    )
  } catch (err) {
    line.textContent = err.message
  }
}

/** Read the form. Thrown messages are shown to the buyer as they are. */
function selection() {
  const a = asset()
  const amount = $('#fromamount').value.trim()
  if (!amount) throw new Error(`Enter how much ${a.asset} you are sending.`)
  return { from: a.asset, amount, refundAddress: $('#swaprefund').value.trim() }
}

/**
 * Attach a swap to an order that has already been signed and accepted. The
 * order's own Monero address stays on screen under "check we pointed the swap at
 * your order", because a buyer being asked to trust two parties should be able
 * to verify the half we control.
 */
async function start(placed) {
  const created = await api.createSwap({ orderId: placed.orderId, ...selection() })
  current = created.swap
  // In swap mode the order's own Monero details would be a second, contradictory
  // set of instructions for someone who just said they have no Monero. They move
  // into the swap panel instead, where they are facts about the fill rather than
  // a thing to act on.
  $('#directpay').hidden = true
  $('#paymeta').hidden = true
  $('#swappanel').hidden = false
  $('#swapinstruction').textContent = created.note
  $('#swapaddr').textContent = current.depositAddress
  $('#swappayout').textContent = current.payoutAddress
  renderMeta(created, placed)
  renderLadder(current)

  if (conf.simulated) {
    $('#swapsimbox').hidden = false
    $('#swapsimdeposit').onclick = (e) => simulate(e, 'deposit')
    $('#swapsimadvance').onclick = (e) => simulate(e, 'advance')
    $('#swapsimfail').onclick = (e) => simulate(e, 'fail')
  }

  stop()
  poll = setInterval(refresh, 3000)
  await refresh()
  return created
}

/**
 * Numbers in the list, sentences under it. The key/value grid is two narrow
 * columns on a phone, and a paragraph pushed into the value column squeezes the
 * label into one letter per line, so anything that is prose lives below.
 */
function renderMeta(created, placed) {
  const q = created.quote
  $('#swapmeta').replaceChildren(
    el('dt', { text: 'Send exactly' }),
    el('dd', { text: `${current.fromAmountDisplay} ${current.fromAsset}` }),
    el('dt', { text: 'You receive, about' }),
    el('dd', { text: `${xmr(current.quotedXmrAtomic)} XMR` }),
    el('dt', { text: 'Our swap fee' }),
    el('dd', { text: `${xmr(q?.xmrpadCutAtomic ?? 0)} XMR` }),
    el('dt', { text: 'Your coin is held by' }),
    el('dd', { text: conf.providerName }),
    el('dt', { text: 'Their KYC' }),
    el('dd', { text: conf.kyc }),
    el('dt', { text: 'Confirmations to fill' }),
    el('dd', { text: String(placed?.confirmationsRequired ?? '') }),
    el('dt', { text: 'Order open to block' }),
    el('dd', {
      text: `${created.order?.expiresHeight ?? placed?.expiresHeight ?? ''} (now ${created.order?.currentHeight ?? placed?.currentHeight ?? ''})`,
    }),
    el('dt', { text: 'Swap id' }),
    el('dd', { class: 'long', text: current.id }),
    el('dt', { text: 'Order id' }),
    el('dd', { class: 'long', text: current.orderId }),
  )
  $('#swapmetanote').textContent =
    `The XMR figure is an estimate: the rate floats while the swap runs and the fill happens at the ` +
    `price at the moment it lands. Our ordinary buy fee applies to that fill and nothing extra is taken for the swap. ` +
    `Your ${current.fromAsset} is held by ${conf.providerName}, not by this book, and the order's expiry was extended so the swap has time to finish.`
}

/** The two legs as one list, because the buyer is waiting on one outcome. */
function renderLadder(swap) {
  const order = swap.order
  const reached = swap.status === 'delivered' ? 3 : LADDER.findIndex((s) => s.key === swap.status)
  const filled = order?.status === 'filled'
  const failed = TERMINAL.includes(swap.status)

  $('#swapstages').replaceChildren(
    ...LADDER.map((step, i) => {
      const isOrderStep = step.key === 'filled'
      let state = 'pending'
      if (isOrderStep) state = filled ? 'done' : swap.status === 'delivered' ? 'current' : 'pending'
      else if (failed) state = i === 0 ? 'bad' : 'pending'
      else if (i < reached) state = 'done'
      else if (i === reached) state = 'current'
      return el('li', { class: `stage stage-${state}` }, step.label)
    }),
  )
}

async function refresh() {
  if (!current) return
  try {
    const swap = await api.swap(current.id)
    current = swap
    renderLadder(swap)
    const order = swap.order
    if (conf.simulated && $('#swapsimdeposit')) {
      $('#swapsimdeposit').disabled = swap.status !== 'awaiting_deposit'
    }

    if (TERMINAL.includes(swap.status)) {
      stop()
      freezeSimControls()
      // Telling someone their order can still be paid in XMR is only useful if
      // the address is back on screen, so put it back.
      $('#directpay').hidden = false
      $('#paymeta').hidden = false
      setStatus(
        $('#swapstatus'),
        swap.status === 'expired' ? 'warn' : 'bad',
        `${swap.stage}. ${swap.reason || ''} ` +
          (swap.status === 'failed'
            ? `Anything you sent is with ${conf.providerName}; this book never received it and cannot return it. ` +
              (swap.refundAddress
                ? `You gave them ${swap.refundAddress} to refund to.`
                : 'You gave them no refund address, so ask them directly.')
            : '') +
          ' Your order is untouched and can still be paid in XMR directly.',
      )
      return
    }

    if (order?.status === 'filled') {
      stop()
      freezeSimControls()
      setStatus(
        $('#swapstatus'),
        'good',
        `Done. ${swap.receivedFromDisplay} ${swap.fromAsset} became ${xmr(order.receivedAtomic)} XMR and bought your position. You never held XMR.`,
      )
      return
    }

    setStatus(
      $('#swapstatus'),
      swap.status === 'delivered' ? 'info' : 'info',
      `${swap.stage}.` +
        (swap.receivedFromScaled && BigInt(swap.receivedFromScaled) > 0n
          ? ` The desk has ${swap.receivedFromDisplay} ${swap.fromAsset}.`
          : '') +
        (swap.status === 'delivered'
          ? ' Waiting for that payment to confirm on Monero; the fill happens then, at the price at that moment.'
          : ''),
    )
  } catch (err) {
    setStatus($('#swapstatus'), 'bad', err.message)
  }
}

/** A finished swap cannot be deposited into or advanced, so the controls that
 *  claim otherwise stop claiming it rather than failing when pressed. */
function freezeSimControls() {
  for (const id of ['#swapsimdeposit', '#swapsimadvance', '#swapsimfail']) {
    const btn = $(id)
    if (btn) btn.disabled = true
  }
}

async function simulate(event, action) {
  const btn = event.currentTarget
  btn.disabled = true
  try {
    await api.simSwap(action, { swapId: current.id })
    await refresh()
  } catch (err) {
    setStatus($('#swapstatus'), 'bad', err.message)
  } finally {
    btn.disabled = false
  }
}

export function stop() {
  if (poll) clearInterval(poll)
  poll = null
}
