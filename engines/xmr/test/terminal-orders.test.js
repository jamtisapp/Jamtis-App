import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { boot, makeMarket, keypair, signOp, hex, unhex } from './attack/helpers.mjs'
import { deposit, balanceOf, balanceBuy } from './balances-helpers.mjs'
import { encodeBalanceBuyBody, encodeBalanceSellBody, encodeTerminalOrderBody, encodeTerminalCancelBody } from '../shared/ops-codec.js'
import { quoteBuy, quoteSell, spotPrice } from '../server/curve.js'
import { spendMarkerFor } from '../server/ops.js'
import { verifyBalanceReceipt } from '../server/balances.js'
import { checkInvariants } from '../audit/invariants.mjs'
import { protBoot, enable2fa, opAuth, opProof, sec } from './protections-helpers.mjs'
import { createServer } from '../server/index.js'
import { verifyOp } from '../server/ops.js'
import { signLink } from '../server/protections.js'

const XMR=10n**12n, rnd=()=>crypto.randomBytes(32), pk=k=>hex(k.pub)
async function world(options={}) {
  const c=boot({balances:true,terminalOrders:true,referralsV2:true,...options}), k=keypair()
  const {assetId}=await makeMarket(c)
  await deposit(c,k,3n*XMR)
  return {...c,k,assetId}
}
function bundle(c,{side='buy',kind=1,price=1n,maximum=price,minimum=1n,venue='terminal',expires=BigInt(c.wallet.blockHeight+100),note=null,noteOwner=c.k}={}) {
  const execution=side==='buy'
    ?signOp(encodeBalanceBuyBody({balancePk:c.k.pub,assetId:unhex(c.assetId),notePk:noteOwner.pub,rho:rnd(),spendAtomic:XMR,maxPricePerUnit:maximum,nonce:rnd(),notAfterHeight:expires,venue}),c.k.priv)
    :signOp(encodeBalanceSellBody({ownerPk:c.k.pub,balancePk:c.k.pub,assetId:unhex(c.assetId),rho:note.rhoBytes,value:note.unitsOut,minProceeds:minimum,spendMarker:spendMarkerFor(note.rhoBytes,c.k.pub),notAfterHeight:expires,venue}),c.k.priv)
  const executionHash=crypto.createHash('sha256').update(execution).digest()
  const op=signOp(encodeTerminalOrderBody({ownerPk:c.k.pub,nonce:rnd(),triggerKind:kind,triggerPriceAtomic:price,notAfterHeight:expires,executionHash}),c.k.priv)
  return {body:{op:hex(op),executionOp:hex(execution)},execution,op}
}
const cancel=(c,id,k=c.k)=>signOp(encodeTerminalCancelBody({ownerPk:k.pub,orderId:unhex(id),nonce:rnd(),notAfterHeight:BigInt(c.wallet.blockHeight+100)}),k.priv)
const clean=c=>assert.deepEqual(checkInvariants(c.db,{book:c.book,outbox:c.book.outbox}),[])

test('terminal orders default off without schema or accidental execution surface', () => {
  const c=boot({balances:true})
  assert.equal(c.book.terminalOrders.enabled,false)
  assert.equal(c.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'terminal_orders'").get(),undefined)
  c.db.close()
})

test('a resting limit does not spend early; raw execution replay is refused before and after cancellation', async () => {
  const c=await world(), b=bundle(c)
  const placed=await c.book.terminalOrders.place(b.body)
  assert.equal(placed.status,'open')
  assert.equal(verifyBalanceReceipt(placed.receipt),true)
  assert.equal(JSON.stringify(placed).includes(hex(b.execution)),false)
  await c.book.terminalOrders.runCycle()
  assert.equal(balanceOf(c,c.k),3n*XMR)
  await assert.rejects(c.book.balances.submitBuy(b.execution),/resting|terminal order/i)
  const r=await c.book.terminalOrders.cancel(cancel(c,placed.orderId))
  assert.equal(r.status,'cancelled')
  await assert.rejects(c.book.balances.submitBuy(b.execution),/resting|terminal order/i)
  await assert.rejects(c.book.terminalOrders.place(b.body),/already|duplicate|resting/i)
  clean(c);c.db.close()
})

test('cancelled execution authorizations cannot be deleted and accidentally made replayable by history cleanup', async () => {
  const c=await world(), b=bundle(c), placed=await c.book.terminalOrders.place(b.body)
  await c.book.terminalOrders.cancel(cancel(c,placed.orderId))
  assert.throws(()=>c.db.prepare('DELETE FROM terminal_orders WHERE id = ?').run(placed.orderId),/permanent|append-only/i)
  await assert.rejects(c.book.balances.submitBuy(b.execution),/resting|terminal order/i)
  clean(c);c.db.close()
})

test('final terminal states cannot be resurrected by a later state write', async () => {
  const c=await world(), b=bundle(c), placed=await c.book.terminalOrders.place(b.body)
  await c.book.terminalOrders.cancel(cancel(c,placed.orderId))
  assert.throws(()=>c.db.prepare("UPDATE terminal_orders SET state = 'open' WHERE id = ?").run(placed.orderId),/final|resurrect|permanent/i)
  assert.equal(c.book.terminalOrders.get(placed.orderId).status,'cancelled')
  clean(c);c.db.close()
})

test('terminal cancellation retains its original owner-signed bytes for independent audit', async () => {
  const c=await world(), placed=await c.book.terminalOrders.place(bundle(c).body), op=cancel(c,placed.orderId)
  await c.book.terminalOrders.cancel(op)
  const row=c.db.prepare('SELECT op_hex FROM terminal_cancels WHERE order_id = ?').get(placed.orderId)
  assert.equal(hex(verifyOp(Buffer.from(row.op_hex,'hex'),2).fields.orderId),placed.orderId)
  assert.equal(row.op_hex,hex(op))
  clean(c);c.db.close()
})

test('I21 detects a terminal filled state without its atomic trade and signed fill receipt', async () => {
  const c=await world(), placed=await c.book.terminalOrders.place(bundle(c).body)
  c.db.prepare("UPDATE terminal_orders SET state = 'filled',trade_id = 'missing-trade' WHERE id = ?").run(placed.orderId)
  assert.ok(checkInvariants(c.db,{book:c.book,outbox:c.book.outbox}).some(v=>v.invariant==='I21'))
  c.db.close()
})

test('an executable limit buys once with exact terminal fees under parallel engine cycles', async () => {
  const c=await world(), q=quoteBuy(c.book.market(c.assetId),XMR,{terminalBps:100n})
  const price=q.spentAtomic/q.unitsOut+1n, b=bundle(c,{price})
  const placed=await c.book.terminalOrders.place(b.body)
  await Promise.all(Array.from({length:8},()=>c.book.terminalOrders.runCycle()))
  const r=c.book.terminalOrders.get(placed.orderId)
  assert.equal(r.status,'filled')
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM bal_buys').get().n,1)
  assert.equal(verifyBalanceReceipt(r.fillReceipt),true)
  assert.ok(BigInt(r.fillReceipt.terminalFeeAtomic)>0n)
  assert.equal(c.book.revenue.bySource().withdrawal.feeAtomic,0n)
  await assert.rejects(c.book.balances.submitBuy(b.execution),/resting|terminal order/i)
  await assert.rejects(c.book.terminalOrders.cancel(cancel(c,r.orderId)),/filled/i)
  clean(c);c.db.close()
})

test('resting eligibility uses the same reward-discounted quote as actual balance settlement', async () => {
  const c=await world()
  c.book.rewards.discountPctFor=()=>50n
  const market=c.book.market(c.assetId), discounted=quoteBuy(market,XMR,{platformDiscountPct:50n,terminalBps:100n})
  const price=(discounted.spentAtomic+discounted.unitsOut-1n)/discounted.unitsOut
  const plain=quoteBuy(market,XMR,{terminalBps:100n})
  assert.ok(plain.spentAtomic>price*plain.unitsOut,'fixture must distinguish discounted eligibility')
  const placed=await c.book.terminalOrders.place(bundle(c,{price}).body)
  await c.book.terminalOrders.runCycle()
  assert.equal(c.book.terminalOrders.get(placed.orderId).status,'filled')
  clean(c);c.db.close()
})

test('required execution limits, terminal venue, matching wrapper/inner expiry and owner are enforced', async () => {
  const c=await world()
  await assert.rejects(c.book.terminalOrders.place(bundle(c,{venue:'pad'}).body),/terminal/i)
  assert.throws(()=>bundle(c,{maximum:0n}),/limit|positive/i)
  await assert.rejects(c.book.terminalOrders.place(bundle(c,{kind:2}).body),/sell/i)
  const b=bundle(c), other=keypair()
  const op=signOp(encodeTerminalOrderBody({ownerPk:other.pub,nonce:rnd(),triggerKind:1,triggerPriceAtomic:1n,notAfterHeight:BigInt(c.wallet.blockHeight+100),executionHash:crypto.createHash('sha256').update(b.execution).digest()}),other.priv)
  await assert.rejects(c.book.terminalOrders.place({op:hex(op),executionOp:hex(b.execution)}),/owner|signer/i)
  const wrongExpiry=signOp(encodeTerminalOrderBody({ownerPk:c.k.pub,nonce:rnd(),triggerKind:1,triggerPriceAtomic:1n,notAfterHeight:BigInt(c.wallet.blockHeight+99),executionHash:crypto.createHash('sha256').update(b.execution).digest()}),c.k.priv)
  await assert.rejects(c.book.terminalOrders.place({op:hex(wrongExpiry),executionOp:hex(b.execution)}),/expiry/i)
  clean(c);c.db.close()
})

test('only the owner can cancel; expiry permanently revokes registered execution payloads', async () => {
  const c=await world(), b=bundle(c,{expires:BigInt(c.wallet.blockHeight+1)})
  const placed=await c.book.terminalOrders.place(b.body)
  await assert.rejects(c.book.terminalOrders.cancel(cancel(c,placed.orderId,keypair())),/owner/i)
  c.wallet.mine(2);await c.book.terminalOrders.runCycle()
  assert.equal(c.book.terminalOrders.get(placed.orderId).status,'expired')
  await assert.rejects(c.book.balances.submitBuy(b.execution),/resting|terminal order/i)
  assert.equal(balanceOf(c,c.k),3n*XMR)
  clean(c);c.db.close()
})

test('stop-loss and take-profit sell whole notes into balances without a withdrawal charge', async () => {
  for(const kind of [2,3]) {
    const c=await world(), note=await balanceBuy(c,{bal:c.k,note:c.k,assetId:c.assetId,spend:XMR})
    const price=spotPrice(c.book.market(c.assetId)), b=bundle(c,{side:'sell',kind,price,note})
    const placed=await c.book.terminalOrders.place(b.body)
    await c.book.terminalOrders.runCycle()
    const r=c.book.terminalOrders.get(placed.orderId)
    assert.equal(r.status,'filled')
    assert.ok(r.triggerHeight>0)
    assert.equal(c.db.prepare('SELECT count(*) AS n FROM bal_sells').get().n,1)
    assert.ok(BigInt(r.fillReceipt.terminalFeeAtomic)>0n)
    assert.equal(c.book.revenue.bySource().withdrawal.feeAtomic,0n)
    clean(c);c.db.close()
  }
})

test('triggered stop-limit gaps retain the signed net floor and do not consume their note', async () => {
  const c=await world(), note=await balanceBuy(c,{bal:c.k,note:c.k,assetId:c.assetId,spend:XMR})
  const m=c.book.market(c.assetId),q=quoteSell(m,note.unitsOut,0n,{terminalBps:100n})
  const b=bundle(c,{side:'sell',kind:2,price:spotPrice(m),minimum:q.netAtomic+1n,note})
  const placed=await c.book.terminalOrders.place(b.body)
  await c.book.terminalOrders.runCycle()
  assert.equal(c.book.terminalOrders.get(placed.orderId).status,'triggered')
  assert.equal(c.db.prepare('SELECT spent FROM notes WHERE owner_pk = ? AND rho = ?').get(pk(c.k),hex(note.rhoBytes)).spent,0)
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM bal_sells').get().n,0)
  clean(c);c.db.close()
})

test('failure to commit terminal filled state rolls back trade debit, nonce, fees, note and receipts', async () => {
  const c=await world(), q=quoteBuy(c.book.market(c.assetId),XMR,{terminalBps:100n})
  const placed=await c.book.terminalOrders.place(bundle(c,{price:q.spentAtomic/q.unitsOut+1n}).body)
  const before=c.book.revenue.bySource().total.feeAtomic
  c.db.exec("CREATE TRIGGER refuse_terminal_fill BEFORE UPDATE ON terminal_orders WHEN NEW.state = 'filled' BEGIN SELECT RAISE(ABORT,'forced terminal state failure'); END")
  await c.book.terminalOrders.runCycle()
  assert.equal(c.book.terminalOrders.get(placed.orderId).status,'open')
  assert.equal(balanceOf(c,c.k),3n*XMR)
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM bal_buys').get().n,0)
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM notes').get().n,0)
  assert.equal(c.book.revenue.bySource().total.feeAtomic,before)
  clean(c);c.db.close()
})

async function protectedWorld() {
  const c=protBoot({book:{balances:true,terminalOrders:true,referralsV2:true}}), k=keypair()
  const {assetId}=await makeMarket(c)
  await deposit(c,k,3n*XMR)
  await enable2fa(c.book,k)
  return {...c,k,assetId}
}

test('protected resting execution uses its one-op placement grant without storing or replaying second-factor secrets', async () => {
  const c=await protectedWorld(), q=quoteBuy(c.book.market(c.assetId),XMR,{terminalBps:100n})
  const b=bundle(c,{price:q.spentAtomic/q.unitsOut+1n})
  await assert.rejects(c.book.terminalOrders.place(b.body),/second factor/i)
  const placed=await c.book.terminalOrders.place(b.body,opAuth(b.execution)), calls=c.sf.calls.length
  const stored=c.db.prepare('SELECT grant_json FROM terminal_orders WHERE id = ?').get(placed.orderId)
  assert.equal(stored.grant_json.includes('proof:'),false)
  await c.book.terminalOrders.runCycle()
  assert.equal(c.book.terminalOrders.get(placed.orderId).status,'filled')
  assert.equal(c.sf.calls.length,calls)
  clean(c);c.db.close()
})

test('account setting changes at the same timestamp invalidate previously authorized resting spends', async () => {
  const c=await protectedWorld(), q=quoteBuy(c.book.market(c.assetId),XMR,{terminalBps:100n})
  const b=bundle(c,{price:q.spentAtomic/q.unitsOut+1n}), placed=await c.book.terminalOrders.place(b.body,opAuth(b.execution))
  // The test clock does not advance: an updated_at timestamp is insufficient.
  await sec(c.book,c.k,'allowlist-on')
  await c.book.terminalOrders.runCycle()
  const r=c.book.terminalOrders.get(placed.orderId)
  assert.equal(r.status,'open')
  assert.match(r.reason,/protection|authorization|changed/i)
  assert.equal(balanceOf(c,c.k),3n*XMR)
  clean(c);c.db.close()
})

test('a freeze stops resting execution but does not trap signed cancellation', async () => {
  const c=await protectedWorld(), q=quoteBuy(c.book.market(c.assetId),XMR,{terminalBps:100n})
  const b=bundle(c,{price:q.spentAtomic/q.unitsOut+1n}), placed=await c.book.terminalOrders.place(b.body,opAuth(b.execution))
  await sec(c.book,c.k,'freeze')
  await c.book.terminalOrders.runCycle()
  assert.equal(c.book.terminalOrders.get(placed.orderId).status,'open')
  assert.equal(balanceOf(c,c.k),3n*XMR)
  assert.equal((await c.book.terminalOrders.cancel(cancel(c,placed.orderId))).status,'cancelled')
  clean(c);c.db.close()
})

test('a terminal wrapper alone never counts as a protected-spend authorization', async () => {
  const c=await protectedWorld(), b=bundle(c)
  await assert.rejects(c.book.protections.guardOp(verifyOp(b.op,2),null),/signed execution|inner execution/i)
  c.db.close()
})

test('terminal HTTP placement guards the exact inner signature and factor, including freezes; cancellation remains available', async () => {
  const c=await protectedWorld(), server=createServer(c)
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  const base=`http://127.0.0.1:${server.address().port}`
  const post=(body,proof)=>fetch(base+'/api/terminal/orders',{method:'POST',headers:{'content-type':'application/json',...(proof?{'x-xmrpad-second-factor':proof}:{})},body:JSON.stringify(body)})
  try {
    const b=bundle(c)
    assert.equal((await post(b.body)).status,403)
    assert.equal((await post(b.body,opProof(bundle(c).execution))).status,403)
    const allowed=await post(b.body,opProof(b.execution))
    assert.equal(allowed.status,200)
    const placed=(await allowed.json()).data
    assert.equal(placed.status,'open')
    assert.equal(JSON.stringify(placed).includes(hex(b.execution)),false)
    await sec(c.book,c.k,'freeze')
    const fresh=bundle(c), frozen=await post(fresh.body,opProof(fresh.execution))
    assert.equal(frozen.status,403)
    assert.match((await frozen.json()).error,/frozen/i)
    const cancelled=await fetch(base+'/api/terminal/orders/cancel',{method:'POST',headers:{'content-type':'text/plain'},body:hex(cancel(c,placed.orderId))})
    assert.equal(cancelled.status,200)
    assert.equal((await cancelled.json()).data.status,'cancelled')
  } finally {await new Promise(r=>server.close(r));c.db.close()}
})

test('terminal HTTP placement forwards the cosigned birth link for a protected derived note key', async () => {
  const c=await protectedWorld(), noteOwner=keypair(), b=bundle(c,{noteOwner}), server=createServer(c)
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  try {
    const link=signLink({network:c.book.protections.network,accountPk:pk(c.k),key:pk(noteOwner),nonce:crypto.randomBytes(16).toString('hex')},c.k.priv,noteOwner.priv)
    const res=await fetch(`http://127.0.0.1:${server.address().port}/api/terminal/orders`,{method:'POST',headers:{'content-type':'application/json','x-xmrpad-second-factor':opProof(b.execution),'x-xmrpad-account-link':JSON.stringify(link)},body:JSON.stringify(b.body)})
    const response=await res.json()
    assert.equal(res.status,200,response.error)
    assert.equal(c.book.protections.accountOf(pk(noteOwner)).accountPk,pk(c.k))
    assert.equal(response.data.status,'open')
  } finally {await new Promise(r=>server.close(r));c.db.close()}
})
