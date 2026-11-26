import { $, api, el, setStatus } from './core.js'

const assetId = new URLSearchParams(location.search).get('asset')
const body = $('#holders')
const count = $('#holdercount')
const stats = $('#holderstats')
const more = $('#holdersmore')
const status = $('#holdersstatus')
const PAGE_SIZE = 50
let nextOffset = 0

function stat(label, value) {
  return [el('dt', { text: label }), el('dd', { text: value })]
}

function row(holder) {
  return el(
    'tr',
    {},
    el('td', { text: holder.label }),
    el('td', { text: holder.units }),
    el('td', { text: `${holder.supplyPercent}%` }),
  )
}

async function load(reset = false) {
  if (!assetId) return
  more.disabled = true
  setStatus(status, '', '')
  try {
    const data = await api.holders(assetId, PAGE_SIZE, reset ? 0 : nextOffset)
    if (reset) body.replaceChildren()
    count.textContent = `${data.holderCount} ${data.holderCount === 1 ? 'holder' : 'holders'}`
    stats.replaceChildren(
      ...stat('Units held', `${data.ledgerUnits} of ${data.supplyUnits}`),
      ...stat(
        'Largest holder',
        data.concentration.topHolder
          ? `${data.concentration.topHolder.units} units · ${data.concentration.topHolder.supplyPercent}% of supply`
          : 'None yet',
      ),
      ...stat('Top five', `${data.concentration.topFive.units} units · ${data.concentration.topFive.supplyPercent}% of supply`),
    )
    if (data.empty) body.replaceChildren(el('tr', {}, el('td', { colspan: '3', text: data.emptyMessage })))
    else body.append(...data.holders.map(row))
    nextOffset = data.page.nextOffset
    more.hidden = nextOffset === null
  } catch (err) {
    if (reset) body.replaceChildren(el('tr', {}, el('td', { colspan: '3', text: 'Holder data is unavailable.' })))
    setStatus(status, 'bad', `Could not load holders: ${err.message}`)
  } finally {
    more.disabled = false
  }
}

more.addEventListener('click', () => load(false))
load(true)
