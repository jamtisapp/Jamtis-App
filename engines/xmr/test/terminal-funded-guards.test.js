import test from 'node:test'
import assert from 'node:assert/strict'
import { assertReferralAcceptance, assertReadRpcMethod, forbidPayouts, PLAN, SCENARIOS } from '../tools/terminal-orders-funded.mjs'

const accepted=()=>({finished:'2026-10-20T19:00:00.000Z',market:{assetId:'11'.repeat(32)},bookAddress:'stagenet-book',results:[{name:'independent real Monero reserve proof',pass:true,evidence:{good:true,total:100,spent:0,liabilitiesAtomic:'80'}}],done:{withdrawal:{status:'paid',withdrawalId:'w',txid:'aa'.repeat(32)},...Object.fromEntries(['l1','l2','l3'].map(role=>[`claim-${role}`,{status:'paid',claimId:role,txid:'bb'.repeat(32)}]))}})

test('terminal funded work cannot start before all ancestor claims and the original proof are accepted',()=>{
  assert.doesNotThrow(()=>assertReferralAcceptance(accepted()))
  for(const mutate of [s=>delete s.finished,s=>delete s.done['claim-l3'],s=>s.done.withdrawal.status='pending',s=>s.runningStep='claim-l2',s=>s.results[0].pass=false]){
    const s=accepted();mutate(s);assert.throws(()=>assertReferralAcceptance(s),/acceptance|unfinished|paid|proof|running/i)
  }
  assert.equal(PLAN.maxBuyFills,3)
  assert.equal(PLAN.maxBuyDebitsAtomic,PLAN.tradeAtomic*3n)
})

test('direct rehearsal RPC allows only reads and reserve verification, never funding or relay',()=>{
  for(const method of ['get_address','check_reserve_proof'])assert.doesNotThrow(()=>assertReadRpcMethod(method))
  for(const method of ['transfer','transfer_split','relay_tx','sweep_all','create_wallet'])assert.throws(()=>assertReadRpcMethod(method),/read-only|forbidden/)
})

test('a historical PASS flag cannot authorize terminal work against a fully spent reserve proof',()=>{
  const s=accepted();s.results[0].evidence.spent=100
  assert.throws(()=>assertReferralAcceptance(s),/unspent|reserve|proof/i)
})

test('only an unspent correction bound to the same completed payouts can supersede the historical proof',()=>{
  const s=accepted();s.results[0].evidence.spent=100
  const correction={finishedAt:'2026-10-20T20:00:00.000Z',withdrawalTxid:s.done.withdrawal.txid,
    claimTxids:Object.fromEntries(['l1','l2','l3'].map(role=>[role,s.done[`claim-${role}`].txid])),
    proof:{address:s.bookAddress},checked:{good:true,total:100,spent:0},liabilitiesAtomic:'80'}
  assert.equal(assertReferralAcceptance(s,correction).proofSource,'correction')
  for(const mutate of [c=>c.withdrawalTxid='wrong',c=>c.claimTxids.l3='wrong',c=>c.proof.address='other-book',c=>c.checked.spent=100]) {
    const c=structuredClone(correction);mutate(c);assert.throws(()=>assertReferralAcceptance(s,c),/corrected|unspent|proof/)
  }
})

test('funded limit-sell acceptance actually exercises a limit, not a second stop-loss',()=>{
  assert.equal(SCENARIOS.limitSellFill.triggerKind,1)
  assert.equal(SCENARIOS.limitSellFill.marketableLimit,true)
})

test('even accidental book payout calls are blocked before native wallet spending',async()=>{
  let called=0
  const wallet={transfer:async()=>{called++},transferMany:async()=>{called++}}
  forbidPayouts(wallet)
  await assert.rejects(wallet.transfer(),/forbids.*payout/i)
  await assert.rejects(wallet.transferMany(),/forbids.*payout/i)
  assert.equal(called,0)
})
