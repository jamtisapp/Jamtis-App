import test from 'node:test'
import assert from 'node:assert/strict'
import { terminalDecision } from '../server/terminal-orders.js'

const buy=over=>({side:'buy',triggerKind:1,triggerPriceAtomic:3n,maximumPriceAtomic:3n,spotAtomic:2n,quote:{spentAtomic:9n,unitsOut:3n,terminalBps:100n},...over})
const sell=over=>({side:'sell',triggerKind:1,triggerPriceAtomic:10n,units:10n,minProceedsAtomic:80n,spotAtomic:10n,quote:{netAtomic:100n,terminalBps:100n},...over})

test('terminal limit buy uses exact all-in cross multiplication, never rounded per-unit division', () => {
  assert.equal(terminalDecision(buy({})).eligible,true)
  assert.equal(terminalDecision(buy({quote:{spentAtomic:10n,unitsOut:3n,terminalBps:100n}})).eligible,false)
  const u=2n**60n
  assert.equal(terminalDecision(buy({triggerPriceAtomic:u,maximumPriceAtomic:u,quote:{spentAtomic:u*u+1n,unitsOut:u,terminalBps:100n}})).eligible,false)
})

test('terminal limit sell requires both trading-net per-unit limit and signed total net floor', () => {
  assert.equal(terminalDecision(sell({})).eligible,true)
  assert.equal(terminalDecision(sell({quote:{netAtomic:99n,terminalBps:100n}})).eligible,false)
  assert.equal(terminalDecision(sell({minProceedsAtomic:101n})).eligible,false)
})

test('stop-loss equality latches without guaranteeing a fill across a price gap', () => {
  const first=terminalDecision(sell({triggerKind:2,triggerPriceAtomic:50n,spotAtomic:50n,quote:{netAtomic:70n,terminalBps:100n}}))
  assert.equal(first.triggered,true)
  assert.equal(first.eligible,false)
  const later=terminalDecision(sell({triggerKind:2,triggerPriceAtomic:50n,spotAtomic:100n,triggered:first.triggered,quote:{netAtomic:90n,terminalBps:100n}}))
  assert.equal(later.triggered,true)
  assert.equal(later.eligible,true)
})

test('take-profit triggers at or above, while untouched stops do not execute', () => {
  assert.equal(terminalDecision(sell({triggerKind:3,triggerPriceAtomic:50n,spotAtomic:49n})).eligible,false)
  assert.equal(terminalDecision(sell({triggerKind:3,triggerPriceAtomic:50n,spotAtomic:50n})).eligible,true)
  assert.equal(terminalDecision(sell({triggerKind:2,triggerPriceAtomic:50n,spotAtomic:51n})).triggered,false)
})

test('a zero-atomic marginal price still crosses a positive stop-loss trigger', () => {
  const r=terminalDecision(sell({triggerKind:2,triggerPriceAtomic:1n,spotAtomic:0n}))
  assert.equal(r.triggered,true)
  assert.equal(r.eligible,true)
  assert.throws(()=>terminalDecision(sell({triggerKind:2,spotAtomic:-1n})),/negative/)
})

test('missing terminal fees, zero limits, unknown kinds and stop buys fail closed', () => {
  assert.throws(()=>terminalDecision(buy({quote:{spentAtomic:9n,unitsOut:3n,terminalBps:0n}})),/terminal fee/)
  assert.throws(()=>terminalDecision(buy({maximumPriceAtomic:0n})),/positive/)
  assert.throws(()=>terminalDecision(sell({minProceedsAtomic:0n})),/positive/)
  assert.throws(()=>terminalDecision(sell({triggerKind:99})),/trigger/)
  assert.throws(()=>terminalDecision(buy({triggerKind:2})),/sell/)
})
