// Plain words for the "Add funds with SOL" flow. Pure: the tests read it in Node.
//
// The main view never says how the money moves inside (no addresses, no
// "confirmations", no base units): only what the person waits for and roughly
// how long.

export const STEPS = ['Sending', 'Exchanging', 'Arriving', 'Ready to trade']

/** Preset amounts per coin, as decimal strings (never floats). */
export const PRESETS = {
  SOL: ['0.1', '0.25', '0.5', '1'],
  'USDC-SOL': ['10', '25', '50', '100'],
}

const mins = (n) => {
  const m = Number(n)
  return Number.isFinite(m) && m > 0 ? `~${Math.max(1, Math.round(m))} min` : 'a few minutes'
}

/**
 * One swap status from GET /api/swap/:id, as the status bar shows it.
 * { step: 0..3 (index in STEPS), tone: 'run' | 'done' | 'stop', title, detail, final, support }
 */
export function swapView(swap) {
  const eta = mins(swap?.etaMinutes)
  const support = swap?.supportUrl || null
  switch (swap?.state) {
    case 'waiting_payment':
      return { step: 0, tone: 'run', title: 'Sending', detail: 'Waiting for your payment to reach the exchange.', final: false }
    case 'confirming':
      return { step: 0, tone: 'run', title: 'Sending', detail: 'Your payment reached the exchange. Checking it now.', final: false }
    case 'exchanging':
      return { step: 1, tone: 'run', title: 'Exchanging', detail: `Swapping it for XMR. Arriving in ${eta}.`, final: false }
    case 'sending':
      return { step: 2, tone: 'run', title: `Arriving in ${eta}`, detail: 'Your XMR is on its way to your balance.', final: false }
    case 'arrived':
      return { step: 2, tone: 'run', title: `Arriving in ${eta}`, detail: 'Your XMR is here. It is ready to trade in a few minutes.', final: false }
    case 'credited':
      return { step: 3, tone: 'done', title: 'Ready to trade', detail: 'Funds arrived in your balance.', final: true }
    case 'held':
      return { step: 1, tone: 'stop', title: 'Paused by the exchange', detail: 'The exchange stopped this swap to check it. Your money is not lost: contact them and they will finish it or send it back.', final: false, support }
    case 'refunded':
      return { step: 1, tone: 'stop', title: 'Sent back to your wallet', detail: 'The swap could not finish, so the exchange sent your coins back to the wallet you paid from.', final: true, support }
    case 'failed':
      return { step: 1, tone: 'stop', title: 'This swap did not go through', detail: 'If you paid, the exchange sends it back to the wallet you paid from. Contact them if it does not show up.', final: true, support }
    case 'expired':
      return { step: 0, tone: 'stop', title: 'Time ran out', detail: 'No payment arrived in time, so nothing happened. Start again to get a fresh price.', final: true, support }
    default:
      return { step: 0, tone: 'run', title: 'Checking…', detail: 'Asking the exchange how it is going.', final: false }
  }
}

/** Plain words for what a wallet or the book said went wrong; `kind` says what to offer next. */
export function errorWords(err, coin = 'SOL') {
  const m = String(err?.message ?? err ?? '')
  const code = err?.code
  const sym = coin === 'SOL' ? 'SOL' : 'USDC'
  if (code === 4001 || /reject|declin|denied|cancel|closed|user abort/i.test(m)) {
    return { kind: 'rejected', text: 'You closed the wallet without paying. Nothing was sent.' }
  }
  if (/insufficient|not enough|debit an account but found no record|0x1\b|custom program error: 0x1\b/i.test(m)) {
    return {
      kind: 'funds',
      text: coin === 'SOL'
        ? 'Not enough SOL in this wallet. Keep a little extra (about 0.001 SOL) for the network fee, or pick a smaller amount.'
        : `Not enough ${sym} in this wallet, or no SOL left for the network fee (about 0.003 SOL). Pick a smaller amount or add a little SOL.`,
    }
  }
  if (/floor is|send more|below the minimum|too small/i.test(m)) {
    return { kind: 'small', text: 'That is too little to swap after the exchange’s fees. Try a bigger amount.' }
  }
  if (/larger than|above the maximum|too large/i.test(m)) {
    return { kind: 'large', text: 'That is more than one swap can carry. Try a smaller amount.' }
  }
  if (/expired|already used|get a new one|quote.*(old|stale)|blockhash not found|block height exceeded/i.test(m)) {
    return { kind: 'expired', text: 'The price expired. Getting a fresh one…' }
  }
  if (/refusing to sign/i.test(m)) {
    return { kind: 'refused', text: 'Something about this payment did not add up, so it was not sent to your wallet. Nothing was paid. Try again in a minute.' }
  }
  if (/unreachable|failed to fetch|network/i.test(m)) {
    return { kind: 'network', text: 'Could not reach jamtis. Check your connection and try again.' }
  }
  // Unknown wording passes through, unless it names internals the main view never shows.
  if (!m || /atomic|subaddress|confirmation/i.test(m)) return { kind: 'other', text: 'Something went wrong. Nothing was sent. Try again in a minute.' }
  return { kind: 'other', text: m }
}

/** Words for the quote line under the amount. */
export function quoteLine(q, xmrText) {
  return `You get ~${xmrText} XMR in your balance, arriving in ${mins(q?.etaMinutes)}.`
}
