// The Pool tab of the terminal: provide liquidity to a graduated market's
// constant-product pool, and withdraw it.
//
// Same rules as the rest of the terminal: every figure comes from the book,
// money stays BigInt until it is printed, and anything irreversible asks twice.
// A deposit is a payment to a fresh subaddress, exactly like a buy, so the
// payment panel here mirrors the buy panel on purpose.

import {
  $,
  api,
  buildLpAdd,
  buildLpRemove,
  copy,
  el,
  loadNotes,
  loadPositions,
  lpChangeRho,
  rememberNote,
  saveNotes,
  savePositions,
  setStatus,
  minOutFromQuote,
  setSlippageFor,
  slippageFor,
  slippageLabel,
  tokens,
  xmr,
} from './core.js'
import { placeMeter } from './timeline.js'
import { feePanel, marketFeeBreakdown } from './fee-panel.js'
import { effectivePriceAtomic, reviewFeeRows, reviewTransaction } from './transaction-review.js'

/** The LP slippage select starts at this wallet's setting (default 1%) and remembers changes (docs/slippage.md). */
function lpSlipBps() {
  const sel = $('#lpslip')
  if (!sel) return slippageFor('lp')
  if (!sel.dataset.synced) {
    sel.dataset.synced = '1'
    const saved = String(slippageFor('lp'))
    if (![...sel.options].some((o) => o.value === saved)) sel.append(el('option', { value: saved, text: slippageLabel(saved) }))
    sel.value = saved
    sel.addEventListener('change', () => setSlippageFor('lp', Number(sel.value)))
  }
  return Number(sel.value)
}
lpSlipBps()

const kv = (rows) => rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })])

export function mountPool({ info, toAtomic, getAsset, getMarket = () => null, onChanged }) {
  const state = { pool: null, quote: null, poll: null, positions: [] }
  const tpu = info.tokensPerUnit

  const height = async () => BigInt((await api.health()).wallet.height)

  /* ------------------------------------------------------------ stats */

  async function renderStats() {
    const host = $('#poolstats')
    const assetId = getAsset()
    if (!assetId) {
      host.replaceChildren(el('dt', { text: 'No coin selected' }), el('dd'))
      return null
    }
    let pool
    try {
      pool = await api.pool(assetId)
    } catch (err) {
      host.replaceChildren(el('dt', { text: 'Pool unavailable' }), el('dd', { text: err.message }))
      return null
    }
    state.pool = pool
    if (!pool.open) {
      host.replaceChildren(
        ...kv([
          ['Pool', 'not open yet'],
          ['Why', pool.closedReason ?? 'this coin has not moved to its trading pool yet'],
        ]),
      )
      await renderFees(assetId)
      return pool
    }
    const total = BigInt(pool.totalShares)
    const locked = BigInt(pool.lockedShares)
    host.replaceChildren(
      ...kv([
        ['XMR in pool', `${xmr(pool.reserveAtomic)} XMR`],
        ['Units in pool', tokens(pool.poolUnits, tpu)],
        ['Price per unit', `${xmr(pool.spotAtomic, { digits: 12 })} XMR`],
        ['Locked opening depth', total > 0n ? `${((Number((locked * 10_000n) / total)) / 100).toFixed(2)}% of pool parts, owned by no one` : '—'],
        ['Providers', String(pool.providers)],
      ]),
    )
    await renderFees(assetId)
    return pool
  }

  /** Every fee a pool trade pays, from the project's locked terms (fee-panel.js). */
  async function renderFees(assetId) {
    const host = $('#poolfees')
    if (!host) return
    let market = getMarket()
    if (market?.assetId !== assetId) market = await api.token(assetId).catch(() => null)
    if (!market?.fees || getAsset() !== assetId) return
    const was = host.querySelector('.fp-toggle')?.getAttribute('aria-expanded') === 'true'
    host.replaceChildren(feePanel(marketFeeBreakdown(market, { context: 'pool' }), { open: was }))
  }

  /* ------------------------------------------------------------ deposit form */

  function unspentNotesHere() {
    const assetId = getAsset()
    return loadNotes().filter((n) => n.assetId === assetId && n.units && n.units !== '0')
  }

  async function fillNoteSelect() {
    const sel = $('#lpnote')
    const assetId = getAsset()
    const local = loadNotes().filter((n) => n.assetId === assetId)
    const owners = [...new Set(local.map((n) => n.ownerPk))]
    const live = new Map()
    await Promise.all(
      owners.map(async (pk) => {
        try {
          for (const row of await api.notes(pk)) if (!row.spent) live.set(`${pk}:${row.rho}`, row)
        } catch {
          /* shown as no notes */
        }
      }),
    )
    const usable = local.filter((n) => live.has(`${n.ownerPk}:${n.rho}`))
    sel.replaceChildren(
      ...(usable.length
        ? usable.map((n) => {
            const units = BigInt(live.get(`${n.ownerPk}:${n.rho}`).units)
            return el('option', { value: n.rho, 'data-units': String(units) }, `${tokens(units, tpu)} units`)
          })
        : [el('option', { value: '' }, 'You hold no notes in this coin')]),
    )
    state.liveNotes = live
    return usable.length
  }

  function mode() {
    return $('#lpmode-pair').checked ? 'pair' : 'zap'
  }

  function selectedNote() {
    const rho = $('#lpnote').value
    if (!rho) return null
    const n = loadNotes().find((x) => x.rho === rho && x.assetId === getAsset())
    if (!n) return null
    const row = state.liveNotes?.get(`${n.ownerPk}:${n.rho}`)
    return row ? { ...n, units: String(row.units) } : null
  }

  async function syncMode() {
    const pair = mode() === 'pair'
    $('#lpnotebox').hidden = !pair
    if (pair) {
      const count = await fillNoteSelect()
      if (count === 0) {
        setStatus($('#lpquote'), 'warn', 'You hold no notes in this coin. Use XMR only, or buy first.')
      }
    }
    await refreshQuote()
  }

  async function refreshQuote() {
    const q = $('#lpquote')
    const btn = $('#lpbtn')
    btn.disabled = true
    state.quote = null
    const pool = state.pool
    if (!pool || !pool.acceptingLiquidity) {
      setStatus(q, 'warn', pool?.closedReason ? `Deposits closed: ${pool.closedReason}.` : 'Deposits are not open.')
      return
    }
    if (mode() === 'zap' && !pool.zapAllowed) {
      setStatus(q, 'warn', 'This coin clears trades in sealed windows, so an XMR-only deposit is refused. Deposit a note with its XMR.')
      return
    }
    try {
      let atomic
      let units = 0n
      if (mode() === 'pair') {
        const note = selectedNote()
        if (!note) {
          setStatus(q, 'info', 'Choose a note to pair.')
          return
        }
        units = BigInt(note.units)
        // Start from the note: the XMR it pairs with at today's ratio, unless
        // the trader typed an amount.
        const typed = toAtomic($('#lpamount').value, 'amount')
        atomic = typed ?? (units * BigInt(pool.reserveAtomic) + BigInt(pool.poolUnits) - 1n) / BigInt(pool.poolUnits)
        if (typed === null) $('#lpamount').placeholder = xmr(atomic, { digits: 12 })
      } else {
        atomic = toAtomic($('#lpamount').value, 'amount')
        if (atomic === null) {
          setStatus(q, 'info', 'Enter an amount of XMR for a quote.')
          return
        }
      }
      const quote = await api.lpQuoteAdd(getAsset(), atomic, units)
      state.quote = { ...quote, atomic, units }
      const lines = [
        `About ${(Number(quote.shareOfPoolBps) / 100).toFixed(2)}% of the pool: ${quote.shares} pool parts.`,
        `In the pool: ${xmr(quote.usedAtomic)} XMR + ${tokens(quote.usedUnits, tpu)} units.`,
      ]
      if (quote.swap) {
        lines.push(`First ${xmr(quote.swap.spentAtomic)} XMR buys ${tokens(quote.swap.unitsOut, tpu)} units through the pool (normal swap fees).`)
      }
      if (BigInt(quote.refundAtomic) > 0n) lines.push(`${xmr(quote.refundAtomic)} XMR would come back.`)
      if (BigInt(quote.changeUnits) > 0n) lines.push(`${tokens(quote.changeUnits, tpu)} units would come back as a note.`)
      lines.push('Quoted at today’s pool; the deposit is priced when it confirms.')
      setStatus(q, 'info', lines.join(' '))
      btn.disabled = false
    } catch (err) {
      setStatus(q, 'bad', err.message)
    }
  }

  async function submitDeposit(event) {
    event.preventDefault()
    const st = $('#lpstatus')
    const quote = state.quote
    if (!quote) return
    const btn = $('#lpbtn')
    btn.disabled = true
    let built
    try {
      const refundTo = $('#lprefund').value.trim()
      const minShares = minOutFromQuote(quote.shares, lpSlipBps())
      const note = mode() === 'pair' ? selectedNote() : null
      const market = getMarket()
      const swapPrice = quote.swap ? effectivePriceAtomic(quote.swap.spentAtomic, quote.swap.unitsOut) : null
      const accepted = await reviewTransaction({
        project: market ? `${market.name ?? market.symbol} ($${market.symbol})` : 'Selected coin',
        action: mode() === 'pair' ? 'Deposit XMR and a whole note' : 'Deposit XMR as liquidity',
        rows: [
          ['XMR amount', `${xmr(quote.atomic)} XMR`],
          ...(note ? [['Units deposited', `${tokens(note.units, tpu)} units`]] : []),
          ['Estimated output', `${quote.shares} pool parts`],
          ...(swapPrice === null ? [] : [['Effective swap price', `≈ ${xmr(swapPrice)} XMR per unit`]]),
          ...reviewFeeRows(quote, xmr),
          ['Slippage limit', slippageLabel(lpSlipBps())],
          ['Refund destination', refundTo || 'None — refundable XMR is held as a recorded debt'],
          ['Minimum received', `${minShares} pool parts or the deposit is fully refunded`],
        ],
        consequence: 'The pool ratio is set when payment confirms. Your final XMR and unit mix can differ from this quote.',
        confirmLabel: 'Create deposit address',
      })
      if (!accepted) {
        btn.disabled = false
        return
      }
      setStatus(st, 'info', 'Signing the liquidity deposit…')
      built = await buildLpAdd({
        assetId: getAsset(),
        note,
        minShares,
        notAfterHeight: (await height()) + 30n,
        refundTo,
      })
      const placed = await api.submitLpAdd(built.op)
      const list = loadPositions()
      const entry = list.find((p) => p.lpRho === built.lpRho)
      if (entry) {
        entry.orderId = placed.orderId
        savePositions(list)
      }
      setStatus(st, 'good', 'Deposit address ready. Nothing has moved yet.')
      showPayment(placed, built, quote.atomic)
    } catch (err) {
      // The op never reached the book, so forget the position it named.
      if (built) savePositions(loadPositions().filter((p) => p.lpRho !== built.lpRho))
      setStatus(st, 'bad', err.message)
      btn.disabled = false
    }
  }

  function showPayment(placed, built, atomic) {
    if (state.poll) clearInterval(state.poll)
    $('#lppayment').hidden = false
    $('#lpPayTo').textContent = placed.payTo
    const uri = $('#lpuri')
    uri.href = placed.uriTemplate
    $('#lpcopy').onclick = (event) => copy(placed.payTo, event.currentTarget)
    $('#lppaynote').textContent = placed.note
    $('#lppaymeta').replaceChildren(
      ...kv([
        ['Send', placed.pairAtomic ? `${xmr(placed.pairAtomic, { digits: 12 })} XMR pairs your note at today’s ratio` : `${xmr(atomic, { digits: 12 })} XMR (what you quoted)`],
        ['Minimum', `${xmr(placed.minAtomic)} XMR`],
        ['Confirmations needed', String(placed.confirmationsRequired)],
        ['Withdrawable after', `${placed.withdrawableAfterConfirmations} confirmations of the deposit`],
        ['Expires at height', `${placed.expiresHeight} (now ${placed.currentHeight})`],
      ]),
    )
    if (info.simulated) {
      $('#lpsimbox').hidden = false
      $('#lpsimamount').value = xmr(placed.pairAtomic ?? atomic, { digits: 12 })
      $('#lpsimpay').onclick = async (event) => {
        const b = event.currentTarget
        b.disabled = true
        try {
          const order = await api.order(placed.orderId)
          await api.simPay(order.addressIndex, toAtomic($('#lpsimamount').value, 'amount'))
          setStatus($('#lppaystatus'), 'info', 'Simulated payment sent. Waiting for the watcher…')
        } catch (err) {
          setStatus($('#lppaystatus'), 'bad', err.message)
        } finally {
          b.disabled = false
        }
      }
    }
    state.poll = setInterval(async () => {
      const ps = $('#lppaystatus')
      try {
        const order = await api.order(placed.orderId)
        if (order.status === 'awaiting_payment') {
          // Seen in the mempool or confirming: shown at once, and order.progress
          // says it is not final. Nothing is deposited before it is.
          const seenAtomic = BigInt(order.seenAtomic ?? 0)
          setStatus(ps, order.seenDropped && seenAtomic === 0n ? 'warn' : 'info', order.progress || 'Waiting for a payment to this address…')
          placeMeter(ps, Number(order.confirmations ?? 0), seenAtomic > 0n ? Number(order.confirmationsRequired ?? placed.confirmationsRequired) : 0)
          return
        }
        placeMeter(ps, 0, 0)
        if (order.status === 'refunding') {
          setStatus(ps, 'warn', `Refund being sent${order.reason ? `: ${order.reason}` : '.'}`)
          return
        }
        clearInterval(state.poll)
        state.poll = null
        if (order.status === 'filled') {
          // Pick up the change note, if the ratio left units over.
          const changeRho = await lpChangeRho(built.lpRho)
          const rows = await api.notes(built.ownerPk).catch(() => [])
          if (rows.some((r) => r.rho === changeRho)) {
            rememberNote({ index: built.index, assetId: getAsset(), rho: changeRho, ownerPk: built.ownerPk, units: null, createdAt: Date.now() })
          }
          setStatus(ps, 'good', `Deposit filled: ${order.lpShares} pool parts.${order.progress ? ` ${order.progress}` : ''}${order.reason ? ` Note: ${order.reason}` : ''}`)
          await onChanged()
          await render()
          return
        }
        setStatus(ps, order.status === 'refunded' ? 'warn' : 'bad', `Deposit ${order.status.replace(/_/g, ' ')}${order.reason ? `: ${order.reason}` : ''}`)
      } catch (err) {
        setStatus(ps, 'bad', err.message)
      }
    }, 3000)
  }

  /* ------------------------------------------------------------ positions */

  async function renderPositions() {
    const host = $('#lplist')
    const assetId = getAsset()
    const local = loadPositions().filter((p) => p.assetId === assetId)
    if (local.length === 0) {
      host.replaceChildren(el('li', { class: 'empty', text: 'You provide no liquidity to this pool.' }))
      return
    }
    const owners = [...new Set(local.map((p) => p.ownerPk))]
    const server = new Map()
    await Promise.all(
      owners.map(async (pk) => {
        try {
          for (const row of await api.lpPositions(pk)) server.set(`${pk}:${row.lpRho}`, row)
        } catch {
          /* rendered as pending */
        }
      }),
    )
    const items = []
    for (const p of local) {
      const row = server.get(`${p.ownerPk}:${p.lpRho}`)
      if (!row) continue
      items.push(positionItem(p, row))
    }
    const pending = local.length - items.length
    if (items.length === 0) {
      host.replaceChildren(
        el('li', { class: 'empty', text: pending ? `${pending} deposit(s) waiting for payment or confirmations, or fully withdrawn.` : 'No open positions.' }),
      )
      return
    }
    host.replaceChildren(...items)
  }

  function positionItem(position, row) {
    const id = position.lpRho.slice(0, 10)
    const pctSel = el(
      'select',
      { id: `lppct-${id}`, 'aria-label': 'How much to withdraw' },
      el('option', { value: '100' }, 'All of it'),
      el('option', { value: '50' }, 'Half'),
      el('option', { value: '25' }, 'A quarter'),
    )
    const zap = el('input', { type: 'checkbox', id: `lpzap-${id}` })
    const addr = el('input', { id: `lpaddr-${id}`, autocomplete: 'off', placeholder: 'Your own Monero address' })
    const out = el('p', { class: 'muted', 'aria-live': 'polite' })
    const st = el('p', { class: 'status', hidden: true, 'aria-live': 'polite' })
    const btn = el('button', { type: 'button', class: 'row' }, 'Withdraw')
    const proofOut = el('p', { class: 'muted', 'aria-live': 'polite' })
    const proofBtn = el('button', { type: 'button', class: 'row' }, 'Show my proof')
    proofBtn.addEventListener('click', async () => {
      proofBtn.disabled = true
      proofOut.textContent = 'Reading the published liability root…'
      try {
        const url = `/api/lp/proof?asset=${encodeURIComponent(position.assetId)}&owner=${encodeURIComponent(position.ownerPk)}&lp=${encodeURIComponent(position.lpRho)}`
        const data = await api.lpProof(position.assetId, position.ownerPk, position.lpRho)
        proofOut.replaceChildren(
          el('span', {
            text: `This position is owed ${tokens(data.units, tpu)} units, inside a root of ${data.leafCount} leaves. `,
          }),
          el('a', { href: url, target: '_blank', rel: 'noopener', text: 'Open the proof' }),
          el('span', { text: ` It commits to ${data.withdrawals} withdrawal(s) so far. ${data.note}` }),
        )
      } catch (err) {
        proofOut.textContent = err.message
      } finally {
        proofBtn.disabled = false
      }
    })

    const shares = () => (BigInt(row.shares) * BigInt(pctSel.value)) / 100n

    async function preview() {
      btn.textContent = 'Withdraw'
      btn.classList.remove('primary')
      try {
        const q = await api.lpQuoteRemove(position.assetId, shares(), zap.checked)
        out.textContent = q.payable
          ? `You get ${xmr(q.payoutAtomic)} XMR after a ${xmr(q.withdrawalFeeAtomic ?? 0)} XMR withdrawal fee and ${xmr(q.exitFeeAtomic)} XMR separate network charge` +
            (zap.checked ? ', all in XMR.' : ` and ${tokens(q.unitsToNote, tpu)} units as a note you can sell.`)
          : 'The XMR side does not cover the network fee. Withdraw more, or tick "all in XMR".'
        btn.disabled = !q.payable
        return q
      } catch (err) {
        out.textContent = err.message
        btn.disabled = true
        return null
      }
    }
    pctSel.addEventListener('change', preview)
    zap.addEventListener('change', preview)

    btn.addEventListener('click', async () => {
      const payoutTo = addr.value.trim()
      if (!payoutTo) {
        setStatus(st, 'bad', 'Enter the Monero address the XMR goes to. It is never guessed.')
        return
      }
      btn.disabled = true
      let built
      try {
        const q = await preview()
        if (!q || !q.payable) throw new Error('the withdrawal is not payable at the current pool')
        const minAtomic = minOutFromQuote(q.payoutAtomic, lpSlipBps())
        const minUnits = zap.checked ? 0n : BigInt(q.unitsToNote) > 0n ? minOutFromQuote(q.unitsToNote, lpSlipBps()) : 1n
        const market = getMarket()
        const accepted = await reviewTransaction({
          project: market ? `${market.name ?? market.symbol} ($${market.symbol})` : 'Selected coin',
          action: 'Withdraw liquidity',
          rows: [
            ['Pool parts', String(shares())],
            ['Estimated output', zap.checked ? `${xmr(q.payoutAtomic)} XMR` : `${xmr(q.payoutAtomic)} XMR + ${tokens(q.unitsToNote, tpu)} units`],
            ...reviewFeeRows(q, xmr, { includeExit: true }),
            ['Slippage limit', slippageLabel(lpSlipBps())],
            ['Payout destination', payoutTo],
            ['Minimum received', zap.checked ? `${xmr(minAtomic)} XMR` : `${xmr(minAtomic)} XMR + ${tokens(minUnits, tpu)} units`],
          ],
          consequence: 'This permanently removes the selected pool position amount. If either minimum is missed, nothing is withdrawn.',
          confirmLabel: 'Withdraw liquidity',
        })
        if (!accepted) {
          btn.disabled = false
          return
        }
        // This wallet's LP slippage (default 1%) as the floor on both legs
        // against the pool moving between quote and send.
        built = await buildLpRemove({
          position,
          shares: shares(),
          zapOut: zap.checked,
          minAtomic,
          minUnits,
          notAfterHeight: (await height()) + 20n,
          payoutTo,
        })
        const res = await api.submitLpRemove(built.op)
        if (BigInt(res.noteUnits ?? 0) === 0n) saveNotes(loadNotes().filter((n) => n.rho !== built.newRho))
        setStatus(
          st,
          res.status === 'paid' ? 'good' : 'warn',
          `Withdrawal ${res.status}: ${xmr(res.payoutAtomic)} XMR to your address` +
            (BigInt(res.noteUnits ?? 0) > 0n ? `, ${tokens(res.noteUnits, tpu)} units as a new note.` : '.') +
            (res.reason ? ` ${res.reason}` : ''),
        )
        await onChanged()
        await render()
      } catch (err) {
        if (built) saveNotes(loadNotes().filter((n) => n.rho !== built.newRho))
        setStatus(st, 'bad', err.message)
        btn.disabled = false
        btn.textContent = 'Withdraw'
      }
    })

    const li = el(
      'li',
      { class: 'note' },
      el(
        'dl',
        { class: 'kv' },
        ...kv([
          ['Your part of the pool', `${row.shares} pool parts (${(Number(row.shareOfPoolBps) / 100).toFixed(2)}% of the pool)`],
          ['Worth now', `${xmr(row.valueAtomic)} XMR + ${tokens(row.valueUnits, tpu)} units`],
        ]),
      ),
      el(
        'details',
        { class: 'tight' },
        el('summary', {}, 'Withdraw'),
        el('p', {
          class: 'status status-warn',
          role: 'note',
          text:
            'You get back your part of what the pool holds now, not what you put in. If people ' +
            'sold units into the pool, that is more units and less XMR.',
        }),
        el('label', { for: pctSel.id }, 'Amount'),
        pctSel,
        el('label', { class: 'inline', for: zap.id }, zap, el('span', {}, ' All in XMR (sell the units side into the pool too)')),
        el('label', { for: addr.id }, 'Monero address for the XMR'),
        addr,
        out,
        el('div', { class: 'buttons' }, btn),
        st,
      ),
      el(
        'details',
        { class: 'tight' },
        el('summary', {}, 'Proof this position is owed'),
        el('p', {
          class: 'muted',
          text:
            'A position is an entry in this server’s ledger, not a token on Monero. This is the ' +
            'proof that the entry sits inside the liability root this operator published: a ' +
            'guardian can check it against a root from before anything went wrong, and pay you ' +
            'without trusting this server or you.',
        }),
        el('div', { class: 'buttons' }, proofBtn),
        proofOut,
      ),
    )
    li.querySelectorAll('details').forEach((d) => {
      d.addEventListener('toggle', (e) => {
        if (e.currentTarget === d && d.open && d.querySelector('#' + pctSel.id)) preview()
      })
    })
    return li
  }

  /* ------------------------------------------------------------ wiring */

  $('#lpmode-zap').addEventListener('change', syncMode)
  $('#lpmode-pair').addEventListener('change', syncMode)
  $('#lpnote').addEventListener('change', () => {
    $('#lpamount').value = ''
    refreshQuote()
  })
  let timer = null
  $('#lpamount').addEventListener('input', () => {
    clearTimeout(timer)
    timer = setTimeout(refreshQuote, 300)
  })
  $('#lpform').addEventListener('submit', submitDeposit)

  async function render() {
    const pool = await renderStats()
    const open = Boolean(pool?.acceptingLiquidity)
    $('#lpform').hidden = !open
    $('#poolclosed').hidden = open
    if (!open) {
      $('#poolclosed').textContent = pool
        ? `Liquidity opens when the pool does: ${pool.closedReason ?? 'not yet'}.`
        : 'No coin selected.'
    } else {
      $('#lpmode-zap').disabled = !pool.zapAllowed
      if (!pool.zapAllowed) $('#lpmode-pair').checked = true
      if (mode() === 'pair') await fillNoteSelect()
      $('#lpnotebox').hidden = mode() !== 'pair'
      await refreshQuote()
    }
    await renderPositions()
  }

  function reset() {
    if (state.poll) clearInterval(state.poll)
    state.poll = null
    $('#lppayment').hidden = true
    setStatus($('#lpstatus'), 'info', '')
    setStatus($('#lppaystatus'), 'info', '')
    $('#lpamount').value = ''
  }

  return { render, reset, hasNotes: () => unspentNotesHere().length > 0 }
}
