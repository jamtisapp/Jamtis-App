// One Liquid NFT collection: its art, locked terms and fee split, the mint
// flow, every NFT in it, and its live listings with the buy flow.

import { $, mountBanner } from './core.js'
import {
  addressField,
  artStage,
  backingPlate,
  buyForm,
  cannotSign,
  collectionState,
  el,
  errorState,
  idParam,
  kv,
  loadOrders,
  mintSplit,
  nftApi,
  nftPublicKey,
  notOpenNotice,
  openBook,
  orderWord,
  paymentPanel,
  pct,
  saleSplit,
  setStatus,
  short,
  signMint,
  xmr,
} from './nft-lib.js'
import { collectionFeeBreakdown, feePanel } from './fee-panel.js'

await mountBanner()
const host = $('#app')
const id = idParam()
const me = await nftPublicKey().catch(() => null)

let book = null
let c = null

async function load() {
  book = await openBook(host)
  if (!book) return
  if (!id) {
    host.replaceChildren(el('section', { class: 'panel' }, el('h2', { text: 'No collection in this link' }), el('p', {}, el('a', { href: '/nfts.html', text: 'See every collection' }))))
    return
  }
  c = await nftApi.collection(id)
  document.title = `${c.name} — Liquid NFTs — jamtis`
  render()
}

function render() {
  const state = collectionState(c)
  const serialOf = new Map(c.characters.map((ch) => [ch.characterId, ch.serial]))
  const listingOf = new Map(c.listings.map((l) => [l.characterId, l]))
  const minted = Number(c.minted)
  const supply = Number(c.supply)

  const hero = el(
    'section',
    { class: 'nft-hero', 'aria-labelledby': 'coll-name' },
    el('div', { class: 'nft-hero-art' }, artStage(c.art, { name: c.name, size: 'lg' }), backingPlate(c.backing.perCharacterAtomic, { label: 'Backing per NFT' })),
    el(
      'div',
      { class: 'nft-hero-main' },
      el('p', { class: 'nft-product', text: 'Liquid NFT collection · an NFT with locked liquidity backing' }),
      el('h1', { id: 'coll-name', class: 'nft-title', text: c.name }),
      el('p', { class: 'nft-badges' }, el('span', { class: `xp-badge ${state.cls}`, text: state.text })),
      el(
        'dl',
        { class: 'xp-facts nft-facts' },
        fact('Mint price', `${xmr(c.mintPriceAtomic)} XMR`),
        fact('Minted', `${minted} of ${supply}`),
        fact('Resale fee', `${pct(c.fees.resale.totalBps)} in all`),
        fact('Creator', c.creatorPk === me ? 'You' : short(c.creatorPk)),
      ),
      el('div', { class: 'nft-progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(supply), 'aria-valuenow': String(minted), 'aria-label': 'Minted so far' }, el('i', { style: `width:${supply ? (minted / supply) * 100 : 0}%` })),
      mintBox(state),
    ),
  )

  const r = c.fees.resale
  const example = saleSplit(c.mintPriceAtomic, r.platformBps, r.creatorRoyaltyBps, r.collectorRewardsBps)
  const terms = el(
    'section',
    { class: 'panel', 'aria-labelledby': 'terms-h' },
    el('div', { class: 'xp-head' }, el('div', {}, el('h2', { id: 'terms-h', text: 'Terms, locked at creation' }), el('small', { text: 'They never change for this collection.' }))),
    feePanel(collectionFeeBreakdown(c), { open: true, intro: c.fees.note }),
    el('p', { class: 'nft-hint', text: `Example: a resale at ${xmr(c.mintPriceAtomic)} XMR pays the platform ${xmr(example.platform)}, the creator ${xmr(example.royalty)} in creator royalties and the other holders ${xmr(example.collector)} in collector rewards. The seller gets ${xmr(example.seller)} XMR, less the network fee.` }),
    kv([['Mint price', `${xmr(c.mintPriceAtomic)} XMR`], ['Supply', String(supply)]]),
    el('p', { class: 'nft-hint', text: 'No transfers: an NFT changes hands only by a sale, and every sale pays the fees above.' }),
  )

  const backing = el(
    'section',
    { class: 'panel nft-backing', 'aria-labelledby': 'backing-h' },
    el('h2', { id: 'backing-h', text: 'What the backing is' }),
    el('p', { class: 'nft-statement', text: c.backing.statement }),
    el('p', { class: 'nft-warning', text: c.backing.warning }),
    kv([
      ['Backing per NFT', `${xmr(c.backing.perCharacterAtomic)} XMR`],
      ['Backing locked in this collection', `${xmr(c.backing.totalAtomic)} XMR`],
    ]),
    el('h3', { class: 'nft-h3', text: 'Collector rewards' }),
    el('p', { class: 'nft-hint', text: c.collectorRewards.note }),
  )

  const forSale = el(
    'section',
    { class: 'panel', 'aria-labelledby': 'sale-h' },
    el('div', { class: 'xp-head' }, el('div', {}, el('h2', { id: 'sale-h', text: 'For sale' }), el('small', { text: 'Listed by holders. The first confirmed payment buys it.' }))),
    c.listings.length === 0
      ? el('p', { class: 'nft-empty', text: 'Nothing is listed right now.' })
      : el('ul', { class: 'nft-listings' }, c.listings.map((l) => listingRow(l, serialOf.get(l.characterId)))),
  )

  const all = el(
    'section',
    { class: 'panel', 'aria-labelledby': 'all-h' },
    el('div', { class: 'xp-head' }, el('div', {}, el('h2', { id: 'all-h', text: `NFTs in this collection (${minted})` }), el('small', { text: 'Tap one to see its owner, backing and listing.' }))),
    c.characters.length === 0
      ? el('p', { class: 'nft-empty', text: 'None minted yet.' })
      : el('ul', { class: 'nft-grid' }, c.characters.map((ch) => tile(ch, listingOf.get(ch.characterId)))),
  )

  host.replaceChildren(...[notOpenNotice(book), hero, ordersHere(), forSale, backing, terms, all].filter(Boolean))
  host.setAttribute('aria-busy', 'false')
}

const fact = (k, v) => el('div', {}, el('dt', { text: k }), el('dd', { text: v }))

function mintBox(state) {
  const box = el('div', { class: 'nft-action', id: 'mint' })
  if (!book.enabled || state.why) {
    box.append(el('p', { class: 'status status-warn', text: book.enabled ? state.why : 'Minting is not open on this book right now.' }))
    return box
  }
  const split = mintSplit(c.mintPriceAtomic, c.fees.mint.platformBps, c.fees.mint.backingBps)
  const addr = addressField('mint-refund', 'Refund address', 'If the mint cannot go through, your whole payment comes back here, less only the network fee.')
  const btn = el('button', { type: 'button', class: 'primary nft-cta', text: `Mint for ${xmr(c.mintPriceAtomic)} XMR` })
  const status = el('p', { class: 'status', role: 'status', hidden: true })
  btn.addEventListener('click', async () => {
    let refundTo
    try {
      refundTo = addr.value()
    } catch (err) {
      setStatus(status, 'bad', err.message)
      return
    }
    const why = await cannotSign()
    if (why) {
      setStatus(status, 'bad', why)
      return
    }
    btn.disabled = true
    setStatus(status, 'info', 'Signing your mint…')
    try {
      const op = await signMint({ collectionId: c.collectionId, maxPrice: c.mintPriceAtomic, refundTo })
      const placed = await nftApi.mint(op)
      paymentPanel(box, placed, { title: `Pay to mint #${Number(c.minted) + 1}`, onFilled: () => refreshSoon() })
    } catch (err) {
      setStatus(status, 'bad', err.message)
      btn.disabled = false
    }
  })
  box.append(
    el('p', { class: 'nft-split' }, `Of ${xmr(c.mintPriceAtomic)} XMR: `, el('b', { text: `${xmr(split.backing)} backing` }), ` locked to your NFT, ${xmr(split.creator)} to the creator, ${xmr(split.platform)} to the platform.`),
    addr.node,
    el('p', { class: 'buttons' }, btn),
    status,
  )
  return box
}

function listingRow(l, serial) {
  const mine = l.sellerPk === me
  const row = el('li', { class: 'nft-listing' })
  const head = el(
    'div',
    { class: 'nft-listing-head' },
    el('a', { class: 'nft-listing-art', href: `/nft.html?id=${l.characterId}`, 'aria-label': `NFT #${serial}` }, artStage(c.art, { name: `${c.name} #${serial}`, size: 'xs' })),
    el(
      'div',
      { class: 'nft-listing-main' },
      el('a', { href: `/nft.html?id=${l.characterId}`, class: 'nft-listing-name', text: `#${serial}` }),
      el('span', { class: 'nft-hint', text: mine ? 'Your listing' : `Seller ${short(l.sellerPk)}` }),
    ),
    el('b', { class: 'nft-listing-price', text: `${xmr(l.priceAtomic)} XMR` }),
  )
  row.append(head)
  if (mine) return row
  if (!book.enabled || c.frozen) {
    row.append(el('p', { class: 'nft-hint', text: c.frozen ? 'Buying is paused while the collection is frozen.' : 'Buying is not open on this book right now.' }))
    return row
  }
  const open = el('button', { type: 'button', class: 'small', 'aria-expanded': 'false', text: 'Buy' })
  head.append(open)
  const form = el('div', { class: 'nft-buyform', hidden: true })
  row.append(form)
  open.addEventListener('click', () => {
    const show = form.hidden
    form.hidden = !show
    open.setAttribute('aria-expanded', String(show))
    if (show && !form.firstChild) {
      buyForm(form, { listing: l, serial, fees: c.fees, backingAtomic: c.backing.perCharacterAtomic, enabled: book.enabled, frozen: c.frozen, onFilled: refreshSoon })
    }
  })
  return row
}

function tile(ch, listing) {
  const mine = ch.ownerPk === me
  return el(
    'li',
    {},
    el(
      'a',
      { class: `nft-tile${mine ? ' is-mine' : ''}`, href: `/nft.html?id=${ch.characterId}` },
      artStage(c.art, { name: `${c.name} #${ch.serial}`, size: 'sm' }),
      el('span', { class: 'nft-tile-row' }, el('b', { text: `#${ch.serial}` }), listing ? el('span', { class: 'nft-chip', text: `${xmr(listing.priceAtomic)} XMR` }) : null),
      el('span', { class: 'nft-tile-owner', text: mine ? 'You hold this' : `Held by ${short(ch.ownerPk)}` }),
      backingPlate(ch.backingAtomic, { compact: true }),
    ),
  )
}

/** Orders this browser placed in this collection, so a reload never loses a payment address. */
function ordersHere() {
  const mine = loadOrders().filter((o) => o.collectionId === id && Date.now() - o.createdAt < 3 * 24 * 3600 * 1000)
  if (mine.length === 0) return null
  const list = el('ul', { class: 'nft-orders' })
  const section = el('section', { class: 'panel', 'aria-labelledby': 'orders-h' }, el('h2', { id: 'orders-h', text: 'Your orders here' }), list)
  for (const o of mine.reverse()) {
    const row = el('li', { class: 'nft-order' }, el('span', { text: `${o.kind === 'buy' ? 'Buy' : 'Mint'} · ${xmr(o.priceAtomic)} XMR` }), el('span', { class: 'nft-hint', text: 'checking…' }))
    list.append(row)
    nftApi
      .order(o.orderId)
      .then((st) => {
        row.lastChild.textContent = orderWord(st.status)
        if (st.status === 'filled' && st.characterId) row.append(el('a', { href: `/nft.html?id=${st.characterId}`, text: 'Open NFT' }))
        if (st.status === 'awaiting_payment') {
          const show = el('button', { type: 'button', class: 'small', text: 'Show payment details' })
          const slot = el('div', { class: 'nft-order-pay' })
          show.addEventListener('click', () => {
            show.remove()
            paymentPanel(slot, { ...o, currentHeight: null }, { title: 'Send the payment', onFilled: () => refreshSoon() })
          })
          row.append(show, slot)
        }
      })
      .catch((err) => {
        row.lastChild.textContent = err.message
      })
  }
  return section
}

/** After a fill the receipt stays on screen; the page offers a redraw rather than pulling it away. */
function refreshSoon() {
  const pay = document.querySelector('.nft-pay .nft-result')
  if (!pay || pay.querySelector('.nft-reload')) return
  const again = el('button', { type: 'button', class: 'small nft-reload', text: 'Refresh the collection' })
  again.addEventListener('click', () => location.reload())
  pay.append(el('p', { class: 'buttons' }, again))
}

try {
  await load()
} catch (err) {
  errorState(host, err)
}
