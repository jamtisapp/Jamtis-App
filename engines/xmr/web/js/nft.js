// One Liquid NFT: its art, holder, backing (locked forever, said in full),
// listing state, and for its holder: list, delist and collector rewards.

import { $, api, mountBanner } from './core.js'
import {
  addressField,
  artStage,
  backingPlate,
  buyForm,
  cannotSign,
  claimBox,
  claimFloor,
  el,
  errorState,
  feeMeter,
  idParam,
  kv,
  nftApi,
  nftPublicKey,
  notOpenNotice,
  openBook,
  pct,
  receiptBlock,
  saleSplit,
  setStatus,
  short,
  signDelist,
  signList,
  toAtomic,
  xmr,
} from './nft-lib.js'

await mountBanner()
const host = $('#app')
const id = idParam()
const me = await nftPublicKey().catch(() => null)

let book = null
let ch = null
let c = null

async function load() {
  book = await openBook(host)
  if (!book) return
  if (!id) {
    host.replaceChildren(el('section', { class: 'panel' }, el('h2', { text: 'No NFT in this link' }), el('p', {}, el('a', { href: '/nfts.html', text: 'See every collection' }))))
    return
  }
  ch = await nftApi.character(id)
  c = await nftApi.collection(ch.collectionId)
  document.title = `${ch.collectionName} #${ch.serial} — Liquid NFTs — jamtis`
  $('#crumbs').append(' / ', el('a', { href: `/collection.html?id=${c.collectionId}`, text: c.name }))
  await render()
}

async function render() {
  const mine = ch.ownerPk === me
  const name = `${ch.collectionName} #${ch.serial}`

  const hero = el(
    'section',
    { class: 'nft-hero', 'aria-labelledby': 'nft-name' },
    el('div', { class: 'nft-hero-art' }, artStage(c.art, { name, size: 'lg' }), backingPlate(ch.backing.atomic)),
    el(
      'div',
      { class: 'nft-hero-main' },
      el('p', { class: 'nft-product', text: 'Liquid NFT · an NFT with locked liquidity backing' }),
      el('h1', { id: 'nft-name', class: 'nft-title', text: name }),
      el('p', { class: 'nft-owner' }, mine ? el('b', { class: 'nft-you', text: 'You hold this NFT' }) : `Held by ${short(ch.ownerPk)}`),
      el(
        'dl',
        { class: 'xp-facts nft-facts' },
        fact('Backing', `${xmr(ch.backing.atomic)} XMR, locked forever`),
        fact('Listing', ch.listing ? `For sale at ${xmr(ch.listing.priceAtomic)} XMR` : 'Not for sale'),
        fact('Collection', `${c.minted} of ${c.supply} minted`),
        fact('Resale fee', `${pct(ch.fees.resale.totalBps)} in all`),
      ),
      actionBox(mine),
    ),
  )

  // Said in full, never folded away: what the backing is and what it is not.
  const backing = el(
    'section',
    { class: 'panel nft-backing', 'aria-labelledby': 'backing-h' },
    el('h2', { id: 'backing-h', text: `Backing: ${xmr(ch.backing.atomic)} XMR, locked forever` }),
    el('p', { class: 'nft-statement', text: ch.backing.statement }),
    el('p', { class: 'nft-warning', text: ch.backing.warning }),
  )

  const rewards = el('section', { class: 'panel', 'aria-labelledby': 'rewards-h' }, el('h2', { id: 'rewards-h', text: 'Collector rewards' }), el('p', { class: 'nft-hint', text: c.collectorRewards.note }))
  rewards.append(kv([['Accrued on this NFT, not yet settled', `${xmr(ch.collectorRewardsAccruedAtomic)} XMR`]]))
  const rewardsSlot = el('div')
  rewards.append(rewardsSlot)

  const r = ch.fees.resale
  const terms = el(
    'section',
    { class: 'panel', 'aria-labelledby': 'fees-h' },
    el('h2', { id: 'fees-h', text: 'Every resale pays' }),
    feeMeter({ platformBps: r.platformBps, royaltyBps: r.creatorRoyaltyBps, collectorBps: r.collectorRewardsBps, ceilingBps: r.ceilingBps }),
    el('p', { class: 'nft-hint', text: ch.fees.note }),
    el('p', { class: 'nft-hint', text: 'No transfers: this NFT changes hands only by a sale.' }),
    el('p', { class: 'nft-hint' }, 'Its backing is an entry in the published liability list: ', el('a', { href: `/api/character/${ch.characterId}/proof`, text: 'see its leaf and proof (JSON)' }), '.'),
    el('p', { class: 'nft-id' }, 'NFT id', el('code', { text: ch.characterId })),
  )

  const receiptsSlot = el('div')
  const receipts = el('section', { class: 'panel', 'aria-labelledby': 'rec-h', hidden: true }, el('h2', { id: 'rec-h', text: 'Your receipts for this NFT' }), receiptsSlot)

  host.replaceChildren(...[notOpenNotice(book), hero, backing, rewards, terms, receipts].filter(Boolean))
  host.setAttribute('aria-busy', 'false')

  if (me) {
    try {
      const [holdings, floor] = await Promise.all([nftApi.holdings(me), claimFloor()])
      const mineHere = holdings.characters.filter((x) => x.collectionId === c.collectionId).length
      const row = holdings.collectorRewards.find((x) => x.collectionId === c.collectionId)
      if (mineHere > 0 || (row && BigInt(row.claimableAtomic) > 0n)) {
        rewardsSlot.append(
          el('h3', { class: 'nft-h3', text: `Yours in ${c.name}` }),
          el('p', { class: 'nft-hint', text: `You hold ${mineHere} NFT${mineHere === 1 ? '' : 's'} in this collection. Rewards are claimed per collection, for all of them at once.` }),
          claimBox({ kind: 'collector', collectionId: c.collectionId, claimableAtomic: row?.claimableAtomic ?? 0, floorAtomic: floor }),
        )
      }
    } catch (err) {
      rewardsSlot.append(el('p', { class: 'status status-bad', text: err.message }))
    }
    try {
      const list = (await nftApi.receipts(me)).filter((x) => x.characterId === ch.characterId)
      if (list.length) {
        receiptsSlot.replaceChildren(...list.reverse().map(receiptBlock))
        receipts.hidden = false
      }
    } catch {
      /* receipts are a convenience; the book keeps them */
    }
  }
}

const fact = (k, v) => el('div', {}, el('dt', { text: k }), el('dd', { text: v }))

function actionBox(mine) {
  const box = el('div', { class: 'nft-action' })
  const l = ch.listing
  if (!mine) {
    if (!l) {
      box.append(el('p', { class: 'nft-hint', text: 'Not for sale right now. Its holder can list it at any time.' }))
      return box
    }
    box.append(el('p', { class: 'nft-price' }, el('span', { text: 'For sale at' }), el('b', { text: `${xmr(l.priceAtomic)} XMR` })))
    if (l.sellerPk === me) return box
    buyForm(box, { listing: l, serial: ch.serial, fees: ch.fees, backingAtomic: ch.backing.atomic, enabled: book.enabled, frozen: ch.frozen, onFilled: reloadSoon })
    return box
  }
  if (l) return delistBox(box, l)
  return listBox(box)
}

function delistBox(box, l) {
  const s = saleSplit(l.priceAtomic, ch.fees.resale.platformBps, ch.fees.resale.creatorRoyaltyBps, ch.fees.resale.collectorRewardsBps)
  const btn = el('button', { type: 'button', text: 'Delist' })
  const status = el('p', { class: 'status', role: 'status', hidden: true })
  btn.addEventListener('click', async () => {
    const why = await cannotSign()
    if (why) {
      setStatus(status, 'bad', why)
      return
    }
    btn.disabled = true
    setStatus(status, 'info', 'Signing your delisting…')
    try {
      const r = await nftApi.delist(await signDelist({ listingId: l.listingId }))
      setStatus(status, 'good', `Delisted. ${r.note ?? ''}`)
      if (r.receipt) status.after(receiptBlock(r.receipt))
      reloadSoon()
    } catch (err) {
      setStatus(status, 'bad', err.message)
      btn.disabled = false
    }
  })
  box.append(
    el('p', { class: 'nft-price' }, el('span', { text: 'You listed it at' }), el('b', { text: `${xmr(l.priceAtomic)} XMR` })),
    el('p', { class: 'nft-hint', text: `If it sells you get ${xmr(s.seller)} XMR before the platform withdrawal and separate network fees. ${l.expiresHeight > 0 ? `The listing lapses at height ${l.expiresHeight}.` : 'The listing stays until it sells or you delist it.'}` }),
    el('p', { class: 'buttons' }, btn),
    status,
  )
  return box
}

function listBox(box) {
  const floor = BigInt(book.limits?.minPriceAtomic ?? 0)
  const price = el('input', { id: 'list-price', inputmode: 'decimal', autocomplete: 'off', placeholder: xmr(c.mintPriceAtomic) })
  const calc = el('p', { class: 'nft-hint', 'aria-live': 'polite' })
  const addr = addressField('list-payout', 'Pay the sale to this Monero address')
  const btn = el('button', { type: 'button', class: 'primary nft-cta', text: 'List for sale' })
  const status = el('p', { class: 'status', role: 'status', hidden: true })
  const update = () => {
    let p = null
    try {
      p = toAtomic(price.value, 'Price')
    } catch (err) {
      calc.textContent = err.message
      btn.disabled = true
      return null
    }
    if (p === null) {
      calc.textContent = `The lowest listing price is ${xmr(floor)} XMR.`
      btn.disabled = true
      return null
    }
    if (p < floor) {
      calc.textContent = `The lowest listing price is ${xmr(floor)} XMR, so every sale pays its creator royalty and collector rewards.`
      btn.disabled = true
      return null
    }
    const s = saleSplit(p, ch.fees.resale.platformBps, ch.fees.resale.creatorRoyaltyBps, ch.fees.resale.collectorRewardsBps)
    calc.textContent = `If it sells at ${xmr(p)} XMR: platform ${xmr(s.platform)}, creator royalty ${xmr(s.royalty)}, collector rewards ${xmr(s.collector)}. Seller proceeds ${xmr(s.seller)} XMR before withdrawal and network fees. Review the net amount before signing. The backing goes with the NFT to the buyer.`
    btn.disabled = !book.enabled || ch.frozen
    return p
  }
  price.addEventListener('input', update)
  btn.addEventListener('click', async () => {
    const p = update()
    if (p === null) return
    let payoutTo
    try {
      payoutTo = addr.value()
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
    setStatus(status, 'info', 'Signing your listing…')
    try {
      const split = saleSplit(p, ch.fees.resale.platformBps, ch.fees.resale.creatorRoyaltyBps, ch.fees.resale.collectorRewardsBps)
      const q = await api.withdrawalQuote(split.seller)
      if (!q.payable) throw new Error('The seller proceeds do not cover the withdrawal and network fees.')
      if (!confirm(`List this NFT?\nSeller proceeds: ${xmr(q.amountAtomic)} XMR\nWithdrawal fee: ${xmr(q.withdrawalFeeAtomic)} XMR\nNetwork charge: ${xmr(q.networkFeeAtomic)} XMR\nMinimum you receive: ${xmr(q.payoutAtomic)} XMR. A sale below this net floor is refused.`)) { btn.disabled = false; status.hidden = true; return }
      const r = await nftApi.list(await signList({ characterId: ch.characterId, price: p, payoutTo, minPayout: BigInt(q.payoutAtomic) }))
      setStatus(status, 'good', `Listed at ${xmr(r.priceAtomic)} XMR. Anyone can buy it now; the first confirmed payment wins.`)
      if (r.receipt) status.after(receiptBlock(r.receipt))
      reloadSoon()
    } catch (err) {
      setStatus(status, 'bad', err.message)
      btn.disabled = false
    }
  })
  update()
  if (!book.enabled || ch.frozen) {
    box.append(el('p', { class: 'status status-warn', text: ch.frozen ? 'Listing is paused while the collection is frozen.' : 'Listing is not open on this book right now.' }))
    return box
  }
  box.append(
    el('div', { class: 'nft-field' }, el('label', { for: 'list-price', text: 'Price in XMR' }), price),
    calc,
    addr.node,
    el('p', { class: 'buttons' }, btn),
    status,
  )
  return box
}

/** After a listing, delisting or purchase, redraw from the book once the receipt has been seen. */
function reloadSoon() {
  const btn = el('button', { type: 'button', class: 'small', text: 'Refresh this NFT' })
  btn.addEventListener('click', () => location.reload())
  document.querySelector('.nft-action')?.append(el('p', { class: 'buttons' }, btn))
}

try {
  await load()
} catch (err) {
  errorState(host, err)
}
