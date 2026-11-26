import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { effectivePriceAtomic, reviewFeeRows } from '../web/js/transaction-review.js'

const show = (value) => (BigInt(value) / 1_000_000_000_000n).toString()

test('terminal transaction review derives effective price with integer money math', () => {
  assert.equal(effectivePriceAtomic(101n, 10n), 10n)
  assert.equal(effectivePriceAtomic(101n, 0n), null)
  assert.equal(effectivePriceAtomic('9007199254740993000000', '3'), 3002399751580331000000n)
})

test('terminal transaction review lists every fee the authoritative quote names, including zero', () => {
  const rows = reviewFeeRows({
    platformFeeAtomic: 1_000_000_000_000n,
    creatorFeeAtomic: 2n,
    holderFeeAtomic: 0n,
    lpFeeAtomic: 4n,
    terminalFeeAtomic: 5n,
    withdrawalFeeAtomic: 6n,
    exitFeeAtomic: 7n,
  }, show, { includeExit: true })
  assert.deepEqual(rows.map(([label]) => label), [
    'Platform fee', 'Creator fee', 'Holder fee', 'LP fee', 'Terminal fee', 'Withdrawal fee', 'Network fee',
  ])
  assert.equal(rows[0][1], '1 XMR')
  assert.equal(rows[2][1], '0 XMR')
})

test('terminal money actions cross the shared review boundary before execution or address creation', () => {
  const terminal = readFileSync(new URL('../web/js/terminal.js', import.meta.url), 'utf8')
  const pool = readFileSync(new URL('../web/js/pool.js', import.meta.url), 'utf8')
  const orders = readFileSync(new URL('../web/js/terminal-orders-ui.js', import.meta.url), 'utf8')
  for (const source of [terminal, pool, orders]) assert.doesNotMatch(source, /\bconfirm\s*\(/)
  for (const call of ['bal.instantBuy(', 'api.submitOrder(', 'api.submitExit(', 'bal.sellToBalance(']) {
    assert.ok(terminal.lastIndexOf('reviewTransaction({', terminal.indexOf(call)) >= 0, `${call} must follow a transaction review`)
  }
  assert.ok(pool.lastIndexOf('reviewTransaction({', pool.indexOf('api.submitLpAdd(')) >= 0)
  assert.ok(orders.lastIndexOf('reviewTransaction({', orders.indexOf('balance.placeRestingBuy(')) >= 0)
})
