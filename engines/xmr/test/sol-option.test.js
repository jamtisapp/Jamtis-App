// One SOL option at a time: the one-tap flow when the book has a swap
// provider, the ChangeNOW widget otherwise; never both buttons on one page.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { oneTapEnabled, resetSolOption } from '../web/js/sol-option.js'

const reply = (status, body) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body })

test('one-tap is offered only when the book answers enabled: true', async () => {
  resetSolOption()
  assert.equal(await oneTapEnabled(reply(200, { success: true, data: { enabled: true, provider: 'trocador' } })), true)
  resetSolOption()
  assert.equal(await oneTapEnabled(reply(404, { success: false })), false, 'swap routes off')
  resetSolOption()
  assert.equal(await oneTapEnabled(reply(200, { success: true, data: { enabled: false } })), false)
  resetSolOption()
  assert.equal(await oneTapEnabled(async () => { throw new Error('offline') }), false)
  resetSolOption()
})

test('both mounts ask the same question, in opposite directions', () => {
  const addfunds = readFileSync(new URL('../web/js/addfunds.js', import.meta.url), 'utf8')
  const changenow = readFileSync(new URL('../web/js/changenow-mount.js', import.meta.url), 'utf8')
  assert.match(addfunds, /(from |import\()'\.\/sol-option\.js'/)
  assert.match(addfunds, /if \(!\(await oneTapEnabled\(\)\)\)/, 'one-tap hides itself without a provider')
  assert.match(changenow, /from '\.\/sol-option\.js'/)
  assert.match(changenow, /if \(await oneTapEnabled\(\)\)/, 'the ChangeNOW card hides itself when one-tap is available')
})
