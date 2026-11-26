// A buy order's progress as a vertical timeline: signed, paid, confirming,
// filled, sellable. Drawn only from what GET /api/order/<id> returns, so it can
// never claim a step the book has not recorded.

import { el, tokens, xmr } from './core.js'

const BAD = {
  refunded: 'Refunded',
  refunding: 'Refund being sent',
  expired: 'Expired',
  rejected: 'Rejected',
  error: 'Stopped with an error',
}

function step(state, title, detail, extra) {
  return el('li', { 'data-state': state }, el('b', { text: title }), detail ? el('small', { text: detail }) : null, extra ?? null)
}

/**
 * A confirmations bar placed right after `anchor` (a payment panel's status
 * line), replaced on each call; `of` of 0 removes it. For panels without a
 * timeline: the LP deposit and the create fee.
 */
export function placeMeter(anchor, n, of) {
  if (!anchor) return
  const next = anchor.nextElementSibling
  const old = next?.classList?.contains('xp-timeline-meter') ? next : null
  if (!(of > 0)) {
    old?.remove()
    return
  }
  const bar = meter(n, of)
  if (old) old.replaceWith(bar)
  else anchor.after(bar)
}

function meter(n, of) {
  const pct = of > 0 ? Math.min(100, Math.round((n / of) * 100)) : 0
  return el(
    'span',
    {
      class: 'xp-timeline-meter',
      role: 'progressbar',
      'aria-label': 'Confirmations',
      'aria-valuemin': '0',
      'aria-valuemax': String(of),
      'aria-valuenow': String(Math.min(n, of)),
    },
    el('i', { style: `width:${pct}%` }),
  )
}

/**
 * @param host     an <ol class="xp-timeline">
 * @param order    the object from api.order(), or a stub { status: 'awaiting_payment' }
 * @param ctx      { required, sellableAfter, tokensPerUnit, sealed, windowCloses }
 */
export function renderOrderTimeline(host, order, ctx = {}) {
  if (!host) return
  const required = Number(order?.confirmationsRequired ?? ctx.required ?? 0)
  const status = String(order?.status ?? 'awaiting_payment')
  const received = BigInt(order?.receivedAtomic ?? 0)
  // seenAtomic includes the mempool and is display only; a book from before
  // it existed reports only receivedAtomic.
  const seenAmount = order?.seenAtomic != null ? BigInt(order.seenAtomic) : received
  const mempool = order?.mempool === true
  const confs = Number(order?.confirmations ?? 0)
  const waiting = status === 'awaiting_payment'
  const seen = (waiting ? seenAmount : received) > 0n || !waiting
  const settled = !waiting && !(status in BAD && received === 0n)

  const steps = [step('done', 'Order signed', 'Signed in this browser with a key from your recovery key.')]

  // Payment seen: in the mempool first, then on the chain.
  if (waiting && seenAmount === 0n && order?.seenDropped) {
    steps.push(step('bad', 'Payment no longer in the mempool', order?.progress || 'It was dropped or double-spent. Nothing was credited.'))
  } else if (waiting && seenAmount === 0n) {
    steps.push(step('current', 'Waiting for your payment', `Send XMR to the address above${order?.expiresHeight ? `. The order expires at block ${order.expiresHeight}` : ''}.`))
  } else if (waiting && mempool) {
    steps.push(step('done', 'Payment seen in the mempool', `${xmr(seenAmount)} XMR is on its way to this order's address. It is not in a block yet.`))
  } else if (seen && (waiting ? seenAmount : received) > 0n) {
    steps.push(step('done', 'Payment seen', `${xmr(waiting ? seenAmount : received)} XMR arrived at this order's address.`))
  } else if (status in BAD) {
    steps.push(step('bad', BAD[status], order?.reason || 'No payment was used.'))
  } else {
    steps.push(step('done', 'Payment seen'))
  }

  // Confirmations. Nothing is credited before `required`; the words say so.
  if (waiting && seenAmount > 0n) {
    steps.push(
      step(
        'current',
        mempool
          ? `In the mempool: 0 of ${required || '?'}`
          : `Confirming: ${Math.min(confs, required || confs)} of ${required || '?'}`,
        order?.progress ||
          'Not final yet. Monero makes a block about every 2 minutes; the buy fills once the payment is this deep.',
        required ? meter(confs, required) : null,
      ),
    )
  } else if (waiting) {
    steps.push(step('pending', 'Confirmations', required ? `${required} blocks, about ${required * 2} minutes after you pay.` : null))
  } else if (settled) {
    steps.push(step('done', 'Confirmed'))
  }

  // The outcome.
  if (status === 'filled') {
    const units = order.unitsFilled != null && ctx.tokensPerUnit ? `${tokens(order.unitsFilled, ctx.tokensPerUnit)} units` : 'Your units'
    steps.push(step('done', 'Filled', `${units} for ${xmr(order.spentAtomic ?? 0)} XMR.${order.refundAtomic && BigInt(order.refundAtomic) > 0n ? ` ${xmr(order.refundAtomic)} XMR was over the fill and goes back.` : ''}`))
  } else if (status === 'bid_locked') {
    steps.push(
      step(
        'current',
        'Bid locked',
        ctx.windowCloses
          ? `Held until the bidding window closes at block ${ctx.windowCloses}, then every bid clears at one price.`
          : 'Held until the bidding window closes, then every bid clears at one price.',
      ),
    )
  } else if (status in BAD) {
    if (received > 0n) steps.push(step(status === 'refunding' ? 'current' : 'bad', BAD[status], order?.reason || null))
  } else if (waiting) {
    steps.push(step('pending', ctx.sealed ? 'Bid locked, then cleared' : 'Filled', ctx.sealed ? 'Clears at one price when the bidding window closes.' : 'Units are credited to your note.'))
  } else {
    steps.push(step('current', status.replace(/_/g, ' '), order?.reason || null))
  }

  // Sellable. A filled order keeps counting its deposit's confirmations up to
  // sellableAt, so this can show the count while it climbs.
  if (!(status in BAD)) {
    const after = Number(order?.sellableAt ?? ctx.sellableAfter ?? 0)
    const done = status === 'filled' && after > 0 && confs >= after
    steps.push(
      step(
        done ? 'done' : status === 'filled' ? 'current' : 'pending',
        status === 'filled' && after && !done ? `Sellable: ${Math.min(confs, after)} of ${after}` : 'Sellable',
        done
          ? 'Your deposit is final; the note can be sold.'
          : after
            ? `After ${after} confirmations of your deposit. Your holdings list shows when a note can be sold.`
            : 'When the deposit is final.',
        status === 'filled' && after && !done ? meter(confs, after) : null,
      ),
    )
  }

  host.replaceChildren(...steps)
  host.hidden = false
}

/**
 * After a fill, keep redrawing the timeline (slowly: a block is ~2 minutes)
 * until the deposit reaches sellableAt, then stop.
 * @param fetchOrder  () => Promise<order>
 */
export function followUntilSellable(host, fetchOrder, ctx, ms = 20_000) {
  const timer = setInterval(async () => {
    try {
      const order = await fetchOrder()
      renderOrderTimeline(host, order, typeof ctx === 'function' ? ctx() : ctx)
      const after = Number(order?.sellableAt ?? 0)
      if (order?.status !== 'filled' || !after || Number(order.confirmations ?? 0) >= after) clearInterval(timer)
    } catch {
      // A missed poll is retried on the next tick.
    }
  }, ms)
  return timer
}
