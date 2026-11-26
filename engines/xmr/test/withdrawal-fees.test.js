import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { boot, buy, sell, makeMarket, keypair, hex, signOp, unhex, lpAdd, lpRemove, claimDividends } from './attack/helpers.mjs'
import { bootChars, makeCollection, mint, buy as charBuy, claim as charClaim } from './attack/characters-helpers.mjs'
import { deposit, withdrawOp, balanceOf, balanceBuy, sellOp } from './balances-helpers.mjs'
import { encodeReferralBindBody, encodeReferralClaimBody, encodeCreatorClaimBody, encodeCharListBody } from '../shared/ops-codec.js'
import { checkInvariants } from '../audit/invariants.mjs'
import { verifyBalanceReceipt } from '../server/balances.js'
import { withdrawalBreakdown } from '../server/referral-v2.js'
import { quoteSell } from '../server/curve.js'
import { verifyOp } from '../server/ops.js'

const XMR = 10n**12n
const pk = k => hex(k.pub)
const expiry = c => BigInt(c.wallet.blockHeight + 100)
const clean = c => assert.deepEqual(checkInvariants(c.db,{book:c.book,outbox:c.book.outbox}),[])
async function chain(c) {
  const keys = Array.from({length:4},keypair)
  for (let i=1;i<4;i++) await c.book.submitReferralBind(signOp(encodeReferralBindBody({referredPk:keys[i].pub,referrerPk:keys[i-1].pub,nonce:crypto.randomBytes(32),notAfterHeight:expiry(c)}),keys[i].priv))
  return keys
}
const claimOp = (c,k,minProceeds=1n) => signOp(encodeReferralClaimBody({ownerPk:k.pub,nonce:crypto.randomBytes(32),minProceeds,notAfterHeight:expiry(c),payoutTo:'SIM-fee-claim'}),k.priv)

test('withdrawal quote: fee floor, separate network, BigInt rounding and nonpayable display', () => {
  assert.deepEqual(withdrawalBreakdown({amountAtomic:1000001n,networkFeeAtomic:123n,withdrawalBps:100n}),{
    amountAtomic:1000001n,networkFeeAtomic:123n,withdrawalBps:100n,withdrawalFeeAtomic:10000n,payoutAtomic:989878n,payable:true})
  assert.equal(withdrawalBreakdown({amountAtomic:200n,networkFeeAtomic:100n,withdrawalBps:100n}).payable,false)
  for (const args of [{amountAtomic:-1n,networkFeeAtomic:1n,withdrawalBps:100n},{amountAtomic:100n,networkFeeAtomic:1n,withdrawalBps:101n}]) assert.throws(()=>withdrawalBreakdown(args))
})

test('balance withdraw charges once, signs exact net and allocates only the fee to three tiers', async () => {
  const c = boot({balances:true,referralsV2:true}), keys = await chain(c), trader = keys[3]
  await deposit(c,trader,2n*XMR)
  assert.equal(c.book.revenue.bySource().withdrawal.feeAtomic,0n)
  const amount = XMR, q = c.book.withdrawals.quote(amount)
  const op = withdrawOp(c,{bal:trader,amount,minPayout:q.payoutAtomic})
  const r = await c.book.balances.submitWithdraw(op)
  assert.equal(r.payoutAtomic,q.payoutAtomic)
  assert.equal(r.withdrawalFeeAtomic,XMR/100n)
  assert.equal(balanceOf(c,trader),XMR)
  assert.equal(verifyBalanceReceipt(r.withdrawalReceipt),true)
  assert.equal(verifyBalanceReceipt({...r.withdrawalReceipt,payoutAtomic:'1'}),false)
  for (const [i,bps] of [2450n,700n,350n].entries()) assert.equal(c.book.referrals.earnedAtomic(pk(keys[2-i])),q.withdrawalFeeAtomic*bps/10000n)
  const rev = c.book.revenue.bySource().withdrawal
  assert.equal(rev.feeAtomic,rev.keptAtomic+rev.referralAtomic)
  await assert.rejects(c.book.balances.submitWithdraw(op))
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM withdrawal_charges').get().n,1)
  clean(c);c.db.close()
})

test('net minimum refusal does not consume nonce, debit, revenue or downstream credits', async () => {
  const c=boot({balances:true,referralsV2:true}), k=keypair()
  await deposit(c,k,XMR)
  const q=c.book.withdrawals.quote(XMR), op=withdrawOp(c,{bal:k,amount:XMR,minPayout:q.payoutAtomic+1n})
  await assert.rejects(c.book.balances.submitWithdraw(op),/below/)
  assert.equal(balanceOf(c,k),XMR)
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM withdrawal_charges').get().n,0)
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM bal_nonces WHERE signer_pk = ?').get(pk(k)).n,1) // deposit nonce only
  clean(c);c.db.close()
})

test('concurrent withdrawals cannot double spend or double charge', async () => {
  const c=boot({balances:true,referralsV2:true}), k=keypair()
  await deposit(c,k,XMR)
  const results=await Promise.allSettled(Array.from({length:8},()=>c.book.balances.submitWithdraw(withdrawOp(c,{bal:k,amount:XMR,minPayout:1n}))))
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM withdrawal_charges').get().n,1)
  clean(c);c.db.close()
})

test('internal balance sells do not charge withdrawal; on-chain curve exits do', async () => {
  const c=boot({balances:true,referralsV2:true}), k=keypair()
  const {assetId}=await makeMarket(c)
  await deposit(c,k,3n*XMR)
  const b=await balanceBuy(c,{bal:k,note:k,assetId,spend:XMR})
  await c.book.balances.submitSell(sellOp(c,{owner:k,bal:k,assetId,rho:b.rhoBytes,units:b.unitsOut}))
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM withdrawal_charges').get().n,0)
  const filled=await buy({...c,assetId,keys:k,atomic:XMR})
  const q=quoteSell(c.book.market(assetId),filled.units,c.book.exitFeeQuote().atomic,{withdrawalBps:c.book.withdrawals.bps})
  const r=await sell({...c,assetId,keys:k,rho:filled.rho,units:filled.units,value:filled.units,minProceeds:q.payoutAtomic})
  assert.equal(r.payoutAtomic,q.payoutAtomic)
  assert.equal(verifyBalanceReceipt(r.withdrawalReceipt),true)
  clean(c);c.db.close()
})

test('ordinary and zap-out LP exits charge the XMR payout, not returned token units', async () => {
  for (const zapOut of [false,true]) {
    const c=boot({referralsV2:true,poolLpFee:true}), k=keypair()
    const made=await c.book.createMarket({name:'Fee pool',symbol:'FEEPOOL',modes:{venue:'pool'},seedAtomic:2n*XMR})
    c.wallet.pay(made.feeAddrIndex,made.dueAtomic);c.wallet.mine(c.book.depositConfirmations);await c.book.tick()
    const pos=await lpAdd({...c,assetId:made.assetId,atomic:XMR,keys:k})
    const held=BigInt(c.db.prepare('SELECT shares FROM lp_positions WHERE owner_pk = ?').get(pk(k)).shares)
    const q=c.book.quoteLpRemove(made.assetId,held/2n,zapOut)
    const r=await lpRemove({...c,assetId:made.assetId,keys:k,lpRho:pos.lpRho,shares:held/2n,zapOut,minAtomic:q.payoutAtomic,minUnits:q.unitsToNote})
    assert.equal(r.payoutAtomic,q.payoutAtomic)
    assert.equal(r.withdrawalFeeAtomic,q.withdrawalFeeAtomic)
    clean(c);c.db.close()
  }
})

test('a refused referral claim restores gross and voids its fee; uncertain claim never restores', async () => {
  for (const uncertain of [false,true]) {
    const c=boot({referralsV2:true}), keys=await chain(c), {assetId}=await makeMarket(c)
    await buy({...c,assetId,keys:keys[3],atomic:20n*XMR})
    const before=c.book.referrals.owedAtomic(pk(keys[2]))
    c.wallet.transfer=async()=>{throw new Error(uncertain?'connection lost':'not enough unlocked money (-37)')}
    await assert.rejects(c.book.submitReferralClaim(claimOp(c,keys[2])),uncertain?/unknown/:/restored/)
    assert.equal(c.book.referrals.owedAtomic(pk(keys[2])),uncertain?0n:before)
    const charge=c.db.prepare('SELECT * FROM withdrawal_charges').get()
    assert.equal(charge.voided,uncertain?0:1)
    const dashboard=await c.book.referralDashboard(pk(keys[1]))
    if (uncertain) assert.ok(dashboard.heldBackAtomic>0n)
    else assert.equal(c.book.revenue.bySource().withdrawal.feeAtomic,0n)
    clean(c);c.db.close()
  }
})

test('creator claims debit gross, pay net, and do not split creator trading accruals', async () => {
  const c=boot({referralsV2:true}), k=keypair(), {assetId}=await makeMarket(c,{identity:{creator:{pubkey:pk(k)}},fees:{totalBuyBps:200,splits:{creator:10000}}})
  await buy({...c,assetId,atomic:20n*XMR})
  const before=c.book.creatorFees.earnedAtomic(assetId)
  const op=signOp(encodeCreatorClaimBody({assetId:unhex(assetId),ownerPk:k.pub,nonce:crypto.randomBytes(32),minProceeds:1n,notAfterHeight:expiry(c),payoutTo:'SIM-fee-creator'}),k.priv)
  const r=await c.book.submitCreatorClaim(op)
  assert.equal(r.grossAtomic,before)
  assert.equal(r.amountAtomic,c.book.withdrawals.quote(before).payoutAtomic)
  assert.equal(c.book.creatorFees.totalOwedAtomic(),0n)
  clean(c);c.db.close()
})

test('I20 detects altered fees, receipts and missing source events', async () => {
  const c=boot({balances:true,referralsV2:true}), k=keypair()
  await deposit(c,k,XMR)
  await c.book.balances.submitWithdraw(withdrawOp(c,{bal:k,amount:XMR,minPayout:1n}))
  c.db.prepare("UPDATE withdrawal_charges SET fee_atomic = '1'").run()
  assert.ok(checkInvariants(c.db,{book:c.book}).some(v=>v.invariant==='I20'))
  c.db.close()
})

test('holder dividend claim debits gross but its signed floor protects the net payout', async () => {
  const c=boot({referralsV2:true}), k=keypair(), {assetId}=await makeMarket(c,{identity:{creator:{pubkey:pk(k)}},fees:{totalBuyBps:200,splits:{rewards:10000}}})
  await buy({...c,assetId,keys:k,atomic:20n*XMR})
  await buy({...c,assetId,atomic:20n*XMR})
  const gross=c.book.dividends.claimable(assetId,pk(k)), q=c.book.withdrawals.quote(gross)
  await assert.rejects(claimDividends({...c,assetId,keys:k,over:{minProceeds:q.payoutAtomic+1n}}),/below/)
  assert.equal(c.book.dividends.claimable(assetId,pk(k)),gross)
  const r=await claimDividends({...c,assetId,keys:k,over:{minProceeds:q.payoutAtomic}})
  assert.equal(r.amountAtomic,q.payoutAtomic)
  assert.equal(r.grossAtomic,gross)
  assert.equal(verifyBalanceReceipt(r.withdrawalReceipt),true)
  clean(c);c.db.close()
})

test('character seller, creator and collector payouts all charge once; locked backing stays untouched', async () => {
  const c=bootChars({referralsV2:true}), creator=keypair(), holder=keypair(), seller=keypair()
  const made=await makeCollection(c,{creator,mintPrice:2_000_000_000n})
  const first=await mint(c,{collectionId:made.collectionId,keys:holder,atomic:2_000_000_000n})
  const second=await mint(c,{collectionId:made.collectionId,keys:seller,atomic:2_000_000_000n})
  const backing=c.book.characters.character(first.characterId).backingAtomic
  const listed=await c.book.characters.submitList(signOp(encodeCharListBody({ownerPk:seller.pub,characterId:unhex(second.characterId),nonce:crypto.randomBytes(32),price:200_000_000_000n,notAfterHeight:expiry(c),payoutTo:'SIM-character-seller',minPayout:1n}),seller.priv))
  const sold=await charBuy(c,{listingId:listed.listingId,atomic:200_000_000_000n})
  const sale=c.db.prepare('SELECT * FROM char_sales').get()
  assert.ok(sale,JSON.stringify(sold.order,(_,v)=>typeof v==='bigint'?String(v):v))
  const fee=c.book.withdrawals.receipt('character',`sale:${sale.id}`)
  assert.equal(verifyBalanceReceipt(fee),true)
  assert.equal(BigInt(sale.payout_atomic)+BigInt(fee.withdrawalFeeAtomic)+BigInt(sale.exit_fee_atomic),BigInt(sale.seller_atomic))
  for (const [kind,keys] of [['collector',holder],['creator',creator]]) {
    const r=await charClaim(c,{keys,collectionId:made.collectionId,kind,minProceeds:1n})
    assert.equal(verifyBalanceReceipt(r.withdrawalReceipt),true)
    assert.equal(r.amountAtomic,BigInt(r.withdrawalReceipt.payoutAtomic))
    assert.equal(r.receipt.payoutAtomic,String(r.amountAtomic))
  }
  assert.equal(c.book.characters.character(first.characterId).backingAtomic,backing)
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM withdrawal_charges').get().n,3)
  clean(c);c.db.close()
})

test('an unrestricted balance deposit creates no withdrawal or referral fee', async () => {
  const c=boot({balances:true,referralsV2:true}), k=keypair()
  c.book.balances.maxAccountAtomic=XMR
  await deposit(c,k,2n*XMR)
  assert.equal(balanceOf(c,k),2n*XMR)
  assert.equal(c.db.prepare("SELECT count(*) n FROM payout_intents WHERE kind = 'balance-refund'").get().n,0)
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM withdrawal_charges').get().n,0)
  assert.equal(c.book.revenue.bySource().withdrawal.feeAtomic,0n)
  clean(c);c.db.close()
})

test('active withdrawal terms refuse unsigned net floors without debiting the balance', async () => {
  const c=boot({balances:true,referralsV2:true}), k=keypair()
  await deposit(c,k,XMR)
  await assert.rejects(c.book.balances.submitWithdraw(withdrawOp(c,{bal:k,amount:XMR,minPayout:0n})),/positive minimum net payout/)
  assert.equal(balanceOf(c,k),XMR)
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM withdrawal_charges').get().n,0)
  clean(c);c.db.close()
})

test('character listing binds a net floor; higher network fees refund the buyer instead of short-paying the seller', async () => {
  const c=bootChars({referralsV2:true}), seller=keypair()
  const made=await makeCollection(c,{mintPrice:2_000_000_000n})
  const nft=await mint(c,{collectionId:made.collectionId,keys:seller,atomic:2_000_000_000n})
  const price=200_000_000_000n, gross=price*9500n/10000n
  const q=c.book.withdrawals.quote(gross)
  const op=signOp(encodeCharListBody({ownerPk:seller.pub,characterId:unhex(nft.characterId),nonce:crypto.randomBytes(32),price,notAfterHeight:expiry(c),payoutTo:'SIM-floor-seller',minPayout:q.payoutAtomic}),seller.priv)
  const parsed=verifyOp(op,2)
  assert.equal(parsed.fields.minPayout,q.payoutAtomic)
  const altered=Uint8Array.from(op);altered[altered.length-65]^=1
  assert.throws(()=>verifyOp(altered,2))
  const listed=await c.book.characters.submitList(op)
  const fee=c.book.exitFeeQuote().atomic
  c.book.exitFeeQuote=()=>({atomic:fee*5n})
  const bought=await charBuy(c,{listingId:listed.listingId,atomic:price})
  assert.equal(bought.order.status,'refunded')
  assert.equal(c.book.characters.character(nft.characterId).ownerPk,pk(seller))
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM withdrawal_charges').get().n,0)
  clean(c);c.db.close()
})
