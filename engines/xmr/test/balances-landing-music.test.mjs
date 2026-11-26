import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')

// Music belongs to the World only; the Pad's landing page stays silent.
test('Pad landing page plays no music', () => {
  assert.doesNotMatch(html, /<audio|landing-music/)
})
