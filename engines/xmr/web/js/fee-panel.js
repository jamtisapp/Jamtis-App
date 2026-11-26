// The fee breakdown panel: every fee a trade, a swap or a resale pays, who gets
// it, and the total against the fee ceiling (5%; 6% on markets and pairs locked before 29 Oct 2026), from the locked terms each page
// already reads (docs/fees.md, docs/liquidity-pool-fees.md,
// docs/backed-characters.md). It only describes; it never prices a trade.
// Earned figures are past amounts only. Nothing here is a forecast.
//
// The breakdown functions are pure (no DOM, no imports) so they can be tested
// in Node; feePanel / lazyFeePanel build the DOM.

export const CEILING_BPS = 500n

const big = (v) => {
  try {
    return BigInt(v ?? 0)
  } catch {
    return 0n
  }
}

/** 100 -> "1%", 25 -> "0.25%", 475 -> "4.75%", 230 -> "2.3%". */
export function pctText(bps) {
  const n = big(bps)
  const sign = n < 0n ? '-' : ''
  const a = n < 0n ? -n : n
  const frac = String(a % 100n).padStart(2, '0').replace(/0+$/, '')
  return `${sign}${a / 100n}${frac ? `.${frac}` : ''}%`
}

/** Atomic XMR to a plain decimal string, trailing zeros trimmed. */
export function xmrText(atomic) {
  const n = big(atomic)
  const whole = n / 1_000_000_000_000n
  const frac = String(n % 1_000_000_000_000n).padStart(12, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : String(whole)
}

const unitsText = (v) => big(v).toLocaleString('en-US')

const NETWORK_NOTE =
  'Sending XMR out to you (a sell, a claim or a refund) also pays the Monero network fee for that payout. ' +
  'It is shown before you confirm and is not part of the percentages here.'

/** Creator part split into the creator's balance and holder rewards (curve.js marketFees). */
function creatorSplit(creatorBps, splits) {
  let holders = 0n
  let named = 0n
  for (const [name, share] of Object.entries(splits ?? {})) {
    named += big(share)
    if (name === 'rewards') holders += big(share)
  }
  // No declared split is the standard launch: all of it to the creator.
  if (named === 0n) return { toCreatorBps: creatorBps, toHoldersBps: 0n, holderShare: 0n, creatorShare: 10_000n }
  const toHoldersBps = (creatorBps * holders) / 10_000n
  return { toCreatorBps: creatorBps - toHoldersBps, toHoldersBps, holderShare: holders, creatorShare: 10_000n - holders }
}

function section({ id, title, sub = '', lines, ceilingBps = CEILING_BPS, maxTotalBps = null, note = '' }) {
  const counted = lines.filter((l) => l.inTotal)
  const totalBps = counted.reduce((t, l) => t + l.bps, 0n)
  const maxBps = maxTotalBps === null ? counted.reduce((t, l) => t + (l.maxBps ?? l.bps), 0n) : big(maxTotalBps)
  const cap = ceilingBps === null ? null : big(ceilingBps)
  return {
    id,
    title,
    sub,
    note,
    lines,
    totalBps,
    maxTotalBps: maxBps > totalBps ? maxBps : totalBps,
    ceilingBps: cap,
    overCeiling: cap !== null && (totalBps > cap || maxBps > cap),
    bar: cap === null ? [] : barParts(lines),
  }
}

/** Counted lines for the bar; a line split into sub-lines is drawn as its parts. */
function barParts(lines) {
  const out = []
  for (const l of lines) {
    if (!l.inTotal) continue
    const parts = lines.filter((s) => s.parent === l.id)
    for (const p of parts.length ? parts : [l]) if (p.bps > 0n) out.push({ part: p.part, label: p.label, bps: p.bps })
  }
  return out
}

function creatorLines(creatorBps, splits, { who, clampNote = '' }) {
  const s = creatorSplit(creatorBps, splits)
  const lines = [
    {
      id: 'creator',
      part: 'creator',
      label: 'Creator\u2019s share',
      bps: creatorBps,
      inTotal: true,
      who: creatorBps === 0n ? 'None: no creator\u2019s share on this one.' : who,
      note: clampNote,
    },
  ]
  if (creatorBps > 0n && s.toHoldersBps > 0n) {
    lines.push(
      { id: 'to-creator', parent: 'creator', part: 'creator', label: 'To the creator', bps: s.toCreatorBps, sub: true, inTotal: false, who: `${pctText(s.creatorShare)} of the creator\u2019s share, to the creator\u2019s balance.` },
      { id: 'to-holders', parent: 'creator', part: 'holders', label: 'Holder rewards', bps: s.toHoldersBps, sub: true, inTotal: false, who: `${pctText(s.holderShare)} of the creator\u2019s share, to everyone holding units, by how many they hold.` },
    )
  }
  return lines
}

const platformLine = (bps, who) => ({ id: 'platform', part: 'platform', label: 'Platform fee', bps, inTotal: true, who })

/**
 * A project (market) from GET /api/token: `market.fees` is curve.js
 * marketFees plus the book's disclosure. `context` 'pool' shows the pool
 * venue only (the pool tab).
 */
export function marketFeeBreakdown(market, { creatorEarnedAtomic = null, context = 'project' } = {}) {
  const fees = market?.fees ?? {}
  const P = big(fees.platformBps ?? fees.curve?.platformBps)
  const C = big(fees.creatorBps)
  const lp = big(fees.pool?.lpBps ?? fees.lpBps)
  const poolC = big(fees.pool?.creatorBps ?? fees.poolCreatorBps ?? C)
  const clampedFrom = fees.pool?.creatorClampedFromBps !== undefined ? big(fees.pool.creatorClampedFromBps) : null
  const ceiling = big(fees.maxTotalBps ?? CEILING_BPS)
  const splits = fees.splits ?? {}
  const platformWho = 'jamtis. A referrer\u2019s share, if you have one, comes out of this part, never on top.'
  const creatorWho = 'Split as the creator chose at launch.'
  // A project created with the dynamic LP fee (2026-10-20): at pool phase the
  // LP fee is a base plus a part for recent price moves, shown now and at most.
  const dynamic = fees.lpFee?.kind === 'dynamic'
  const lpNow = dynamic ? big(market?.lpFeeNow?.lpFeeBps ?? fees.lpFee.baseFeeBps) : lp
  const lpMax = dynamic ? big(fees.pool?.maxLpFeeBps ?? fees.lpFee.maxLpFeeBps) : lp
  const lpLine = (bps) =>
    dynamic && bps > 0n
      ? { id: 'lp', part: 'lp', label: 'LP fee, kept in the pool', bps: lpNow, maxBps: lpMax, inTotal: true, who: `The pool\u2019s liquidity providers, the team\u2019s seed included. A base of ${pctText(big(fees.lpFee.baseFeeBps))} chosen at launch plus a part for recent price moves; it stays in the pool, so each share holds more XMR. Curve trades never pay it.` }
      : bps > 0n
        ? { id: 'lp', part: 'lp', label: 'Kept in the pool', bps, inTotal: true, who: 'The pool\u2019s liquidity providers. This coin was started with an LP cut locked in when it was created.' }
        : { id: 'lp', part: 'lp', label: 'Liquidity providers', bps: 0n, inTotal: true, who: 'No fee share: this coin was created without an LP fee; its pool is seeded by the team.' }

  const legacy = lp > 0n || poolC !== C || dynamic
  const poolOnly = market?.venueMode === 'pool' || fees.poolOnly === true || context === 'pool'
  const poolSection = (title, sub) =>
    section({
      id: 'pool',
      title,
      sub,
      ceilingBps: ceiling,
      lines: [
        platformLine(P, platformWho),
        ...creatorLines(poolC, splits, {
          who: creatorWho,
          clampNote: clampedFrom !== null ? `The creator chose ${pctText(clampedFrom)}; pool trades pay ${pctText(poolC)} so the total stays within ${pctText(ceiling)}.` : '',
        }),
        lpLine(lp),
      ],
    })
  const sections = []
  if (poolOnly) {
    sections.push(poolSection('Every pool buy and sell', market?.graduated || market?.venueMode === 'pool' ? 'This coin trades in its pool.' : 'Once this coin moves to its pool.'))
  } else if (!legacy) {
    sections.push(
      section({
        id: 'all',
        title: 'Every buy and sell',
        sub: market?.graduated ? 'In its pool now, the same as on its curve before.' : 'On its curve now, and the same in its pool after it moves there.',
        ceilingBps: ceiling,
        lines: [platformLine(P, platformWho), ...creatorLines(C, splits, { who: creatorWho }), lpLine(0n)],
      }),
    )
  } else {
    sections.push(
      section({
        id: 'curve',
        title: 'Every curve buy and sell',
        sub: market?.graduated ? 'What it paid before it moved to its pool.' : 'This coin trades on its curve now.',
        ceilingBps: ceiling,
        lines: [platformLine(P, platformWho), ...creatorLines(C, splits, { who: creatorWho })],
      }),
      poolSection('Every pool buy and sell', market?.graduated ? 'This coin trades in its pool now.' : 'Once this coin moves to its pool.'),
    )
  }

  const earned = []
  if (creatorEarnedAtomic !== null && C > 0n) {
    earned.push({ label: 'Paid to the creator so far', value: `${xmrText(creatorEarnedAtomic)} XMR`, note: 'From past trades only.' })
  }
  return {
    kind: 'market',
    title: context === 'pool' ? 'Fees in this pool' : 'Fees on this coin',
    sections,
    locked: {
      text: 'Locked when this coin was created. These fees can never change for it, not even by the operator.',
      hash: market?.metadataHash || '',
      hashLabel: 'Terms hash (signed into every receipt)',
    },
    earned,
    network: NETWORK_NOTE,
  }
}

/**
 * A coin-coin pair from GET /api/pair or /api/pairs (pairs.js view): one
 * section per coin sold. `mine` adds this position's LP fees so far.
 */
export function pairFeeBreakdown(view, { mine = null } = {}) {
  const fees = view?.fees ?? {}
  const kind = fees.kind ?? (big(view?.lpBps) > 0n ? 'fixed' : 'none')
  const lpTerms = view?.terms?.lpFee ?? null
  const ceiling = big(view?.terms?.capBps ?? CEILING_BPS)
  const side = (symbol, terms, d) => {
    d = d ?? {}
    const P = big(d.platformBps ?? terms?.platformBps)
    const C = big(d.creatorBps ?? terms?.creatorBps)
    const base = big(d.baseFeeBps)
    const variable = big(d.variableFeeBps)
    const lpNow = big(d.lpFeeBps ?? base + variable)
    const lpMax = big(d.maxLpFeeBps ?? lpNow)
    const declared = terms?.creatorDeclaredBps !== undefined ? big(terms.creatorDeclaredBps) : null
    const lines = [
      platformLine(P, `jamtis, taken in ${symbol} units and sold into ${symbol}\u2019s XMR pool.`),
      ...creatorLines(C, terms?.splits ?? {}, {
        who: `${symbol}\u2019s creator and holder rewards, split as ${symbol}\u2019s creator chose at launch.`,
        clampNote: declared !== null && declared !== C ? `${symbol}\u2019s own creator\u2019s share is ${pctText(declared)}; in this pool it is ${pctText(C)} so the total fits within ${pctText(ceiling)}.` : '',
      }),
    ]
    if (kind === 'dynamic') {
      const varMax = lpMax - base
      const atMost = varMax > 0n && variable >= varMax
      lines.push(
        { id: 'lp', part: 'lp', label: 'LP fee, kept in this pool', bps: lpNow, maxBps: lpMax, inTotal: true, who: 'This pool\u2019s liquidity providers. It stays in the pool, so each share holds more units.' },
        { id: 'lp-base', parent: 'lp', part: 'lp', label: 'Base', bps: base, sub: true, inTotal: false, who: 'Fixed when the pair was created.' },
        {
          id: 'lp-variable',
          parent: 'lp',
          part: 'lpvar',
          label: 'For recent price moves, now',
          bps: variable,
          maxBps: varMax,
          sub: true,
          inTotal: false,
          atMost,
          who:
            varMax <= 0n
              ? `None: the platform fee, the creator\u2019s share and the base already fill the ${pctText(ceiling)} ceiling.`
              : atMost
                ? `At its most right now (${pctText(varMax)}). It falls back as blocks pass without big moves.`
                : `Can reach ${pctText(varMax)}. It rises after large price moves and falls back over blocks.`,
        },
      )
    } else if (kind === 'fixed') {
      lines.push({ id: 'lp', part: 'lp', label: 'LP cut, kept in this pool', bps: lpNow, inTotal: true, who: 'This pool\u2019s liquidity providers. A fixed cut locked when the pair was created.' })
    } else {
      lines.push({ id: 'lp', part: 'lp', label: 'LP fee', bps: 0n, inTotal: true, who: 'None: nothing stays in this pair. It was created before pairs had an LP fee.' })
    }
    return section({
      id: `sell-${symbol}`,
      title: `When ${symbol} is sold into this pool`,
      sub: 'Fees are taken in the coin sold.',
      lines,
      ceilingBps: ceiling,
      maxTotalBps: d.maxTotalBps !== undefined ? big(d.maxTotalBps) : null,
    })
  }
  const a = view?.symbolA || 'A'
  const b = view?.symbolB || 'B'
  const earned = []
  const kept = fees.lpFeeUnitsKept
  if (kept && kind !== 'none') {
    earned.push({ label: 'LP fees kept in this pool so far', value: `${unitsText(kept.a)} ${a} + ${unitsText(kept.b)} ${b}`, note: 'From past swaps only, in units of each coin.' })
  }
  if (mine) {
    earned.push({ label: 'Your share of LP fees so far', value: `${unitsText(mine.feesEarnedA)} ${a} + ${unitsText(mine.feesEarnedB)} ${b}`, note: 'From past swaps only. Already inside your position; it comes out with it.' })
  }
  return {
    kind: 'pair',
    title: `Fees in ${a} / ${b}`,
    sections: [side(a, view?.terms?.a, fees.sellA), side(b, view?.terms?.b, fees.sellB)],
    locked: {
      text: lpTerms
        ? `Locked when this pair was created and never change. The LP fee is a base of ${pctText(lpTerms.baseFeeBps)} plus a part for recent price moves of at most ${pctText(lpTerms.variableCapBps)}; everything together never goes above ${pctText(ceiling)}.`
        : 'Locked when this pair was created and never change.',
      hash: view?.termsHash || '',
      hashLabel: 'Terms hash',
    },
    earned,
    network: NETWORK_NOTE,
  }
}

/** A Liquid NFT collection from GET /api/collection/:id (characters.js collectionView). */
export function collectionFeeBreakdown(c) {
  const r = c?.fees?.resale ?? {}
  const m = c?.fees?.mint ?? {}
  const ceiling = big(r.ceilingBps ?? CEILING_BPS)
  const amount = (v) => (v === undefined ? '' : ` ${xmrText(v)} XMR of each mint.`)
  const resale = section({
    id: 'resale',
    title: 'Every resale',
    sub: 'Paid out of the sale price; the seller gets the rest.',
    ceilingBps: ceiling,
    lines: [
      platformLine(big(r.platformBps), 'jamtis. Rounding also goes here.'),
      { id: 'royalty', part: 'creator', label: 'Creator royalty', bps: big(r.creatorRoyaltyBps), inTotal: true, who: 'The collection\u2019s creator.' },
      { id: 'collector', part: 'collector', label: 'Collector rewards', bps: big(r.collectorRewardsBps), inTotal: true, who: 'Everyone holding another NFT of this collection, split equally.' },
    ],
  })
  const mint = section({
    id: 'mint',
    title: 'Every mint',
    sub: 'The mint price itself, split three ways. Not a fee on top, and not under the resale ceiling.',
    ceilingBps: null,
    lines: [
      { id: 'backing', part: 'backing', label: 'Backing', bps: big(m.backingBps), inTotal: true, who: `Locked to the new NFT forever.${amount(m.backingAtomic)}` },
      { id: 'mint-creator', part: 'creator', label: 'To the creator', bps: big(m.creatorBps), inTotal: true, who: `The collection\u2019s creator.${amount(m.creatorAtomic)}` },
      platformLine(big(m.platformBps), `jamtis, plus rounding.${amount(m.platformAtomic)}`),
    ],
  })
  return {
    kind: 'collection',
    title: 'Fees in this collection',
    sections: [resale, mint],
    locked: {
      text: 'Locked when this collection was created. Its terms never change.',
      hash: c?.termsHash || '',
      hashLabel: 'Terms hash (named in every receipt)',
    },
    earned: [],
    network: NETWORK_NOTE,
  }
}

/**
 * The short line on the closed panel: the total against the ceiling. With
 * several sections (curve and pool, or each coin of a pair) it gives the range.
 */
export function summaryText(model) {
  const capped = model.sections.filter((x) => x.ceilingBps !== null)
  const list = capped.length ? capped : model.sections.slice(0, 1)
  if (!list.length) return ''
  const lo = list.reduce((m, s) => (s.totalBps < m ? s.totalBps : m), list[0].totalBps)
  const hi = list.reduce((m, s) => (s.totalBps > m ? s.totalBps : m), list[0].totalBps)
  const most = list.reduce((m, s) => (s.maxTotalBps > m ? s.maxTotalBps : m), hi)
  const now = lo === hi ? `${pctText(hi)} in all` : `${pctText(lo)} to ${pctText(hi)} in all`
  const more = most > hi ? `${lo === hi ? ',' : ' now,'} at most ${pctText(most)}` : ''
  const cap = list[0].ceilingBps
  return cap === null ? now : `${now}${more} \u00b7 ceiling ${pctText(cap)}`
}

// ------------------------------------------------------------------- DOM

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue
    if (k === 'class') node.className = v
    else if (k === 'text') node.textContent = v
    else node.setAttribute(k, v)
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue
    node.append(c instanceof Node ? c : document.createTextNode(String(c)))
  }
  return node
}

let seq = 0

const width = (bps, cap) => `${Math.min(100, (Number(bps) / Number(cap)) * 100).toFixed(3)}%`

function barNode(s) {
  if (s.ceilingBps === null) return null
  const cap = s.ceilingBps > 0n ? s.ceilingBps : CEILING_BPS
  const room = s.maxTotalBps - s.totalBps
  const parts = s.bar.map((p) => `${p.label} ${pctText(p.bps)}`).join(', ')
  const label = `${pctText(s.totalBps)} in all${room > 0n ? `, at most ${pctText(s.maxTotalBps)}` : ''}, of a ${pctText(cap)} ceiling: ${parts || 'no fee'}.`
  return h(
    'div',
    { class: 'fp-meter' },
    h(
      'div',
      { class: 'fp-bar', role: 'img', 'aria-label': label },
      ...s.bar.map((p) => h('i', { class: `fp-seg fp-${p.part}`, style: `width:${width(p.bps, cap)}` })),
      room > 0n ? h('i', { class: 'fp-seg fp-room', style: `width:${width(room, cap)}` }) : null,
    ),
    h(
      'p',
      { class: 'fp-total' },
      h('b', { text: `${pctText(s.totalBps)} in all` }),
      room > 0n ? ` now, at most ${pctText(s.maxTotalBps)}` : '',
      h('span', { class: 'fp-cap', text: `ceiling ${pctText(cap)}` }),
    ),
    room > 0n ? h('p', { class: 'fp-subt', text: 'The outlined part is how far the LP fee can still rise after big price moves.' }) : null,
    s.overCeiling ? h('p', { class: 'fp-warn', role: 'alert', text: `These terms add up to more than the ${pctText(cap)} ceiling. That should never happen: please tell the team.` }) : null,
  )
}

function lineNode(l) {
  const value = l.maxBps !== undefined && l.maxBps > l.bps ? `${pctText(l.bps)} now \u00b7 up to ${pctText(l.maxBps)}` : pctText(l.bps)
  return h(
    'li',
    { class: `fp-line${l.sub ? ' fp-sub' : ''}${l.bps === 0n && !l.sub ? ' fp-zero' : ''}` },
    h('span', { class: 'fp-k' }, h('i', { class: `fp-dot fp-${l.part}`, 'aria-hidden': 'true' }), l.label),
    h('span', { class: 'fp-v', text: value }),
    l.who ? h('span', { class: 'fp-who', text: l.who }) : null,
    l.note ? h('span', { class: 'fp-note', text: l.note }) : null,
  )
}

function bodyNodes(model, { intro = '' } = {}) {
  const out = []
  if (intro) out.push(h('p', { class: 'fp-intro', text: intro }))
  for (const s of model.sections) {
    out.push(
      h(
        'section',
        { class: 'fp-section', 'aria-label': s.title },
        h('h3', { class: 'fp-h', text: s.title }),
        s.sub ? h('p', { class: 'fp-subt', text: s.sub }) : null,
        barNode(s),
        h('ul', { class: 'fp-lines' }, ...s.lines.map(lineNode)),
        s.note ? h('p', { class: 'fp-subt', text: s.note }) : null,
      ),
    )
  }
  if (model.earned.length) {
    out.push(
      h(
        'div',
        { class: 'fp-earned' },
        h('h3', { class: 'fp-h', text: 'Earned so far' }),
        h('dl', {}, ...model.earned.map((e) => h('div', {}, h('dt', { text: e.label }), h('dd', { text: e.value }), e.note ? h('dd', { class: 'fp-who', text: e.note }) : null))),
      ),
    )
  }
  if (model.locked) {
    out.push(
      h(
        'div',
        { class: 'fp-locked' },
        h('p', { text: model.locked.text }),
        model.locked.hash ? h('p', { class: 'fp-hash' }, h('span', { text: model.locked.hashLabel }), h('code', { text: model.locked.hash })) : null,
      ),
    )
  }
  out.push(h('p', { class: 'fp-network', text: model.network }))
  return out
}

/**
 * A disclosure: a button (aria-expanded) that shows or hides the breakdown.
 * `open` sets the first state. `intro` is an optional served sentence.
 */
export function feePanel(model, { open = false, intro = '', title = model.title } = {}) {
  return disclosure({ title, summary: summaryText(model), open, fill: (body) => body.replaceChildren(...bodyNodes(model, { intro })) })
}

/**
 * Same, but the terms are read only when it is first opened. `load` resolves
 * to a model. Used where a row has an id and not the terms (Positions).
 */
export function lazyFeePanel({ title = 'Fees', summary = 'Show what each trade pays', load }) {
  let done = false
  return disclosure({
    title,
    summary,
    open: false,
    fill: async (body, setSummary) => {
      if (done) return
      done = true
      body.replaceChildren(h('p', { class: 'fp-subt', text: 'Loading the locked terms\u2026' }))
      try {
        const model = await load()
        body.replaceChildren(...bodyNodes(model))
        setSummary(summaryText(model))
      } catch (err) {
        done = false
        body.replaceChildren(h('p', { class: 'fp-warn', role: 'alert', text: `Could not read the fees: ${err?.message ?? err}. Close and open this again to retry.` }))
      }
    },
  })
}

function disclosure({ title, summary, open, fill }) {
  const id = `fp-${++seq}`
  const sum = h('span', { class: 'fp-sum', text: summary })
  const btn = h(
    'button',
    { type: 'button', class: 'fp-toggle', 'aria-expanded': String(Boolean(open)), 'aria-controls': id },
    h('span', { class: 'fp-title', text: title }),
    sum,
    h('span', { class: 'fp-chev', 'aria-hidden': 'true' }),
  )
  const body = h('div', { class: 'fp-body', id, hidden: open ? null : '' })
  const setSummary = (t) => (sum.textContent = t)
  let filled = false
  const ensure = () => {
    if (filled) return
    filled = true
    Promise.resolve(fill(body, setSummary)).catch(() => {})
  }
  if (open) ensure()
  btn.addEventListener('click', () => {
    const show = body.hidden
    body.hidden = !show
    btn.setAttribute('aria-expanded', String(show))
    if (show) {
      if (!filled || body.querySelector('.fp-warn[role="alert"]')) {
        filled = false
        ensure()
      }
    }
  })
  return h('div', { class: 'fp' }, btn, body)
}

// --------------------------------------------------------------- loaders

async function read(path) {
  const res = await fetch(path)
  const body = await res.json().catch(() => null)
  if (!res.ok || !body || body.success === false) throw new Error(body?.error ?? `HTTP ${res.status}`)
  return body.data
}

/** Loaders for lazyFeePanel from public reads. */
export const feeLoaders = {
  market: (assetId, opts = {}) => async () => marketFeeBreakdown(await read(`/api/token?asset=${encodeURIComponent(assetId)}`), opts),
  pair: (pairId, opts = {}) => async () => pairFeeBreakdown(await read(`/api/pair?pair=${encodeURIComponent(pairId)}`), opts),
  collection: (collectionId) => async () => collectionFeeBreakdown(await read(`/api/collection/${encodeURIComponent(collectionId)}`)),
}
