// Profiles + chat in the browser (XMRPAD_SOCIAL), checked without a browser:
// - the profile page loads nothing inline and nothing from another origin;
// - the new client code builds every node from text (no HTML strings), names
//   no server files, env variables or internal material, and links nowhere;
// - privacy: the widget, the card and the profile page never ask for or draw
//   wallet data, and the sign-in key is the profile domain only, never a
//   money key, and never makes a seed that is not already there;
// - the vendored chat panel is still byte-identical to its source, and the two
//   extracted shared modules behave like the originals (when a monero-side
//   checkout sits next to this repo; skipped otherwise).
// The flows themselves were run in Chromium against a throwaway pad and a
// local universe server: see audit/leak-audit.md (Social) for the run.

import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'

const web = new URL('../web/', import.meta.url)
const read = (rel) => readFileSync(new URL(rel, web), 'utf8')
const SOCIAL_DIR = 'js/social/'
const vendoredTree = () => {
  const out = []
  const walk = (rel) => {
    for (const e of readdirSync(new URL(rel, web), { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${rel}${e.name}/`)
      else if (/\.(js|css)$/.test(e.name)) out.push(`${rel}${e.name}`)
    }
  }
  walk(SOCIAL_DIR)
  return out
}
const OURS = ['js/social-widget.js', 'js/social-signin.js', 'js/social-card.js', 'js/profile.js']
const ALL_JS = [...OURS, ...vendoredTree().filter((f) => f.endsWith('.js'))]

test('V-SOC1: the profile page: CSP self-only, no inline script or handler, nothing from another origin', () => {
  const html = read('u.html')
  assert.match(html, /http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self';/)
  assert.ok(!/'unsafe-eval'|'wasm-unsafe-eval'/.test(html))
  assert.match(html, /<meta name="referrer" content="no-referrer" \/>/)
  for (const tag of html.match(/<script\b[^>]*>/g) ?? []) assert.match(tag, /\ssrc="\/[^"]+"/, `inline script ${tag}`)
  assert.ok(!/\s(?:src|href)="(?:https?:)?\/\//.test(html), 'loads something from another origin')
  assert.ok(!/\son[a-z]+="/.test(html), 'inline event handler')
  // absolute paths only: the page is served at /u/@handle
  for (const ref of html.match(/\s(?:src|href)="([^"]+)"/g) ?? []) assert.match(ref, /="\//, ref)
})

test('V-SOC2: social client code builds nodes from text only and loads nothing from elsewhere', () => {
  for (const f of ALL_JS) {
    const src = read(f)
    assert.ok(!/\.innerHTML\b|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(/.test(src), `${f} renders HTML or evaluates code`)
    assert.ok(!/\bfetch\(\s*['"`]https?:/.test(src) && !/new EventSource\(\s*['"`]https?:/.test(src), `${f} calls another origin`)
    assert.ok(!/\bimport\s[^;]*from\s+['"]https?:/.test(src), `${f} imports from another origin`)
  }
  // The one external link is the optional Telegram footer, opened with no referrer or opener.
  const w = read('js/social-widget.js')
  assert.match(w, /rel: 'noopener noreferrer nofollow'/)
  assert.match(w, /\/\^https:\\\/\\\/t\\\.me\\\/\//)
})

test('V-SOC3: leak rules: no server files, env variables, internal tooling or audit material in served social code', () => {
  for (const f of [...ALL_JS, ...vendoredTree().filter((x) => x.endsWith('.css')), 'u.html', 'social.css']) {
    const text = read(f)
    assert.ok(!/server\/\w+\.js/.test(text), `${f} names a server file`)
    assert.ok(!/XMRPAD_[A-Z_]+/.test(text), `${f} names an env variable`)
    assert.ok(!/tools\/[\w-]+\.mjs/.test(text), `${f} names internal tooling`)
    assert.ok(!/red team|tasks\/|audit\//i.test(text), `${f} names internal audit material`)
  }
})

test('V-SOC4: wording: the pinned warning, plain held and rate-limit messages, plain-text links', () => {
  assert.ok(read('js/social-widget.js').includes("'Team will never DM you first asking for seeds or funds.'"))
  const chat = read('js/social/js/chat.js')
  assert.match(chat, /res\.status === 202\) \{ status\.textContent = data\?\.error \|\| 'Held for a moderator\.'/)
  assert.match(chat, /data\?\.retryMs \? `\$\{data\.error\} Try again in \$\{Math\.ceil\(data\.retryMs \/ 1000\)\}s\.`/)
  assert.match(chat, /toLocaleTimeString\(\[\]/, 'timestamps in the viewer\'s local time')
  assert.match(chat, /el\('p', \{ class: 'chat__body' \}, m\.deleted \? 'Message removed\.' : m\.body\)/, 'message bodies are text nodes')
  const card = read('js/social-card.js')
  assert.ok(!/h\('a'[^)]*card\.links|href:\s*`https:\/\/\$\{/.test(card), 'profile links must stay plain text')
  assert.match(card, /Profiles never show a wallet, balance or position\./)
})

test('V-SOC5: privacy: the widget, card and profile page never ask for or draw wallet data', () => {
  const MONEY = /\/api\/(balance|order|orders|market|markets|wallet|security|lp|pair|notes?|positions?|claim|creator|referral|health\/operator)\b|seedHex\(|loadNotes|loadPositions|ownedKeys|buildOrder|buildExit|creatorPublicKey|XPAD-(NOTE|CREATOR|REFERRER|NFT|ACCOUNT)-V1/
  for (const f of OURS) assert.ok(!MONEY.test(read(f)), `${f} touches wallet data`)
  for (const f of ALL_JS) {
    for (const [, path] of read(f).matchAll(/['"`](\/api\/[^'"`$?]*)/g)) {
      assert.match(path, /^\/api\/(?:u\/|chat\/|xp\/me\/)/, `${f} calls ${path}`)
    }
  }
  // The card reads named fields only, so nothing extra the server sends is drawn.
  const card = read('js/social-card.js')
  const fields = new Set([...card.matchAll(/\bcard\.(\w+)/g)].map((m) => m[1]))
  for (const f of fields) assert.ok(['handle', 'name', 'look', 'bio', 'links', 'level', 'badges', 'from', 'projects', 'liquidNfts', 'k'].includes(f), `card.${f} is drawn`)
  assert.ok(!/text: card\.k|textContent = card\.k/.test(card), 'the tag is not drawn')
  // The sign-in key: its own domain, never a money key, and no seed is ever made here.
  const signin = read('js/social-signin.js')
  assert.match(signin, /const DOMAIN = 'XPAD-WORLD-V1'/)
  assert.ok(!/seedHex|getRandomValues|store\.set\(/.test(signin), 'sign-in must not create or change the account seed')
  assert.match(signin, /importKey\('pkcs8', pkcs8, \{ name: 'Ed25519' \}, false, \['sign'\]\)/, 'signing key is non-extractable')
  assert.match(signin, /sessionStorage/)
  assert.ok(!/localStorage/.test(signin), 'the session token never goes to localStorage')
})

test('V-SOC6: the profile key is SHA-256("XPAD-WORLD-V1" || seed) -> Ed25519, the same key the World derives', async () => {
  const crypto = await import('node:crypto')
  const seed = Buffer.from('a1'.repeat(32), 'hex')
  const material = crypto.createHash('sha256').update(Buffer.concat([Buffer.from('XPAD-WORLD-V1'), seed])).digest()
  const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), material]), format: 'der', type: 'pkcs8' })
  const pub = Buffer.from(crypto.createPublicKey(priv).export({ format: 'jwk' }).x, 'base64url').toString('hex')
  const subtle = globalThis.crypto.subtle
  const k = await subtle.importKey('pkcs8', Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), material]), { name: 'Ed25519' }, true, ['sign'])
  const x = (await subtle.exportKey('jwk', k)).x
  assert.equal(Buffer.from(x, 'base64url').toString('hex'), pub)
  assert.equal(pub.length, 64)
})

const SIDE = new URL('../../monero-side/', import.meta.url)
const haveSide = existsSync(new URL('world/js/chat.js', SIDE)) && existsSync(new URL('universe/shared/chat.js', SIDE))

test('V-SOC7: vendored chat panel is byte-identical to monero-side', { skip: !haveSide && 'no monero-side checkout next to this repo' }, () => {
  for (const [here, there] of [
    ['js/social/js/chat.js', 'world/js/chat.js'],
    ['js/social/js/chat-extras.js', 'world/js/chat-extras.js'],
    ['js/social/css/social.css', 'world/css/social.css'],
  ]) {
    assert.ok(readFileSync(new URL(here, web)).equals(readFileSync(new URL(there, SIDE))), `${here} drifted from ${there}; re-copy it and update NOTICE.md`)
  }
})

test('V-SOC8: the extracted shared modules answer exactly like the originals', { skip: !haveSide && 'no monero-side checkout next to this repo' }, async () => {
  const mine = await import(new URL('js/social/shared/chat.js', web))
  const orig = await import(new URL('universe/shared/chat.js', SIDE))
  const asset = 'c321b3c4b3f26047adfaa3f854cb3a26222d9c9793769fb0736ff31f4609c385'
  const samples = [
    '', '   ', 'gm', 'x'.repeat(1001), 'hi\u202ethere', 'see example.com', 'https://x.y', 'www.site', 't.me/+abc', 'bit.ly/x',
    'owner of a big channel, we promote gems, contact me', 'DM for raid low cost', '10x on $OHAT',
    '44AFFq5kSiGBoZ4NMDwYtN18obc8AemS33DBLWs3H7otXft3XjrpDtQGv7SqSsaBYBb98uNbr2VBBEt7f2wfn3RVGQBEP3A', asset, `buy ${asset}`, 'thanks @orange_fan 🧡',
  ]
  assert.equal(mine.MAX_CHAT_CHARS, orig.MAX_CHAT_CHARS)
  for (const s of samples) for (const roomMint of [null, asset]) assert.deepEqual(mine.checkText(s, { roomMint }), orig.checkText(s, { roomMint }), `${s.slice(0, 30)} / ${roomMint}`)
  const xm = await import(new URL('js/social/shared/xp.js', web))
  const xo = await import(new URL('world/shared/xp.js', SIDE))
  for (const total of [-1, 0, 1, 49, 50, 149, 150, 499, 500, 12345, 1e7]) assert.equal(xm.levelFromXp(total), xo.levelFromXp(total), String(total))
  for (const level of [1, 4, 5, 9, 10, 35, 100]) assert.deepEqual(xm.emojiSetFor(level), xo.emojiSetFor(level), String(level))
})

test('V-SOC9: the chat panel imports only files that exist here (adapters included)', () => {
  for (const f of ALL_JS) {
    const base = new URL(f, web)
    for (const [, spec] of read(f).matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/g)) {
      const target = spec.startsWith('/') ? new URL(spec.slice(1), web) : new URL(spec, base)
      assert.ok(existsSync(target), `${f} imports missing ${spec}`)
    }
  }
})
