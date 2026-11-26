// The simulation is only worth anything if it is driving the real engine, so
// these tests assert exactly that and nothing about economics.
//
// Three properties, each of which would be silently lost the first time someone
// "simplified" the harness:
//
//   1. a swept constant reaches the product        (change the fee, the book's
//                                                   own fee pot changes)
//   2. a run is reproducible from its seed         (a result nobody can re-run
//                                                   is an anecdote)
//   3. the invariants the product publishes hold   (solvency, and the wallet
//                                                   holding at least what the
//                                                   book says it owes)

import test from 'node:test'
import assert from 'node:assert/strict'
import { FEES } from '../server/config.js'
import { runWorld } from '../sim/lib/metrics.js'

const SMALL = {
  agents: 16,
  ticks: 60,
  blocksPerTick: 5,
  sampleEvery: 5,
  market: { name: 'Harness', symbol: 'HARN' },
}

test('the simulation trades through the real book and stays solvent', async () => {
  const result = await runWorld({ ...SMALL, seed: 7, label: 'harness' })
  assert.ok(result.engine.buyFills > 0, 'the run must actually fill buys')
  assert.equal(result.engine.solvencyBreaches, 0, 'the reserve must cover every holder, every sample')
  assert.equal(result.engine.walletBreaches, 0, 'the wallet must hold at least what the book publishes')
  assert.equal(result.engine.shortfallAtomic, 0n)
  assert.ok(result.engine.operatorFeesAtomic > 0n, 'fees must land in the book, not in the simulation')
  assert.ok(result.engine.liabilityRoot, 'a run that fills orders must publish a liability root')
})

test('sweeping a fee changes what the book charges', async () => {
  const cheap = await runWorld({ ...SMALL, seed: 7, fees: { buyBps: 25n }, label: 'cheap' })
  const dear = await runWorld({ ...SMALL, seed: 7, fees: { buyBps: 400n }, label: 'dear' })
  assert.ok(
    dear.engine.operatorFeesAtomic > cheap.engine.operatorFeesAtomic,
    'a higher buy fee must produce more fee revenue on identical order flow',
  )
  assert.equal(FEES.buyBps, 100n, 'the sweep must put the shipped constant back afterwards')
})

test('the same seed produces the same run', async () => {
  const a = await runWorld({ ...SMALL, seed: 11, label: 'a' })
  const b = await runWorld({ ...SMALL, seed: 11, label: 'b' })
  assert.equal(a.engine.operatorFeesAtomic, b.engine.operatorFeesAtomic)
  assert.equal(a.engine.buyVolumeAtomic, b.engine.buyVolumeAtomic)
  assert.equal(a.engine.soldUnits, b.engine.soldUnits)
  assert.equal(a.model.buysPlaced, b.model.buysPlaced)
})

test('a bank run does not break the published solvency claim', async () => {
  const result = await runWorld({
    ...SMALL,
    ticks: 120,
    seed: 3,
    panicFromTick: 60,
    label: 'panic',
  })
  assert.equal(result.engine.solvencyBreaches, 0)
  assert.equal(result.engine.walletBreaches, 0)
  assert.ok(result.model.sellsPaid > 0, 'a panic must actually pay people out')
})
