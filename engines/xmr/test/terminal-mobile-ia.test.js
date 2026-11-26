import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const html = readFileSync(new URL('../web/terminal.html', import.meta.url), 'utf8')
const script = readFileSync(new URL('../web/js/terminal.js', import.meta.url), 'utf8')
const css = readFileSync(new URL('../web/terminal-mobile.css', import.meta.url), 'utf8')

test('terminal mobile IA has three primary modes and focused data views', () => {
  const modes = [...html.matchAll(/class="apptab" data-view="([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(modes, ['chart', 'activity', 'data'])
  const dataViews = [...html.matchAll(/class="data-tab" data-data="([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(dataViews, ['positions', 'orders', 'holders', 'stats', 'proof'])
  assert.match(html, /id="project-switcher-toggle"[^>]*aria-controls="pane-markets"/)
  assert.match(html, /id="activity-filter"/)
})

test('terminal mobile data stays project scoped and avoids wallet surveillance metrics', () => {
  assert.match(html, /Aliases are unique to this coin/)
  assert.match(script, /api\.holders\(assetAtStart, 50, holderOffset\)/)
  assert.match(script, /fill\.kind === state\.activityFilter/)
  assert.match(script, /does not search for or link wallets across coins/)
  const mobileSurface = html.slice(html.indexOf('terminal-marketbar'))
  assert.doesNotMatch(mobileSurface, /\b(?:PnL|USD|market cap|tracked wallets?)\b/i)
})

test('terminal mobile controls keep touch targets and transaction review boundary', () => {
  assert.match(css, /\.data-tab[\s\S]*?min-height:\s*44px/)
  assert.match(css, /\.terminal-project-switch[\s\S]*?min-height:\s*52px/)
  assert.match(css, /position:\s*sticky/)
  assert.match(html, /transaction-review\.js|terminal-orders\.css/)
  assert.match(script, /reviewTransaction\(\{/)
})
