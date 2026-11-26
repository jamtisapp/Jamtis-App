// Creator earnings and the creator role on the token page.
//
// Earnings are shown only to a browser whose creator key holds, or has held,
// this market's creator role, because only those keys can claim. After a
// handover the previous key keeps what was credited before it took effect.
//
// The role panel is public: who holds the role, any pending handover (also
// shown as a banner with a countdown), and the full history. The current
// creator can offer the role to another key or cancel; the named key can
// accept. Every step that moves something asks twice.

import { $, api, buildCreatorClaim, buildCreatorTransfer, creatorPublicKey, el, setStatus, xmr } from './core.js'
import { handoverBanner, historyLines } from './handover.js'

const assetId = new URLSearchParams(location.search).get('asset')
const section = $('#creatorearn')
const body = $('#creatorbody')
const roleSection = $('#creatortransfer')
const roleBody = $('#creatortransferbody')

/** How far ahead a signed op may expire; the server refuses more than 720 blocks. */
const CLAIM_EXPIRY_BLOCKS = 60
/** How long the new key has to accept an offer: about a day of blocks. */
const OFFER_EXPIRY_BLOCKS = 700

let mine = ''
let bannerTimer = null

async function mount() {
  if (!assetId) return
  let market
  try {
    market = await api.token(assetId)
  } catch {
    return
  }
  if (!market.identity?.creator?.pubkey) return
  try {
    mine = await creatorPublicKey()
  } catch {
    mine = '' // no WebCrypto: the public panel still shows
  }
  await refresh()
}

async function refresh() {
  let view = null
  try {
    view = await api.creatorTransfers(assetId)
  } catch {
    view = null
  }
  if (view) renderRole(view)
  if (!mine || !section) return
  let e
  try {
    e = await api.creator(assetId)
  } catch (err) {
    section.hidden = false
    body.replaceChildren(el('p', { class: 'status status-bad', text: err.message }))
    return
  }
  const own = (e.entitlements ?? []).find((x) => x.ownerPk === mine)
  if (!own) {
    section.hidden = true
    return
  }
  section.hidden = false
  renderEarnings(e, own)
}

// ---------------------------------------------------------------- banner

function renderBanner(view) {
  const host = $('#banner')
  if (!host) return
  let bar = $('#handoverbar')
  clearInterval(bannerTimer)
  if (!handoverBanner(view)) {
    bar?.remove()
    return
  }
  if (!bar) {
    bar = el('div', { id: 'handoverbar', class: 'bar bar-sim', role: 'status' })
    host.append(bar)
  }
  const tick = () => {
    const b = handoverBanner(view)
    bar.textContent = b ? b.text : ''
    if (b && Date.now() >= b.effectiveAt) {
      clearInterval(bannerTimer)
      setTimeout(refresh, 2000)
    }
  }
  tick()
  bannerTimer = setInterval(tick, 1000)
}

// ---------------------------------------------------------------- role panel

function renderRole(view) {
  renderBanner(view)
  if (!roleSection) return
  roleSection.hidden = false
  const out = []
  const dl = el('dl', { class: 'kv' })
  dl.append(
    el('dt', { text: 'Creator key now' }),
    el('dd', { class: 'mono', text: view.activeCreatorPk + (view.activeCreatorPk === mine ? ' (this browser)' : '') }),
  )
  if (view.originalCreatorPk !== view.activeCreatorPk) {
    dl.append(el('dt', { text: 'Creator key at launch' }), el('dd', { class: 'mono', text: view.originalCreatorPk }))
  }
  if (mine) dl.append(el('dt', { text: 'Your creator key' }), el('dd', { class: 'mono', text: mine }))
  out.push(dl)
  out.push(el('p', { class: 'muted', text: view.note }))

  const status = el('p', { class: 'status', hidden: true })
  const actions = el('div')
  const iAmCreator = mine && mine === view.activeCreatorPk
  const live = view.pending ?? view.openOffer

  if (live && iAmCreator) {
    actions.append(
      twoStep({
        label: view.pending ? 'Cancel this handover' : 'Withdraw this offer',
        confirm: `Cancel the handover to ${live.toPk}? You keep the creator role.`,
        status,
        run: () => step('cancel', live.offerId),
      }),
    )
  } else if (view.openOffer && mine && mine === view.openOffer.toPk) {
    actions.append(
      el('p', { text: `The creator offers you this coin's creator role. Accept before height ${view.openOffer.acceptBy}.` }),
      twoStep({
        label: 'Accept the creator role',
        confirm: `Accept? The role moves to your key ${Math.round(view.delayMs / 3_600_000)}h after you accept, unless the current creator cancels first.`,
        status,
        run: () => step('accept', view.openOffer.offerId),
      }),
    )
  } else if (!live && iAmCreator) {
    const input = el('input', { id: 'handoverkey', autocomplete: 'off', placeholder: 'the new creator key (64 hex characters)' })
    actions.append(
      el('label', { for: 'handoverkey', text: 'Hand the creator role to' }),
      input,
      twoStep({
        label: 'Offer the creator role',
        confirm: () => {
          const key = input.value.trim().toLowerCase()
          if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('A creator key is 64 hexadecimal characters.')
          return `Offer the creator role to ${key}? Once they accept and ${Math.round(view.delayMs / 3_600_000)}h pass, the creator's share from then on goes to that key.`
        },
        status,
        run: () => step('offer', input.value.trim().toLowerCase()),
      }),
    )
  }
  out.push(actions, status)

  const lines = historyLines(view)
  if (lines.length) {
    out.push(el('h3', { text: 'History' }), el('ul', {}, lines.map((l) => el('li', { text: l.text }))))
  }
  roleBody.replaceChildren(...out)
}

async function step(kind, subjectHex) {
  const health = await api.health()
  const op = await buildCreatorTransfer({
    kind,
    assetId,
    subjectHex,
    notAfterHeight: BigInt(health.wallet.height) + BigInt(kind === 'offer' ? OFFER_EXPIRY_BLOCKS : CLAIM_EXPIRY_BLOCKS),
  })
  await api.submitCreatorTransfer(op)
  await refresh()
}

/** A button that asks once, then does it on the second press. */
function twoStep({ label, confirm, status, run }) {
  const wrap = el('div')
  const button = el('button', { type: 'button', class: 'primary', text: label })
  const box = el('div', { hidden: true })
  button.addEventListener('click', () => {
    let question
    try {
      question = typeof confirm === 'function' ? confirm() : confirm
    } catch (err) {
      setStatus(status, 'bad', err.message)
      return
    }
    setStatus(status, 'info', '')
    const yes = el('button', { type: 'button', class: 'primary', text: 'Yes' })
    const no = el('button', { type: 'button', text: 'No' })
    box.replaceChildren(el('p', { class: 'warnbox', text: question }), el('div', { class: 'buttons' }, yes, no))
    box.hidden = false
    button.disabled = true
    no.addEventListener('click', () => {
      box.hidden = true
      button.disabled = false
    })
    yes.addEventListener('click', async () => {
      yes.disabled = true
      no.disabled = true
      setStatus(status, 'info', 'Signing and sending…')
      try {
        await run()
      } catch (err) {
        setStatus(status, 'bad', err.message)
        box.hidden = true
        button.disabled = false
      }
    })
  })
  wrap.append(el('div', { class: 'buttons' }, button), box)
  return wrap
}

// ---------------------------------------------------------------- earnings

function renderEarnings(e, own) {
  const owed = BigInt(own.owedAtomic)
  const now = BigInt(own.claimableNowAtomic)
  const held = BigInt(own.heldBackAtomic)
  const floor = BigInt(e.claimFloorAtomic)

  const dl = el('dl', { class: 'kv' })
  for (const [k, v] of [
    ['Creator\u2019s share', `${(Number(e.creatorBps) / 100).toFixed(2).replace(/\.?0+$/, '')}% of every trade`],
    ['Earned by your key', `${xmr(own.earnedAtomic)} XMR`],
    ['Already claimed', `${xmr(own.claimedAtomic)} XMR`],
    ['Owed to you now', `${xmr(owed)} XMR`],
    ['Claimable now', `${xmr(now)} XMR`],
  ]) {
    dl.append(el('dt', { text: k }), el('dd', { text: v }))
  }
  const out = [dl]
  if (owed === 0n) {
    out.unshift(
      el(
        'div',
        { class: 'xp-emptybox' },
        el('p', { class: 'muted', text: 'Nothing to claim yet. Your share builds up as people buy and sell units of this coin.' }),
      ),
    )
  }
  if (own.role === 'former') {
    out.push(
      el('p', {
        class: 'muted',
        text: 'Your key no longer holds the creator role. What was credited before the handover took effect is still yours to claim; the creator\u2019s share from then on goes to the new creator.',
      }),
    )
  }
  if (held > 0n) {
    out.push(el('p', { class: 'muted', text: `${xmr(held)} XMR is held until the deposits behind it are final, or until an escrow launch succeeds.` }))
  }

  const status = el('p', { class: 'status', hidden: true })
  if (now < floor) {
    out.push(
      el('p', {
        class: 'muted',
        text: `A claim needs at least ${xmr(floor)} XMR claimable, so it is never worth less than the network fee to send it.`,
      }),
    )
    body.replaceChildren(...out)
    return
  }

  const input = el('input', { id: 'creatorpayout', autocomplete: 'off', placeholder: 'your Monero address' })
  const claim = el('button', { type: 'button', class: 'primary', text: `Claim ${xmr(now)} XMR` })
  const confirmBox = el('div', { hidden: true })
  claim.addEventListener('click', async () => {
    const address = input.value.trim()
    if (!address) {
      setStatus(status, 'bad', 'Enter the Monero address to be paid.')
      return
    }
    setStatus(status, 'info', '')
    let q
    try { q = await api.withdrawalQuote(now, true); if (!q.payable) throw new Error('This claim does not cover the withdrawal and network fees yet.') }
    catch (err) { setStatus(status, 'bad', err.message); return }
    // The first ask: say exactly what happens, and wait for a second press.
    const yes = el('button', { type: 'button', class: 'primary', text: 'Yes, send it' })
    const no = el('button', { type: 'button', text: 'Cancel' })
    confirmBox.replaceChildren(
      el('p', { class: 'warnbox', text: `Gross ${xmr(now)} XMR; withdrawal fee ${xmr(q.withdrawalFeeAtomic)} XMR; network ${xmr(q.networkFeeAtomic)} XMR. Send at least ${xmr(q.payoutAtomic)} XMR to ${address}? A payment to a wrong address cannot be recovered.` }),
      el('div', { class: 'buttons' }, yes, no),
    )
    confirmBox.hidden = false
    claim.disabled = true
    no.addEventListener('click', () => {
      confirmBox.hidden = true
      claim.disabled = false
    })
    yes.addEventListener('click', async () => {
      yes.disabled = true
      no.disabled = true
      setStatus(status, 'info', 'Signing and sending…')
      try {
        const health = await api.health()
        const op = await buildCreatorClaim({
          assetId,
          payoutTo: address,
          minProceeds: BigInt(q.payoutAtomic),
          notAfterHeight: BigInt(health.wallet.height) + BigInt(CLAIM_EXPIRY_BLOCKS),
        })
        const paid = await api.submitCreatorClaim(op)
        setStatus(status, 'good', `Paid ${xmr(paid.amountAtomic)} XMR. Transaction ${paid.txid}.`)
        setTimeout(refresh, 1500)
      } catch (err) {
        setStatus(status, 'bad', err.message)
        confirmBox.hidden = true
        claim.disabled = false
      }
    })
  })

  out.push(
    el('label', { for: 'creatorpayout', text: 'Pay to' }),
    input,
    el('div', { class: 'buttons' }, claim),
    confirmBox,
    status,
  )
  body.replaceChildren(...out)
}

mount()
