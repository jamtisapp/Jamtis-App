import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('Portfolio names inventory, sellability, confirmation, claims, pools, NFTs and live recency', () => {
  const html = read('../web/positions.html')
  const js = read('../web/js/positions.js')
  assert.match(html, />Portfolio</)
  assert.match(html, />Project tokens</)
  assert.match(html, />Claimable earnings</)
  assert.match(html, />Pool positions</)
  assert.match(html, />Liquid NFTs</)
  assert.match(js, /sellable now/)
  assert.match(js, /confirming/i)
  assert.match(js, /Current at wallet block/)
  assert.match(js, /not transaction history/)
})

test('Portfolio resolved empty and error states each expose one enabled contextual link', () => {
  const js = read('../web/js/positions.js')
  for (const label of ['Browse projects', 'Find a pool', 'Browse Liquid NFTs', 'Open Wallet', 'Retry portfolio']) {
    assert.match(js, new RegExp(`['\"]${label}['\"]`), label)
  }
  assert.match(js, /function emptyRow\(message, action, href\)/)
  assert.doesNotMatch(js, /Could not load project tokens\. Reload/)
})

test('Wallet distinguishes XMRPad recovery from external Monero custody and keeps empty states actionable', () => {
  const html = read('../web/wallet.html')
  const js = read('../web/js/wallet.js')
  assert.match(html, /XMRPad recovery key controls project tokens/)
  assert.match(html, /not a Monero wallet address/)
  assert.match(html, /not a Monero wallet or seed phrase/)
  assert.match(html, /external Monero wallet, such as Cake Wallet or the official Monero GUI/)
  assert.match(html, /does not restore an external Monero wallet/)
  assert.match(js, /No projects on this device yet[\s\S]*Find a project/)
  assert.match(js, /No referral claims yet[\s\S]*View claimable earnings/)
})
