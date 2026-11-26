import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('wallet distinguishes the XMRPad recovery key from a Monero wallet and reports funding state', () => {
  const html = readFileSync(new URL('../web/wallet.html', import.meta.url), 'utf8')
  const js = readFileSync(new URL('../web/js/wallet.js', import.meta.url), 'utf8')
  assert.match(html, /It is not a Monero wallet address/)
  assert.match(html, /Cake Wallet or the official Monero GUI/)
  assert.match(js, /Funding is currently closed/)
  assert.match(js, /Each deposit or order shows its own Monero payment address/)
  assert.match(js, /info\?\.safety\?\.halt\?\.halted/)
  const balance = readFileSync(new URL('../web/js/balance.js', import.meta.url), 'utf8')
  assert.match(balance, /fundingBlocked = live\?\.safety\?\.newMoneyIn !== 'open'/)
  assert.match(balance, /No deposit address will be created until the Pad reports funding as open/)
  assert.match(html, /Referral earnings go to your Moonero balance/)
  assert.doesNotMatch(html, /id="refpayout"/)
  assert.match(js, /const payoutTo = await depositAddress\(\)/)
  const account = readFileSync(new URL('../web/js/account.js', import.meta.url), 'utf8')
  assert.match(account, /await prepareMainBalance\(\)/)
})
