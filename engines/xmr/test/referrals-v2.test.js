import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { boot, buy, keypair, makeMarket, hex, signOp, DEPOSIT_CONFIRMATIONS } from './attack/helpers.mjs'
import { balanceBuy, deposit, sellOp } from './balances-helpers.mjs'
import { encodeReferralBindBody, encodeReferralClaimBody, encodeBalanceBuyBody, unhex } from '../shared/ops-codec.js'
import { BOOT_CONFIG, rulesFrom, diffRules } from '../server/rules.js'
import { Book } from '../server/book.js'
import { openDb } from '../server/db.js'
import { SimWallet } from '../server/wallet.js'
import { verifyReceipt } from '../server/receipts.js'
import { verifyBalanceReceipt } from '../server/balances.js'
import { checkInvariants } from '../audit/invariants.mjs'

const XMR = 10n ** 12n
const pk = k => hex(k.pub)
const bind = (ctx, referred, referrer) => ctx.book.submitReferralBind(signOp(encodeReferralBindBody({ referredPk:referred.pub, referrerPk:referrer.pub, nonce:crypto.randomBytes(32), notAfterHeight:BigInt(ctx.wallet.blockHeight + 100) }), referred.priv))
async function chain(ctx) {
  const [l3,l2,l1,trader] = Array.from({length:4},keypair)
  await bind(ctx,l2,l3); await bind(ctx,l1,l2); await bind(ctx,trader,l1)
  return { l3,l2,l1,trader }
}
const clean = ctx => assert.deepEqual(checkInvariants(ctx.db,{book:ctx.book,outbox:ctx.book.outbox}),[])
const tiers = r => [1,2,3].map(i => BigInt(r[`referralTier${i}Atomic`]))
const shares = fee => [2450n,700n,350n].map(bps => fee * bps / 10000n)

test('V2 is absent when off; every activation field waits for notice', () => {
  const off = rulesFrom({...BOOT_CONFIG,referralsV2:false})
  const on = rulesFrom({...BOOT_CONFIG,referralsV2:true})
  assert.equal(off.referralsV2,undefined)
  assert.deepEqual(on.referralsV2.tiersBps,['2450','700','350'])
  assert.equal(on.referralsV2.maxTotalBps,'3500')
  const changes = diffRules(off,on)
   assert.equal(changes.length,6)
  assert.ok(changes.every(c => c.class === 'risk' && c.label !== c.field))
})

test('three-tier curve fill: exact accruals, creator untouched, v8 signed and independently verified', async () => {
  const ctx = boot({referralsV2:true})
  const c = await chain(ctx)
  const creator = keypair()
  const {assetId} = await makeMarket(ctx,{identity:{creator:{pubkey:pk(creator)}},fees:{totalBuyBps:200,splits:{creator:10000}}})
  const filled = await buy({...ctx,assetId,atomic:XMR,keys:c.trader})
  const receipt = ctx.book.receipts.forNote(pk(c.trader),hex(filled.rho))
  assert.equal(receipt.receiptVersion,8)
  assert.equal(verifyReceipt(receipt).ok,true)
  const expected = shares(BigInt(receipt.platformFeeAtomic))
  assert.deepEqual(tiers(receipt),expected)
  for (const [i,k] of [c.l1,c.l2,c.l3].entries()) assert.equal(ctx.book.referrals.earnedAtomic(pk(k)),expected[i])
  assert.equal(ctx.book.referrals.totalOwedAtomic(),expected.reduce((a,b) => a+b,0n))
  assert.equal(ctx.book.creatorFees.earnedAtomic(assetId),BigInt(receipt.creatorFeeAtomic))
  assert.equal(receipt.lpFeeAtomic,'0')
  for (const i of [1,2,3]) assert.equal(verifyReceipt({...receipt,[`referralTier${i}Atomic`]:'999'}).ok,false)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'xmrpad-referral-v8-'))
  try {
    const file = path.join(tmp,'receipt.json'); fs.writeFileSync(file,JSON.stringify(receipt))
    for (const verifier of ['tools/verify-receipt.mjs','web/verify.mjs']) {
      const args = verifier.startsWith('web/') ? [verifier,'receipt',file] : [verifier,file]
      const checked = spawnSync(process.execPath,args,{encoding:'utf8',timeout:30000})
      assert.equal(checked.status,0,checked.stderr + checked.stdout)
    }
  } finally { fs.rmSync(tmp,{recursive:true,force:true}) }
  clean(ctx); ctx.db.close()
})

test('terminal balance pool buy and sell split platform and terminal fees separately; legacy receipt fields stay compatible', async () => {
  const ctx = boot({referralsV2:true,poolLpFee:true,balances:true})
  const c = await chain(ctx)
  const creator = keypair()
  const made = await ctx.book.createMarket({name:'Tier pool',symbol:'TIERPOOL',modes:{venue:'pool'},seedAtomic:2n*XMR,identity:{creator:{pubkey:pk(creator)}}})
  ctx.wallet.pay(made.feeAddrIndex,made.dueAtomic); ctx.wallet.mine(DEPOSIT_CONFIRMATIONS); await ctx.book.tick()
  await deposit(ctx,c.trader,XMR)
  const rho = crypto.randomBytes(32)
  const op = signOp(encodeBalanceBuyBody({balancePk:c.trader.pub,assetId:unhex(made.assetId),notePk:c.trader.pub,rho,spendAtomic:XMR/2n,maxPricePerUnit:2n**64n-1n,nonce:crypto.randomBytes(32),notAfterHeight:BigInt(ctx.wallet.blockHeight+100),venue:'terminal'}),c.trader.priv)
  const filled = await ctx.book.balances.submitBuy(op)
  const r = filled.receipt
  assert.equal(r.receiptVersion,8)
  assert.deepEqual(tiers(r),shares(BigInt(r.platformFeeAtomic)))
  assert.deepEqual([1,2,3].map(i=>BigInt(r[`terminalReferralTier${i}Atomic`])),shares(BigInt(r.terminalFeeAtomic)))
  assert.equal(verifyReceipt(r).ok,true)
  assert.ok(BigInt(r.lpFeeAtomic)>0n)
  const sold = await ctx.book.balances.submitSell(sellOp(ctx,{owner:c.trader,bal:c.trader,assetId:made.assetId,rho,units:filled.unitsOut}))
  assert.equal(verifyBalanceReceipt(sold.receipt),true)
  assert.equal(sold.receipt.referralVersion,'2')
  const sourceRows = ctx.book.revenue.bySource()
  for (const source of ['pad','terminal']) {
    const s = sourceRows[source]
    assert.equal(s.keptAtomic+s.referralAtomic,s.feeAtomic)
    assert.ok(s.referralAtomic*10000n <= s.feeAtomic*3500n)
  }
  clean(ctx);ctx.db.close()
})

test('existing links and markets migrate only when V2 signed notice expires', async () => {
  const db = openDb(':memory:'), wallet = new SimWallet(), clock = {t:1800000000000}
  const config = enabled => rulesFrom({...BOOT_CONFIG,referralsV2:enabled})
  const bootWith = enabled => new Book(db,wallet,null,null,{rulesOptions:{now:()=>clock.t,notify:null,config:config(enabled)}})
  let ctx = {db,wallet,book:bootWith(false)}
  const c = await chain(ctx)
  const {assetId} = await makeMarket(ctx)
  ctx.book = bootWith(true)
  assert.equal(ctx.book.referralV2Terms,null)
  assert.equal(ctx.book.withdrawals.bps,0n)
  const pending = ctx.book.rules.pending()
  assert.ok(pending.effectiveAt-clock.t >= 72*3600000)
  const old = await buy({...ctx,assetId,keys:c.trader,atomic:XMR})
  const oldReceipt = ctx.book.receipts.forNote(pk(c.trader),hex(old.rho))
  assert.equal(BigInt(oldReceipt.referrerAtomic),BigInt(oldReceipt.platformFeeAtomic)*2500n/10000n)
  assert.equal(ctx.book.referrals.earnedAtomic(pk(c.l2)),0n)
  const before = ctx.book.referrals.earnedAtomic(pk(c.l1))
  clock.t = pending.effectiveAt
  ctx.book.rules.tick()
  assert.ok(ctx.book.referralV2Terms)
  assert.equal(ctx.book.withdrawals.bps,100n)
  const fill = await buy({...ctx,assetId,keys:c.trader,atomic:XMR})
  const r = ctx.book.receipts.forNote(pk(c.trader),hex(fill.rho))
  assert.equal(ctx.book.referrals.earnedAtomic(pk(c.l1))-before,shares(BigInt(r.platformFeeAtomic))[0])
  assert.equal(ctx.book.referrals.binding(pk(c.trader)).referrerPk,pk(c.l1))
  const dashboard = await ctx.book.referralDashboard(pk(c.l3))
  assert.deepEqual(dashboard.tiers.map(t=>t.accounts),[1,1,1])
  assert.ok(!JSON.stringify(dashboard.tiers,(_,v)=>typeof v==='bigint'?String(v):v).includes(pk(c.trader)))
  clean(ctx);db.close()
})

test('a V2 referral claim is backed and single-use; ledger holds every tier as liabilities', async () => {
  const ctx = boot({referralsV2:true})
  const c = await chain(ctx)
  const {assetId} = await makeMarket(ctx)
  await buy({...ctx,assetId,keys:c.trader,atomic:20n*XMR})
  const before = ctx.book.referrals.owedAtomic(pk(c.l1))
  assert.ok(before>0n)
  const op = signOp(encodeReferralClaimBody({ownerPk:c.l1.pub,nonce:crypto.randomBytes(32),minProceeds:1n,notAfterHeight:BigInt(ctx.wallet.blockHeight+100),payoutTo:'SIM-tier-claim'}),c.l1.priv)
  const claim = await ctx.book.submitReferralClaim(op)
  assert.equal(claim.status,'paid')
  assert.equal(BigInt(claim.grossAtomic),before)
  assert.equal(BigInt(claim.amountAtomic),ctx.book.withdrawals.quote(before,{legacyNetworkCharged:false}).payoutAtomic)
  assert.equal(ctx.book.referrals.owedAtomic(pk(c.l1)),0n)
  await assert.rejects(ctx.book.submitReferralClaim(op))
  assert.ok(ctx.book.referrals.owedAtomic(pk(c.l2))>0n)
  assert.ok(ctx.book.referrals.owedAtomic(pk(c.l3))>0n)
  clean(ctx);ctx.db.close()
})
