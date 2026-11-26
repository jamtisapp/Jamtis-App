// The page notices (#banner, web/js/core.js mountBanner) on the terminal's
// fixed-height shell. On a phone the stagenet notice plus a pending rules
// change used to take 443 px of an 844 px screen and leave the chart 0 px.
// Now every notice stays in the page, but on a phone they fold into one
// summary line (a button with aria-expanded). A pending rules change is one or
// two plain sentences grouped by section; the field-by-field list is on
// /rules.html only.
// The layout itself was checked in Chromium at 390x844 and 1440x900 against
// a throwaway sim book with a pending rules change.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { countdownText, noticeSummary, rulesChangeSummary, ruleTimeText } from '../web/js/notices.js'

const read = (rel) => readFileSync(new URL(`../web/${rel}`, import.meta.url), 'utf8')

test('V-BAN1: the summary line leads with the most serious notice and counts the rest', () => {
  assert.deepEqual(noticeSummary([]), null)
  assert.deepEqual(noticeSummary([{ tone: 'sim', headline: 'Practice mode.' }]), { tone: 'sim', headline: 'Practice mode.', more: 0, count: 1 })
  const s = noticeSummary([
    { tone: 'test', headline: 'Test money only.' },
    { tone: 'test', headline: 'Rules change coming.' },
    { tone: 'bad', headline: 'This browser is not letting xmrpad save anything.' },
  ])
  assert.equal(s.tone, 'bad', 'an alert outranks a test-money note')
  assert.equal(s.headline, 'This browser is not letting xmrpad save anything.')
  assert.equal(s.more, 2)
  assert.equal(s.count, 3)
  // Equal tones keep page order, so the network notice leads the rules change.
  assert.equal(noticeSummary([{ tone: 'test', headline: 'Test money only.' }, { tone: 'test', headline: 'Rules change coming.' }]).headline, 'Test money only.')
  // A notice with no headline of its own is summarised by its text, trimmed.
  assert.equal(noticeSummary([{ tone: 'net', headline: '  Live on Monero mainnet.  ' }]).headline, 'Live on Monero mainnet.')
})

// 2026-10-23 21:27 UTC, the shape /api/health returns under rules.pending.
const AT = Date.UTC(2026, 9, 23, 21, 27)
const ch = (field, from, to, cls = 'risk') => ({ field, from, to, class: cls, label: field })
// The pending change a book shows when backed characters are switched on (10 fields).
const characters = [
  ch('characters.backingKind', null, 'xmr-locked'),
  ch('characters.maxBackingBps', null, '9000'),
  ch('characters.maxCollectorBps', null, '500'),
  ch('characters.maxRoyaltyBps', null, '500'),
  ch('characters.maxSupply', null, '10000'),
  ch('characters.maxTotalBps', null, '600'),
  ch('characters.minPriceAtomic', null, '1000000000'),
  ch('characters.mode', null, 'on'),
  ch('characters.platformBps', null, '100'),
  ch('characters.transfers', null, 'none'),
]
const utc = { timeZone: 'UTC' }

test('V-BAN2: a pending rules change is summarised by section in plain words', () => {
  assert.deepEqual(rulesChangeSummary({ effectiveAt: AT, changes: characters }, utc), {
    when: '23 Oct 21:27',
    text: 'Liquid NFTs open with new limits. 10 changes in total.',
    total: 10,
  })
  const mixed = rulesChangeSummary(
    {
      effectiveAt: AT,
      changes: [
        ...characters,
        ch('fees.terminalBps', null, '100'),
        ch('pairs.lpFee.controlMax', '4', '5'),
        ch('pairs.lpFee.halfLifeBlocks', '10', '12'),
        ch('balances.maxAtomic', '1', '2'),
        ch('trading.priceLimitRequired', null, 'on', 'protect'),
        ch('confirmations.fill', '10', '6'),
        ch('some.future.fieldBps', null, '250'),
      ],
    },
    utc,
  )
  assert.equal(
    mixed.text,
    'Liquid NFTs open with new limits, a 1% fee starts on trades placed from the terminal, liquidity pool fee rules change, ' +
      'in-app balance rules change, every trade needs a price limit and 2 other rule changes. 17 changes in total.',
  )
  assert.equal(mixed.total, 17)
})

test('V-BAN2b: the sentences per section follow the direction of the change', () => {
  const one = (c) => rulesChangeSummary({ effectiveAt: AT, changes: [c] }, utc).text
  assert.equal(one(ch('fees.terminalBps', '100', '0', 'protect')), 'The terminal fee ends.')
  assert.equal(one(ch('fees.terminalBps', '0', '150')), 'A 1.5% fee starts on trades placed from the terminal.')
  assert.equal(one(ch('fees.terminalBps', '100', '200')), 'The terminal fee goes from 1% to 2%.')
  assert.equal(one(ch('characters.maxSupply', '10000', '500')), 'Liquid NFT limits change.')
  assert.equal(one(ch('characters.mode', 'on', 'off')), 'Liquid NFTs close to new mints.')
  assert.equal(one(ch('trading.priceLimitRequired', 'on', 'off')), 'Trades no longer need a price limit.')
  assert.equal(one(ch('mystery.thing', null, '1')), '1 rule change.', 'an unknown field alone is not "other"')
  assert.equal(rulesChangeSummary({ effectiveAt: AT, changes: [ch('a.b', '1', '2'), ch('c.d', '1', '2')] }, utc).text, '2 rule changes. 2 changes in total.')
  assert.equal(rulesChangeSummary({ changes: [] }), null)
  assert.equal(rulesChangeSummary(null), null)
  assert.equal(rulesChangeSummary({ changes: [ch('a.b', '1', '2')] }).when, '', 'no time is better than a wrong one')
})

test('V-BAN2c: the banner wording never carries raw keys, bps, "(none)" or arrows', () => {
  const fields = [...characters, ch('fees.terminalBps', null, '100'), ch('pairs.lpFee.mode', null, 'dynamic'), ch('balances.mode', null, 'on'), ch('x.yAtomic', null, '5')]
  const { text } = rulesChangeSummary({ effectiveAt: AT, changes: fields }, utc)
  for (const c of fields) {
    assert.ok(!text.includes(c.field), `no raw key ${c.field}`)
    assert.ok(!text.includes(c.field.split('.').at(-1)), `no raw leaf ${c.field}`)
  }
  assert.doesNotMatch(text, /\(none\)|→|bps|Bps|atomic|undefined|null|NaN/)
})

test('V-BAN2d: the time is the viewer\'s own and the countdown reads in days past a day', () => {
  assert.equal(ruleTimeText(AT, utc), '23 Oct 21:27')
  assert.equal(ruleTimeText(AT, { timeZone: 'Asia/Tokyo' }), '24 Oct 06:27')
  assert.equal(countdownText(0), 'now')
  assert.equal(countdownText(-5), 'now')
  assert.equal(countdownText(5 * 3_600_000 + 4 * 60_000), 'in 5h 4m')
  assert.equal(countdownText(71 * 3_600_000 + 58 * 60_000), 'in 2d 23h')
})

test('V-BAN3: core.js folds the notices behind one button; the rules notice is a summary with a link to the full list', () => {
  const core = read('js/core.js')
  assert.match(core, /'aria-expanded': 'false'/, 'the summary is a button that says whether it is open')
  assert.match(core, /'aria-controls': 'banner-list'/)
  assert.match(core, /rulesChangeSummary\(pending\)/, 'the banner uses the plain summary')
  assert.match(core, /href: '\/rules\.html', text: 'See all changes'/)
  assert.doesNotMatch(core, /el\('summary', \{ text: 'Details' \}\)/, 'no field-by-field list in the banner')
  assert.match(core, /el\('strong', \{ text: 'Rules change coming\. ' \}\)/, 'the phone fold keeps its headline')
  assert.equal(core.match(/^ {4}compactBanner\(host\)$|^ {2}compactBanner\(host\)$/gm)?.length, 2, 'both the reachable and the unreachable path fold the notices')
})

test('V-BAN5: on desktop the tape row under the chart takes a capped share, so the chart keeps the column', () => {
  const css = read('shell.css')
  assert.match(css, /@media \(min-width: 1000px\) \{\s*\.xp-app\.term-body \.app-main \{ grid-template-rows: minmax\(0, 1fr\) minmax\(0, clamp\(130px, 19vh, 220px\)\); \}/)
})

test('V-BAN4: on a phone the terminal shows the summary line, never the whole stack', () => {
  const css = read('shell.css')
  assert.match(css, /\.bar-toggle \{ display: none; \}/, 'desktop and other pages show the notices as before')
  // The rules sit in a phone-only block: the nearest @media before them is the phone breakpoint.
  const at = css.indexOf('.term-body .bar-toggle {')
  assert.ok(at > 0)
  const start = css.lastIndexOf('@media', at)
  assert.ok(css.startsWith('@media (max-width: 760px)', start), 'phone breakpoint')
  const phone = css.slice(start)
  assert.match(phone, /\.term-body \.bar-toggle \{[^}]*display: flex;/)
  assert.match(phone, /\.term-body #banner:not\(\[data-open\]\) \.bar-list \{ display: none; \}/)
  assert.match(phone, /\.term-body \.bar-list \{[^}]*max-height: 50dvh;/, 'an open stack still leaves the chart half the screen')
})
