// What every trade on this project pays, and where each part goes, from the
// terms locked when it was created (fee-panel.js). Shown as a fact, not a
// setting.

import { $, api } from './core.js'
import { feePanel, marketFeeBreakdown } from './fee-panel.js'

const assetId = new URLSearchParams(location.search).get('asset')
const host = $('#feesbody')

async function mount() {
  if (!assetId || !host) return
  let market
  try {
    market = await api.token(assetId)
  } catch {
    host.replaceChildren()
    return
  }
  if (!market?.fees) return
  // The creator's past earnings are public (they are a liability of the book).
  const earned = await api.creator(assetId).then((e) => e.earnedAtomic, () => null)
  host.replaceChildren(feePanel(marketFeeBreakdown(market, { creatorEarnedAtomic: earned }), { intro: market.feeSentence ?? '' }))
}

mount()
