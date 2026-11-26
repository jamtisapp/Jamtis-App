// The wallet page's "Your NFTs" panel: Liquid NFTs held by this browser's
// NFT key and the collector rewards it can claim. Stays hidden on a book
// without Liquid NFTs.

import { $ } from './core.js'
import { artStage, backingPlate, el, health, nftApi, nftPublicKey, xmr } from './nft-lib.js'

const panel = $('#nftpanel')
const list = $('#nftlist')

async function render() {
  if (!panel || !list) return
  let info
  let me
  try {
    info = await health()
    me = await nftPublicKey()
  } catch {
    return
  }
  let holdings
  try {
    holdings = await nftApi.holdings(me)
  } catch {
    return
  }
  if (!info.liquidNfts?.enabled && holdings.characters.length === 0) return
  panel.hidden = false
  if (holdings.characters.length === 0) {
    list.replaceChildren(el('p', { class: 'nft-empty' }, 'No NFTs on this key yet. ', el('a', { href: '/nfts.html', text: 'See the collections' }), '.'))
    return
  }
  const names = new Map()
  const arts = new Map()
  for (const id of new Set(holdings.characters.map((c) => c.collectionId))) {
    try {
      const c = await nftApi.collection(id)
      names.set(id, c.name)
      arts.set(id, c.art)
    } catch {
      /* the id stands in for the name */
    }
  }
  const grid = el(
    'ul',
    { class: 'nft-grid' },
    holdings.characters.map((ch) =>
      el(
        'li',
        {},
        el(
          'a',
          { class: 'nft-tile is-mine', href: `/nft.html?id=${ch.characterId}` },
          artStage(arts.get(ch.collectionId), { name: `${names.get(ch.collectionId) ?? 'NFT'} #${ch.serial}`, size: 'sm' }),
          el('span', { class: 'nft-tile-row' }, el('b', { text: `${names.get(ch.collectionId) ?? ch.collectionId.slice(0, 8)} #${ch.serial}` })),
          backingPlate(ch.backingAtomic, { compact: true }),
        ),
      ),
    ),
  )
  const rewards = holdings.collectorRewards.filter((r) => BigInt(r.claimableAtomic) > 0n)
  list.replaceChildren(
    ...[
      grid,
      rewards.length
      ? el(
          'p',
          { class: 'nft-hint' },
          `Collector rewards waiting: ${rewards.map((r) => `${xmr(r.claimableAtomic)} XMR in ${names.get(r.collectionId) ?? r.collectionId.slice(0, 8)}`).join(', ')}. Claim them from any of your NFTs in that collection.`,
        )
        : null,
    ].filter(Boolean),
  )
}

render()
