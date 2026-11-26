import { drawQr } from './qr.js'
import { depositAddress } from './balance.js'
import {
  $,
  api,
  buildReferralClaim,
  buildReferralAlias,
  copy,
  el,
  forgetSeed,
  health,
  importSeed,
  loadNotes,
  mountBanner,
  referrerPublicKey,
  seedHex,
  setStatus,
  storedReferral,
  tokens,
  useReferralCode,
  xmr,
} from './core.js'

const info = await mountBanner()
const status = $('#status')
let revealed = false

const fundingState = $('#fundingstate')
if (info?.safety?.halt?.halted || info?.safety?.newMoneyIn !== 'open') {
  fundingState.textContent = 'Funding is currently closed. Create and secure your account, but do not send XMR until the Pad shows funding as open.'
} else {
  fundingState.className = 'status status-good'
  fundingState.textContent = 'Funding is open. Each deposit or order shows its own Monero payment address when you begin that action.'
}

$('#reveal').addEventListener('click', (e) => {
  revealed = !revealed
  $('#seed').textContent = revealed ? seedHex() : 'hidden'
  e.currentTarget.textContent = revealed ? 'hide' : 'reveal'
})

$('#copyseed').addEventListener('click', (e) => copy(seedHex(), e.currentTarget))

$('#dorestore').addEventListener('click', () => {
  try {
    importSeed($('#import').value)
    setStatus(status, 'good', 'jamtis key restored. Coin-token notes on this device were cleared.')
    renderNotes()
  } catch (err) {
    setStatus(status, 'bad', err.message)
  }
})

$('#forget').addEventListener('click', () => {
  if (!confirm('Delete the jamtis recovery key and every coin note record in this browser? Without a written copy of the key this cannot be undone.')) {
    return
  }
  forgetSeed()
  setStatus(status, 'warn', 'jamtis key and coin notes deleted from this browser. The site creates a new key when you use it again.')
  renderNotes()
})

async function renderNotes() {
  const host = $('#notes')
  const local = loadNotes()
  if (local.length === 0) {
    host.replaceChildren(
      el(
        'li',
        { class: 'empty xp-emptybox' },
        el(
          'span',
          {},
          'No coins on this device yet. ',
          el('a', { href: '/markets.html', text: 'Find a coin' }),
          ' and it shows up here.',
        ),
      ),
    )
    return
  }
  host.replaceChildren(el('li', { class: 'empty', text: 'Checking the book…' }))
  const owners = [...new Set(local.map((n) => n.ownerPk))]
  const rows = new Map()
  for (const pk of owners) {
    try {
      for (const row of await api.notes(pk)) rows.set(`${pk}:${row.rho}`, row)
    } catch {
      /* one owner failing must not blank the whole list */
    }
  }
  // Names are a nicety; without them a note still shows its market id.
  const markets = new Map()
  try {
    for (const t of await api.tokens()) markets.set(t.assetId, t)
  } catch {
    /* fall back to the id */
  }
  host.replaceChildren()
  for (const note of local) {
    const row = rows.get(`${note.ownerPk}:${note.rho}`)
    const m = markets.get(note.assetId)
    const [badge, label] = !row
      ? ['xp-badge-wait', 'not filled']
      : row.spent
        ? ['xp-badge-wait', 'spent']
        : ['xp-badge-curve', 'held']
    host.append(
      el(
        'li',
        { class: 'xp-note' },
        el('span', { class: 'xp-av xp-av-text', 'aria-hidden': 'true', text: (m?.symbol ?? '?').slice(0, 2) }),
        el(
          'div',
          { class: 'xp-note-main' },
          el('a', {
            href: `/token.html?asset=${note.assetId}`,
            text: m ? `${m.symbol} · ${m.name}` : `coin ${note.assetId.slice(0, 10)}…`,
          }),
          el('span', {
            text: row
              ? `${tokens(row.units, info?.tokensPerUnit ?? 1n)} units${m ? ` of ${m.symbol}` : ''}`
              : 'order pending, expired or refunded',
          }),
          el('span', { class: 'muted mono', text: `note ${note.rho.slice(0, 16)}…` }),
        ),
        el('span', { class: `xp-badge ${badge}`, text: label }),
      ),
    )
  }
}

async function renderBook() {
  const dl = $('#bookinfo')
  try {
    const h = await health()
    const rows = [
      ['Network', h.network],
      ['Wallet mode', h.simulated ? 'simulated (no real Monero)' : 'monero-wallet-rpc'],
      ['Wallet height', String(h.wallet.height)],
      ['Confirmations required', String(h.confirmationsRequired)],
      ['Sellable after', h.exitFinalityConfirmations ? `${h.exitFinalityConfirmations} confirmations (about ${h.depositToSellable?.approxMinutes ?? '?'} minutes)` : 'unknown'],
      ['Minimum buy', `${xmr(h.minBuyAtomic)} XMR`],
      ['Create fee', `${xmr(h.fees.createAtomic)} XMR`],
      ['Platform fee', `${Number(h.fees.buyBps) / 100}% on every buy and sell, before and after the pool, plus each coin's creator's share`],
      ['Exit fee', `${xmr(h.fees.exitAtomic)} XMR`],
    ]
    dl.replaceChildren()
    for (const [k, v] of rows) dl.append(el('div', {}, el('dt', { text: k }), el('dd', { text: v })))
  } catch (err) {
    dl.replaceChildren(el('div', {}, el('dt', { text: 'Unavailable' }), el('dd', { text: err.message })))
  }
}

// ---------- referrals ----------

const refStatus = $('#refstatus')
let referralQuote = null
let checkedAlias = null
let aliasSaving = false
const cleanAlias = () => $('#refalias').value.trim().toLowerCase()
function aliasInputChanged() {
  checkedAlias = null
  $('#alias-permanent').checked = false
  $('#alias-create').disabled = true
  $('#alias-preview').textContent = /^[a-z0-9_-]{3,24}$/.test(cleanAlias()) ? `${location.origin}/?ref=${cleanAlias()}` : 'Enter 3–24 letters, numbers, hyphens or underscores.'
  setStatus($('#alias-status'), 'info', '')
}
$('#refalias').addEventListener('input', aliasInputChanged)
$('#alias-permanent').addEventListener('change', () => { $('#alias-create').disabled = aliasSaving || !checkedAlias || checkedAlias !== cleanAlias() || !$('#alias-permanent').checked })
$('#alias-check').addEventListener('click', async e => {
  const button = e.currentTarget, value = $('#refalias').value
  checkedAlias = null
  $('#alias-create').disabled = true
  button.disabled = true
  setStatus($('#alias-status'), 'info', 'Checking availability…')
  try {
    const result = await api.referralAliasAvailability(value)
    if ($('#refalias').value !== value) return
    if (result.available) checkedAlias = cleanAlias()
    setStatus($('#alias-status'), result.available ? 'good' : 'warn', result.available ? 'Available now, but not reserved. Confirm the permanent choice below.' : 'That code is unavailable. Try another, or keep your original link.')
  } catch (err) { setStatus($('#alias-status'), 'bad', `${err.message} Try checking again shortly.`) }
  finally {
    button.disabled = false
    $('#alias-create').disabled = !checkedAlias || checkedAlias !== cleanAlias() || !$('#alias-permanent').checked
  }
})
$('#alias-form').addEventListener('submit', async e => {
  e.preventDefault()
  if (aliasSaving || !checkedAlias || checkedAlias !== cleanAlias() || !$('#alias-permanent').checked) return
  aliasSaving = true
  const alias = checkedAlias
  $('#alias-create').disabled = true
  $('#alias-check').disabled = true
  $('#refalias').disabled = true
  setStatus($('#alias-status'), 'info', 'Signing and saving your permanent code…')
  try {
    const result = await api.createReferralAlias(await buildReferralAlias(alias))
    await renderReferrals()
    setStatus(refStatus, 'good', `Saved ${result.alias}. This code is permanent; your original link still works.`)
  } catch (err) {
    checkedAlias = null
    setStatus($('#alias-status'), 'bad', /unavailable/.test(err.message) ? err.message : `${err.message} Refresh this page before trying again if a response was lost.`)
  } finally {
    aliasSaving = false
    $('#alias-check').disabled = false
    $('#refalias').disabled = false
    $('#alias-create').disabled = true
  }
})

async function renderReferrals() {
  const dl = $('#refstats')
  const ref = storedReferral()
  $('#refby').textContent = ref
    ? `Code ${ref.code} (referrer ${ref.referrerPk.slice(0, 12)}…). New keys this browser makes are bound to it before their first trade.`
    : 'Nobody yet.'
  try {
    const d = await api.referralDashboard(await referrerPublicKey())
    $('#reflink').value = `${location.origin}/?ref=${d.code}`
    $('#ref-generated-code').textContent = d.generatedCode
    $('#ref-fallback').value = `${location.origin}/?ref=${d.generatedCode}`
    $('#alias-form').hidden = Boolean(d.customAlias)
    $('#alias-saved').hidden = !d.customAlias
    $('#alias-saved').textContent = d.customAlias ? `${d.customAlias} is yours permanently. Your original link remains available under Advanced.` : ''
    drawQr($('#refqr'), $('#reflink').value)
    $('#refterms').textContent = d.note
    $('#refshare').textContent = d.version === 2 ? 'You earn a share of the fees your network pays when they trade and withdraw. Deposits are free; creator trading fees are never shared.' :
      `You earn ${Number(d.platformShareBps) / 100}% of the platform fee on every trade by keys you referred, and ` +
      `${Number(d.createShareBps) / 100}% of the create fee when they start a coin. Paid in XMR, out of the platform's cut; ` +
      'the people you refer pay nothing extra.'
    const rows = [
      ['Referred keys', String(d.referredKeys)],
      ['Referred volume', `${xmr(d.referredVolumeAtomic)} XMR over ${d.referredTrades} trades`],
      ['Earned', `${xmr(d.earnedAtomic)} XMR`],
      ['Claimed', `${xmr(d.claimedAtomic)} XMR`],
      ['Claimable now', `${xmr(d.claimableAtomic)} XMR${BigInt(d.heldBackAtomic) > 0n ? ` (${xmr(d.heldBackAtomic)} more held until deposits are final)` : ''}`],
      ['Network charge', `${xmr(d.claimFloorAtomic)} XMR; separate from the withdrawal fee`],
      ...(d.tiers ?? []).map(t => [`L${t.tier} · ${Number(t.shareBps) / 100}% of platform fees`, `${t.accounts} ${t.accounts === 1 ? 'account' : 'accounts'} · ${xmr(t.earnedAtomic)} XMR earned`]),
    ]
    dl.replaceChildren()
    for (const [k, v] of rows) dl.append(el('div', {}, el('dt', { text: k }), el('dd', { text: v })))
    referralQuote = d.withdrawalQuote
    const q = referralQuote
    $('#refquote').textContent = q?.payable
      ? `Claim ${xmr(q.amountAtomic)} XMR − withdrawal fee ${xmr(q.withdrawalFeeAtomic)} XMR (${Number(q.withdrawalBps) / 100}%, minimum network fee when active) − network ${xmr(q.networkFeeAtomic)} XMR = receive ${xmr(q.payoutAtomic)} XMR.`
      : 'Nothing payable yet. Fees must be covered before a claim can be sent.'
    $('#refclaim').disabled = !q?.payable || BigInt(d.claimableAtomic) < BigInt(d.claimFloorAtomic)
    $('#refhistory').replaceChildren(...(d.payouts.length ? d.payouts.map(p => el('li', { class: 'xp-ref-history' },
      el('span', { text: `${new Date(p.at).toLocaleDateString()} · ${xmr(p.amountAtomic)} XMR gross${p.withdrawalReceipt ? ` · ${xmr(p.withdrawalReceipt.payoutAtomic)} XMR net` : ''} · ${p.status}` }),
      p.txid ? el('code', { text: p.txid }) : el('span', { text: p.reason || 'Awaiting payout' }),
    )) : [el('li', { class: 'empty' }, 'No referral claims yet. ', el('a', { href: '/positions.html', text: 'View claimable earnings' }), '.')]))
  } catch (err) {
    referralQuote = null
    dl.replaceChildren(el('div', {}, el('dt', { text: 'Unavailable' }), el('dd', { text: err.message })))
    $('#refclaim').disabled = true
  }
}

$('#copyref').addEventListener('click', (e) => copy($('#reflink').value, e.currentTarget))
$('#copyref-fallback').addEventListener('click', e => copy($('#ref-fallback').value, e.currentTarget))

$('#userefcode').addEventListener('click', async () => {
  try {
    const r = await useReferralCode($('#refcode').value)
    setStatus(refStatus, 'good', `Code ${r.code} saved. Keys this browser has not traded with yet will be bound to it.`)
    await renderReferrals()
  } catch (err) {
    setStatus(refStatus, 'bad', err.message)
  }
})

$('#refclaim').addEventListener('click', async (e) => {
  const button = e.currentTarget
  button.disabled = true
  try {
    const payoutTo = await depositAddress()
    const fresh = await api.referralDashboard(await referrerPublicKey())
    const q = fresh.withdrawalQuote
    if (!q?.payable) throw new Error('No claim covers the withdrawal and network fees yet.')
    $('#refquote').textContent = `Gross ${xmr(q.amountAtomic)} XMR · withdrawal ${xmr(q.withdrawalFeeAtomic)} XMR · network ${xmr(q.networkFeeAtomic)} XMR · receive ${xmr(q.payoutAtomic)} XMR.`
    if (!confirm(`Claim referral earnings to your jamtis balance?\nGross: ${xmr(q.amountAtomic)} XMR\nWithdrawal fee: ${xmr(q.withdrawalFeeAtomic)} XMR\nNetwork charge: ${xmr(q.networkFeeAtomic)} XMR\nYour balance receives at least: ${xmr(q.payoutAtomic)} XMR after confirmations.`)) return
    const h = await api.health()
    const op = await buildReferralClaim({ payoutTo, minProceeds: BigInt(q.payoutAtomic), notAfterHeight: BigInt(h.wallet.height) + 100n })
    const r = await api.submitReferralClaim(op)
    setStatus(refStatus, 'good', `Claimed ${xmr(r.amountAtomic)} XMR to your jamtis balance. It appears after Monero confirmations.`)
  } catch (err) {
    setStatus(refStatus, 'bad', err.message)
  } finally {
    await renderReferrals()
  }
})

await renderNotes()
await renderBook()
await renderReferrals()
