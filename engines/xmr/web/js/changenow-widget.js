// "Swap from SOL powered by ChangeNOW (third party)": ChangeNOW's own exchange
// widget in an iframe, with the user's deposit address next to it
// (docs/onramp.md, Phase 1). No backend: the user swaps on ChangeNOW and
// ChangeNOW sends the XMR straight to the address shown here.
//
// ChangeNOW's embed code also loads stepper-connector.js from changenow.io
// onto the host page. We do not: every script on this origin comes from this
// origin. The connector's only job is to listen for the widget's "Open modal"
// message and open stepper.html (the actual exchange steps) in a full-screen
// iframe; openStepper() below does the same from our own code, with the
// message's origin and source checked and the parameters allow-listed.
//
// Parameter names are read from ChangeNOW's own code (19 Oct 2026):
// stepper-connector.js, widget-bundle_130ee58df59892a63060.js and
// stepper-bundle_53feedcfdf4b234049c5.js. The receiving address CAN be filled
// in by URL, but not by `address`: the bundles parse `address` into
// recipientAddress, yet in Chromium the steps' "Recipient Wallet" field stayed
// empty with it. What fills it is ChangeNOW's "top-up" mode: topUpMode=true
// with topUpCurrency, topUpNetwork and topUpAddress. The steps then dispatch
// ADD_RECIPIENT_ADDRESS with topUpAddress and render the field disabled
// (`disabled: topUpMode`), so the user cannot change or mistype it; the coin
// received is fixed to topUpCurrency. Checked live, see docs/onramp.md.
//
// This file has no imports so the URL builders can be tested in Node.

export const CHANGENOW_ORIGIN = 'https://changenow.io'
export const WIDGET_URL = `${CHANGENOW_ORIGIN}/embeds/exchange-widget/v2/widget.html`
export const STEPPER_URL = `${CHANGENOW_ORIGIN}/embeds/exchange-widget/v2/stepper.html`
/** As tight as the widget allows: it runs scripts and calls its own API (scripts, same-origin), submits its forms, and opens its terms, support and ID check in a new tab (popups). */
export const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox'
/** Without a message from the frame by then, the box is treated as blocked and the new-tab link is offered. */
export const LOAD_TIMEOUT_MS = 12_000

const COLORS = { primary: 'ff6600', background: '16161a' }
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
/** Monero mainnet prefixes: standard address 18, subaddress 42 (the same table the server decodes with). */
const MAINNET_PREFIXES = new Set([18, 42])

/**
 * True only for a mainnet Monero standard address or subaddress: 95
 * characters of Monero base58 whose decoded prefix byte is 18 or 42 and whose
 * blocks all decode. ChangeNOW pays out on mainnet only, so a stagenet or
 * testnet address must never reach it. (The full checksum is checked by the
 * server, which made the address; this check is about the network.)
 */
export function isMainnetAddress(address) {
  const a = String(address ?? '')
  if (a.length !== 95) return false
  for (const ch of a) if (!ALPHABET.includes(ch)) return false
  // 8 full blocks of 11 characters (8 bytes each) and a 7-character block (5 bytes) = 69 bytes.
  let first = -1
  for (let i = 0; i < 95; i += 11) {
    const chunk = a.slice(i, i + 11)
    const size = chunk.length === 11 ? 8 : chunk.length === 7 ? 5 : -1
    if (size < 0) return false
    let num = 0n
    for (const ch of chunk) num = num * 58n + BigInt(ALPHABET.indexOf(ch))
    if (num >= 1n << BigInt(8 * size)) return false
    if (i === 0) first = Number(num >> 56n)
  }
  return MAINNET_PREFIXES.has(first)
}

/** The address to put in ChangeNOW's URL, or null: only a valid mainnet address on a real (not simulated) mainnet book. */
export function prefillAddress({ address, network, simulated }) {
  if (network !== 'mainnet' || simulated !== false) return null
  return isMainnetAddress(address) ? String(address) : null
}

const cleanLinkId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null)

/** Top-up mode: the receiving coin is fixed to XMR and the receiving address is filled in and locked. */
const topUp = (address) => (address ? { topUpMode: 'true', topUpCurrency: 'xmr', topUpNetwork: 'xmr', topUpAddress: address } : {})

function build(base, params) {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue
    q.set(k, String(v))
  }
  return `${base}?${q.toString()}`
}

/** The widget iframe's URL: SOL to XMR, dark, Monero orange, no language picker. */
export function widgetUrl({ address = null, linkId = null, amount = 1 } = {}) {
  return build(WIDGET_URL, {
    from: 'sol',
    to: 'xmr',
    amount,
    FAQ: 'false',
    logo: 'true',
    locales: 'false',
    lang: 'en-US',
    horizontal: 'false',
    darkMode: 'true',
    primaryColor: COLORS.primary,
    backgroundColor: COLORS.background,
    toTheMoon: 'false',
    link_id: cleanLinkId(linkId),
    ...topUp(address),
  })
}

/** The exchange steps opened on their own, for the new-tab link (also what a blocked iframe falls back to). */
export function fallbackUrl({ address = null, linkId = null, amount = 1 } = {}) {
  return build(STEPPER_URL, {
    from: 'sol',
    to: 'xmr',
    fromCurrency: 'sol',
    toCurrency: 'xmr',
    fromNetwork: 'sol',
    toNetwork: 'xmr',
    fromAmount: amount,
    amount,
    lang: 'en-US',
    logo: 'true',
    stepperDarkMode: 'true',
    primaryColor: COLORS.primary,
    closeButtonHidden: 'true',
    link_id: cleanLinkId(linkId),
    ...topUp(address),
  })
}

/**
 * stepper.html's URL from the widget's "Open modal" message, mapped exactly as
 * ChangeNOW's stepper-connector.js maps it, but only these keys, only plain
 * values, and our own affiliate id and address in place of whatever the
 * message carried. Top-up keys from the message are never copied.
 */
const STEPPER_KEYS = {
  fromCurrency: 'fromCurrency', toCurrency: 'toCurrency', fromNetwork: 'fromNetwork', toNetwork: 'toNetwork',
  fromAmount: 'fromAmount', amountTo: 'amountTo', rate: 'rate', mode: 'mode', activeTab: 'activeTab',
  isCheckTx: 'isCheckTx', reverse: 'isReverse', from: 'from', to: 'to', amount: 'amount', lang: 'lang', logo: 'logo',
  primaryColor: 'primaryColor', stepperDarkMode: 'stepperDarkMode', stepperBackgroundColor: 'stepperBackgroundColor',
}
export function stepperUrl(dataQuery, { address = null, linkId = null } = {}) {
  const q = dataQuery && typeof dataQuery === 'object' ? dataQuery : {}
  const params = {}
  for (const [from, to] of Object.entries(STEPPER_KEYS)) {
    const v = q[from]
    if (typeof v === 'string' ? /^[\w.,:#-]{1,64}$/.test(v) : typeof v === 'number' ? Number.isFinite(v) : typeof v === 'boolean') params[to] = v
  }
  params.stepperDarkMode = 'true'
  params.link_id = cleanLinkId(linkId)
  // Whatever the message said about top-up mode, only our own checked address goes in.
  return build(STEPPER_URL, { ...params, ...topUp(address) })
}

// ---------------------------------------------------------------- DOM

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue
    if (k === 'class') node.className = v
    else if (k === 'text') node.textContent = v
    else node.setAttribute(k, v)
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : document.createTextNode(String(c)))
  return node
}

async function copyText(text, button) {
  const old = button.textContent
  try {
    await navigator.clipboard.writeText(text)
    button.textContent = 'Copied'
  } catch {
    button.textContent = 'Copy failed: select it and copy'
  }
  setTimeout(() => (button.textContent = old), 1600)
}

const newTab = (href, text, cls) => el('a', { href, target: '_blank', rel: 'noopener noreferrer', class: cls, text })

/** The exchange steps, full screen, the way stepper-connector.js would open them. */
function openStepper(url) {
  const close = el('button', { type: 'button', class: 'cn-close', text: 'Close' })
  const frame = el('iframe', { class: 'cn-stepframe', src: url, title: 'ChangeNOW swap steps (third party)', sandbox: SANDBOX, referrerpolicy: 'no-referrer', allow: 'camera' })
  const dlg = el('dialog', { class: 'cn-stepper', 'aria-label': 'Swap from SOL with ChangeNOW (third party)' }, el('div', { class: 'cn-stepbar' }, el('span', { text: 'ChangeNOW (third party)' }), close), frame)
  const onMsg = (e) => {
    if (e.origin === CHANGENOW_ORIGIN && e.source === frame.contentWindow && e.data?.messageText === 'Close modal') dlg.close()
  }
  close.addEventListener('click', () => dlg.close())
  dlg.addEventListener('close', () => {
    window.removeEventListener('message', onMsg)
    dlg.remove()
  })
  window.addEventListener('message', onMsg)
  document.body.append(dlg)
  dlg.showModal()
  return dlg
}

/**
 * Render the box into `host` (emptied and owned).
 * - `address`: the user's own deposit address (balance), or null.
 * - `addressShown`: the address is already on screen right above, so do not repeat it.
 * - `missing`: what to show when there is no address yet: { text, action: { label, onClick } | { label, href } }.
 * - `network`, `simulated`: from /api/health. Only a real mainnet book fills in the address.
 */
export function mountSolSwap(host, { address = null, linkId = null, network = null, simulated = null, addressShown = false, missing = null } = {}) {
  host.replaceChildren()
  host.classList.add('cn')
  const live = network === 'mainnet' && simulated === false
  const prefill = prefillAddress({ address, network, simulated })
  const hasAddress = Boolean(prefill)
  const tail = hasAddress ? prefill.slice(-6) : ''

  host.append(el('p', { class: 'cn-label', text: 'Swap from SOL powered by ChangeNOW (third party)' }))

  if (!live) {
    host.append(el('p', { class: 'cn-warn', role: 'note', text: 'This is a test book. ChangeNOW swaps real coins and sends real Monero, which cannot arrive here. Do not send anything: this box is shown so you can see how it works.' }))
  } else if (hasAddress && !addressShown) {
    const code = el('code', { class: 'cn-addr', text: prefill })
    const btn = el('button', { type: 'button', class: 'primary cn-copy', text: 'Copy address' })
    btn.addEventListener('click', () => copyText(prefill, btn))
    host.append(el('div', { class: 'cn-addrbox' }, el('p', { class: 'cn-addrlabel', text: 'Your deposit address' }), code, btn))
  } else if (!hasAddress && missing) {
    const box = el('div', { class: 'cn-missing' }, el('p', { text: missing.text }))
    if (missing.action?.href) box.append(el('a', { class: 'cn-btn', href: missing.action.href, text: missing.action.label }))
    else if (missing.action?.onClick) {
      const b = el('button', { type: 'button', class: 'cn-btn', text: missing.action.label })
      b.addEventListener('click', missing.action.onClick)
      box.append(b)
    }
    host.append(box)
  }

  if (live) {
    const steps = hasAddress
      ? ['Pick how much SOL, then tap Deposit.', 'Send SOL from Phantom (or any Solana wallet) to the address ChangeNOW shows you.', 'Your XMR shows up here in about 25 min.']
      : ['Paste your Monero address as the receiving address in the box.', 'Send SOL from Phantom (or any Solana wallet) to the address ChangeNOW shows you.', 'The XMR arrives at that address in about 25 min.']
    host.append(el('ol', { class: 'cn-steps' }, steps.map((s) => el('li', { text: s }))))
    if (hasAddress) host.append(el('p', { class: 'cn-small', text: `Your deposit address is filled in for ChangeNOW and locked, so there is nothing to paste. When ChangeNOW shows the receiving address, check it ends in ${tail}.` }))
  }

  const urls = { address: live ? prefill : null, linkId }
  const frame = el('iframe', {
    class: 'cn-frame',
    title: 'Swap from SOL with ChangeNOW (third party)',
    src: widgetUrl(urls),
    sandbox: SANDBOX,
    referrerpolicy: 'no-referrer',
    loading: 'lazy',
  })
  const tabUrl = fallbackUrl(urls)
  const blocked = el(
    'div',
    { class: 'cn-blocked', hidden: true, role: 'status' },
    el('p', { text: 'The swap box did not load. Your browser may block other sites inside this page.' }),
    newTab(tabUrl, 'Open ChangeNOW in a new tab', 'cn-btn primary'),
  )
  const wrap = el('div', { class: 'cn-framewrap' }, frame)
  host.append(
    wrap,
    blocked,
    el('p', { class: 'cn-small' }, 'Box not working? ', newTab(tabUrl, 'Open ChangeNOW in a new tab', 'cn-link'), '.'),
    el('p', { class: 'cn-small cn-dim', text: 'ChangeNOW is a separate company: its terms apply, and it can ask for ID or hold a swap. Your SOL goes to ChangeNOW and the XMR comes from ChangeNOW. jamtis never touches your SOL.' }),
  )

  // The clock starts once the box is on screen: loading="lazy" holds an off-screen frame back.
  let alive = false
  let timer = null
  const arm = () => {
    timer ??= setTimeout(() => {
      if (alive) return
      blocked.hidden = false
      wrap.hidden = true
    }, LOAD_TIMEOUT_MS)
  }
  const seen = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => {
        if (entries.some((x) => x.isIntersecting)) {
          arm()
          seen.disconnect()
        }
      })
    : null
  if (seen) seen.observe(frame)
  else arm()
  const onMsg = (e) => {
    if (e.origin !== CHANGENOW_ORIGIN || e.source !== frame.contentWindow) return
    alive = true
    blocked.hidden = true
    wrap.hidden = false
    if (e.data?.messageText === 'Open modal') openStepper(stepperUrl(e.data.dataQuery, urls))
  }
  window.addEventListener('message', onMsg)
  return {
    frame,
    destroy() {
      clearTimeout(timer)
      seen?.disconnect()
      window.removeEventListener('message', onMsg)
      host.replaceChildren()
    },
  }
}
