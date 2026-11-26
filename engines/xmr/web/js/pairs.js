import { $, ATOMIC, el, mountBanner, xmr } from './core.js'
import { feePanel, pairFeeBreakdown } from './fee-panel.js'

await mountBanner()

async function get(path) {
  const res = await fetch(path)
  const body = await res.json().catch(() => null)
  if (!res.ok || !body || body.success === false) {
    const err = new Error(body?.error ?? `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return body.data
}

const symbols = new Map()

const pct = (bps) => `${(Number(bps ?? 0) / 100).toFixed(2)}%`

function toAtomic(text) {
  const m = /^\s*(\d+)(?:\.(\d{0,12}))?\s*$/.exec(String(text))
  if (!m) return null
  return BigInt(m[1]) * ATOMIC + BigInt((m[2] ?? '').padEnd(12, '0') || '0')
}

function renderList(pairs) {
  const body = $('#pairs tbody')
  body.replaceChildren(
    ...pairs.map((p) => {
      symbols.set(p.assetA, p.symbolA)
      symbols.set(p.assetB, p.symbolB)
      const price = Number(p.priceBPerAScaled) / 1e12
      return el(
        'tr',
        {},
        el('td', { text: `${p.symbolA} / ${p.symbolB}` }),
        el('td', { text: `${p.reserveA} ${p.symbolA} + ${p.reserveB} ${p.symbolB}` }),
        el('td', { text: p.reserveA === '0' ? 'no liquidity yet' : `1 ${p.symbolA} = ${price.toPrecision(5)} ${p.symbolB}` }),
        el('td', { text: p.frozen ? `frozen${p.frozenByReorg ? ' (reorg review)' : ''}` : 'open' }),
      )
    }),
  )
  if (pairs.length === 0) body.replaceChildren(el('tr', {}, el('td', { colspan: '4', text: 'No pairs yet.' })))
  const options = [['', '-'], ...[...symbols].sort((a, b) => (a[1] < b[1] ? -1 : 1))]
  for (const name of ['c1', 'c2', 'c3']) {
    const select = $(`select[name=${name}]`)
    select.replaceChildren(...options.map(([id, sym]) => el('option', { value: id, text: sym })))
  }
}

async function load() {
  try {
    const data = await get('/api/pairs')
    if (!data.enabled) {
      $('#state').replaceChildren(el('p', { class: 'status' }, 'Coin pairs are announced in the signed rules but not in force yet. See the rules page for when they start.'))
    } else {
      $('#state').replaceChildren(el('p', { class: 'muted' }, `Creating a pair costs ${xmr(data.createFeeAtomic)} XMR, once. Both coins must have graduated.`))
    }
    renderList(data.pairs)
    // A link to one pair (?pair=<id>) opens its fees.
    const want = new URLSearchParams(location.search).get('pair')
    $('#pairfees').replaceChildren(...data.pairs.map((p) => feePanel(pairFeeBreakdown(p), { open: p.pairId === want || data.pairs.length === 1 })))
    for (const id of ['#listpanel', '#quotepanel', '#ilpanel']) $(id).hidden = false
    $('#feespanel').hidden = data.pairs.length === 0
  } catch (err) {
    $('#state').replaceChildren(
      el('p', { class: 'status' }, err.status === 404 ? 'Coin pairs are not switched on for this book.' : `Could not load pairs: ${err.message}`),
    )
  }
}

$('#quote').addEventListener('submit', async (event) => {
  event.preventDefault()
  const form = new FormData(event.target)
  const assets = ['c1', 'c2', 'c3'].map((k) => form.get(k)).filter(Boolean)
  const atomic = toAtomic(form.get('xmr'))
  const out = $('#quoteout')
  if (!atomic || atomic <= 0n) {
    out.replaceChildren(el('p', { class: 'status status-bad', role: 'alert' }, 'Enter an amount of XMR, for example 0.5.'))
    return
  }
  out.replaceChildren(el('p', { class: 'muted' }, 'Pricing…'))
  try {
    const q = await get(`/api/pair/quote?assets=${assets.join(',')}&atomic=${atomic}`)
    const name = (id) => symbols.get(id) ?? id.slice(0, 8)
    const rows = q.steps.map((s) =>
      s.kind === 'xmr-buy'
        ? el('li', {}, `Buy ${s.unitsOut} ${name(s.assetId)} for ${xmr(s.spentAtomic)} XMR; fees ${xmr(BigInt(s.platformFeeAtomic) + BigInt(s.creatorFeeAtomic))} XMR to ${name(s.assetId)}`)
        : el(
            'li',
            {},
            `Swap ${s.unitsIn} ${name(s.assetIn)} for ${s.unitsOut} ${name(s.assetOut)}; fee ${s.feeUnits} ${name(s.assetIn)} (sold for ${xmr(s.feeGrossAtomic)} XMR)` +
              (BigInt(s.lpUnits ?? 0) > 0n || s.lpFeeKind === 'dynamic'
                ? `; LP fee ${s.lpUnits} ${name(s.assetIn)} stays in the pool (${pct(s.baseFeeBps)} base + ${pct(s.variableFeeBps)} for recent price moves; this hop can cost at most ${pct(s.maxFeeBps)} in all)`
                : ''),
          ),
    )
    out.replaceChildren(
      el('ol', {}, ...rows),
      el('p', {}, el('strong', { text: `You would get about ${q.unitsOut} ${name(q.assetOut)}.` })),
      el('p', { class: 'muted' }, 'Set your limit a little below this: if the route would deliver less when your XMR confirms, the XMR comes back less only the network fee.'),
    )
  } catch (err) {
    out.replaceChildren(el('p', { class: 'status status-bad', role: 'alert' }, `No quote: ${err.message}`))
  }
})

load()
