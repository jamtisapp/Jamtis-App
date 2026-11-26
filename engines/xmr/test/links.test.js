// Project links (shared/links.js), written from the position of a creator who
// wants a link that looks like one place and goes to another: a script
// scheme, a lookalike domain, a user@ prefix, an IP in disguise, an encoded
// slash, or the same account written two ways so a swap is hard to spot.

import test from 'node:test'
import assert from 'node:assert/strict'
import { LINK_FIELDS, MAX_LINK_INPUT, canonicalLink, canonicalLinks, isCanonical, linkHost } from '../shared/links.js'
import { identityHash, normaliseIdentity } from '../server/identity.js'

const ok = (field, input, want) => assert.equal(canonicalLink(field, input), want, `${field}: ${input}`)
const bad = (field, input, re = /./) => assert.throws(() => canonicalLink(field, input), re, `${field} must refuse ${JSON.stringify(input)}`)

test('V-LINKS1 X: every accepted spelling lands on one canonical https://x.com/<handle>', () => {
  for (const s of ['@MoneroChan', 'x.com/MoneroChan', 'https://x.com/monerochan', 'https://twitter.com/MoneroChan/', 'http://www.twitter.com/MoneroChan', 'https://mobile.twitter.com/monerochan?s=21', 'twitter.com/monerochan#top', 'HTTPS://X.COM/monerochan']) {
    ok('x', s, 'https://x.com/monerochan')
  }
  ok('x', '@a', 'https://x.com/a')
  ok('x', '@abc_DEF_123_xyz', 'https://x.com/abc_def_123_xyz')
  bad('x', '@abcdefghijklmnop', /1 to 15/) // 16
  bad('x', '@bad-handle', /1 to 15/)
  bad('x', '@', /1 to 15/)
  bad('x', 'x.com/monerochan/status/1', /profile/)
  bad('x', 'x.com', /profile/)
  bad('x', 'https://x.co/monerochan', /x\.com or twitter\.com/)
  bad('x', 'https://x.com.evil.test/monerochan', /x\.com or twitter\.com/)
  bad('x', 'https://evilx.com/monerochan', /x\.com or twitter\.com/)
  bad('x', 'https://x.com@evil.test/monerochan', /user@/)
  bad('x', 'https://x.com:8443/monerochan', /port/)
  bad('x', 'x.com/home', /page of X/)
  bad('x', 'x.com/i', /page of X/)
  bad('x', 'monerochan', /x\.com or twitter\.com/) // a bare word is not on x.com
})

test('V-LINKS2 Telegram: public names only, Telegram name rules, invite links refused', () => {
  for (const s of ['@MoneroChat', 't.me/MoneroChat', 'https://t.me/monerochat/', 'https://telegram.me/MoneroChat', 'http://www.t.me/monerochat?start=1']) {
    ok('telegram', s, 'https://t.me/monerochat')
  }
  ok('telegram', '@abcde', 'https://t.me/abcde')
  ok('telegram', `@a${'b'.repeat(31)}`, `https://t.me/a${'b'.repeat(31)}`)
  bad('telegram', '@abcd', /5 to 32/)
  bad('telegram', `@a${'b'.repeat(32)}`, /5 to 32/)
  bad('telegram', '@1abcde', /starting with a letter/)
  bad('telegram', '@abcde_', /not ending/)
  bad('telegram', '@ab__cde', /5 to 32/)
  bad('telegram', 't.me/+AbCdEfGhIj', /invite/)
  bad('telegram', 't.me/joinchat/AbCdEf', /invite links are refused/)
  bad('telegram', 't.me/monerochat/123', /public name/)
  bad('telegram', 't.me/addstickers', /page of Telegram/)
  bad('telegram', 'https://t.me.evil.test/monerochat', /t\.me or telegram\.me/)
})

test('V-LINKS3 GitHub: owner and optional repo, GitHub name rules, .git dropped', () => {
  ok('github', 'github.com/Monero-Project', 'https://github.com/monero-project')
  ok('github', 'https://github.com/monero-project/monero', 'https://github.com/monero-project/monero')
  ok('github', 'https://www.github.com/Monero-Project/Monero.git', 'https://github.com/monero-project/monero')
  ok('github', 'https://github.com/a/b.c_d-e/', 'https://github.com/a/b.c_d-e')
  ok('github', `github.com/${'a'.repeat(39)}`, `https://github.com/${'a'.repeat(39)}`)
  bad('github', `github.com/${'a'.repeat(40)}`, /1 to 39/)
  bad('github', 'github.com/-lead', /hyphen/)
  bad('github', 'github.com/trail-', /hyphen/)
  bad('github', 'github.com/dou--ble', /hyphen/)
  bad('github', 'github.com/o/..', /\.\/ or \.\.\//)
  bad('github', 'github.com/o/r/tree/main', /owner>\/<repo/)
  bad('github', 'github.com/settings', /page of GitHub/)
  bad('github', 'github.com', /owner/)
  bad('github', 'https://github.io/owner', /github\.com/)
  bad('github', 'https://raw.githubusercontent.com/o/r', /github\.com/)
})

test('V-LINKS4 Website: https or onion only; schemes, userinfo, ports and IP literals refused', () => {
  ok('website', 'https://Example.ORG/Path?q=1#Frag', 'https://example.org/Path?q=1#Frag')
  ok('website', 'https://example.test', 'https://example.test')
  ok('website', 'https://example.test:443/', 'https://example.test/')
  const v3 = 'a'.repeat(52) + '2345'
  ok('website', `${v3}.onion`, `http://${v3}.onion`)
  ok('website', `${v3}.onion/shop`, `http://${v3}.onion/shop`)
  ok('website', `https://${v3.toUpperCase()}.onion/`, `https://${v3}.onion/`)
  ok('website', 'abcdefghijklmnop.onion/thing', 'http://abcdefghijklmnop.onion/thing')
  for (const s of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<b>', 'data:image/png;base64,AAAA', 'vbscript:x', 'file:///etc/passwd', 'ftp://example.org', 'blob:https://example.org/x', 'mailto:a@example.org']) {
    bad('website', s, /refused|character/)
  }
  bad('website', 'http://example.org', /https/)
  bad('website', 'https://user:pass@example.org', /user@/)
  bad('website', 'https://example.org@evil.test', /user@/)
  bad('website', 'https://example.org:8080/', /port/)
  bad('website', 'https://example.org:0/', /port/)
  for (const ip of ['127.0.0.1', '2130706433', '0177.0.0.1', '0x7f.1', '0x7f.0.0.1', '127.1', '10.0.0.1', '[::1]', '[::ffff:127.0.0.1]', '169.254.169.254']) {
    bad('website', `https://${ip}/`, /IP|plain host|full domain/)
  }
  bad('website', 'https://localhost/', /full domain/)
  bad('website', 'https://intranet.local/', /private/)
  bad('website', 'https://router.internal/', /private/)
  bad('website', '//example.org', /https/)
  bad('website', 'example.org', /https/)
  bad('website', 'https://www.example.org./', /end with a dot/)
  bad('website', 'https://www..example.org/', /empty part/)
  bad('website', 'https://-bad.example.org/', /valid domain label/)
  bad('website', `https://sub.${'a'.repeat(57)}.onion/`, /no subdomain/)
  bad('website', 'https://abc.onion/', /16- or 56-character/)
})

test('V-LINKS5 homographs: non-ASCII, punycode and mixed-script hosts are refused everywhere', () => {
  const cyrillicA = '\u0430' // looks like a
  for (const field of LINK_FIELDS) {
    const site = { website: 'https://ex', x: 'https://x.com/', telegram: 'https://t.me/', github: 'https://github.com/' }[field]
    bad(field, `${site}${cyrillicA}bcde`, /ASCII/)
  }
  bad('website', `https://p${cyrillicA}ypal.com/`, /ASCII/)
  bad('website', 'https://xn--pypal-4ve.com/', /punycode/)
  bad('website', 'https://shop.xn--80ak6aa92e.com/', /punycode/)
  bad('website', 'https://example.xn--p1ai/', /punycode|numeric/)
  bad('x', 'https://x\u3002com/a', /ASCII/) // ideographic full stop
  bad('website', 'https://example\uff0eorg/', /ASCII/) // fullwidth dot
  bad('website', 'https://exa\u200dmple.org/', /ASCII/) // zero-width joiner
  bad('website', 'https://example.org/\u202egnp.exe', /ASCII/) // right-to-left override
  bad('x', '@\uff4d\uff4f\uff4e\uff45\uff52\uff4f', /ASCII/) // fullwidth letters
})

test('V-LINKS6 encoded separators, backslashes, dot segments and markup are refused', () => {
  bad('website', 'https://example.org/a%2fb', /encoded/)
  bad('website', 'https://example.org/a%2Fb', /encoded/)
  bad('website', 'https://example.org/a%5cb', /encoded/)
  bad('website', 'https://example.org/%2e%2e/admin', /encoded/)
  bad('website', 'https://example.org/a%252fb', /encoded/)
  bad('website', 'https://example.org/a%00b', /encoded/)
  bad('website', 'https://example.org/%zz', /encoded/)
  bad('website', 'https://example.org\\@evil.test/', /character/)
  bad('website', 'https://example.org/../etc', /\.\.\//)
  bad('website', 'https://example.org/./x', /\.\//)
  bad('website', 'https://example.org/"onmouseover="x', /character/)
  bad('website', 'https://example.org/<script>', /character/)
  bad('website', 'https://example.org/a b', /ASCII/)
  bad('website', 'https://example.org/\ttab', /ASCII/)
  ok('website', 'https://example.org/a%20b', 'https://example.org/a%20b')
})

test('V-LINKS7 very long input is refused before it is parsed', () => {
  bad('website', `https://example.org/${'a'.repeat(MAX_LINK_INPUT)}`, /longer than 300/)
  bad('website', `https://example.org/${'a'.repeat(240)}`, /longer than 255/)
  bad('x', '@' + 'a'.repeat(400), /longer than 300/)
})

test('canonical links: empty is empty, isCanonical and linkHost agree with the stored form', () => {
  assert.equal(canonicalLink('x', ''), '')
  assert.equal(canonicalLink('x', '   '), '')
  assert.deepEqual(canonicalLinks({ x: '@Abc', telegram: '', bogus: 'https://evil.test' }), { x: 'https://x.com/abc' })
  assert.equal(isCanonical('x', 'https://x.com/abc'), true)
  assert.equal(isCanonical('x', '@abc'), false)
  assert.equal(isCanonical('x', 'javascript:1'), false)
  assert.equal(linkHost('https://github.com/a/b'), 'github.com')
  assert.equal(linkHost('http://abcdefghijklmnop.onion/x'), 'abcdefghijklmnop.onion')
  assert.equal(linkHost('javascript:alert(1)'), '')
  assert.throws(() => canonicalLink('discord', 'x'), /not a link this book shows/)
})

test('identity: launch links are canonicalised and refused by the same shared rules', () => {
  const out = normaliseIdentity({ links: { x: '@MoneroChan', telegram: 't.me/MoneroChat', github: 'github.com/Monero-Project/Monero', website: 'HTTPS://Example.org' } })
  assert.deepEqual(out.links, {
    website: 'https://example.org',
    x: 'https://x.com/monerochan',
    telegram: 'https://t.me/monerochat',
    github: 'https://github.com/monero-project/monero',
  })
  assert.throws(() => normaliseIdentity({ links: { website: 'http://example.org' } }), /https/)
  assert.throws(() => normaliseIdentity({ links: { x: 'https://evil.test/x' } }), /x\.com/)
  assert.throws(() => normaliseIdentity({ links: { website: 'https://xn--pypal-4ve.com' } }), /punycode/)
})

test('backward compatibility: a launch identity that was already canonical hashes exactly as before', () => {
  // Golden values computed with the code as it was before this change
  // (identity.js with safeLink for every key).
  const legacy = normaliseIdentity({
    tagline: 't',
    description: 'd',
    links: { website: 'https://example.test', x: 'https://x.com/example', telegram: 'https://t.me/examplechat', github: 'https://github.com/example/repo', docs: 'https://docs.example.test' },
    creator: { label: 'l', pubkey: 'ef'.repeat(32) },
  })
  assert.equal(identityHash(legacy, { totalBuyBps: '200', platformBps: '100', splits: { creator: '10000' } }), 'e9b3d70cf74d4d1d13542965a6ed6c40f8a2575d3237ed36dc02688f5f3b7acc')
  assert.equal(identityHash(normaliseIdentity({})), '66ead3e8b84e2150b537dcd8961bedd553d3975f093b84a69cad39767bc26508')
})
