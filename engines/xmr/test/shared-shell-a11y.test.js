import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
test('shared shell has distinct navigation labels and the full visible brand in its accessible name', () => {
  const source = readFileSync(new URL('../web/js/shell.js', import.meta.url), 'utf8')
  assert.match(source, /class: 'xp-tabbar', 'aria-label': 'Mobile pages'/)
  assert.match(source, /class: 'xp-nav', 'aria-label': 'Primary'/)
  assert.match(source, /'aria-label': 'jamtis home'/)
  assert.match(source, /jamtis-mark\.svg/)
  assert.match(source, /text: 'jamtis'/)
  assert.match(source, /'aria-controls': 'xp-more-sheet'/)
  assert.match(source, /id: 'xp-more-sheet', 'aria-labelledby': 'xp-more-title'/)
})

test('desktop keeps Wallet and Profile visible while mobile stays bounded', () => {
  const source = readFileSync(new URL('../web/js/shell.js', import.meta.url), 'utf8')
  const primary = source.match(/const PRIMARY = \[([\s\S]*?)\n\]/)?.[1] ?? ''
  const secondary = source.match(/const SECONDARY = \[([\s\S]*?)\n\]/)?.[1] ?? ''
  const order = [...primary.matchAll(/^\s*\['[^']*', '([^']+)'/gm)].map((m) => m[1])
  assert.deepEqual(order, ['Home', 'Coins', 'Portfolio', 'Wallet', 'Profile'])
  assert.match(primary, /\['\/', 'Home'/)
  for (const label of ['Launch', 'Docs', 'Spend XMR', 'Proof of reserves', 'Rules and fees']) assert.match(secondary, new RegExp(`'${label}'`))
  assert.match(source, /const MOBILE_PRIMARY = \[PRIMARY\[0\], PRIMARY\[1\], PRIMARY\[2\], PRIMARY\[3\]\]/)
  // Desktop lists every secondary page in the sidebar; no "More" button there.
  assert.match(source, /SECONDARY\.map\(\(i\) => navLink\(i, 'xp-nav-item xp-nav-sub'\)\)/)
  assert.doesNotMatch(primary, /Gold Rush|Liquid NFTs|Get test XMR/)
  assert.match(source, /data-capability/)
  assert.doesNotMatch(source, /world\.html|gold\.html|pixelchan/)
})

test('homepage asks one intent-first question and renders no more than three choices', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
  const doors = html.match(/<nav class="hm-doors"[\s\S]*?<\/nav>/)?.[0] ?? ''
  assert.match(html, /<h1 id="hm-title">What do you want to do\?<\/h1>/)
  assert.equal((doors.match(/class="hm-door /g) ?? []).length, 3)
  for (const label of ['Discover coins', 'Launch coin', 'Trade']) assert.match(doors, new RegExp(`>${label}<`))
  assert.doesNotMatch(html, /hm-trust|changenow-mount|id="guide"|footer class="small"/)
})
test('every static no-script notice sits inside a named landmark, including without JavaScript', () => {
  for (const name of readdirSync(new URL('../web/', import.meta.url)).filter(n => n.endsWith('.html'))) {
    const html = readFileSync(new URL(`../web/${name}`, import.meta.url), 'utf8')
    if (html.includes('<noscript>')) assert.match(html, /<div role="region" aria-label="JavaScript information"><noscript>[\s\S]*?<\/noscript><\/div>/, name)
  }
})
