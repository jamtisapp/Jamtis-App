// V-SLIP9: the opcode inventory guard (docs/slippage.md).
//
// Every opcode in shared/ops-codec.js must be classified by server/slippage.js:
// a trade (TRADE_LIMITS, with the field that carries its limit) or not a trade
// (NOT_TRADES, with the reason). A new opcode in neither fails here, and so
// does a new opcode whose name reads like a buy, a sell or a balance trade but
// is filed as "not a trade". Every trade's check must refuse its op with the
// limit at 0 and accept it with the limit present, on the decoded fields the
// book actually sees.

import test from 'node:test'
import assert from 'node:assert/strict'
import { OPCODE } from '../shared/ops-codec.js'
import { NOT_TRADES, TRADE_LIMITS, priceLimitProblem } from '../server/slippage.js'

const TRADE_NAME = /ORDER|EXIT|SWAP|BUY|SELL|MINT|TRADE|LP_ADD|LP_REMOVE/

test('V-SLIP9: every opcode is classified as a trade (with its limit) or as not a trade (with a reason)', () => {
  for (const [name, code] of Object.entries(OPCODE)) {
    const trade = Object.hasOwn(TRADE_LIMITS, code)
    const not = Object.hasOwn(NOT_TRADES, code)
    assert.ok(
      trade !== not,
      `opcode ${name} (${code}) must be in exactly one of TRADE_LIMITS / NOT_TRADES in server/slippage.js; a new buy or sell needs a required price limit`,
    )
    if (not) {
      assert.ok(typeof NOT_TRADES[code] === 'string' && NOT_TRADES[code].length > 10, `${name}: say why it carries no limit`)
      assert.ok(!TRADE_NAME.test(name), `${name} reads like a trade but is filed as not a trade; give it a required limit in TRADE_LIMITS`)
    }
  }
  // Nothing classified that does not exist.
  const codes = new Set(Object.values(OPCODE))
  for (const code of [...Object.keys(TRADE_LIMITS), ...Object.keys(NOT_TRADES)]) assert.ok(codes.has(Number(code)), `stale entry for opcode ${code}`)
})

test('V-SLIP9: each trade opcode is refused with its limit at 0 and accepted with it set', () => {
  for (const [name, code] of Object.entries(OPCODE)) {
    const rule = TRADE_LIMITS[code]
    if (!rule) continue
    assert.ok(rule.needs.length > 0, `${name} names the field(s) it needs`)
    const zero = { maxPricePerUnit: 0n, minProceeds: 0n, minShares: 0n, minAtomic: 0n, minUnits: 0n, minUnitsOut: 0n, minUnitsA: 0n, minUnitsB: 0n, maxPrice: 0n, triggerPriceAtomic: 0n, zapOut: false }
    const set = Object.fromEntries(Object.keys(zero).map((k) => [k, k === 'zapOut' ? false : 1n]))
    assert.ok(priceLimitProblem({ opcode: code, fields: zero }), `${name} with every limit at 0 must be refused`)
    assert.equal(priceLimitProblem({ opcode: code, fields: set }), '', `${name} with its limit set must pass`)
  }
  // Not-trades pass with no limit fields at all.
  for (const code of Object.keys(NOT_TRADES)) assert.equal(priceLimitProblem({ opcode: Number(code), fields: {} }), '')
})

test('V-SLIP9: every buy and every sell the book accepts today is in the inventory', () => {
  for (const name of ['ORDER', 'EXIT', 'LP_ADD', 'LP_REMOVE', 'ROUTE_ORDER', 'PAIR_SWAP', 'PAIR_LP_ADD', 'PAIR_LP_REMOVE', 'CHAR_MINT', 'CHAR_BUY']) {
    assert.ok(Object.hasOwn(TRADE_LIMITS, OPCODE[name]), `${name} must require a limit`)
  }
  // In-app balance trades, once the codec carries them (docs/balances.md).
  for (const name of ['BALANCE_BUY', 'BALANCE_SELL']) {
    if (OPCODE[name] !== undefined) assert.ok(Object.hasOwn(TRADE_LIMITS, OPCODE[name]), `${name} must require a limit`)
  }
})
