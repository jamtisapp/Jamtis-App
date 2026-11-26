// Open a Liquid NFT collection: name, art (an uploaded image that waits for
// approval), terms with the live fee split
// and the resale ceiling, then the signed CHAR_COLLECTION op and the create
// fee. Below it: this key's collections, creator balances and claims.

import { $, api, mountBanner } from './core.js'
import {
  addressField,
  artStage,
  cannotSign,
  claimBox,
  claimFloor,
  copy,
  el,
  errorState,
  feeMeter,
  health,
  kv,
  mintSplit,
  nftApi,
  nftPublicKey,
  openBook,
  pct,
  setStatus,
  sha256Hex,
  signCollection,
  toAtomic,
  toBps,
  xmr,
} from './nft-lib.js'
import { drawQr } from './qr.js'

await mountBanner()
const host = $('#app')
const me = await nftPublicKey().catch(() => null)

const ART_MAX_BYTES = 200_000

let limits = null
let upload = null // { b64, mime, sha256, url }

async function load() {
  const data = await openBook(host)
  if (!data) return
  if (!data.enabled || !data.limits) {
    host.replaceChildren(el('section', { class: 'panel' }, el('h2', { text: 'Creating collections is not open on this book right now' }), el('p', {}, el('a', { href: '/nfts.html', text: 'See the collections' }))))
    return
  }
  limits = Object.fromEntries(Object.entries(data.limits).map(([k, v]) => [k, BigInt(v)]))
  const info = await health()
  host.replaceChildren(form(info), creatorSection())
  host.setAttribute('aria-busy', 'false')
  paintPreview()
  recalc()
}

// ---------------------------------------------------------------- form

const $in = {}

function field(id, label, attrs = {}, hint = '') {
  $in[id] = el('input', { id, autocomplete: 'off', spellcheck: 'false', ...attrs })
  return el('div', { class: 'nft-field' }, el('label', { for: id, text: label }), $in[id], hint ? el('p', { class: 'nft-hint', id: `${id}-hint`, text: hint }) : null)
}

function form(info) {
  const refund = addressField('create-refund', 'Refund address', 'If the create fee is overpaid, arrives late or the collection never opens, the money comes back here, less only the network fee.')
  const submit = el('button', { type: 'button', class: 'primary nft-cta', id: 'create-submit', text: 'Create collection' })
  const status = el('p', { class: 'status', role: 'status', hidden: true })
  const result = el('div', { id: 'create-result' })

  submit.addEventListener('click', async () => {
    let terms
    let name
    let refundTo
    let art
    try {
      name = cleanName($in.name.value)
      terms = readTerms()
      art = await currentArt()
      refundTo = refund.value()
    } catch (err) {
      setStatus(status, 'bad', err.message)
      return
    }
    const why = await cannotSign()
    if (why) {
      setStatus(status, 'bad', why)
      return
    }
    submit.disabled = true
    setStatus(status, 'info', 'Signing your collection…')
    try {
      const op = await signCollection({ name, art, terms, refundTo })
      const res = await nftApi.create({ op: [...op].map((b) => b.toString(16).padStart(2, '0')).join(''), art: art.send, ...(art.imageBase64 ? { imageBase64: art.imageBase64 } : {}) })
      setStatus(status, 'good', res.note ?? 'Collection created.')
      showCreated(result, res)
    } catch (err) {
      setStatus(status, 'bad', err.message)
      submit.disabled = false
    }
  })

  const fee = BigInt(info.fees?.createAtomic ?? 0)
  return el(
    'section',
    { class: 'nft-create', 'aria-labelledby': 'create-h' },
    el('header', { class: 'nft-intro' }, el('h1', { id: 'create-h', class: 'nft-title', text: 'Create a collection' }), el('p', { class: 'nft-lede', text: 'Pick the art, set the price and the split. The terms lock when you create it and never change.' })),
    el(
      'div',
      { class: 'nft-create-grid' },
      el(
        'div',
        { class: 'nft-create-form' },
        el('section', { class: 'panel', 'aria-labelledby': 'name-h' }, el('h2', { id: 'name-h', text: 'Name' }), field('name', 'Collection name', { maxlength: '40', placeholder: 'e.g. Night Shift' }, '1 to 40 characters, no < or >.')),
        artPanel(),
        termsPanel(),
      ),
      el('aside', { class: 'nft-create-side', 'aria-label': 'Your collection, as it will look' }, el('div', { class: 'panel nft-sticky', id: 'calc' })),
      el(
        'section',
        { class: 'panel nft-create-go', 'aria-labelledby': 'go-h' },
        el('h2', { id: 'go-h', text: 'Create' }),
        refund.node,
        el('p', { class: 'nft-hint', text: fee > 0n ? `Create fee: ${xmr(fee)} XMR, paid after you submit. Some creator keys are exempt; the book says so when you submit.` : 'No create fee on this book.' }),
        el('p', { class: 'buttons' }, submit),
        status,
        result,
      ),
    ),
  )
}

function cleanName(v) {
  const n = String(v ?? '').trim()
  if (n.length < 1 || n.length > 40) throw new Error('A collection name is 1 to 40 characters.')
  if (/[<>]/.test(n)) throw new Error('A collection name cannot contain < or >.')
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(n)) throw new Error('A collection name cannot contain control or invisible characters.')
  return n
}

// ---------------------------------------------------------------- art

const artHost = el('div', { class: 'nft-art-editor' })

function artPanel() {
  artHost.replaceChildren(uploadPicker())
  return el('section', { class: 'panel', 'aria-labelledby': 'art-h' }, el('h2', { id: 'art-h', text: 'Art' }), mobilePreview, artHost)
}

function uploadPicker() {
  const input = el('input', { type: 'file', id: 'art-file', accept: 'image/png,image/jpeg,image/webp,image/gif' })
  const status = el('p', { class: 'status', role: 'status', hidden: true })
  input.addEventListener('change', async () => {
    const file = input.files?.[0]
    upload = null
    if (!file) {
      paintPreview()
      return
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (bytes.length > ART_MAX_BYTES) throw new Error(`That image is ${Math.ceil(bytes.length / 1000)} KB; the limit is ${ART_MAX_BYTES / 1000} KB.`)
      const mime = sniff(bytes)
      if (!mime) throw new Error('Use a PNG, JPEG, WebP or GIF image.')
      let bin = ''
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      upload = { b64: btoa(bin), mime, sha256: await sha256Hex(bytes), url: URL.createObjectURL(new Blob([bytes], { type: mime })) }
      setStatus(status, 'info', `${mime.replace('image/', '').toUpperCase()}, ${Math.ceil(bytes.length / 1000)} KB. Ready.`)
    } catch (err) {
      setStatus(status, 'bad', err.message)
    }
    paintPreview()
  })
  return el(
    'div',
    {},
    el('div', { class: 'nft-field' }, el('label', { for: 'art-file', text: 'Image: PNG, JPEG, WebP or GIF, at most 200 KB' }), input),
    el('p', { class: 'status status-warn', text: 'Uploaded art waits for approval. A person checks it first; until then it is not shown anywhere and nobody can mint.' }),
    status,
  )
}

/** The type from the first bytes, the same rule the book applies. */
function sniff(b) {
  if (b.length < 12) return null
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif'
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  return null
}

async function currentArt() {
  if (!upload) throw new Error('Choose an image to upload first.')
  return { descriptor: { kind: 'upload', mime: upload.mime, sha256: upload.sha256 }, send: { kind: 'upload' }, imageBase64: upload.b64 }
}

// One preview beside the form on wide screens, one inside the art panel on phones.
const previewStage = el('div', { class: 'nft-stage nft-stage-lg' })
const mobilePreview = el('div', { class: 'nft-stage nft-stage-lg nft-art-preview' })

function paintPreview() {
  for (const stage of [previewStage, mobilePreview]) {
    if (upload) {
      stage.replaceChildren(el('img', { class: 'nft-art nft-art-upload', src: upload.url, alt: 'Preview of the uploaded art' }))
    } else {
      stage.replaceChildren(el('div', { class: 'nft-art-wait' }, el('span', { text: 'Choose an image to see it here.' })))
    }
  }
}

// ---------------------------------------------------------------- terms

function termsPanel() {
  const minXmr = xmr(limits.minPriceAtomic)
  const panel = el(
    'section',
    { class: 'panel', 'aria-labelledby': 'terms-h' },
    el('div', { class: 'xp-head' }, el('div', {}, el('h2', { id: 'terms-h', text: 'Terms' }), el('small', { text: 'Locked at creation. They never change.' }))),
    el(
      'div',
      { class: 'nft-terms' },
      field('price', 'Mint price, XMR', { inputmode: 'decimal', value: '0.01' }, `At least ${minXmr} XMR.`),
      field('supply', 'Supply', { inputmode: 'numeric', value: '100' }, `1 to ${limits.maxSupply}.`),
      field('backing', 'Backing, % of the mint price', { inputmode: 'decimal', value: '50' }, `Locked to each NFT forever. Up to ${pct(limits.maxBackingBps)}.`),
      field('royalty', 'Creator royalty on every resale, %', { inputmode: 'decimal', value: '2.5' }, `Up to ${pct(limits.maxRoyaltyBps)}.`),
      field('collector', 'Collector rewards on every resale, %', { inputmode: 'decimal', value: '2.5' }, `A share of trading fees for the other holders. Up to ${pct(limits.maxCollectorBps)}.`),
    ),
  )
  for (const k of ['name', 'price', 'supply', 'backing', 'royalty', 'collector']) $in[k].addEventListener('input', recalc)
  return panel
}

/** The terms as typed, checked against the bounds in force. Throws with what to fix. */
function readTerms() {
  const mintPrice = toAtomic($in.price.value, 'The mint price')
  if (mintPrice === null) throw new Error('Enter a mint price.')
  if (mintPrice < limits.minPriceAtomic) throw new Error(`The mint price must be at least ${xmr(limits.minPriceAtomic)} XMR.`)
  if (!/^\d+$/.test($in.supply.value.trim())) throw new Error('Supply must be a whole number.')
  const supply = BigInt($in.supply.value.trim())
  if (supply < 1n || supply > limits.maxSupply) throw new Error(`Supply is 1 to ${limits.maxSupply}.`)
  const backingBps = toBps($in.backing.value, 'Backing')
  const royaltyBps = toBps($in.royalty.value, 'The creator royalty')
  const collectorBps = toBps($in.collector.value, 'Collector rewards')
  if (backingBps > limits.maxBackingBps) throw new Error(`Backing is at most ${pct(limits.maxBackingBps)} of the mint price.`)
  if (limits.platformBps + backingBps > 10000n) throw new Error('Backing and the platform part cannot be more than the mint price.')
  if (royaltyBps > limits.maxRoyaltyBps) throw new Error(`The creator royalty is at most ${pct(limits.maxRoyaltyBps)}.`)
  if (collectorBps > limits.maxCollectorBps) throw new Error(`Collector rewards are at most ${pct(limits.maxCollectorBps)}.`)
  if (limits.platformBps + royaltyBps + collectorBps > limits.maxTotalBps) {
    throw new Error(`Platform ${pct(limits.platformBps)} + creator royalty ${pct(royaltyBps)} + collector rewards ${pct(collectorBps)} is above the ${pct(limits.maxTotalBps)} ceiling on every resale.`)
  }
  return { mintPrice, supply, backingBps, royaltyBps, collectorBps }
}

function recalc() {
  const box = $('#calc')
  if (!box) return
  let t
  try {
    t = readTerms()
  } catch (err) {
    box.replaceChildren(previewStage, el('h2', { text: 'Fix this first' }), el('p', { class: 'status status-bad', role: 'alert', text: err.message }))
    $('#create-submit')?.setAttribute('disabled', '')
    return
  }
  $('#create-submit')?.removeAttribute('disabled')
  const m = mintSplit(t.mintPrice, limits.platformBps, t.backingBps)
  box.replaceChildren(
    previewStage,
    el('p', { class: 'nft-calc-name', text: $in.name?.value.trim() || 'Your collection' }),
    el('h2', { class: 'nft-h3', text: `Each mint at ${xmr(t.mintPrice)} XMR` }),
    kv([
      [`Backing, locked to the NFT (${pct(t.backingBps)})`, `${xmr(m.backing)} XMR`],
      [`To you (${pct(10000n - limits.platformBps - t.backingBps)})`, `${xmr(m.creator)} XMR`],
      [`Platform (${pct(limits.platformBps)}, plus rounding)`, `${xmr(m.platform)} XMR`],
    ]),
    el('p', { class: 'nft-hint', text: `If all ${t.supply} mint: ${xmr(m.creator * t.supply)} XMR to you, ${xmr(m.backing * t.supply)} XMR locked as backing.` }),
    el('h2', { class: 'nft-h3', text: 'Every resale' }),
    feeMeter({ platformBps: limits.platformBps, royaltyBps: t.royaltyBps, collectorBps: t.collectorBps, ceilingBps: limits.maxTotalBps }),
  )
}

// ---------------------------------------------------------------- after submit

function showCreated(result, res) {
  const open = el('a', { class: 'xp-btn xp-btn-primary', href: `/collection.html?id=${res.collectionId}`, text: 'Open your collection' })
  const parts = [kv([['Collection', el('code', { text: res.collectionId })], ['Terms hash', el('code', { text: res.termsHash })]])]
  if (res.artNote) parts.push(el('p', { class: 'status status-warn', text: res.artNote }))
  if (!res.payTo) {
    result.replaceChildren(...parts, el('p', { class: 'buttons' }, open))
    return
  }
  const amount = BigInt(res.feeAtomic)
  const qr = el('div', { class: 'nft-qr' })
  try {
    drawQr(qr, res.uri)
  } catch {
    qr.hidden = true
  }
  const copyAddr = el('button', { type: 'button', class: 'small', text: 'copy address' })
  copyAddr.addEventListener('click', (e) => copy(res.payTo, e.currentTarget))
  const status = el('p', { class: 'status status-info', role: 'status', text: 'Waiting for the create fee. The collection opens once it confirms.' })
  const sim = el('p', { class: 'buttons', hidden: true })
  result.replaceChildren(
    ...parts,
    el(
      'section',
      { class: 'nft-pay', 'aria-label': 'Pay the create fee' },
      el('div', { class: 'nft-pay-grid' }, el('div', { class: 'nft-pay-main' }, el('p', { class: 'nft-pay-k', text: 'Send exactly' }), el('p', { class: 'nft-pay-amount' }, el('b', { text: xmr(amount, { digits: 12 }) }), ' XMR'), el('p', { class: 'nft-pay-k', text: 'To this address' }), el('div', { class: 'addr' }, el('code', { text: res.payTo }), copyAddr), el('p', { class: 'buttons' }, el('a', { class: 'xp-btn xp-btn-soft', href: res.uri, text: 'Open in a Monero wallet' }))), qr),
      status,
      sim,
      el('p', { class: 'nft-hint', text: res.note ?? '' }),
    ),
  )
  health()
    .then((info) => {
      if (!info.simulated) return
      const btn = el('button', { type: 'button', text: `Simulate paying ${xmr(amount)} XMR` })
      btn.addEventListener('click', async () => {
        btn.disabled = true
        try {
          await api.simPay(res.feeAddrIndex, amount)
          setStatus(status, 'info', 'Simulated payment sent and confirmed. Waiting for the book to open the collection…')
        } catch (err) {
          setStatus(status, 'bad', err.message)
          btn.disabled = false
        }
      })
      sim.replaceChildren(btn)
      sim.hidden = false
    })
    .catch(() => {})
  const poll = setInterval(async () => {
    try {
      const c = await nftApi.collection(res.collectionId)
      if (c.status === 'active') {
        clearInterval(poll)
        sim.hidden = true
        setStatus(status, 'good', c.art?.status === 'pending' ? 'Fee received. The collection is open; minting starts once the art is approved.' : 'Fee received. Your collection is open for minting.')
        status.after(el('p', { class: 'buttons' }, open))
      } else if (c.status === 'expired') {
        clearInterval(poll)
        setStatus(status, 'warn', 'The create fee did not arrive in time, so this collection never opened. Anything paid comes back to your refund address, less only the network fee.')
      }
    } catch (err) {
      setStatus(status, 'bad', err.message)
    }
  }, 3000)
}

// ---------------------------------------------------------------- your collections

function creatorSection() {
  const list = el('div', { class: 'nft-mine' }, el('p', { class: 'nft-hint', text: 'Loading…' }))
  const section = el('section', { class: 'panel', 'aria-labelledby': 'mine-h' }, el('div', { class: 'xp-head' }, el('div', {}, el('h2', { id: 'mine-h', text: 'Your collections' }), el('small', { text: 'Your share of mints and your creator royalties, ready to claim.' }))), list)
  ;(async () => {
    if (!me) {
      list.replaceChildren(el('p', { class: 'nft-hint', text: 'This browser cannot sign, so it has no creator key.' }))
      return
    }
    try {
      const [holdings, floor] = await Promise.all([nftApi.holdings(me), claimFloor()])
      const rows = holdings.creatorBalances ?? []
      if (rows.length === 0) {
        list.replaceChildren(el('p', { class: 'nft-empty', text: 'You have not opened a collection with this key yet.' }))
        return
      }
      list.replaceChildren()
      for (const row of rows) {
        let c = null
        try {
          c = await nftApi.collection(row.collectionId)
        } catch {
          /* a balance still shows without its collection's details */
        }
        list.append(
          el(
            'article',
            { class: 'nft-mine-row' },
            c ? el('a', { class: 'nft-mine-art', href: `/collection.html?id=${row.collectionId}`, 'aria-label': c.name }, artStage(c.art, { name: c.name, size: 'xs' })) : null,
            el(
              'div',
              { class: 'nft-mine-main' },
              el('a', { href: `/collection.html?id=${row.collectionId}`, class: 'nft-listing-name', text: c?.name ?? `${row.collectionId.slice(0, 10)}…` }),
              c ? el('span', { class: 'nft-hint', text: `${c.minted} of ${c.supply} minted · ${c.status === 'active' ? 'open' : String(c.status).replace(/_/g, ' ')}` }) : null,
              claimBox({ kind: 'creator', collectionId: row.collectionId, claimableAtomic: row.owedAtomic, floorAtomic: floor }),
            ),
          ),
        )
      }
    } catch (err) {
      list.replaceChildren(el('p', { class: 'status status-bad', text: err.message }))
    }
  })()
  return section
}

try {
  await load()
} catch (err) {
  errorState(host, err)
}
