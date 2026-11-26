// The "swap from SOL" box (docs/onramp.md, Phase 1): the ChangeNOW URL
// builders, the address gate (only a valid mainnet address on a real mainnet
// book is ever put into ChangeNOW's URL), the per-page CSP that allows exactly
// that frame origin on exactly the pages that embed it, and the wording.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { encodeAddress } from '../server/moneroaddr.js'
import {
  CHANGENOW_ORIGIN,
  SANDBOX,
  STEPPER_URL,
  WIDGET_URL,
  fallbackUrl,
  isMainnetAddress,
  prefillAddress,
  stepperUrl,
  widgetUrl,
} from '../web/js/changenow-widget.js'

const root = path.resolve(import.meta.dirname, '..')
const web = path.join(root, 'web')
const read = (rel) => fs.readFileSync(path.join(web, rel), 'utf8')
const key = () => crypto.randomBytes(32).toString('hex')
const addr = (network, kind = 'subaddress') => encodeAddress({ network, kind, spendPublicKey: key(), viewPublicKey: key() })
const params = (u) => Object.fromEntries(new URL(u).searchParams)

const MAIN_SUB = addr('mainnet')
const MAIN_STD = addr('mainnet', 'standard')
const LIVE = { network: 'mainnet', simulated: false }

test('widget URL: ChangeNOW widget, SOL to XMR, no affiliate id or address unless given', () => {
  const u = widgetUrl()
  assert.ok(u.startsWith(`${WIDGET_URL}?`))
  assert.equal(new URL(u).origin, CHANGENOW_ORIGIN)
  const p = params(u)
  assert.equal(p.from, 'sol')
  assert.equal(p.to, 'xmr')
  assert.equal(p.darkMode, 'true')
  assert.equal(p.locales, 'false')
  for (const k of ['link_id', 'address', 'topUpMode', 'topUpAddress', 'topUpCurrency', 'topUpNetwork']) assert.ok(!(k in p), `${k} present without being asked for`)
  assert.ok(!('link_id' in params(widgetUrl({ linkId: null }))))
  assert.ok(!('link_id' in params(widgetUrl({ linkId: '' }))))
})

test('widget URL: the affiliate id is passed through, and refused if it could break the URL', () => {
  assert.equal(params(widgetUrl({ linkId: '2bad1f2ee99626' })).link_id, '2bad1f2ee99626')
  for (const bad of ['a&to=btc', 'x y', 'a'.repeat(65), '<script>', 42]) {
    const u = widgetUrl({ linkId: bad })
    assert.ok(!('link_id' in params(u)), `accepted ${bad}`)
    assert.equal(params(u).to, 'xmr')
  }
})

test('widget URL: an address turns on top-up mode (receiving coin XMR, address filled in and locked)', () => {
  const p = params(widgetUrl({ address: MAIN_SUB, linkId: 'abc123' }))
  assert.equal(p.topUpMode, 'true')
  assert.equal(p.topUpCurrency, 'xmr')
  assert.equal(p.topUpNetwork, 'xmr')
  assert.equal(p.topUpAddress, MAIN_SUB)
  assert.equal(p.link_id, 'abc123')
})

test('address gate: only a valid mainnet address on a real mainnet book is ever prefilled', () => {
  assert.equal(isMainnetAddress(MAIN_SUB), true)
  assert.equal(isMainnetAddress(MAIN_STD), true)
  assert.equal(prefillAddress({ address: MAIN_SUB, ...LIVE }), MAIN_SUB)
  assert.equal(prefillAddress({ address: MAIN_STD, ...LIVE }), MAIN_STD)
  // Other networks' addresses: ChangeNOW pays mainnet only.
  for (const n of ['stagenet', 'testnet']) {
    for (const kind of ['standard', 'subaddress']) {
      const a = addr(n, kind)
      assert.equal(isMainnetAddress(a), false, `${n} ${kind}`)
      assert.equal(prefillAddress({ address: a, ...LIVE }), null)
    }
  }
  // A mainnet address on a test or simulated book: never.
  assert.equal(prefillAddress({ address: MAIN_SUB, network: 'stagenet', simulated: false }), null)
  assert.equal(prefillAddress({ address: MAIN_SUB, network: 'mainnet', simulated: true }), null)
  assert.equal(prefillAddress({ address: MAIN_SUB, network: 'mainnet' }), null)
  // Malformed.
  const bad = [
    null, undefined, '', MAIN_SUB.slice(0, 94), `${MAIN_SUB}1`, `${MAIN_SUB.slice(0, 50)}0${MAIN_SUB.slice(51)}`,
    `${MAIN_SUB.slice(0, 94)}&`, `4${'z'.repeat(94)}`, `${MAIN_SUB.slice(0, 90)}%26to`, 'x'.repeat(106),
  ]
  for (const a of bad) assert.equal(prefillAddress({ address: a, ...LIVE }), null, `accepted ${a}`)
})

test('steps URL: built from the widget message, allow-listed, with our own address and affiliate id only', () => {
  const evil = addr('mainnet')
  const msg = {
    fromCurrency: 'sol', toCurrency: 'xmr', fromNetwork: 'sol', toNetwork: 'xmr', fromAmount: 2.5, rate: 'classic',
    isCheckTx: false, topUpMode: true, topUpAddress: evil, recipientAddress: evil, linkId: 'theirs',
    userId: 'tracker', lang: 'en-US&x=1', primaryColor: 'ff6600', nested: { a: 1 },
  }
  const u = stepperUrl(msg, { address: MAIN_SUB, linkId: 'ours1' })
  assert.ok(u.startsWith(`${STEPPER_URL}?`))
  const p = params(u)
  assert.equal(p.fromAmount, '2.5')
  assert.equal(p.toCurrency, 'xmr')
  assert.equal(p.topUpAddress, MAIN_SUB)
  assert.equal(p.topUpMode, 'true')
  assert.equal(p.link_id, 'ours1')
  for (const k of ['address', 'recipientAddress', 'linkId', 'userId', 'nested', 'lang']) assert.ok(!(k in p), `${k} copied from the message`)
  assert.ok(!u.includes(evil))

  // No address of ours: no top-up mode, whatever the message says.
  const q = params(stepperUrl(msg, { address: null, linkId: null }))
  for (const k of ['topUpMode', 'topUpAddress', 'link_id']) assert.ok(!(k in q), k)
  assert.doesNotThrow(() => stepperUrl(null, {}))
})

test('new-tab link: the steps page on its own, same coins, same address and affiliate id', () => {
  const p = params(fallbackUrl({ address: MAIN_SUB, linkId: 'abc' }))
  assert.equal(new URL(fallbackUrl()).origin + new URL(fallbackUrl()).pathname, STEPPER_URL)
  assert.equal(p.fromCurrency, 'sol')
  assert.equal(p.toCurrency, 'xmr')
  assert.equal(p.topUpAddress, MAIN_SUB)
  assert.equal(p.link_id, 'abc')
  assert.ok(!('topUpAddress' in params(fallbackUrl())))
})

test('iframe: sandboxed, no referrer, lazy, and never allowed to navigate this page', () => {
  const src = read('js/changenow-widget.js')
  assert.deepEqual(SANDBOX.split(' ').sort(), ['allow-forms', 'allow-popups', 'allow-popups-to-escape-sandbox', 'allow-same-origin', 'allow-scripts'])
  assert.ok(!/allow-top-navigation|allow-modals|allow-downloads/.test(SANDBOX))
  assert.equal((src.match(/sandbox: SANDBOX/g) ?? []).length, 2, 'both frames (box and steps) carry the sandbox')
  assert.equal((src.match(/referrerpolicy: 'no-referrer'/g) ?? []).length, 2)
  assert.match(src, /loading: 'lazy'/)
  // Messages are only trusted from the frame we made, on ChangeNOW's origin.
  assert.equal((src.match(/e\.origin [!=]== CHANGENOW_ORIGIN && e\.source [!=]== frame\.contentWindow|e\.origin !== CHANGENOW_ORIGIN \|\| e\.source !== frame\.contentWindow/g) ?? []).length, 2)
  assert.match(src, /rel: 'noopener noreferrer'/)
  assert.match(src, /target: '_blank'/)
})

const EMBEDS = ['wallet.html']

test('CSP: frame-src allows exactly ChangeNOW, only on the pages that embed it; nothing else changes', () => {
  const pages = fs.readdirSync(web).filter((f) => f.endsWith('.html'))
  const withFrames = []
  for (const f of pages) {
    const html = read(f)
    const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1]
    if (!csp) continue
    const frame = /(?:^|;\s*)frame-src ([^;]*)/.exec(csp)?.[1]
    if (frame !== undefined) withFrames.push(f)
    if (EMBEDS.includes(f)) {
      assert.equal(frame, `'self' ${CHANGENOW_ORIGIN}`, `${f} frame-src`)
      // The rest of the policy is the house default, untouched.
      assert.match(csp, /^default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; frame-src [^;]+; object-src 'none'; base-uri 'self'; form-action 'self'$/, f)
      assert.match(html, /<script type="module" src="\/js\/changenow-mount\.js"><\/script>/, `${f} mounts the box`)
    }
  }
  assert.deepEqual(withFrames.sort(), EMBEDS)
  assert.doesNotMatch(read('index.html'), /changenow|solswap/i, 'intent-first home keeps acquisition inside the route that needs it')
})

test('no ChangeNOW script runs on this origin (stepper-connector.js is replaced by our own code)', () => {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]))
  for (const f of walk(web).filter((p) => /\.(html|js|mjs)$/.test(p))) {
    const s = fs.readFileSync(f, 'utf8')
    assert.ok(!/<script[^>]+src="(?:https?:)?\/\//i.test(s), `${f} loads a remote script`)
    assert.ok(!/stepper-connector\.js['"]/.test(s) || f.endsWith('changenow-widget.js'), `${f} loads ChangeNOW's connector script`)
  }
  for (const f of EMBEDS) assert.ok(!/stepper-connector/.test(read(f)), f)
})

test('wording: plain, honest about the third party, no Monero jargon', () => {
  const text = [read('js/changenow-widget.js'), read('js/changenow-mount.js'), ...EMBEDS.map((f) => /<section class="panel cn-entry"[\s\S]*?<\/dialog>/.exec(read(f))?.[0] ?? '')].join('\n')
  // User-facing strings only: drop comments.
  const shown = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  for (const word of [/subaddress/i, /atomic/i, /confirmations?/i, /guarantee/i, /risk-free/i, /anonymous/i, /untraceable/i, /instant/i, /no kyc/i]) {
    assert.ok(!word.test(shown), `forbidden wording ${word}`)
  }
  for (const must of ['Swap from SOL powered by ChangeNOW (third party)', 'jamtis never touches your SOL', 'about 25 min', 'Swap SOL on ChangeNOW', 'Open ChangeNOW in a new tab']) {
    assert.ok(shown.includes(must), `missing: ${must}`)
  }
  // Every page with the entry also has its sheet and close button.
  for (const f of EMBEDS) for (const id of ['solswap-open', 'solswap-sheet', 'solswap-body', 'solswap-close']) assert.match(read(f), new RegExp(`id="${id}"`), `${f} #${id}`)
})
