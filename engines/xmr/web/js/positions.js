// Positions: every pool this browser's keys are in, its Liquid NFTs, and one
// "Claim all" for every claim above the live exit-fee floor
// (docs/positions.md). One read (/api/positions) for all keys; one request
// (/api/claims/batch) for all claims, each still its own signed op; one
// second-factor prompt, bound to the whole batch, when the account has one.

import {
  AUTOCOMPOUND_TARGET,
  encodeAutocompoundSetBody,
  encodeCharCreatorClaimBody,
  encodeCharRewardClaimBody,
  encodeClaimBody,
  encodeCreatorClaimBody,
  encodeReferralClaimBody,
} from '/shared/ops-codec.js'
import { $, api, el, hex, mountBanner, ownedKeys, setStatus, signAsKey, signingReady, store, unhex, xmr } from './core.js'
import { feeLoaders, lazyFeePanel } from './fee-panel.js'
import { depositAddress } from './balance.js'

const SEEN_KEY = 'xmrpad.positions.seen.v1'

const short = (a) => (a.length > 16 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a)
const big = (v) => BigInt(v ?? 0)
const units = (v) => big(v).toLocaleString('en-US')
const share = (bps) => {
  const b = Number(bps ?? 0)
  return b <= 0 ? '0%' : b < 1 ? 'under 0.01%' : `${(b / 100).toFixed(2)}%`
}

const KIND_TEXT = {
  'holder-rewards': 'Holder rewards',
  'creator-earnings': 'Creator earnings',
  referral: 'Referral earnings',
  'collector-rewards': 'Collector rewards',
  'nft-creator': 'NFT creator balance',
}

let state = { read: null, keys: new Map(), busy: false, account: null, tokenVisible: 12 }

const stageText = (stage) => ({ 'bonding curve': 'Bonding curve', pool: 'Trading pool', escrow: 'Launch escrow', refunded: 'Refunded', paused: 'Paused' })[stage] ?? stage
const sellabilityText = (status) => ({ sellable: 'Sellable now', waiting: 'Confirming', review: 'Check required' })[status] ?? stageText(status)

function emptyRow(message, action, href) {
  return el('li', { class: 'empty' }, message, ' ', el('a', { href }, action))
}

// One compact row per coin: art, ticker / name, what it is worth now. The
// whole row opens the coin page, where buying and selling happen.
function tokenRow(p) {
  const worth = big(p.spotValueAtomic)
  const waiting = p.sellability.status === 'waiting'
  return el(
    'li',
    { class: 'pz-coin' },
    el(
      'a',
      { class: 'pz-coin-link', href: `/token.html?asset=${encodeURIComponent(p.assetId)}` },
      p.logo
        ? el('img', { class: 'pz-coin-art', src: p.logo, alt: '', width: '40', height: '40', loading: 'lazy' })
        : el('span', { class: 'pz-coin-art pz-coin-art-text', 'aria-hidden': 'true', text: String(p.symbol || p.name || '?').slice(0, 2).toUpperCase() }),
      el('span', { class: 'pz-coin-id' }, el('b', { text: p.symbol ? `$${p.symbol}` : p.name }), el('small', { text: p.name })),
      el('span', { class: 'pz-coin-worth' }, el('b', { text: `${xmr(worth)} XMR` }), el('small', { text: waiting ? 'confirming…' : `${units(p.units)} units` })),
    ),
  )
}

function renderTokens() {
  const rows = state.read?.tokenHoldings ?? []
  const shown = rows.slice(0, state.tokenVisible)
  const sellable = rows.filter((p) => p.sellability.status === 'sellable').length
  const confirming = rows.filter((p) => p.sellability.status === 'waiting').length
  const unavailable = rows.length - sellable - confirming
  const noteCount = rows.reduce((n, p) => n + Number(p.noteCount), 0)
  $('#tokenpanel').setAttribute('aria-busy', 'false')
  void sellable, unavailable, noteCount
  const total = rows.reduce((t, p) => t + big(p.spotValueAtomic), 0n)
  $('#tokensummary').textContent = rows.length
    ? `${rows.length} ${rows.length === 1 ? 'coin' : 'coins'} · worth ${xmr(total)} XMR now${confirming ? ` · ${confirming} confirming` : ''}`
    : 'No coins yet.'
  $('#tokens').replaceChildren(
    ...(shown.length ? shown.map(tokenRow) : [emptyRow('No coins yet.', 'Browse coins', '/markets.html')]),
  )
  const more = $('#tokensmore')
  more.hidden = shown.length >= rows.length
  if (!more.hidden) more.textContent = `Show ${Math.min(12, rows.length - shown.length)} more holdings`
}

function renderClaim() {
  const r = state.read
  const btn = $('#claimall')
  if (!r) return
  const ready = r.claimables.filter((c) => c.claimableNow)
  const waiting = r.claimables.filter((c) => !c.claimableNow)
  const total = ready.reduce((t, c) => t + big(c.withdrawalQuote?.netAtomic ?? c.amountAtomic), 0n)
  $('#total').textContent = xmr(total)
  $('#totalsub').textContent =
    r.claimables.length === 0
      ? 'Nothing to claim yet. Holder rewards, creator and referral earnings show up here as they come in.'
      : `${ready.length} ${ready.length === 1 ? 'claim' : 'claims'} ready` +
        (waiting.length ? `, ${waiting.length} waiting (below the ${xmr(big(r.claimFloorAtomic))} XMR network-fee floor or not final yet)` : '') +
        '.'
  const empty = $('#claimempty')
  empty.hidden = true
  // Nothing to claim: one short line, no extra boxes, so the page stays one screen.
  const none = r.claimables.length === 0
  $('#payoutbox').hidden = none
  $('#claimactions').hidden = none
  if (none) $('#totalsub').textContent = 'Nothing to claim yet.'
  $('#claimemptylink').textContent = 'Browse coins'
  $('#claimemptylink').href = '/markets.html'
  btn.disabled = state.busy || ready.length === 0
  btn.textContent = ready.length ? `Claim all ${xmr(total)} XMR (${ready.length})` : 'Claim all'
  const hint = $('#claimhint')
  hint.textContent = ready.length
    ? `Each claim is signed in this browser and goes to your jamtis balance. If your account has a second factor, you confirm once for all ${ready.length}.`
    : ''
  hint.hidden = !hint.textContent

  $('#itemssum').textContent = r.claimables.length ? `What gets claimed (${r.claimables.length})` : 'What gets claimed'
  $('#itemsbox').hidden = r.claimables.length === 0
  $('#items').replaceChildren(
    ...r.claimables.map((c) =>
      el(
        'li',
        { class: `pz-row ${c.claimableNow ? '' : 'pz-wait'}` },
        el(
          'div',
          { class: 'pz-row-main' },
          el('strong', { text: c.label || KIND_TEXT[c.kind] }),
          el('span', { class: 'pz-amt', text: `${xmr(big(c.amountAtomic))} XMR` }),
        ),
        el(
          'p',
          { class: 'pz-row-sub' },
          c.claimableNow
            ? `Gross ${xmr(c.amountAtomic)} XMR; withdrawal ${xmr(c.withdrawalQuote?.withdrawalFeeAtomic ?? 0)} XMR; network ${xmr(c.withdrawalQuote?.networkFeeAtomic ?? 0)} XMR; receive ${xmr(c.withdrawalQuote?.netAtomic ?? c.amountAtomic)} XMR.`
            : `Skipped: ${c.reason}.${big(c.heldBackAtomic) > 0n ? ` ${xmr(big(c.heldBackAtomic))} XMR waits until deposits are final.` : ''}`,
        ),
      ),
    ),
  )
}

function poolRow(p) {
  // A market created with the dynamic LP fee (2026-10-20) pays its providers;
  // one created before it does not, and says so.
  const earns = p.feeShare === 'lp-fee'
  const head = el('div', { class: 'pz-row-main' }, el('strong', { text: `${p.symbol || p.assetId.slice(0, 8)} / XMR` }), el('span', { class: 'pz-tag', text: 'Launchpad pool' }))
  const facts = el(
    'dl',
    { class: 'pz-facts' },
    fact('Your share', share(p.shareOfPoolBps)),
    fact('Worth now', `${xmr(big(p.valueAtomic))} XMR + ${units(p.valueUnits)} units`),
    fact('You put in', `${xmr(big(p.depositedAtomic))} XMR${big(p.depositedUnits) > 0n ? ` + ${units(p.depositedUnits)} units` : ''}`),
    big(p.withdrawnAtomic) > 0n || big(p.withdrawnUnits) > 0n ? fact('Taken out', `${xmr(big(p.withdrawnAtomic))} XMR + ${units(p.withdrawnUnits)} units`) : null,
    earns ? fact('Fees earned so far', `${xmr(big(p.feesEarnedAtomic))} XMR`) : fact('Fees earned', 'No fee share'),
    earns && p.lpFee ? fact('LP fee', `${pctBps(p.lpFee.lpFeeBps)} now, up to ${pctBps(p.lpFee.maxLpFeeBps)}`) : null,
    fact('Lock', p.lock === 'paused' ? 'Paused: the coin is frozen' : 'Can be taken out any time'),
  )
  return el(
    'li',
    { class: 'pz-row' },
    head,
    facts,
    el('p', {
      class: 'pz-row-sub',
      text: earns
        ? 'Fees earned are from past trades only, in XMR. They are already inside the position and come out with it. The team\'s seed liquidity earns the same LP fee as anyone.'
        : 'Launchpad pools pay their providers no share of trading fees; they are seeded by the team.',
    }),
    lazyFeePanel({ title: 'Fees in this pool', load: feeLoaders.market(p.assetId, { context: 'pool' }) }),
    // One slider per position: each was its own deposit and is withdrawn on its own.
    ...(earns ? (p.each ?? []).map((one) => compoundBox('pool', { ...one, key: p.key, symbol: p.symbol })) : []),
    el('div', { class: 'pz-actions' },
      el('a', { class: 'pz-link', href: `/token.html?asset=${encodeURIComponent(p.assetId)}` }, 'Open coin'),
      el('a', { class: 'pz-link', href: `/terminal.html?asset=${encodeURIComponent(p.assetId)}&side=pool` }, 'Add liquidity'),
      el('a', { class: 'pz-link', href: `/terminal.html?asset=${encodeURIComponent(p.assetId)}&side=pool` }, 'Remove liquidity'),
    ),
  )
}

const pctBps = (bps) => `${(Number(big(bps)) / 100).toFixed(2)}%`

function pairRow(p) {
  const name = `${p.symbolA || p.assetA.slice(0, 6)} / ${p.symbolB || p.assetB.slice(0, 6)}`
  return el(
    'li',
    { class: 'pz-row' },
    el('div', { class: 'pz-row-main' }, el('strong', { text: name }), el('span', { class: 'pz-tag pz-tag-pair', text: 'Pair pool' })),
    el(
      'dl',
      { class: 'pz-facts' },
      fact('Your share', share(p.shareOfPoolBps)),
      fact('Worth now', `${units(p.unitsA)} ${p.symbolA} + ${units(p.unitsB)} ${p.symbolB}`),
      fact('You put in', `${units(p.depositedA)} ${p.symbolA} + ${units(p.depositedB)} ${p.symbolB}`),
      fact('Fees earned so far', `${units(p.feesEarnedA)} ${p.symbolA} + ${units(p.feesEarnedB)} ${p.symbolB}`),
      fact('Lock', 'Can be taken out any time'),
    ),
    el('p', { class: 'pz-row-sub', text: 'Fees earned are from past swaps only. They are already inside the position and come out with it.' }),
    lazyFeePanel({ title: 'Fees in this pool', load: feeLoaders.pair(p.pairId, { mine: p }) }),
    compoundBox('pair', p),
    el('div', { class: 'pz-actions' },
      el('a', { class: 'pz-link', href: `/token.html?asset=${encodeURIComponent(p.assetA)}` }, 'Open first coin'),
      el('a', { class: 'pz-link', href: '/pairs.html#add-liquidity' }, 'Add liquidity'),
      el('a', { class: 'pz-link', href: '/pairs.html#positions' }, 'Remove liquidity'),
    ),
  )
}

// The auto-compound slider (docs/auto-compound.md): one signed op per change,
// in force from the next block. Plain words, past amounts only.
function compoundBox(kind, row) {
  const ac = row.autoCompound
  if (!ac) return null
  const id = `ac-${kind}-${kind === 'nft' ? row.characterId : row.lpRho}`
  const range = el('input', { type: 'range', min: '0', max: '100', step: '5', value: String(ac.pct), id, 'aria-describedby': `${id}-say` })
  const out = el('output', { for: id, text: `${ac.pct}%` })
  const say = el('p', { class: 'pz-row-sub', id: `${id}-say` })
  const ack = el('input', { type: 'checkbox', id: `${id}-ack` })
  const ackRow = el('label', { for: `${id}-ack`, class: 'pz-row-sub', hidden: true }, ack, ' I understand: what is added becomes backing and is locked to this NFT forever.')
  const save = el('button', { type: 'button', class: 'btn', text: 'Save', disabled: true })
  const status = el('p', { class: 'status', hidden: true })
  const words = (pct) =>
    kind === 'nft'
      ? `${pct}% of what this earns is added back to it automatically. For Liquid NFTs this becomes backing and is locked forever; it moves with the NFT when it is sold. The rest stays claimable. Turning this down later never unlocks what was already added.`
      : kind === 'pool'
        ? `${pct}% of the LP fees this earns is added back to it automatically: it stays in the pool as part of your position. The other ${100 - pct}% is taken out each block at the pool's ratio: the XMR part to your in-app balance, the coin part as a note in your wallet.`
        : `${pct}% of what this earns is added back to it automatically: it stays in the pool as part of your position. The other ${100 - pct}% is taken out each block as units of both coins in your wallet.`
  const update = () => {
    const pct = Number(range.value)
    out.textContent = `${pct}%`
    say.textContent = words(pct)
    const raisesLock = kind === 'nft' && pct > ac.pct
    ackRow.hidden = !raisesLock
    // A launchpad slider below 100% needs in-app balances for its XMR part.
    const blocked = kind === 'pool' && ac.needsBalances && pct < 100
    if (blocked) say.textContent += ' This book has in-app balances switched off, so it can only stay at 100%.'
    save.disabled = pct === ac.pct || (raisesLock && !ack.checked) || blocked
  }
  range.addEventListener('input', update)
  ack.addEventListener('change', update)
  save.addEventListener('click', async () => {
    const who = state.keys.get(row.key)
    if (!who) return setStatus(status, 'bad', 'This browser does not hold the key of this position.')
    save.disabled = true
    setStatus(status, 'info', 'Signing in this browser…')
    try {
      const pct = Number(range.value)
      const target = unhex(kind === 'nft' ? row.characterId : row.lpRho)
      const notAfterHeight = BigInt(state.read.height) + 100n
      const op = await signAsKey(who, (ownerPk) =>
        encodeAutocompoundSetBody({ ownerPk, targetKind: kind === 'nft' ? AUTOCOMPOUND_TARGET.NFT : kind === 'pool' ? AUTOCOMPOUND_TARGET.POOL : AUTOCOMPOUND_TARGET.PAIR, target, pct, nonce: crypto.getRandomValues(new Uint8Array(32)), notAfterHeight }),
      )
      await api.setAutocompound(op)
      setStatus(status, 'good', `Saved: ${pct}%. It applies from the next block.`)
      await load()
    } catch (err) {
      setStatus(status, 'bad', err.message)
      update()
    }
  })
  update()
  const done =
    kind === 'nft'
      ? `Added to backing so far: ${xmr(big(ac.compoundedAtomic))} XMR`
      : kind === 'pool'
        ? `This position: fees earned so far ${xmr(big(row.feesEarnedAtomic ?? 0n))} XMR; taken out so far ${xmr(big(ac.takenOutAtomic))} XMR + ${units(ac.takenOutUnits)} ${row.symbol || 'units'}`
        : `Taken out so far: ${units(ac.takenOutA)} ${row.symbolA} + ${units(ac.takenOutB)} ${row.symbolB}`
  return el(
    'details',
    { class: 'pz-ac' },
    el('summary', { text: `Auto-compound: ${ac.pct}%${ac.isDefault ? ' (default)' : ''}` }),
    el('label', { for: id }, 'Share added back automatically '),
    range,
    ' ',
    out,
    say,
    ackRow,
    el('p', { class: 'pz-row-sub', text: done }),
    save,
    status,
  )
}

function fact(label, value) {
  return el('div', {}, el('dt', { text: label }), el('dd', { text: value }))
}

function renderPositions() {
  const r = state.read
  const rows = [...r.launchpadPools.map(poolRow), ...r.pairPools.map(pairRow)]
  $('#pools').replaceChildren(...(rows.length ? rows : [emptyRow('No pool positions found for these keys.', 'Find a pool', '/markets.html')]))
  $('#ilwarn').hidden = rows.length === 0
  // Sections with nothing in them stay out of the way: the page fits on one screen.
  $('#pools').closest('section').hidden = rows.length === 0
  $('#nfts').closest('section').hidden = !(r.liquidNfts?.length > 0)
  $('#nfts').replaceChildren(
    ...(r.liquidNfts.length ? r.liquidNfts.map((n) =>
      el(
        'li',
        { class: 'pz-row' },
        el('div', { class: 'pz-row-main' }, el('strong', { text: `${n.collectionName || 'NFT'} #${n.serial}` }), el('span', { class: 'pz-tag pz-tag-lock', text: 'Locked forever' })),
        el('dl', { class: 'pz-facts' }, fact('Backing', `${xmr(big(n.backingAtomic))} XMR`), fact('Lock', 'Locked to this NFT forever')),
        el('p', { class: 'pz-row-sub', text: 'Nobody can withdraw the backing: it moves with the NFT when it is sold. Collector rewards are listed under Claim all.' }),
        lazyFeePanel({ title: 'Fees in this collection', load: feeLoaders.collection(n.collectionId) }),
        compoundBox('nft', n),
        el('a', { class: 'pz-link', href: `/nft.html?id=${n.characterId}` }, 'Open'),
      ),
    ) : [emptyRow('No Liquid NFTs found for these keys.', 'Browse Liquid NFTs', '/nfts.html')]),
  )
}

async function readAccount() {
  try {
    const link = await import('./account-link.js')
    if (!(await link.protectionsOn())) return null
    return await link.sendSecurityRequest(await link.prepareSecurityRequest('state'))
  } catch {
    return null
  }
}

async function load() {
  const keys = await ownedKeys()
  state.keys = new Map(keys.map((k) => [hex(k.publicKey), { role: k.role, index: k.index ?? null }]))
  state.read = await api.positions([...state.keys.keys()])
  const r = state.read
  $('#portfoliofreshness').textContent = `Current at wallet block ${units(r.height)}. Holdings, quotes, and claim status come from this live read; this page is not transaction history.`
  if (r.tokenHoldings.length + r.launchpadPools.length + r.pairPools.length + r.liquidNfts.length + r.claimables.length > 0) store.set(SEEN_KEY, '[1]')
  renderTokens()
  renderPositions()
  renderClaim()
}

const ENCODE = {
  'holder-rewards': (c, base) => encodeClaimBody({ ...base, assetId: unhex(c.assetId) }),
  'creator-earnings': (c, base) => encodeCreatorClaimBody({ ...base, assetId: unhex(c.assetId) }),
  referral: (_c, base) => encodeReferralClaimBody(base),
  'collector-rewards': (c, base) => encodeCharRewardClaimBody({ ...base, collectionId: unhex(c.collectionId) }),
  'nft-creator': (c, base) => encodeCharCreatorClaimBody({ ...base, collectionId: unhex(c.collectionId) }),
}

async function claimAll() {
  const status = $('#claimstatus')
  const ready = state.read.claimables.filter((c) => c.claimableNow)
  if (ready.length === 0) return
  state.busy = true
  renderClaim()
  setStatus(status, 'info', `Signing ${ready.length} ${ready.length === 1 ? 'claim' : 'claims'} in this browser…`)
  try {
    const payoutTo = await depositAddress()
    const quotes = new Map(await Promise.all(ready.map(async c => [c, await api.withdrawalQuote(c.amountAtomic, true)])))
    if ([...quotes.values()].some(q => !q.payable)) throw new Error('A claim no longer covers its fees. Refresh positions before signing.')
    const net = [...quotes.values()].reduce((s,q) => s+big(q.payoutAtomic),0n)
    const fees = [...quotes.values()].reduce((s,q) => s+big(q.withdrawalFeeAtomic),0n)
    const network = [...quotes.values()].reduce((s,q) => s+big(q.networkFeeAtomic),0n)
    if (!confirm(`Claim ${ready.length} payouts to your jamtis balance?\nWithdrawal fees: ${xmr(fees)} XMR\nNetwork charges: ${xmr(network)} XMR\nYour balance receives at least: ${xmr(net)} XMR after confirmations.`)) return
    const notAfterHeight = BigInt(state.read.height) + 100n
    const ops = []
    for (const c of ready) {
      const who = state.keys.get(c.key)
      if (!who) continue
      ops.push(
        await signAsKey(who, (ownerPk) => {
          const nonce = crypto.getRandomValues(new Uint8Array(32))
          return ENCODE[c.kind](c, { ownerPk, nonce, minProceeds: big(quotes.get(c).payoutAtomic), notAfterHeight, payoutTo })
        }),
      )
    }
    setStatus(status, 'info', 'Sending…')
    // A protected account answers "second factor required" once, for the
    // whole batch; core.js asks for it and sends the same batch again.
    const out = await api.claimBatch(ops)
    const paid = out.results.filter((x) => x.status === 'paid' || x.status === 'queued')
    const skipped = out.results.filter((x) => x.status === 'skipped')
    const failed = out.results.filter((x) => x.status === 'failed' || x.status === 'unknown')
    const total = paid.reduce((t, x) => t + big(x.amountAtomic), 0n)
    const parts = [`Claimed ${xmr(total)} XMR to your jamtis balance in ${paid.length} ${paid.length === 1 ? 'payout' : 'payouts'}. It appears after Monero confirmations.`]
    if (out.replayed) parts.unshift('This batch was already sent; nothing was paid twice.')
    const left = state.read.claimables.length - ready.length
    if (left > 0) parts.push(`${left} ${left === 1 ? 'claim stays' : 'claims stay'} here until ${left === 1 ? 'it is' : 'they are'} above the floor or final.`)
    if (skipped.length) parts.push(`${skipped.length} skipped: ${skipped.map((x) => x.reason).join('; ')}.`)
    if (failed.length) parts.push(`${failed.length} not paid: ${failed.map((x) => x.reason).join('; ')}`)
    setStatus(status, failed.length ? 'warn' : 'good', parts.join(' '))
  } catch (err) {
    setStatus(status, 'bad', err.message)
  } finally {
    state.busy = false
    try {
      await load()
    } catch {
      renderClaim()
    }
  }
}

async function main() {
  mountBanner()
  // Read the stored key directly: core.seedHex() would make a new one.
  if (!store.get('xmrpad.seed.v1')) {
    $('#total').textContent = '0'
    $('#totalsub').textContent = 'No wallet in this browser yet.'
    $('#portfoliofreshness').textContent = 'No current portfolio state: this browser has no jamtis recovery key.'
    $('#pools').replaceChildren(emptyRow('No pool positions can be read without a jamtis recovery key.', 'Open Wallet', '/wallet.html'))
    $('#tokenpanel').setAttribute('aria-busy', 'false')
    $('#tokensummary').textContent = 'No wallet in this browser yet.'
    $('#tokens').replaceChildren(emptyRow('No coin holdings can be read without a jamtis recovery key.', 'Open Wallet', '/wallet.html'))
    $('#nfts').replaceChildren(emptyRow('No Liquid NFTs can be read without a jamtis recovery key.', 'Open Wallet', '/wallet.html'))
    $('#payoutbox').hidden = true
    $('#claimactions').hidden = true
    $('#claimempty').hidden = false
    $('#claimemptylink').textContent = 'Open Wallet'
    $('#claimemptylink').href = '/wallet.html'
    $('#itemsbox').hidden = true
    return
  }
  const ready = await signingReady()
  if (!ready.ok) {
    $('#totalsub').textContent = `This browser cannot sign claims: ${ready.reason}`
    return
  }
  $('#claimall').addEventListener('click', claimAll)
  $('#tokensmore').addEventListener('click', () => {
    state.tokenVisible += 12
    renderTokens()
  })
  try {
    await load()
  } catch (err) {
    $('#totalsub').textContent = `Could not read your positions: ${err.message}`
    setStatus($('#portfoliostatus'), 'bad', `Could not load this portfolio: ${err.message} Reload the page to try again.`)
    $('#tokenpanel').setAttribute('aria-busy', 'false')
    $('#tokensummary').textContent = 'Portfolio unavailable.'
    $('#portfoliofreshness').textContent = 'Current portfolio state is unavailable.'
    $('#tokens').replaceChildren(emptyRow('Could not load coins.', 'Retry portfolio', '/positions.html'))
    $('#pools').replaceChildren(emptyRow('Could not load pool positions.', 'Retry portfolio', '/positions.html'))
    $('#nfts').replaceChildren(emptyRow('Could not load Liquid NFTs.', 'Retry portfolio', '/positions.html'))
    $('#claimempty').hidden = false
    $('#claimemptylink').textContent = 'Retry portfolio'
    $('#claimemptylink').href = '/positions.html'
  }
  state.account = await readAccount()
}

main()
