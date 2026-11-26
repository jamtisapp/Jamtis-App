import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const page = readFileSync(new URL('../web/due-diligence.html', import.meta.url), 'utf8')
const shell = readFileSync(new URL('../web/js/shell.js', import.meta.url), 'utf8')

test('due diligence page answers all eight questions and links live evidence', () => {
  for (let n = 1; n <= 8; n++) assert.match(page, new RegExp(`>${n}\\.`))
  for (const path of ['/api/health', '/api/rules', '/api/rules/history', '/api/liability-root', '/api/reserves', '/api/tokens']) assert.match(page, new RegExp(path.replaceAll('/', '\\/')))
})

test('disclosures reject false token, privacy, audit and custody implications', () => {
  // The Moonero token is a separate Solana project; the Pad never uses it.
  assert.match(page, /jamtis has no project token/i)
  assert.match(page, /settles in native XMR only/i)
  assert.match(page, /jamtis is not affiliated with the Monero Project/i)
  assert.doesNotMatch(page, /monerochan/i)
  assert.match(page, /no vault/i)
  assert.match(page, /no external audit report has been published/i)
  assert.match(page, /does not implement Monero’s ring signatures/i)
  assert.match(page, /not trustlessly locked/i)
  assert.match(page, /no endorsement, partnership or technical affiliation/i)
  assert.match(shell, /due-diligence\.html/)
})
