// Every Liquid NFT collection on this book, with its price, supply, backing
// and fee terms, straight from /api/collections.

import { $, mountBanner } from './core.js'
import { artStage, backingPlate, collectionState, el, errorState, notOpenNotice, openBook, pct, xmr } from './nft-lib.js'

await mountBanner()
const host = $('#app')

function card(c) {
  const st = collectionState(c)
  const minted = Number(c.minted)
  const supply = Number(c.supply)
  return el(
    'li',
    {},
    el(
      'a',
      { class: 'nft-coll', href: `/collection.html?id=${c.collectionId}` },
      artStage(c.art, { name: c.name, size: 'md' }),
      el(
        'span',
        { class: 'nft-coll-body' },
        el('span', { class: 'nft-coll-top' }, el('b', { class: 'nft-coll-name', text: c.name }), el('span', { class: `xp-badge ${st.cls}`, text: st.text })),
        el('span', { class: 'nft-coll-price' }, el('b', { text: `${xmr(c.mintPriceAtomic)} XMR` }), el('span', { text: ' to mint' })),
        el('span', { class: 'nft-progress', 'aria-hidden': 'true' }, el('i', { style: `width:${supply ? (minted / supply) * 100 : 0}%` })),
        el('span', { class: 'nft-coll-meta', text: `${minted} of ${supply} minted` }),
        backingPlate(c.backing.perCharacterAtomic, { label: 'Backing per NFT', compact: true }),
        el('span', { class: 'nft-coll-meta', text: `Resale: creator royalties ${pct(c.fees.resale.creatorRoyaltyBps)} · collector rewards ${pct(c.fees.resale.collectorRewardsBps)} · platform ${pct(c.fees.resale.platformBps)}` }),
      ),
    ),
  )
}

async function load() {
  const data = await openBook(host)
  if (!data) return
  const order = (c) => (c.frozen ? 2 : c.status === 'active' ? 0 : 1)
  const list = [...data.collections].sort((a, b) => order(a) - order(b))
  const ceiling = data.limits ? pct(data.limits.maxTotalBps) : '5%'
  const platform = data.limits ? pct(data.limits.platformBps) : '1%'

  const intro = el(
    'header',
    { class: 'nft-intro' },
    el('h1', { class: 'nft-title', text: 'Liquid NFTs' }),
    el('p', { class: 'nft-lede', text: 'An NFT with locked liquidity backing. Part of every mint price is locked to the NFT as XMR, forever, and goes with it whenever it sells.' }),
    el(
      'dl',
      { class: 'nft-rules' },
      el('div', {}, el('dt', { text: 'Backing' }), el('dd', { text: 'A fixed XMR amount per NFT. Nobody can withdraw it.' })),
      el('div', {}, el('dt', { text: 'Every resale' }), el('dd', { text: `Platform ${platform}, plus creator royalties and collector rewards (a share of trading fees). Never more than ${ceiling} in all.` })),
      el('div', {}, el('dt', { text: 'No transfers' }), el('dd', { text: 'An NFT changes hands only by a sale, so the fees are always paid.' })),
    ),
    data.enabled ? el('p', { class: 'buttons' }, el('a', { class: 'xp-btn xp-btn-primary', href: '/nft-create.html', text: 'Create a collection' })) : null,
  )

  const section = el(
    'section',
    { 'aria-labelledby': 'colls-h' },
    el('div', { class: 'xp-head' }, el('div', {}, el('h2', { id: 'colls-h', text: 'Collections' }), el('small', { text: `${list.length} on this book. Tap one to mint or buy.` }))),
    list.length === 0
      ? el(
          'div',
          { class: 'panel nft-empty-box' },
          el('p', { text: 'No collections yet.' }),
          data.enabled ? el('p', {}, el('a', { href: '/nft-create.html', text: 'Open the first one' })) : null,
        )
      : el('ul', { class: 'nft-colls' }, list.map(card)),
  )

  host.replaceChildren(...[notOpenNotice(data), intro, section].filter(Boolean))
  host.setAttribute('aria-busy', 'false')
}

try {
  await load()
} catch (err) {
  errorState(host, err)
}
