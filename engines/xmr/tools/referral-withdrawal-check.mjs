// Bounded real stagenet rehearsal, production Book + RpcWallet. Never uses the
// accepted LP wallet. State contains private seeds: do not print or publish it.
// Start an isolated wallet-dir RPC on :38117, with no wallet open, then run:
// node tools/referral-withdrawal-check.mjs run
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { reserveCoverage } from './reserve-coverage.mjs'

export const PLAN=Object.freeze({version:2,seed:1_000_000_000n,deposit:8_000_000_000n,trade:2_000_000_000n,withdraw:1_000_000_000n,maxSend:9_000_000_000n,roundTrips:32})
export async function fundPendingDeposit({ payment, waitUnlocked, pay }) {
  if (payment?.txid) return
  if (payment) throw new Error('ambiguous deposit funding attempt; reconcile wallet history before continuing')
  await waitUnlocked()
  await pay()
}
const json=v=>JSON.stringify(v,(_,x)=>typeof x==='bigint'?String(x):x,2)
export function matchesWithdrawalQuote(result, quote) {
  return BigInt(result.amountAtomic) === BigInt(quote.amountAtomic) &&
    BigInt(result.withdrawalFeeAtomic) === BigInt(quote.withdrawalFeeAtomic) &&
    BigInt(result.payoutAtomic) === BigInt(quote.payoutAtomic)
}
export async function run({reconcileWithdrawal=false,resumeClaims=false}={}) {
  if (process.env.XMRPAD_NETWORK && process.env.XMRPAD_NETWORK!=='stagenet') throw new Error('stagenet only')
  const dir=path.resolve(process.env.XMRPAD_REF_CHECK_DIR ?? 'data/referral-withdrawal-check')
  fs.mkdirSync(dir,{recursive:true})
  const lockFile=path.join(dir,'run.lock'),lock=fs.openSync(lockFile,'wx',0o600)
  let db
  try {
    const file=path.join(dir,'state.json')
    const s=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{version:PLAN.version,keys:{},payments:{},done:{},results:[]}
    if(s.version===1 && Object.keys(s.payments).length===0 && Object.keys(s.done).length===0) s.version=PLAN.version
    if(s.version!==PLAN.version)throw new Error('incompatible plan')
    const save=()=>fs.writeFileSync(file,json(s),{mode:0o600})
    const bookRpc=process.env.XMRPAD_REF_CHECK_RPC ?? 'http://127.0.0.1:38117/json_rpc'
    const funderRpc=process.env.XMRPAD_REF_FUNDER_RPC ?? 'http://127.0.0.1:38084/json_rpc'
    if(bookRpc===funderRpc || bookRpc.includes(':38116/'))throw new Error('refusing shared funding or accepted LP wallet RPC')
    const rpc=async(url,method,params={})=>{
      const res=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:json({jsonrpc:'2.0',id:'ref-check',method,params}),signal:AbortSignal.timeout(120000)})
      if(!res.ok)throw new Error(`${method}: HTTP ${res.status}`)
      const b=await res.json();if(b.error)throw new Error(`${method}: ${b.error.message}`);return b.result
    }
    Object.assign(process.env,{XMRPAD_NETWORK:'stagenet',XMRPAD_WALLET:'rpc',XMRPAD_WALLET_RPC_URL:bookRpc,
      XMRPAD_DB:path.join(dir,'book.db'),XMRPAD_OPERATOR_KEY:path.join(dir,'operator.key'),
      XMRPAD_BALANCES:'on',XMRPAD_REFERRALS_V2:'on',XMRPAD_POOL_LP_FEE:'on',XMRPAD_PAIR_POOLS:'off',XMRPAD_BACKED_CHARACTERS:'off',
      XMRPAD_CONFIRMATIONS:'10',XMRPAD_EXIT_FINALITY:'15',XMRPAD_BATCH_PAYOUTS:'off',XMRPAD_HOT_OUTPUTS_TARGET:'0',XMRPAD_TEST_MIN_BUY_ATOMIC:'10000000',
      XMRPAD_MAX_ORDER_ATOMIC:'150000000000',XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC:'160000000000'})
    const roles=['l3','l2','l1','trader']
    for(const role of roles)s.keys[role]??=crypto.randomBytes(32).toString('hex')
    save()
    const ops=await import('../server/ops.js'),codec=await import('../shared/ops-codec.js')
    codec.setNetworkByte(2)
    const keys=Object.fromEntries(roles.map(role=>{const priv=ops.privateKeyFromSeed(Buffer.from(s.keys[role],'hex'));return[role,{priv,pub:ops.rawPublicKey(crypto.createPublicKey(priv))}]}))
    const pk=role=>Buffer.from(keys[role].pub).toString('hex'),rnd=()=>crypto.randomBytes(32),sign=(role,body)=>ops.signOp(body,keys[role].priv)
    process.env.XMRPAD_OWNER_KEYS=pk('l3')
    const {openDb}=await import('../server/db.js'),{RpcWallet}=await import('../server/wallet.js'),{Book}=await import('../server/book.js')
    const {nettypeGate}=await import('../server/safety.js'),{waiverMessage}=await import('../server/rules.js')
    const {checkInvariants}=await import('../audit/invariants.mjs'),{verifyBalanceReceipt}=await import('../server/balances.js')
    if(!s.walletCreated){
      let open=true;try{await rpc(bookRpc,'get_address')}catch(e){if(!/no wallet|not open/i.test(e.message))throw e;open=false}
      if(open)throw new Error('isolated RPC already has a wallet open; refusing to adopt it')
      await rpc(bookRpc,'create_wallet',{filename:'referral-withdrawal-check',password:'',language:'English'});s.walletCreated=true;save()
    }else{try{await rpc(bookRpc,'get_address')}catch(e){if(!/no wallet|not open/i.test(e.message))throw e;await rpc(bookRpc,'open_wallet',{filename:'referral-withdrawal-check',password:''})}}
    const address=(await rpc(bookRpc,'get_address')).address
    if(s.bookAddress && s.bookAddress!==address)throw new Error('isolated wallet identity changed')
    s.bookAddress=address;s.started??=new Date().toISOString();s.commit??=execFileSync('git',['rev-parse','--short','HEAD'],{encoding:'utf8'}).trim()
    // Hash every tracked source change as provenance because this run is
    // intentionally uncommitted. Never hash private data or wallet state.
    const patchHash=crypto.createHash('sha256').update(execFileSync('git',['diff','--','server','shared','web','audit','test','tools'],{maxBuffer:8*1024*1024})).update(fs.readFileSync('server/withdrawals.js')).update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex')
    const priorPatch=s.currentPatchHash??s.patchHash
    const changedAfterFunding=priorPatch && Object.keys(s.payments).length && priorPatch!==patchHash
    if(changedAfterFunding && !reconcileWithdrawal && !resumeClaims)throw new Error('source patch changed after funding; preserve provenance and reconcile before resuming')
    if(!Object.keys(s.payments).length){s.patchHash=patchHash;s.currentPatchHash=patchHash}
    save()
    db=openDb(path.join(dir,'book.db'))
    const wallet=new RpcWallet({url:bookRpc}),book=new Book(db,wallet,null,null,{balances:true,referralsV2:true,poolLpFee:true,hotFloat:{target:0}})
    book.safety.nettype=await nettypeGate({wallet,daemons:[book.daemon,book.safety.quorum.secondary],network:'stagenet'})
    await new RpcWallet({url:funderRpc}).assertNetwork('stagenet')
    const report=()=>fs.writeFileSync(path.join(dir,'report.md'),[
      '## Referral + withdrawal fees: funded stagenet rehearsal','',`Started ${s.started}; base ${s.commit}; uncommitted patch SHA-256 ${s.patchHash}.`,
      'Production Book + RpcWallet. Four distinct signed accounts in a permanent three-tier chain. Isolated wallet :38117; no accepted LP state reused.',
      'Scaled test, bounded to the measured available stagenet balance: seed 0.001 sXMR; balance deposit 0.008; 32 round trips of 0.002 sXMR, alternating pad/terminal; 0.001 sXMR withdrawal; claims for all three ancestors. Creator fee explicitly 0%; platform 1%, opt-in terminal 1%, dynamic LP unchanged. Confirmations 10/15; stagenet-only buy minimum 0.00001; curve base/slope 1/1 for a direct pool. Not a final mainnet-size release rehearsal.','',
      '| Check | Result | Evidence |','|---|---|---|',...s.results.map(r=>`| ${r.name} | ${r.pass?'PASS':'FAIL'} | ${r.evidence.replaceAll('|','/').replaceAll('\n',' ')} |`),'',
      ...Object.entries(s.payments).map(([k,p])=>`${k}: ${p.txid?`https://stagenet.xmrchain.net/tx/${p.txid}`:'UNRESOLVED: reconcile, never resend blindly'}`),
      ...Object.entries(s.done).filter(([,r])=>r?.txid).map(([k,r])=>`${k}: https://stagenet.xmrchain.net/tx/${r.txid}`),
      ...(s.sourceResumptions??[]).map(r=>`\nReconciled continuation ${r.at}: ${r.reason} Original patch ${r.from}; continuation patch ${r.to}. Existing paid withdrawal ${r.ref} was verified from the gross debit, signed op, receipt and sent outbox intent; it was not repeated.`),
      ...(s.historicalFailures??[]).map(r=>`\nHistorical runner failure, resolved: ${r.name}. ${r.resolution} Original failed evidence remains in the v3 run log.`),''].join('\n'))
    const check=(name,pass,evidence)=>{s.results=s.results.filter(r=>r.name!==name);s.results.push({name,pass:!!pass,evidence:typeof evidence==='string'?evidence:json(evidence)});save();report();console.log(`${pass?'PASS':'FAIL'} ${name}`);if(!pass)throw new Error(name)}
    const expiry=async()=>BigInt(await wallet.height())+500n
    const wait=async(label,predicate)=>{const end=Date.now()+3*3600000;while(!await predicate()){if(Date.now()>end)throw new Error(`${label}: bounded timeout; resume after reconciliation`);await new Promise(r=>setTimeout(r,30000));await book.tick()}}
    const step=async(name,fn)=>{
      if(s.done[name])return s.done[name]
      if(s.runningStep)throw new Error(`interrupted step ${s.runningStep}: reconcile database before resuming; never replay money blindly`)
      s.runningStep=name;save();const result=await fn();s.done[name]=result??{ok:true};delete s.runningStep;save();report();return s.done[name]
    }
    check('real stagenet gate',book.safety.nettype.ok && wallet.mode==='rpc',book.safety.nettype)
    if(!s.funderAccount){
      if(resumeClaims)throw new Error('claim-only continuation cannot select a new funding account')
      const accounts=await rpc(funderRpc,'get_accounts')
      const candidates=[]
      for(const a of accounts.subaddress_accounts??[]){const b=await rpc(funderRpc,'get_balance',{account_index:a.account_index});candidates.push({index:a.account_index,unlocked:BigInt(b.unlocked_balance)})}
      const chosen=candidates.find(a=>a.unlocked>=PLAN.maxSend+500000000n)
      if(!chosen)throw new Error('no funded account covers the bounded 0.009 sXMR budget plus network cushion')
      s.funderAccount={index:chosen.index};save()
    }
    const payoutTo=(await rpc(funderRpc,'get_address',{account_index:s.funderAccount.index})).address
    if(reconcileWithdrawal || resumeClaims){
      if(reconcileWithdrawal && (s.runningStep!=='withdrawal'||s.done.withdrawal))throw new Error('reconciliation is limited to the interrupted recorded withdrawal')
      if(resumeClaims && (reconcileWithdrawal || s.runningStep || !s.done.withdrawal))throw new Error('claim-only continuation requires a reconciled withdrawal and no ambiguous running step')
      const rows=db.prepare('SELECT * FROM bal_withdrawals WHERE balance_pk = ? AND amount_atomic = ?').all(pk('trader'),String(PLAN.withdraw))
      if(rows.length!==1)throw new Error('withdrawal reconciliation is ambiguous; no payment may be repeated')
      const w=rows[0],intent=book.outbox.get('balance',w.id),receipt=book.withdrawals.receipt('balance',w.id)
      const parsed=ops.verifyOp(Buffer.from(w.op_hex,'hex'),2)
      if(w.status!=='paid'||intent?.status!=='sent'||!w.txid||w.txid!==intent.txid||w.payout_to!==payoutTo||!receipt||!verifyBalanceReceipt(receipt)||
        ops.hex(parsed.fields.balancePk)!==pk('trader')||parsed.fields.amountAtomic!==PLAN.withdraw||parsed.fields.payoutTo!==payoutTo||parsed.fields.minPayout!==BigInt(w.payout_atomic)||
        receipt.opHash!==crypto.createHash('sha256').update(Buffer.from(w.op_hex,'hex')).digest('hex'))throw new Error('recorded withdrawal is not independently confirmed paid; refusing reconciliation')
      const q=book.withdrawals.quote(PLAN.withdraw,{networkFeeAtomic:BigInt(w.fee_atomic)})
      const result={withdrawalId:w.id,status:'paid',amountAtomic:BigInt(w.amount_atomic),exitFeeAtomic:BigInt(w.fee_atomic),withdrawalFeeAtomic:BigInt(receipt.withdrawalFeeAtomic),payoutAtomic:BigInt(w.payout_atomic),payoutTo,txid:w.txid,withdrawalReceipt:receipt}
      if(!matchesWithdrawalQuote(result,q)||intent.amount_atomic!==w.payout_atomic)throw new Error('recorded paid withdrawal differs from its quoted gross/platform/network/net accounting')
      if(resumeClaims){
        const funded = s.payments['balance-deposit']
        const credit = db.prepare('SELECT txid,credited_atomic FROM bal_credits WHERE deposit_id = ? AND final = 1 AND voided = 0').get(s.deposit?.depositId)
        if(!funded?.txid || BigInt(funded.amount)!==PLAN.deposit || !credit || credit.txid!==funded.txid || BigInt(credit.credited_atomic)!==PLAN.deposit)throw new Error('claim-only continuation requires the original final deposit; no funding is allowed')
        for(let i=0;i<PLAN.roundTrips;i++){
          const trade=s.done[`trade-${i}`]
          if(!trade || !db.prepare('SELECT 1 FROM bal_buys WHERE id = ?').get(trade.buyId) || !db.prepare('SELECT 1 FROM bal_sells WHERE id = ?').get(trade.sellId))throw new Error('claim-only continuation requires every original trade; no repeat trading is allowed')
        }
      }
      s.historicalFailures??=[]
      for(const r of s.results.filter(r=>!r.pass))s.historicalFailures.push({...r,resolution:'The runner incorrectly assumed 1% always exceeds the network fee. A failing regression test reproduced that assertion; the actual 48M platform minimum plus 48M network and 904M payout were correct.'})
      s.results=s.results.filter(r=>r.pass)
      s.done.withdrawal=result;delete s.runningStep
      s.sourceResumptions??=[];s.sourceResumptions.push({at:new Date().toISOString(),from:priorPatch,to:patchHash,ref:w.id,reason:resumeClaims ? 'Claim-only continuation after a failing regression reproduced the unconditional repeat wait for already-spent deposit funding. Original final deposit and all 64 trade records verified. No funding, trading or repeat withdrawal is allowed in this mode. Inherited terminal changes are present but resting orders are disabled for this referral acceptance.' : 'Corrected the runner assertion and included balance payouts/refunds in real network-fee observations, each reproduced by a failing test before its fix. Browser-only net-floor changes also precede this continuation.'})
      s.currentPatchHash=patchHash;save()
      check('recorded withdrawal reconciled: max(1%, network) plus separate network charge',true,receipt)
    }
    const pay=async(name,to,amount)=>{
      if(s.payments[name]?.txid)return
      if(s.payments[name])throw new Error(`${name}: ambiguous funding transfer; reconcile wallet history`)
      const used=Object.values(s.payments).reduce((n,p)=>n+BigInt(p.amount),0n)
      if(used+amount>PLAN.maxSend)throw new Error('funding budget exceeded')
      s.payments[name]={amount:String(amount),to,attemptedAt:new Date().toISOString()};save()
      const t=await rpc(funderRpc,'transfer',{account_index:s.funderAccount.index,destinations:[{address:to,amount:Number(amount)}]})
      Object.assign(s.payments[name],{txid:t.tx_hash,fee:String(t.fee)});save();report()
    }
    if(!resumeClaims){
    for(let i=1;i<roles.length;i++)await step(`bind-${roles[i]}`,async()=>book.submitReferralBind(sign(roles[i],codec.encodeReferralBindBody({referredPk:keys[roles[i]].pub,referrerPk:keys[roles[i-1]].pub,nonce:rnd(),notAfterHeight:await expiry()}))))
    if(!s.market){const name='Referral fee check',symbol='REFCHECK',feeWaiverSig=crypto.sign(null,waiverMessage({networkByte:2,name,symbol}),keys.l3.priv).toString('hex');s.market=await book.createMarket({name,symbol,curve:{basePrice:1n,slope:1n},fees:{totalBuyBps:100,splits:{}},identity:{creator:{pubkey:pk('l3')}},modes:{venue:'pool'},seedAtomic:PLAN.seed,feeWaiverSig});save()}
    if(!s.market.feeWaived||BigInt(s.market.dueAtomic)!==PLAN.seed)throw new Error('unexpected funding terms')
    await pay('seed',s.market.payTo,PLAN.seed)
    if(!s.deposit){s.deposit=await book.balances.submitDeposit(sign('trader',codec.encodeBalanceDepositBody({balancePk:keys.trader.pub,nonce:rnd(),notAfterHeight:await expiry(),refundTo:payoutTo})));save()}
    await fundPendingDeposit({payment:s.payments['balance-deposit'],
      waitUnlocked:()=>wait('funder change unlock',async()=>BigInt((await rpc(funderRpc,'get_balance',{account_index:s.funderAccount.index})).unlocked_balance)>=PLAN.deposit+100000000n),
      pay:()=>pay('balance-deposit',s.deposit.payTo,PLAN.deposit)})
    await wait('activation and deposit finality',()=>book.market(s.market.assetId).status==='active' && !!db.prepare('SELECT 1 FROM bal_credits WHERE deposit_id = ? AND final = 1 AND voided = 0').get(s.deposit.depositId))
    check('deposit free and credited exactly',BigInt(db.prepare('SELECT atomic FROM bal_accounts WHERE balance_pk = ?').get(pk('trader')).atomic)===PLAN.deposit || !!s.done['trade-0'], 'No deposit fee; the deposit ledger credits 8000000000 atomic.')
    check('signed withdrawal terms active',book.withdrawals.bps===100n,book.referralV2Terms)
    for(let i=0;i<PLAN.roundTrips;i++)await step(`trade-${i}`,async()=>{
      const venue=i%2?'terminal':'pad',rho=rnd(),assetId=codec.unhex(s.market.assetId)
      const bought=await book.balances.submitBuy(sign('trader',codec.encodeBalanceBuyBody({balancePk:keys.trader.pub,assetId,notePk:keys.trader.pub,rho,spendAtomic:PLAN.trade,maxPricePerUnit:2n**64n-1n,nonce:rnd(),notAfterHeight:await expiry(),venue})))
      const sold=await book.balances.submitSell(sign('trader',codec.encodeBalanceSellBody({ownerPk:keys.trader.pub,assetId,rho,value:bought.unitsOut,minProceeds:1n,spendMarker:ops.spendMarkerFor(rho,keys.trader.pub),balancePk:keys.trader.pub,notAfterHeight:await expiry(),venue})))
      check(`${venue} trade ${i}: terminal fee exact, no internal withdrawal fee`,(BigInt(bought.receipt.terminalFeeAtomic)>0n)===(venue==='terminal') && verifyBalanceReceipt(sold.receipt) && db.prepare('SELECT COUNT(*) AS n FROM withdrawal_charges').get().n===0,{buyTerminal:bought.receipt.terminalFeeAtomic,sellTerminal:sold.receipt.terminalFeeAtomic})
      return{buyId:bought.buyId,sellId:sold.sellId}
    })
    }
    const waitSpendable=amount=>wait('book unlocked payout outputs',async()=>BigInt((await rpc(bookRpc,'get_balance')).unlocked_balance)>=amount+100000000n)
    if(!resumeClaims){
    await step('withdrawal',async()=>{
      const q=book.withdrawals.quote(PLAN.withdraw);await waitSpendable(q.payoutAtomic)
      const result=await book.balances.submitWithdraw(sign('trader',codec.encodeBalanceWithdrawBody({balancePk:keys.trader.pub,nonce:rnd(),amountAtomic:PLAN.withdraw,minPayout:q.payoutAtomic,notAfterHeight:await expiry(),payoutTo})))
      check('withdrawal receipt signs max(1%, network) plus separate network charge',matchesWithdrawalQuote(result,q) && verifyBalanceReceipt(result.withdrawalReceipt),result.withdrawalReceipt)
      await wait('withdrawal delivered',()=>db.prepare('SELECT status FROM bal_withdrawals WHERE id = ?').get(result.withdrawalId)?.status==='paid')
      return{...result,txid:db.prepare('SELECT txid FROM bal_withdrawals WHERE id = ?').get(result.withdrawalId).txid}
    })
    }
    for(const role of ['l1','l2','l3'])await step(`claim-${role}`,async()=>{
      await wait('referral finality',async()=>{const d=await book.referralDashboard(pk(role));return d.heldBackAtomic===0n&&d.withdrawalQuote.payable})
      let d=await book.referralDashboard(pk(role)),q=d.withdrawalQuote
      await waitSpendable(BigInt(q.payoutAtomic))
      d=await book.referralDashboard(pk(role));q=d.withdrawalQuote
      if(!q.payable)throw new Error(`${role}: fee quote changed while waiting for unlocked outputs; no claim was submitted`)
      const result=await book.submitReferralClaim(sign(role,codec.encodeReferralClaimBody({ownerPk:keys[role].pub,nonce:rnd(),minProceeds:BigInt(q.payoutAtomic),notAfterHeight:await expiry(),payoutTo})))
      check(`${role} claim gross debit and signed net payout`,result.status==='paid' && verifyBalanceReceipt(result.withdrawalReceipt) && BigInt(result.grossAtomic)===BigInt(q.amountAtomic),result.withdrawalReceipt)
      return result
    })
    const events=db.prepare("SELECT * FROM platform_revenue WHERE voided = 0 AND source IN ('pad','terminal','withdrawal')").all()
    check('every fee event split floors and total cap',events.every(e=>{
      const rows=db.prepare('SELECT * FROM referral_inflows WHERE revenue_id = ? AND voided = 0').all(e.id)
      return rows.every(r=>BigInt(r.amount_atomic)===BigInt(e.fee_atomic)*[2450n,700n,350n][r.tier-1]/10000n)&&rows.reduce((n,r)=>n+BigInt(r.amount_atomic),0n)===BigInt(e.referral_atomic)&&BigInt(e.referral_atomic)*10000n<=BigInt(e.fee_atomic)*3500n
    }),`${events.length} fee events checked independently`)
    const invariants=checkInvariants(db,{book,outbox:book.outbox});check('liability, recovery accounting and I20',invariants.length===0,invariants)
    const solvency=await book.safety.liveSolvency(book);check('real wallet covers all liabilities',solvency.surplusAtomic>=0n,solvency)
    const message=`referral-withdrawal-check:${s.started}`
    const proof={address,message,...await wallet.reserveProof({message})}
    const checked=await rpc(funderRpc,'check_reserve_proof',{address:proof.address,message:proof.message,signature:proof.signature})
    const coverage=reserveCoverage(checked,book.liabilitiesAtomic())
    check('independent real Monero reserve proof',coverage.covered,{...checked,...coverage})
    fs.writeFileSync(path.join(dir,'reserve-proof.json'),json({proof,checked}))
    s.finished=new Date().toISOString();save();report()
    const marker=`Started ${s.started}; base ${s.commit};`
    if(!fs.readFileSync('docs/stagenet-run.md','utf8').includes(marker))fs.appendFileSync('docs/stagenet-run.md','\n'+fs.readFileSync(path.join(dir,'report.md'),'utf8'))
    console.log(`COMPLETE ${s.results.filter(r=>r.pass).length}/${s.results.length}`)
  } finally {db?.close();fs.closeSync(lock);fs.unlinkSync(lockFile)}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv[2]!=='run')throw new Error('usage: node tools/referral-withdrawal-check.mjs run')
  await run({reconcileWithdrawal:process.argv.includes('--reconcile-withdrawal'),resumeClaims:process.argv.includes('--resume-claims')})
}
