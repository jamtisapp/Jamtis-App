// Site chrome shared by every page: five primary destinations, one More sheet,
// and a top bar carrying the live reserve pill.
//
// Every page still ships its own plain <header class="top"> with links, so the
// site works with this script blocked; this file swaps that header for the app
// shell. Nothing here touches money: it only reads /api/health.

import { api } from './core.js'
import { SOL_ORIGIN } from './sides.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const PATHS = {
  home: 'M3 11l9-7 9 7 M5 9.5V20h5v-6h4v6h5V9.5',
  spend: 'M5 8h14l-1 12H6z M9 8V6a3 3 0 0 1 6 0v2',
  market: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  terminal: 'M3 3v18h18 M7 15l4-5 3 3 6-7',
  create: 'M12 4v16 M4 12h16',
  wallet: 'M3 6h17v14H3z M3 6V3h14v3 M16 11h5v5h-5z',
  positions: 'M4 20V10 M10 20V4 M16 20v-7 M21 20H3',
  directory: 'M9 6h12 M9 12h12 M9 18h12 M4 6h.01 M4 12h.01 M4 18h.01',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z M9 12l2 2 4-4',
  faucet: 'M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z',
  star: 'm12 3 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z',
  nft: 'M4 4h16v16H4z M4 16l5-5 4 4 3-3 4 4 M15 9h.01',
  more: 'M4 6h16 M4 12h16 M4 18h16',
  close: 'M6 6l12 12 M18 6 6 18',
  lock: 'M6 11h12v10H6z M8 11V8a4 4 0 0 1 8 0v3 M12 15v2',
  user: 'M12 12a4 4 0 1 0 0-8a4 4 0 1 0 0 8 M4 21c1-4 4-6 8-6s7 2 8 6',
}

export function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  const attrs = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  }
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v)
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', PATHS[name] ?? PATHS.market)
  svg.append(path)
  return svg
}

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue
    if (k === 'class') node.className = v
    else if (k === 'text') node.textContent = v
    else node.setAttribute(k, v)
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c)
  return node
}

// [href, label, icon, extra paths that count as this section, capability]
const PRIMARY = [
  ['/', 'Home', 'home', ['/index.html']],
  ['/markets.html', 'Coins', 'market', ['/token.html']],
  ['/positions.html', 'Portfolio', 'positions'],
  ['/wallet.html', 'Wallet', 'wallet'],
  ['/account.html', 'Profile', 'user', [], 'accounts'],
]
const MOBILE_PRIMARY = [PRIMARY[0], PRIMARY[1], PRIMARY[2], PRIMARY[3]]
const SECONDARY = [
  ['/create.html', 'Launch', 'create', [], 'launch'],
  ['/docs.html', 'Docs', 'directory'],
  ['/changelog.html', 'Updates', 'star'],
  ['/directory.html', 'Spend XMR', 'spend'],
  ['/reserves.html', 'Proof of reserves', 'shield'],
  ['/due-diligence.html', 'Due diligence', 'shield'],
  ['/rules.html', 'Rules and fees', 'lock', ['/rules']],
  ['/security.html', 'Security', 'lock', [], 'accounts'],
  ['/nfts.html', 'Liquid NFTs', 'nft', ['/collection.html', '/nft.html', '/nft-create.html'], 'liquidNfts'],
  ['/faucet.html', 'Get test XMR', 'faucet', [], 'testNetwork'],
  ['/api/health', 'Server health (JSON)', 'shield'],
]

const here = location.pathname === '' ? '/' : location.pathname
// Pages whose first <h2> is the visible page title.
const TITLED = new Set(['/create.html', '/wallet.html', '/directory.html', '/reserves.html', '/faucet.html', '/markets.html', '/rules.html', '/rules'])
const isCurrent = ([href, , , also = []]) => here === href || also.includes(here)

function navLink(item, cls) {
  const [href, label, key, , capability] = item
  const a = h('a', { class: cls, href, title: label }, icon(key), h('span', { text: label }))
  if (capability) {
    a.dataset.capability = capability
    a.hidden = true
  }
  if (isCurrent(item)) a.setAttribute('aria-current', 'page')
  return a
}

function brand(cls) {
  return h(
    'a',
    { class: cls, href: '/', 'aria-label': 'jamtis home' },
    h('img', { src: '/assets/jamtis-mark.svg', width: '26', height: '26', alt: '' }),
    h('span', { class: 'xp-brand-name' }, h('b', { text: 'jamtis' }), h('small', { text: '· Monero side' })),
  )
}

function moreButton(sheet, cls) {
  const current = SECONDARY.some(isCurrent)
  const button = h(
    'button',
    { class: cls, type: 'button', 'aria-haspopup': 'dialog', 'aria-controls': 'xp-more-sheet', 'aria-current': current ? 'page' : null },
    icon('more'),
    h('span', { text: 'More' }),
  )
  button.addEventListener('click', () => openSheet(sheet, button))
  return button
}

function sidebar(sheet) {
  // Desktop shows every page at once; only the phone tab bar needs "More".
  const nav = h(
    'nav',
    { class: 'xp-nav', 'aria-label': 'Primary' },
    PRIMARY.map((i) => navLink(i, 'xp-nav-item')),
    h('hr', { class: 'xp-nav-rule', 'aria-hidden': 'true' }),
    SECONDARY.map((i) => navLink(i, 'xp-nav-item xp-nav-sub')),
  )
  const bottom = h(
    'div',
    { class: 'xp-side-bottom' },
    h('p', { text: 'Private by default. Provable on demand.' }),
  )
  return h('aside', { class: 'xp-sidebar' }, brand('xp-brand'), nav, bottom)
}

function tabbar(sheet) {
  return h('nav', { class: 'xp-tabbar', 'aria-label': 'Mobile pages' }, MOBILE_PRIMARY.map((i) => navLink(i, 'xp-tab')), moreButton(sheet, 'xp-tab'))
}

function moreSheet() {
  const close = h('button', { class: 'xp-icon-btn', type: 'button', 'aria-label': 'Close' }, icon('close'))
  const list = h(
    'div',
    { class: 'xp-sheet-list' },
    [PRIMARY[4], ...SECONDARY].map((i) => navLink(i, 'xp-sheet-item')),
  )
  const sheet = h(
    'dialog',
    { class: 'xp-sheet', id: 'xp-more-sheet', 'aria-labelledby': 'xp-more-title' },
    h('div', { class: 'xp-sheet-head' }, h('h2', { id: 'xp-more-title', text: 'More' }), close),
    list,
  )
  close.addEventListener('click', () => sheet.close())
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) sheet.close()
  })
  // Every way a dialog closes (button, backdrop, Escape) ends here, so the
  // page behind is never left locked.
  sheet.addEventListener('close', () => lockScroll(false))
  return sheet
}

let sheetOpener = null
function openSheet(sheet, opener) {
  sheetOpener = opener
  sheet.showModal()
  lockScroll(true)
}

// ---------------------------------------------------------------- scroll lock

/**
 * Lock the page behind a sheet while it is open. Counted, so two sheets can
 * overlap; the page unlocks only when the last one closes.
 */
let locks = 0
export function lockScroll(on) {
  locks = Math.max(0, locks + (on ? 1 : -1))
  document.documentElement.classList.toggle('xp-locked', locks > 0)
}

/**
 * On a phone the keyboard covers the bottom half of the screen. When an input
 * gains focus, or the keyboard resizes the visual viewport, keep the input in
 * the middle of what is still visible.
 */
function keepFocusVisible() {
  const phone = matchMedia('(max-width: 760px)')
  const field = () => {
    const a = document.activeElement
    return a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && !/^(radio|checkbox)$/.test(a.type) ? a : null
  }
  const center = () => {
    const f = field()
    if (f && phone.matches) f.scrollIntoView({ block: 'center', behavior: 'auto' })
  }
  document.addEventListener('focusin', () => setTimeout(center, 300))
  // Safari does not apply scroll-padding when focus scrolls the page, so a
  // control reached with Tab or the keyboard's next button can land under the
  // top bar or the bottom bars. Nudge it back into the clear area.
  document.addEventListener('focusin', (e) => {
    if (!phone.matches) return
    requestAnimationFrame(() => {
      const el = e.target
      if (!(el instanceof Element) || el.closest('.xp-top, .xp-tabbar, .xp-buybar, .xp-wiznav, dialog, .xp-buysheet-open')) return
      const r = el.getBoundingClientRect()
      const top = document.querySelector('.xp-top')?.getBoundingClientRect().bottom ?? 0
      let bottom = innerHeight
      for (const bar of document.querySelectorAll('.xp-tabbar, .xp-buybar:not([hidden]), .xp-create:not([hidden]) .xp-wiznav')) {
        const b = bar.getBoundingClientRect()
        if (b.height && b.top < bottom) bottom = b.top
      }
      if (r.bottom > bottom - 8) scrollBy(0, r.bottom - bottom + 16)
      else if (r.top < top + 8) scrollBy(0, r.top - top - 16)
    })
  })
  globalThis.visualViewport?.addEventListener('resize', () => {
    if (field()) center()
  })
}

// ---------------------------------------------------------------- reserve pill

const pill = h('a', { class: 'xp-reserve', href: '/reserves.html', 'data-state': 'loading' })
const netChip = h('span', { class: 'xp-net', hidden: '' })

const dot = () => h('i', { class: 'xp-dot', 'aria-hidden': 'true' })

function fmt(atomic) {
  // Three decimals is enough to read a reserve at a glance; the exact figures
  // are one tap away on the reserves page.
  const v = BigInt(atomic)
  const whole = v / 1_000_000_000_000n
  const frac = ((v % 1_000_000_000_000n) / 1_000_000_000n).toString().padStart(3, '0').replace(/0+$/, '')
  if (v > 0n && whole === 0n && !frac) return '<0.001'
  return `${whole.toLocaleString('en-US')}${frac ? `.${frac}` : ''}`
}

function paintPill(state, parts, label) {
  pill.dataset.state = state
  pill.replaceChildren(...parts)
  pill.setAttribute('aria-label', label)
  pill.title = label
}

async function refreshReserve() {
  let info
  try {
    info = await api.health()
  } catch {
    paintPill('bad', [dot(), h('span', { text: 'Book unreachable' })], 'The book is unreachable, so the reserve cannot be shown. Open proof of reserves.')
    return
  }
  showCapabilities(info)
  showAccountLinks(info)
  const sim = info.simulated === true
  const test = info.network === 'stagenet' || info.network === 'testnet'
  netChip.hidden = !(sim || test)
  netChip.dataset.kind = sim ? 'sim' : 'test'
  netChip.textContent = sim ? 'Simulated · no real XMR' : `${info.network} · test money`
  pill.toggleAttribute('data-sim', sim)

  const s = info.solvency
  if (!s || s.heldAtomic === undefined || s.requiredAtomic === undefined || s.heldAtomic === null) {
    // An unknown is never shown as a reassuring number.
    paintPill('unknown', [dot(), h('span', { text: 'Reserve unknown' })], 'This server cannot read its reserve right now. Open proof of reserves for details.')
    return
  }
  const held = BigInt(s.heldAtomic)
  const owed = BigInt(s.requiredAtomic)
  const covered = s.solvent === true && held >= owed
  const verdict = covered ? 'Covered' : `Short ${fmt(owed - held)}`
  paintPill(
    covered ? 'good' : 'bad',
    [
      sim ? h('em', { class: 'xp-sim', text: 'SIM' }) : null,
      h('span', { class: 'xp-k xp-k1', text: 'Reserve' }),
      h('b', { class: 'xp-v1', text: `${fmt(held)} XMR` }),
      h('span', { class: 'xp-sep', 'aria-hidden': 'true', text: '·' }),
      h('span', { class: 'xp-k xp-k2', text: 'Owed' }),
      h('b', { class: 'xp-v2', text: `${fmt(owed)} XMR` }),
      h('span', { class: 'xp-sep', 'aria-hidden': 'true', text: '·' }),
      h('span', { class: 'xp-state' }, dot(), h('strong', { class: 'xp-verdict', text: verdict })),
    ].filter(Boolean),
    `${sim ? 'Simulated wallet. ' : ''}Reserve ${fmt(held)} XMR, owed ${fmt(owed)} XMR: ${covered ? 'covered' : `short by ${fmt(owed - held)} XMR`}. ` +
      'This is the live wallet balance this server reports. Open proof of reserves for the signed proof.',
  )
}

function setCapability(name, available) {
  for (const node of document.querySelectorAll(`[data-capability="${name}"]`)) node.hidden = available !== true
}

function showCapabilities(info) {
  setCapability('launch', info?.safety?.newMoneyIn === 'open' && Boolean(info?.modes?.venue && info?.modes?.settlement && info?.modes?.fill))
  setCapability('trade', info?.terminalBps !== undefined && info?.terminalBps !== null)
  setCapability('liquidNfts', info?.liquidNfts?.enabled === true)
  setCapability('testNetwork', info?.simulated === true || info?.network === 'stagenet' || info?.network === 'testnet')
  setCapability('accounts', info?.accounts?.enabled === true)
}

// Sign-in and the Security page appear only on a book that has accounts
// switched on; off, /api/health says so and nothing here changes.
let accountShown = false
async function showAccountLinks(info) {
  if (accountShown || info?.accounts?.enabled !== true) return
  accountShown = true
  let signedIn = false
  try {
    signedIn = (await fetch('/api/account/me', { credentials: 'same-origin' })).ok
  } catch {
    /* signed-out look */
  }
  const label = signedIn ? 'Account' : 'Sign in'
  const a = h('a', { class: 'xp-btn xp-btn-soft xp-signin', href: '/account.html', 'aria-label': label }, icon('user'), h('span', { class: 'xp-hide-xs', text: label }))
  if (here === '/account.html') a.setAttribute('aria-current', 'page')
  document.querySelector('.xp-top-actions')?.prepend(a)
}

// ---------------------------------------------------------------- your money
// The top bar shows YOUR numbers: XMR balance, coins held (at the current
// price), and referral and creator rewards waiting to be claimed. The
// platform's reserve proof moves to the footer.

const mine = h('div', { class: 'xp-mine', 'aria-label': 'Your balance and rewards', hidden: '' })

function mineChip(href, label, value, { accent = false, title = '' } = {}) {
  return h('a', { class: `xp-mine-chip${accent ? ' xp-mine-hot' : ''}`, href, title: title || label }, h('span', { class: 'xp-k', text: label }), h('b', { text: value }))
}

async function refreshMine() {
  // Visitors who never made a key see nothing here, and nothing is created.
  let core
  try {
    core = await import('./core.js')
  } catch {
    return
  }
  if (!localStorage.getItem('xmrpad.seed.v1')) {
    mine.replaceChildren(h('a', { class: 'xp-mine-chip', href: '/wallet.html' }, h('span', { class: 'xp-k', text: 'Balance' }), h('b', { text: '0 XMR' })))
    mine.hidden = false
    return
  }
  let keys
  try {
    keys = await core.ownedKeys()
  } catch {
    return
  }
  const balanceKey = keys.find((k) => k.role === 'balance')
  const [bal, pos] = await Promise.all([
    balanceKey ? fetch(`/api/balance?pk=${core.hex(balanceKey.publicKey)}`).then((r) => r.json()).then((j) => j.data).catch(() => null) : null,
    core.api.positions(keys.map((k) => core.hex(k.publicKey))).catch(() => null),
  ])
  const t = pos?.totals ?? {}
  const n = (v) => BigInt(v ?? 0)
  const chips = [mineChip('/wallet.html', 'Balance', `${fmt(n(bal?.balanceAtomic))} XMR`, { title: 'Your XMR balance. Open your wallet.' })]
  chips.push(mineChip('/positions.html', 'Coins', `${fmt(n(t.positionsValueAtomic))} XMR`, { title: `${pos?.tokenHoldings?.length ?? 0} coins held, valued at the current price before fees. Open your portfolio.` }))
  if (n(t.referralAtomic) > 0n) chips.push(mineChip('/wallet.html#refhead', 'Referrals', `${fmt(n(t.referralAtomic))} XMR`, { accent: true, title: 'Referral rewards ready to claim. Tap to claim.' }))
  if (n(t.creatorAtomic) > 0n) chips.push(mineChip('/positions.html#claimhead', 'Creator', `${fmt(n(t.creatorAtomic))} XMR`, { accent: true, title: 'Creator rewards from your coins, ready to claim. Tap to claim.' }))
  mine.replaceChildren(...chips)
  mine.hidden = false
}

const footReserve = h('span', { class: 'xp-foot-reserve' }, pill)

// One product, two chains: the same switch
// sits in the Solana side's top bar. From the terminal it lands on the other
// side's terminal. The origin lives in js/sides.js.
function sides() {
  const solHref = `${SOL_ORIGIN}${here === '/terminal.html' ? '/terminal.html' : '/'}`
  return h(
    'nav',
    { class: 'xp-sides', 'aria-label': 'jamtis: switch side' },
    h('a', { href: here === '/terminal.html' ? '/terminal.html' : '/', 'aria-current': 'page', text: 'Monero' }),
    SOL_ORIGIN
      ? h('a', { href: solHref, text: 'Solana' })
      : h('span', { 'aria-disabled': 'true', title: 'Solana side: not linked yet', text: 'Solana' }),
  )
}

function topbar() {
  const actions = h('div', { class: 'xp-top-actions' }, sides())
  return h('header', { class: 'xp-top' }, brand('xp-top-brand'), h('div', { class: 'xp-top-trust' }, mine, netChip), actions)
}

function footer() {
  return h(
    'footer',
    { class: 'xp-footer' },
    h('div', { class: 'xp-footer-proof' }, h('span', { class: 'xp-k', text: 'Platform reserve' }), footReserve),
    h('p', {}, 'Coins here are records in our book, not tokens on the Monero chain. ', h('a', { href: '/reserves.html', text: 'Check the reserve.' })),
    h('p', { class: 'xp-footer-legal', text: 'Not affiliated with the Monero Project. Coins can go to zero. Nothing here is advice.' }),
  )
}

// jamtis is real money: one 18+ check per
// device before trading pages. Information pages stay readable without it.
const ADULT_KEY = 'moonero.adult.v1'
const OPEN_PAGES = new Set(['/docs.html', '/due-diligence.html', '/rules.html', '/reserves.html', '/changelog.html'])
function adultGate() {
  if (OPEN_PAGES.has(here)) return
  try {
    if (localStorage.getItem(ADULT_KEY) === 'yes') return
  } catch {
    return
  }
  if (typeof HTMLDialogElement !== 'function') return
  const yes = h('button', { type: 'button', class: 'primary', text: 'I am 18 or older, continue' })
  const no = h('a', { class: 'xp-gate-back', href: '/docs.html', text: 'Read the docs instead' })
  const dlg = h(
    'dialog',
    { class: 'xp-gate', 'aria-labelledby': 'xp-gate-title' },
    h('h2', { id: 'xp-gate-title', text: 'Real money ahead' }),
    h('p', { text: 'jamtis uses real Monero (XMR).' }),
    h(
      'ul',
      {},
      h('li', { text: 'You must be 18 or older, and allowed to use it where you live.' }),
      h('li', { text: 'Coins can lose all of their value. Only use what you can afford to lose.' }),
      h('li', { text: 'jamtis holds balances (custodial). Withdraw what you are not using.' }),
    ),
    h('p', {}, h('a', { href: '/due-diligence.html', text: 'Read the due diligence page' })),
    h('div', { class: 'xp-gate-actions' }, no, yes),
  )
  dlg.addEventListener('cancel', (e) => e.preventDefault())
  yes.addEventListener('click', () => {
    try {
      localStorage.setItem(ADULT_KEY, 'yes')
    } catch {}
    dlg.close()
    dlg.remove()
  })
  document.body.append(dlg)
  dlg.showModal()
  yes.focus()
}

function mount() {
  // The plain fallback header, if it is a nav header. A page whose header is
  // its own title keeps it.
  for (const head of document.querySelectorAll('header.top')) {
    if (head.querySelector('nav')) head.remove()
    else head.classList.add('xp-pagehead')
  }
  const appHead = document.querySelector('.app-head')
  if (appHead) {
    for (const n of appHead.querySelectorAll(':scope > h1, :scope > nav')) n.remove()
    // What is left is page notices; the shell's top bar is the one banner.
    appHead.setAttribute('role', 'region')
    appHead.setAttribute('aria-label', 'Notices')
  }

  // Pages wrap their content in .wrap, not <main>: give screen readers the landmark.
  const wrap = document.querySelector('.wrap')
  if (wrap && !document.querySelector('main, [role="main"]')) wrap.setAttribute('role', 'main')

  // The fallback header carried the only <h1> (the logo). Promote the page's own
  // title, or add a hidden one, so every page has exactly one level-1 heading.
  // (The coin page renders its own <h1> once the market loads, so it is left alone.)
  if (!document.querySelector('h1') && here !== '/token.html') {
    const title = TITLED.has(here) ? wrap?.querySelector('h2') : null
    if (title) {
      title.setAttribute('role', 'heading')
      title.setAttribute('aria-level', '1')
    } else {
      const name = document.title.split(/\s[—·|-]\s/)[0].trim()
      const target = document.querySelector('main, [role="main"], .wrap') ?? document.body
      target.prepend(h('h1', { class: 'sr-only', text: name }))
    }
  }

  document.body.classList.add('xp-app')
  const sheet = moreSheet()
  sheet.addEventListener('close', () => {
    sheetOpener?.focus()
    sheetOpener = null
  })
  document.body.prepend(sidebar(sheet), topbar())
  document.body.append(tabbar(sheet), sheet)

  if (!document.body.classList.contains('term-body')) {
    const host = document.querySelector('.below') ?? document.querySelector('.wrap')
    const foot = footer()
    host?.append(foot)
    // One contentinfo at most: page footnotes are plain text, and a footer that
    // ends up inside the main landmark is not a page footer either.
    for (const f of document.querySelectorAll('footer')) {
      if (f !== foot || f.closest('main, [role="main"]')) f.setAttribute('role', 'none')
    }
  }
  for (const head of document.querySelectorAll('header.xp-pagehead')) {
    if (head.closest('main, [role="main"]')) head.setAttribute('role', 'none')
  }

  if (!document.querySelector('link[rel="icon"]')) {
    document.head.append(h('link', { rel: 'icon', href: '/assets/jamtis-mark.svg', type: 'image/svg+xml' }))
  }

  keepFocusVisible()
  adultGate()
  import('./install.js').then((m) => m.mountInstall()).catch(() => {})
  // Tells the error boundary (js/boot.js) that the app's scripts are running.
  document.documentElement.setAttribute('data-app', 'ready')
  refreshReserve()
  refreshMine().catch(() => {})
  setInterval(() => {
    if (!document.hidden) refreshMine().catch(() => {})
  }, 30_000)
  setInterval(() => {
    if (!document.hidden) refreshReserve()
  }, 30_000)
}

mount()
