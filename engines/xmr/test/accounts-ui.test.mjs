// The account pages and the payout prompt, checked without a browser:
// - the sign-in and security pages load nothing inline and nothing from
//   another origin, and only the page that runs Argon2 relaxes its CSP;
// - the refusals the book sends for protected payouts (frozen, address not
//   allowed yet, over the daily limit, second factor needed) are the ones
//   the browser recognises, so the plain-words messages and the second-factor
//   prompt cannot silently drift from the server's wording.
// The flows themselves (passkey with PRF and with a PIN, email + TOTP,
// security changes, the payout prompt) were run in Chromium against a
// throwaway server with a virtual authenticator; see the UI report.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

const web = new URL('../web/', import.meta.url)
const read = (rel) => readFileSync(new URL(rel, web), 'utf8')

test('V-UI1: account pages: no inline script, nothing from another origin, CSP and referrer policy present', () => {
  for (const page of ['account.html', 'security.html']) {
    const html = read(page)
    assert.match(html, /http-equiv="Content-Security-Policy" content="default-src 'self';/, `${page} CSP`)
    assert.match(html, /<meta name="referrer" content="no-referrer" \/>/, `${page} referrer`)
    for (const tag of html.match(/<script\b[^>]*>/g) ?? []) assert.match(tag, /\ssrc="\/[^"]+"/, `${page}: inline script ${tag}`)
    assert.ok(!/\s(?:src|href)="(?:https?:)?\/\//.test(html), `${page} loads something from another origin`)
    assert.ok(!/\son[a-z]+="/.test(html), `${page} has an inline event handler`)
  }
})

test('V-UI2: only the sign-in page (which runs Argon2) allows wasm-unsafe-eval', () => {
  const relaxed = readdirSync(web)
    .filter((f) => f.endsWith('.html'))
    .filter((f) => /script-src[^;]*'wasm-unsafe-eval'/.test(read(f)))
  assert.deepEqual(relaxed, ['account.html'])
  // The security page and the second-factor prompt never stretch a password or PIN.
  for (const f of ['js/security.js', 'js/second-factor.js', 'js/account-api.js']) {
    assert.ok(!/deriveLoginKeys|derivePinKeys|hashwasm|ARGON2_URL/.test(read(f)), `${f} would need the relaxed CSP`)
  }
})

const PROTECTIONS = readFileSync(new URL('../server/protections.js', import.meta.url), 'utf8')
const GATE = /second factor|account is frozen|allowlist|daily withdrawal limit/

test('V-UI3: the payout clients recognise every protection refusal the book sends', async () => {
  // The exact gate both money-out clients use before loading the prompt.
  for (const f of ['js/core.js', 'js/nft-lib.js']) assert.ok(read(f).includes(GATE.source), `${f} lost the protection gate`)
  const sf = await import('../web/js/second-factor.js')

  const frozen = /'(this account is frozen[^']*)'/.exec(PROTECTIONS)?.[1]
  const allow = /'(this account only pays out to addresses on its allowlist[^']*)'/.exec(PROTECTIONS)?.[1]
  assert.ok(frozen && allow, 'server refusal texts not found')
  assert.ok(PROTECTIONS.includes("daily withdrawal limit: ${room} of ${limit} atomic left in the last 24 h, this payout is ${amount}"), 'limit refusal changed')
  assert.ok(PROTECTIONS.includes("second factor required: send a proof bound to this request's digest ${digestHex}"), 'second-factor refusal changed')
  const limit = "this would pass the account's daily withdrawal limit: 250000000000 of 500000000000 atomic left in the last 24 h, this payout is 300000000000"

  for (const m of [frozen, allow, limit]) {
    assert.ok(GATE.test(m), `gate misses: ${m}`)
    const plain = sf.explainRefusal(m)
    assert.notEqual(plain, m, `no plain words for: ${m}`)
    assert.ok(!/atomic|allowlist|digest/.test(plain), `jargon left in: ${plain}`)
  }
  assert.match(sf.explainRefusal(limit), /0\.25 XMR of 0\.5 XMR .* 0\.3 XMR/)

  // A second-factor refusal is not explained away: it opens the prompt,
  // bound to the digest the book named. Anything else is thrown in plain words.
  const digest = 'ab'.repeat(32)
  const ask = `second factor required: send a proof bound to this request's digest ${digest} in the x-xmrpad-second-factor header`
  assert.ok(GATE.test(ask))
  await assert.rejects(sf.retryOp(frozen, () => assert.fail('no retry for a frozen account')), /Your account is frozen/)
  assert.equal(sf.HEADER, 'x-xmrpad-second-factor')
  assert.equal(sf.factorHeader({ totp: '123456' }), '123456')
  assert.equal(sf.factorHeader({ recoveryCode: 'abcd-efgh-ijkl' }), 'abcd-efgh-ijkl')
  const pk = { passkeyAssertion: { credentialId: 'a', clientDataJSON: 'b', authenticatorData: 'c', signature: 'd' } }
  assert.deepEqual(JSON.parse(sf.factorHeader(pk)), pk)
})

test('V-UI4: alerts and pending changes are shown in plain words', async () => {
  const { alertText } = await import('../web/js/account-api.js')
  const kinds = [...PROTECTIONS.matchAll(/#event\([^,]+, '([a-z-]+)'/g)].map((m) => m[1])
  assert.ok(kinds.length >= 5)
  for (const k of new Set(kinds)) assert.notEqual(alertText(k, {}), k.replace(/-/g, ' '), `no wording for alert ${k}`)
  assert.match(alertText('security-change', { action: 'allowlist-on' }), /allowed addresses turned on/)
})

test('V-UI5: mail-off signed-out UI keeps existing email login and disables unlock email', async () => {
  const { accountMailUi } = await import('../web/js/account-mail-ui.js')
  const ui = accountMailUi(false)
  assert.match(ui.chooserLine, /Existing email sign-in still works/)
  assert.match(ui.signInLead, /Existing email sign-in remains available/)
  assert.equal(ui.unlockDisabled, true)
  assert.match(ui.unlockText, /unavailable/i)
  assert.match(ui.unlockHelp, /passkey or recovery key/i)
  assert.doesNotMatch(`${ui.chooserLine} ${ui.signInLead} ${ui.unlockHelp}`, /sent|on its way|check your inbox/i)
})

test('V-UI6: mail-off signed-in UI disables new enrollment without changing existing login', async () => {
  const { accountMailUi } = await import('../web/js/account-mail-ui.js')
  const off = accountMailUi(false)
  assert.equal(off.enrollmentDisabled, true)
  assert.equal(off.enrollmentState, 'Unavailable')
  assert.match(off.enrollmentDetail, /cannot send enrollment emails/)
  assert.match(off.enrollmentDetail, /Existing email sign-in remains available/)
  const on = accountMailUi(true)
  assert.equal(on.enrollmentDisabled, false)
  assert.equal(on.unlockDisabled, false)
})
