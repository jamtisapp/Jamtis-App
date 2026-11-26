// What a deposit looks like to the person who sent it, in plain words: seen in
// the mempool, confirming n of DEPOSIT_CONFIRMATIONS, filled, sellable at
// EXIT_FINALITY_CONFIRMATIONS. Shared by buy orders, liquidity deposits and
// create fees.
//
// Display only. Nothing here is read by code that credits, fills or pays: a
// payment below DEPOSIT_CONFIRMATIONS moves no balance, note or liability, and
// the words say so.

/** What the wallet shows on a subaddress, reduced to the display fields. A
 *  pool transaction the wallet has seen a conflicting spend for is left out. */
export function summarizeSeen(transfers) {
  const live = transfers.filter((t) => !t.doubleSpendSeen)
  const seenAtomic = live.reduce((sum, t) => sum + BigInt(t.amount), 0n)
  const confirmations = live.length ? Math.max(0, ...live.map((t) => Number(t.confirmations) || 0)) : 0
  return { seenAtomic, confirmations, mempool: seenAtomic > 0n && confirmations === 0 }
}

/**
 * The next seen_* values for a record, given what the wallet shows now. A
 * payment that disappears (dropped or double-spent) clears seenAt and stamps
 * droppedAt; a new payment clears droppedAt.
 */
export function nextSeen(prev, summary, at) {
  const { seenAtomic, mempool } = summary
  if (seenAtomic > 0n) return { seenAtomic, seenAt: prev.seenAt > 0 ? prev.seenAt : at, mempool, droppedAt: 0 }
  return { seenAtomic: 0n, seenAt: 0, mempool: false, droppedAt: prev.seenAtomic > 0n ? at : prev.droppedAt }
}

const NOT_FINAL = (required) =>
  `Not final: nothing is credited until it has ${required} confirmations.`

function belowMinimum({ seenAtomic, minAtomic, hasRefundAddress }) {
  if (!(minAtomic > 0n) || seenAtomic <= 0n || seenAtomic >= minAtomic) return ''
  return hasRefundAddress
    ? ' This payment is below the minimum and will be refunded once confirmed.'
    : ' This payment is below the minimum and will not fill; this order has no refund address, so once confirmed it is held for an operator to return.'
}

/**
 * @param o.status            the order's status ('awaiting_fee' for a create fee)
 * @param o.kind              'buy' | 'lp_add' | 'create_fee'
 * @param o.seenAtomic        everything on the address, mempool included
 * @param o.mempool           seen, but none of it mined yet
 * @param o.dropped           something was seen and is gone again
 * @param o.confirmations     deepest payment while waiting; the deposit's depth once filled
 * @param o.required          DEPOSIT_CONFIRMATIONS
 * @param o.sellableAt        EXIT_FINALITY_CONFIRMATIONS
 * @param o.minAtomic         the order minimum, or the fee due
 */
export function depositProgress({
  status,
  kind = 'buy',
  seenAtomic = 0n,
  mempool = false,
  dropped = false,
  confirmations = 0,
  required,
  sellableAt,
  minAtomic = 0n,
  hasRefundAddress = false,
  reason = '',
}) {
  const n = Number(confirmations) || 0
  const waiting = status === 'awaiting_payment' || status === 'awaiting_fee'
  if (waiting) {
    if (seenAtomic <= 0n) {
      if (dropped) {
        return (
          'The payment seen earlier is no longer in the mempool: it was dropped or replaced by a ' +
          'double-spend. Nothing was credited. If you still want this, send the payment again.'
        )
      }
      return kind === 'create_fee'
        ? 'Waiting for the creation fee. Nothing has been seen at this address yet.'
        : "Waiting for your payment. Nothing has been seen at this order's address yet."
    }
    const hint =
      kind === 'create_fee'
        ? minAtomic > 0n && seenAtomic < minAtomic
          ? ' This is less than the amount due; the market activates only once the full amount is confirmed.'
          : ''
        : belowMinimum({ seenAtomic, minAtomic, hasRefundAddress })
    if (mempool) return `Payment seen in the mempool (0/${required}). ${NOT_FINAL(required)}${hint}`
    if (n < required) return `Confirming ${n}/${required}. ${NOT_FINAL(required)}${hint}`
    if (hint) return `Confirmed ${n}/${required}.${hint}`
    return `Confirmed ${n}/${required}; waiting for the book to settle it.${reason ? ` ${reason}` : ''}`
  }
  if (status === 'filled') {
    const what = kind === 'lp_add' ? 'Deposited' : 'Filled'
    const can = kind === 'lp_add' ? 'withdrawable' : 'sellable'
    if (n >= sellableAt) return `${what} and ${can}.`
    return `${what} (${can} at ${sellableAt} confirmations, now ${n}/${sellableAt}).`
  }
  if (status === 'bid_locked') return `Bid locked; it clears with every other bid when the window closes.`
  return `${String(status).replace(/_/g, ' ')}${reason ? `: ${reason}` : ''}`
}
