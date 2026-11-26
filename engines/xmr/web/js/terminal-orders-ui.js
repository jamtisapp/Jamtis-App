import { api, el, loadNotes, saveNotes, setStatus, store, walletId, xmr, minOutFromQuote, slippageFor } from './core.js'
import * as balance from './balance.js'
import { effectivePriceAtomic, reviewFeeRows, reviewTransaction } from './transaction-review.js'

const TYPES = {
  'limit-buy': { label: 'Limit buy', buying: true, kind: 1 },
  'limit-sell': { label: 'Limit sell', buying: false, kind: 1 },
  'stop-loss': { label: 'Stop-loss limit', buying: false, kind: 2 },
  'take-profit': { label: 'Take-profit limit', buying: false, kind: 3 },
}

export function terminalHotkeyAllowed(event, enabled) {
  if (!enabled || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat || event.isComposing) return false
  const target = event.target
  if (target?.isContentEditable || target?.closest?.('input,textarea,select,[contenteditable="true"],[role="textbox"]')) return false
  return ['KeyB','KeyS','KeyO','Digit1','Digit2','Digit3','Digit4'].includes(event.code)
}

async function batches(values, fn) {
  const out = []
  for (let i=0;i<values.length;i+=4) out.push(...await Promise.all(values.slice(i,i+4).map(fn)))
  return out
}

/** Incumbent terminal UI, real server state only; no client-side matching. */
export async function mountTerminalOrders(host, { getAsset, getMarket, formatUnits = String, onFill = () => {} }) {
  const policy = await api.terminalPolicy()
  if (!policy.enabled && !policy.readable) { host.hidden = true; return { refresh: async()=>{}, destroy:()=>{} } }
  host.hidden = false
  const status = el('p',{class:'status',role:'status',hidden:true})
  const entry = el('details',{class:'to-entry'})
  const summary = el('summary',{text:'Place a limit / stop-loss / take-profit order'})
  const form = el('form',{novalidate:true})
  const controls = el('fieldset',{disabled:!policy.enabled,'aria-label':'Resting order details'})
  const kind = el('select',{id:'to-kind',name:'order-type'},...Object.entries(TYPES).map(([value,t])=>el('option',{value,text:t.label})))
  const amount = el('input',{id:'to-amount',name:'amount',inputmode:'decimal',autocomplete:'off',placeholder:'Amount in XMR…'})
  const notes = el('select',{id:'to-note',name:'note'})
  const price = el('input',{id:'to-price',name:'price',inputmode:'decimal',autocomplete:'off',placeholder:'Required XMR price per unit…',required:true})
  const minimum = el('input',{id:'to-minimum',name:'minimum',inputmode:'decimal',autocomplete:'off',placeholder:'Required total XMR credit…'})
  const expires = el('select',{id:'to-expiry',name:'expiry'},...[10,30,120,720].filter(n=>n<=policy.maxExpiryBlocks).map(n=>el('option',{value:String(n),selected:n===120,text:`${n} blocks${n===720?' (about 1 day)':''}`})))
  const quoteBtn = el('button',{type:'button',text:'Use current quote',class:'small'})
  const submit = el('button',{type:'submit',class:'primary',text:'Review and sign order'})
  const priceLabel = el('label',{for:'to-price'})
  const amountField = el('div',{},el('label',{for:'to-amount',text:'Maximum XMR to spend'}),amount)
  const noteField = el('div',{},el('label',{for:'to-note',text:'Whole note to sell'}),notes)
  const minimumField = el('div',{},el('label',{for:'to-minimum',text:'Minimum total XMR credited after trading fees'}),minimum)
  const explanation = el('p',{class:'muted small',id:'to-explanation'})
  controls.append(el('label',{for:'to-kind',text:'Order type'}),kind,amountField,noteField,priceLabel,price,minimumField,
    el('label',{for:'to-expiry',text:'Expire after'}),expires,quoteBtn,explanation,submit)
  form.append(controls)
  entry.append(summary,form)
  const refreshBtn = el('button',{type:'button',class:'small',text:'Refresh orders'})
  const list = el('ul',{class:'to-orders','aria-label':'Your resting orders'})
  const hotkeys = el('input',{type:'checkbox',id:'to-hotkeys',name:'hotkeys'})
  const preference = `xmrpad.terminal.hotkeys.${walletId()}`
  hotkeys.checked = store.get(preference) === 'on'
  host.replaceChildren(el('h3',{id:'terminal-pro-head',text:'Resting orders'}),
    el('p',{class:'muted small',text:policy.enabled?'Checked by the server, even with this tab closed. Funds and notes are not reserved.':'New orders and fills are paused. Existing orders can still be cancelled.'}),
    entry,status,el('div',{class:'to-queue-head'},el('h4',{text:'Your orders'}),refreshBtn),list,
    el('label',{class:'to-hotkey-choice',for:'to-hotkeys'},hotkeys,el('span',{text:'Enable terminal hotkeys'})),
    el('p',{class:'muted small',text:'Alt+B / Alt+S: buy or sell. Alt+1–4: choose a quick amount. Alt+O: order entry. Typing never triggers shortcuts; every trade still asks for confirmation.'}))

  let held = new Map(), currentNotesKey = '', queueKey = '', busy = false, refreshing = false, generation = 0
  const previousStates = new Map()
  const mode = () => TYPES[kind.value]
  function syncType() {
    const t = mode()
    amountField.hidden = !t.buying; amount.disabled = !t.buying; amount.required = t.buying
    noteField.hidden = t.buying; notes.disabled = t.buying; notes.required = !t.buying
    minimumField.hidden = t.buying; minimum.disabled = t.buying; minimum.required = !t.buying
    priceLabel.textContent = t.buying ? 'Maximum all-in XMR per unit' : t.kind===1 ? 'Minimum trading-net XMR per unit' : 'Market trigger XMR per unit'
    explanation.textContent = t.kind===1 ? 'Execution must meet your signed price and any total minimum. Pad / creator / LP fees apply, plus the separate 1% terminal fee.' :
      `${t.kind===2?'Triggers at or below':'Triggers at or above'} your market price, then waits for your signed minimum credit. This is a stop-limit order: a gap may trigger without filling. Internal credits pay no withdrawal or network fee.`
  }
  kind.addEventListener('change',syncType)
  hotkeys.addEventListener('change',()=>store.set(preference,hotkeys.checked?'on':'off'))
  const keydown = event => {
    if (!terminalHotkeyAllowed(event,hotkeys.checked)) return
    event.preventDefault()
    if (event.code==='KeyB' || event.code==='KeyS') document.querySelector(event.code==='KeyB'?'#tab-buy':'#tab-sell')?.click()
    else if (event.code==='KeyO') { entry.open=true;kind.focus() }
    else {
      const button=document.querySelectorAll('.xp-quick button[data-amt]')[Number(event.code.slice(-1))-1]
      document.querySelector('#tab-buy')?.click();button?.click();document.querySelector('#amount')?.focus()
    }
  }
  document.addEventListener('keydown',keydown)

  function note() {
    const n = held.get(notes.value)
    if (!n) throw new Error('Choose an unspent note first. Refresh orders if a recent buy has filled.')
    return n
  }
  async function currentQuote() {
    const asset = getAsset()
    if (!asset) throw new Error('Choose a coin first.')
    return mode().buying ? api.quoteBuy(asset,balance.toAtomic(amount.value,'Maximum spend'),'terminal') : api.quoteSell(asset,note().units,'terminal')
  }
  quoteBtn.addEventListener('click',async()=>{
    quoteBtn.disabled=true
    try {
      const q=await currentQuote(),t=mode()
      const value=t.buying ? (BigInt(q.spentAtomic)+BigInt(q.unitsOut)-1n)/BigInt(q.unitsOut) : t.kind===1 ? BigInt(q.netAtomic)/BigInt(note().units) : BigInt(q.spotAtomic)
      price.value=balance.atomicToInput(value>0n?value:1n)
      if (!t.buying) minimum.value=balance.atomicToInput(minOutFromQuote(q.netAtomic,slippageFor('instant')))
      setStatus(status,'info',`Current quote only; not a guaranteed fill. Terminal fee ${xmr(q.terminalFeeAtomic)} XMR. Review your limits before signing.`)
    } catch(err) {setStatus(status,'bad',err.message)}
    finally {quoteBtn.disabled=false}
  })
  form.addEventListener('submit',async event=>{
    event.preventDefault()
    if (busy) return
    busy=true;submit.disabled=true
    try {
      const t=mode(),assetId=getAsset(),triggerPriceAtomic=balance.toAtomic(price.value,'Required price')
      if (triggerPriceAtomic<=0n) {price.focus();throw new Error('Enter a positive required price, or use the current quote.')}
      const blocks=Number(expires.value)
      if (!Number.isSafeInteger(blocks)||blocks<1||blocks>policy.maxExpiryBlocks) throw new Error('Choose a valid order expiry.')
      const spend=t.buying?balance.toAtomic(amount.value,'Maximum spend'):null
      const selected=t.buying?null:note(),floor=t.buying?null:balance.toAtomic(minimum.value,'Minimum credit')
      if (t.buying && spend<=0n) {amount.focus();throw new Error('Enter the XMR amount this order may spend.')}
      if (!t.buying && floor<=0n) {minimum.focus();throw new Error('Enter a positive minimum total XMR credit.')}
      const q=await currentQuote(),h=await api.health(),notAfterHeight=BigInt(h.wallet.height)+BigInt(blocks)
      const quoteOutput=t.buying?BigInt(q.unitsOut):BigInt(q.netAtomic??q.payoutAtomic)
      const quoteUnits=t.buying?BigInt(q.unitsOut):BigInt(selected.units)
      const per=effectivePriceAtomic(t.buying?q.spentAtomic:quoteOutput,quoteUnits)
      const market=getMarket(),accepted=await reviewTransaction({
        project:market?`${market.name??market.symbol} ($${market.symbol})`:'Selected coin',
        action:t.label,
        rows:[
          ...(t.buying?[["XMR amount",`${xmr(spend)} XMR`],["Estimated output",`${formatUnits(q.unitsOut)} units`]]:[["Units sold",`${formatUnits(selected.units)} units`],["Estimated balance credit",`${xmr(quoteOutput)} XMR`]]),
          ...(per===null?[]:[["Effective price",`≈ ${xmr(per)} XMR per unit`]]),
          ...reviewFeeRows(q,xmr),
          [t.kind===1?'Price limit':'Trigger price',`${balance.atomicToInput(triggerPriceAtomic)} XMR per unit`],
          ['Expiry',`Height ${notAfterHeight}`],
          ['Refund / rejection','Funds and notes are not reserved; a missed limit leaves them untouched'],
          ['Fill condition',t.buying?`At or below ${balance.atomicToInput(triggerPriceAtomic)} XMR per unit`:`At least ${xmr(floor)} XMR total credit`],
        ],
        consequence:`Future execution uses active fees and these signed limits. ${t.kind>1?'The trigger can fire without a fill. ':''}Internal credits have no withdrawal or network fee.`,
        confirmLabel:`Sign ${t.label.toLowerCase()}`,
      })
      if(!accepted)return
      setStatus(status,'info','Signing and registering your order…')
      const r=t.buying ? await balance.placeRestingBuy({assetId,spendAtomic:spend,limitPriceAtomic:triggerPriceAtomic,notAfterHeight}) :
        await balance.placeRestingSell({assetId,note:selected,units:selected.units,triggerKind:t.kind,triggerPriceAtomic,minProceedsAtomic:floor,notAfterHeight})
      setStatus(status,'good',`Order ${r.status}: ${r.orderId.slice(0,12)}… The server checks your signed limits automatically; a fill is not guaranteed.`)
      await refresh()
    } catch(err) {setStatus(status,'bad',err.message)}
    finally {busy=false;submit.disabled=false}
  })

  async function refresh() {
    if (refreshing) return
    refreshing=true;refreshBtn.disabled=true
    const id=++generation,asset=getAsset()
    try {
      const local=loadNotes(),wanted=local.filter(n=>n.assetId===asset),owners=await balance.restingOwners()
      const noteOwners=[...new Set(wanted.map(n=>n.ownerPk))]
      const remote=await batches(noteOwners,async owner=>({owner,rows:await api.notes(owner)}))
      const rowsByKey=new Map(remote.flatMap(r=>r.rows.map(n=>[`${r.owner}:${n.rho}`,n])))
      const next=new Map()
      let changed=false
      for (const n of wanted) {
        const row=rowsByKey.get(`${n.ownerPk}:${n.rho}`)
        if (row && !row.spent && BigInt(row.units)>0n) next.set(`${n.ownerPk}:${n.rho}`,{...n,units:String(row.units)})
        if (row && n.units!==String(row.units)) {n.units=String(row.units);changed=true}
      }
      if (changed) saveNotes(local)
      const all=await batches(owners,async owner=>(await api.terminalOrders(owner.ownerPk)).orders)
      if (id!==generation || asset!==getAsset()) return
      held=next
      const notesKey=JSON.stringify([...held].map(([key,n])=>[key,n.units]))
      if (notesKey!==currentNotesKey) {
        const selected=notes.value
        notes.replaceChildren(...(held.size?[...held].map(([value,n])=>el('option',{value,text:`${n.units} units · note ${n.rho.slice(0,8)}…`} )):[el('option',{value:'',text:'No unspent notes in this coin'})]))
        if (held.has(selected)) notes.value=selected
        currentNotesKey=notesKey
      }
      const orders=all.flat().filter(r=>r.assetId===asset).sort((a,b)=>b.createdHeight-a.createdHeight||a.orderId.localeCompare(b.orderId))
      const nextQueue=JSON.stringify(orders)
      if (nextQueue!==queueKey) {
        list.replaceChildren(...(orders.length?orders.map(r=>{
          const row=el('li',{'data-order':r.orderId,'data-state':r.status},
            el('strong',{text:`${r.triggerKind===2?'Stop-loss limit':r.triggerKind===3?'Take-profit limit':`Limit ${r.side}`} · ${r.status}`}),
            el('span',{text:`${balance.atomicToInput(r.triggerPriceAtomic)} XMR per unit · expires ${r.notAfterHeight}`}),
            el('code',{text:r.orderId.slice(0,16)+'…'}))
          if (r.reason) row.append(el('p',{class:'muted small',text:r.reason}))
          if (r.status==='open'||r.status==='triggered') {
            const cancel=el('button',{type:'button',class:'small',text:'Cancel order','aria-label':`Cancel ${r.side} order ${r.orderId.slice(0,8)}`})
            cancel.addEventListener('click',async()=>{
              cancel.disabled=true
              try {await balance.cancelRestingOrder(r.orderId,r.ownerPk);setStatus(status,'good','Order cancelled. Its old execution authorization cannot be replayed.');await refresh()}
              catch(err){setStatus(status,'bad',err.message);cancel.disabled=false}
            })
            row.append(cancel)
          }
          return row
        }):[el('li',{class:'muted',text:'No resting orders for this coin. Place an order above; it remains subject to your signed limits.'})]))
        queueKey=nextQueue
      }
      let filled=false, latestChange=null
      for (const r of orders) {
        if (previousStates.has(r.orderId) && previousStates.get(r.orderId)!==r.status) {
          if (r.status==='filled') filled=true
          latestChange??=r
        }
        previousStates.set(r.orderId,r.status)
      }
      if (latestChange && !busy) setStatus(status,latestChange.status==='expired'?'info':'good',
        `Order ${latestChange.orderId.slice(0,12)}… is ${latestChange.status}.${latestChange.status==='expired'?' Its signed authorization can no longer fill.':''}`)
      if (filled) {await balance.refresh();await onFill()}
    } catch(err) {setStatus(status,'bad',`Orders could not be refreshed: ${err.message}. Try Refresh orders.`)}
    finally {refreshing=false;refreshBtn.disabled=false}
  }
  refreshBtn.addEventListener('click',refresh)
  syncType()
  await refresh()
  return { refresh, destroy:()=>{generation++;document.removeEventListener('keydown',keydown)} }
}
