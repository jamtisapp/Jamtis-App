import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { boot, buy, keypair, makeMarket, hex, signOp } from './helpers.mjs'
import { encodeReferralBindBody } from '../../shared/ops-codec.js'
import { checkInvariants } from '../../audit/invariants.mjs'
import { buildManifest, signManifest, verifyManifest } from '../../server/guardians.js'

async function world(marketOptions = {}) {
  const ctx = boot({referralsV2:true})
  const keys = Array.from({length:4},keypair)
  for (let i=1;i<keys.length;i++) await ctx.book.submitReferralBind(signOp(encodeReferralBindBody({referredPk:keys[i].pub,referrerPk:keys[i-1].pub,nonce:crypto.randomBytes(32),notAfterHeight:BigInt(ctx.wallet.blockHeight+100)}),keys[i].priv))
  const {assetId} = await makeMarket(ctx,marketOptions)
  return {...ctx,assetId,trader:keys[3],refs:keys.slice(0,3)}
}

test('V-RV2-1: duplicate tier credit cannot create a second liability for one fee event', async () => {
  const w = await world()
  await buy({...w,keys:w.trader,atomic:10n**12n})
  const row = w.db.prepare('SELECT * FROM referral_inflows WHERE tier = 2').get()
  const owed = w.book.referrals.totalOwedAtomic()
  assert.throws(()=>w.book.referrals.credit({referrerPk:row.referrer_pk,referredPk:row.referred_pk,assetId:row.asset_id,kind:row.kind,source:row.source,height:row.height,volumeAtomic:row.volume_atomic,feeAtomic:row.fee_atomic,shareBps:row.share_bps,amountAtomic:row.amount_atomic,tier:row.tier,revenueId:row.revenue_id}),/UNIQUE/)
  assert.equal(w.book.referrals.totalOwedAtomic(),owed)
  assert.deepEqual(checkInvariants(w.db,{book:w.book,outbox:w.book.outbox}),[])
  const manifest = buildManifest({network:'stagenet',operatorPk:w.book.receipts.operatorPk,markets:w.book.markets(),notes:w.book.receipts.outstandingNotes(),referrers:w.book.referrals.owedRows()})
  assert.equal(manifest.referrers.length,3)
  assert.equal(manifest.referrers.reduce((s,r)=>s+BigInt(r.owedAtomic),0n),owed)
  assert.deepEqual(verifyManifest(signManifest(manifest,w.book.receipts.key)).problems,[])
  w.db.close()
})

for (const tamper of ['ancestor','missing fee','over-budget']) test(`V-RV2-2: invariant checker detects ${tamper} tier tampering`,async()=>{
  const w = await world()
  await buy({...w,keys:w.trader,atomic:10n**12n})
  const row = w.db.prepare('SELECT * FROM referral_inflows WHERE tier = 2').get()
  if(tamper==='ancestor') w.db.prepare('UPDATE referral_inflows SET referrer_pk = ? WHERE id = ?').run(hex(keypair().pub),row.id)
  if(tamper==='missing fee') w.db.prepare('UPDATE referral_inflows SET revenue_id = ? WHERE id = ?').run(999999,row.id)
  if(tamper==='over-budget') w.db.prepare('UPDATE referral_inflows SET share_bps = ?, amount_atomic = ? WHERE id = ?').run('9999',String(BigInt(row.fee_atomic)*9999n/10000n),row.id)
  assert.ok(checkInvariants(w.db,{book:w.book,outbox:w.book.outbox}).some(v=>v.invariant==='I8'))
  w.db.close()
})

test('V-RV2-3: failed escrow voids all three tiers and cannot leave claims against refunded money',async()=>{
  const w = await world({modes:{settlement:'escrow'},escrow:{goalUnits:200000n,deadlineBlocks:20}})
  await buy({...w,keys:w.trader,atomic:20_000_000_000n,refundTo:'SIM-tier-refund'})
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM referral_inflows WHERE voided = 0').get().n,3)
  w.wallet.mine(100); await w.book.settleEscrow()
  assert.equal(w.book.referrals.totalOwedAtomic(),0n)
  assert.deepEqual(checkInvariants(w.db,{book:w.book,outbox:w.book.outbox}),[])
  w.db.close()
})

test('V-RV2-4: refused price limit accrues no referral rewards',async()=>{
  const w = await world()
  const fill = await buy({...w,keys:w.trader,atomic:10n**12n,maxPricePerUnit:1n,refundTo:'SIM-tier-refund'})
  assert.notEqual(fill.status,'filled')
  assert.equal(w.book.referrals.totalOwedAtomic(),0n)
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM referral_inflows').get().n,0)
  w.db.close()
})
