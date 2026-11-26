import { $, el, mountBanner } from './core.js'

const info = await mountBanner()

const LABELS = {
  'fees.platformBps': ['Platform fee, every trade', 'bps'],
  'fees.maxTotalBps': ['Most any trade can cost in fees', 'bps'],
  'fees.creatorMaxBps': ['Most a creator may add on a curve trade', 'bps'],
  'fees.poolLpBps': ['Fixed LP cut new coins lock on pool trades (0: none; the dynamic LP fee below replaces it)', 'bps'],
  // The dynamic LP fee of new launchpad pools (docs/liquidity-pool-fees.md).
  'poolLpFee.mode': ['LP fee of new coins\u2019 pools (dynamic: a base the creator picks plus a part for recent price moves, kept in the pool; curve trades never pay it)', 'text'],
  'poolLpFee.baseTiersBps': ['Base LP fees a creator may pick (bps)', 'text'],
  'poolLpFee.defaultBaseBps': ['Standard base LP fee', 'bps'],
  'poolLpFee.variableControl': ['Variable LP fee control A (A x volatility\u00b2 / 1e8 bps)', 'text'],
  'poolLpFee.controlMax': ['Largest control a pool may lock', 'text'],
  'poolLpFee.variableCapBps': ['Most the variable LP fee can add', 'bps'],
  'poolLpFee.variableCapMaxBps': ['Largest variable cap a pool may lock', 'bps'],
  'poolLpFee.halfLifeBlocks': ['How fast the variable part fades (half-life)', 'blocks'],
  'poolLpFee.halfLifeMinBlocks': ['Shortest half-life a pool may lock', 'blocks'],
  'poolLpFee.halfLifeMaxBlocks': ['Longest half-life a pool may lock', 'blocks'],
  'poolLpFee.filterBlocks': ['Blocks whose trades share one price reference', 'blocks'],
  'poolLpFee.filterMaxBlocks': ['Longest filter period a pool may lock', 'blocks'],
  'poolLpFee.maxVolatilityBps': ['Volatility cap (log-price move)', 'bps'],
  'fees.poolCreatorMaxBps': ["Most a creator's share can be on a pool trade", 'bps'],
  'fees.terminalBps': ['Terminal fee on trades placed through the terminal, on top of the pad fee', 'bps'],
  'graduation.reserveAtomic': ['Curve reserve at which a new coin moves to its trading pool', 'xmr'],
  'fees.defaultCreatorBps': ["Standard creator's share for a new coin", 'bps'],
  'fees.createFeeAtomic': ['Create fee', 'xmr'],
  'fees.createFeeWaivers': ['Creator keys exempt from the create fee', 'list'],
  'fees.referralPlatformShareBps': ["Referrer's share of the platform fee", 'bps'],
  'fees.referralCreateShareBps': ["Referrer's share of the create fee", 'bps'],
  'exitFee.method': ['How the exit fee is priced', 'text'],
  'exitFee.floorAtomic': ['Exit fee floor', 'xmr'],
  'exitFee.fallbackAtomic': ['Exit fee when no live price exists', 'xmr'],
  'exitFee.ceilingAtomic': ['Exit fee ceiling', 'xmr'],
  'exitFee.marginBps': ['Exit fee margin', 'bps'],
  'exitFee.payoutTxBytes': ['Payout size used to price exits', 'bytes'],
  'confirmations.fill': ['Confirmations before a buy fills', 'blocks'],
  'confirmations.sell': ['Confirmations before a note can be sold', 'blocks'],
  'caps.maxOrderAtomic': ['Per-order cap', 'cap'],
  'caps.maxMarketLiabilitiesAtomic': ['Per-coin cap', 'cap'],
  'caps.maxBookLiabilitiesAtomic': ['Book-wide cap', 'cap'],
  'custody.vault': ['Multisig vault', 'text'],
  'custody.vaultAddress': ['Vault address', 'text'],
  'custody.floatBps': ['Hot wallet float, part of what is owed', 'bps'],
  'custody.floatMinAtomic': ['Hot wallet minimum float', 'xmr'],
  'custody.sweepAboveBps': ['Sweep to the vault above', 'bps'],
  'custody.refillBelowBps': ['Refill from the vault below', 'bps'],
  'allowlist.mode': ['Team-only allowlist', 'text'],
  'notice.hours': ['Notice before a change that costs you', 'hours'],
  network: ['Network', 'text'],
}

const ATOMIC = 1_000_000_000_000n
const xmrText = (v) => {
  const a = BigInt(v)
  const whole = a / ATOMIC
  const frac = (a % ATOMIC).toString().padStart(12, '0').replace(/0+$/, '')
  return `${whole}${frac ? `.${frac}` : ''} XMR`
}

function show(field, value) {
  const unit = LABELS[field]?.[1] ?? 'text'
  if (value === null || value === undefined) return '(none)'
  const v = String(value)
  if (unit === 'bps') return `${Number(v) / 100}%`
  if (unit === 'xmr') return xmrText(v)
  if (unit === 'cap') return v === '0' ? 'no cap' : xmrText(v)
  if (unit === 'blocks') return `${v} blocks (about ${Number(v) * 2} min)`
  if (unit === 'hours') return `${v} hours`
  if (unit === 'bytes') return `${v} bytes`
  if (unit === 'list') return v === '' ? 'none' : `${v.split(',').length} key(s): ${v}`
  return v === '' ? '(none)' : v
}

const flatten = (rules, prefix = '') =>
  Object.entries(rules ?? {}).flatMap(([k, v]) => {
    const path = prefix ? `${prefix}.${k}` : k
    if (Array.isArray(v)) return [[path, v.join(',')]]
    if (v && typeof v === 'object') return flatten(v, path)
    return [[path, String(v)]]
  })

const table = (rows) =>
  el(
    'table',
    { class: 'kv' },
    el('tbody', {}, rows.map(([k, v]) => el('tr', {}, el('th', { scope: 'row', text: k }), el('td', { text: v })))),
  )

const when = (ms) => new Date(ms).toLocaleString()

function countdown(node, effectiveAt) {
  const tick = () => {
    const left = Math.max(0, effectiveAt - Date.now())
    const h = Math.floor(left / 3_600_000)
    const m = Math.floor((left % 3_600_000) / 60_000)
    const s = Math.floor((left % 60_000) / 1000)
    node.textContent = left === 0 ? 'now (on the next tick)' : `in ${h}h ${m}m ${s}s`
  }
  tick()
  setInterval(tick, 1000)
}

$('#origin').textContent = location.origin
try {
  const res = await fetch('/rules.json', { cache: 'no-store' })
  if (!res.ok) throw new Error(`the book answered ${res.status}`)
  const doc = await res.json()
  const active = doc.active
  $('#state').replaceChildren(
    el('p', {}, `Version ${active.version}, in force since ${when(active.effectiveAt)}. Signed by operator key `, el('code', { text: doc.operatorPk })),
  )
  $('#active').replaceChildren(
    table(flatten(active.rules).map(([k, v]) => [LABELS[k]?.[0] ?? k, show(k, v)])),
    el(
      'p',
      { class: 'muted' },
      `Allowlist right now: ${doc.live?.allowlist?.enabled ? `on, ${doc.live.allowlist.keys} key(s), ${doc.live.allowlist.addresses} address(es)` : 'off'}. `,
      'A halt (kill switch) is not a rule: it stops new money in at once and never stops exits.',
    ),
    // Owner decision 2026-10-20: disclosed beside the LP fee rules.
    active.rules?.poolLpFee
      ? el('p', { class: 'muted' }, 'The team\u2019s seed liquidity in a coin\u2019s pool earns the same LP fee as anyone else\u2019s, by its shares. Coins created before the LP fee was in force keep the terms they locked.')
      : '',
    // Not a rule either: when the vault's key holders last swapped multisig
    // info, as the operator signed it. Shown beside the vault address above.
    info?.custody?.enabled
      ? el(
          'p',
          { class: 'muted' },
          `Vault last multisig sync: ${info.custody.lastMultisigSync ? when(info.custody.lastMultisigSync.at) : 'never attested'} (signed operator statement; see `,
          el('a', { href: '/reserves.html', text: 'Reserves' }),
          ').',
        )
      : '',
  )
  if (doc.pending) {
    const p = doc.pending
    const left = el('strong')
    $('#pending-panel').hidden = false
    $('#pending').replaceChildren(
      el('p', {}, `Version ${p.version} takes effect `, left, ` (${when(p.effectiveAt)}). Until then the rules above stay in force, and you can exit under them.`),
      el(
        'ul',
        {},
        p.changes.map((c) =>
          el('li', {}, `${LABELS[c.field]?.[0] ?? c.field}: ${show(c.field, c.from)} → ${show(c.field, c.to)}`, c.class === 'risk' ? ' (costs you more or adds risk)' : ''),
        ),
      ),
    )
    countdown(left, p.effectiveAt)
  }
  $('#history').replaceChildren(
    el(
      'ol',
      { reversed: '' },
      [...doc.history].reverse().map((r) =>
        el(
          'li',
          {},
          el('a', { href: `/rules.json?version=${r.version}`, text: `v${r.version}` }),
          ` ${r.kind}, published ${when(r.publishedAt)}, effective ${when(r.effectiveAt)}`,
          r.changes?.length ? `: ${r.changes.map((c) => `${LABELS[c.field]?.[0] ?? c.field} ${show(c.field, c.from)} → ${show(c.field, c.to)}`).join('; ')}` : '',
        ),
      ),
    ),
  )
} catch (err) {
  $('#state').replaceChildren(el('p', { class: 'status status-bad' }, `The rules could not be loaded: ${err.message}`))
}
