// Funded terminal acceptance using ONLY the already-funded referral book.
// No funding, on-chain payout, wallet creation or accepted LP wallet reuse.
// Shares the referral driver's exclusive lock. Private state is never printed.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { reserveCoverage } from './reserve-coverage.mjs'

export const PLAN=Object.freeze({version:1,tradeAtomic:100_000_000n,maxBuyFills:3,maxBuyDebitsAtomic:300_000_000n,maxOrders:12})
export const SCENARIOS=Object.freeze({limitSellFill:Object.freeze({triggerKind:1,marketableLimit:true})})
export function assertReferralAcceptance(s,correction=null) {
  if(!s?.finished || s.runningStep || !s.market?.assetId || !s.bookAddress)throw new Error('referral acceptance is unfinished or has a running step')
  if(s.done?.withdrawal?.status!=='paid'||!s.done.withdrawal.txid)throw new Error('the original withdrawal must already be paid')
  for(const role of ['l1','l2','l3'])if(s.done?.[`claim-${role}`]?.status!=='paid'||!s.done[`claim-${role}`].claimId||!s.done[`claim-${role}`].txid)throw new Error('all ancestor claims must already be paid')
  if(!s.results?.length||s.results.some(r=>!r.pass)||!s.results.some(r=>r.name==='independent real Monero reserve proof'&&r.pass))throw new Error('the original funded acceptance proof must pass first')
  const row=s.results.find(r=>r.name==='independent real Monero reserve proof')
  let evidence
  try {evidence=typeof row.evidence==='string'?JSON.parse(row.evidence):row.evidence} catch {throw new Error('original reserve proof evidence is malformed')}
  if(!evidence||evidence.liabilitiesAtomic===undefined)throw new Error('original reserve proof liabilities are missing')
  const originalCoverage=reserveCoverage(evidence,evidence.liabilitiesAtomic)
  if(originalCoverage.covered)return {proofSource:'original'}
  if(!correction)throw new Error('the original reserve proof does not provide sufficient unspent backing')
  const fixed=reserveCoverage(correction.checked,correction.liabilitiesAtomic)
  if(!fixed.covered||fixed.liabilitiesAtomic<originalCoverage.liabilitiesAtomic||correction.proof?.address!==s.bookAddress||
    correction.withdrawalTxid!==s.done.withdrawal.txid||['l1','l2','l3'].some(role=>correction.claimTxids?.[role]!==s.done[`claim-${role}`].txid)||
    !Number.isFinite(Date.parse(correction.finishedAt))||Date.parse(correction.finishedAt)<Date.parse(s.finished))throw new Error('the corrected unspent reserve proof does not bind the completed original payouts')
  return {proofSource:'correction'}
}
export function assertReadRpcMethod(method) {
  if(!['get_address','check_reserve_proof'].includes(method))throw new Error('terminal rehearsal RPC is read-only; this method is forbidden')
}
export function forbidPayouts(wallet) {
  wallet.transfer=wallet.transferMany=async()=>{throw new Error('terminal rehearsal forbids on-chain payouts and funding')}
  return wallet
}
const json=v=>JSON.stringify(v,(_,x)=>typeof x==='bigint'?String(x):x,2)
const sha=v=>crypto.createHash('sha256').update(v).digest('hex')
const PRESERVED_WITHDRAWAL='705cf487fd5806078f3d08b85400963676876962fd8ac6b342e19f5960e8483d'

export async function run() {
  if(process.env.XMRPAD_NETWORK&&process.env.XMRPAD_NETWORK!=='stagenet')throw new Error('stagenet only')
  const dir=path.resolve(process.env.XMRPAD_TERMINAL_CHECK_DIR??'data/referral-withdrawal-check')
  // This must fail before opening the DB or wallet if another funded driver
  // owns the book. Never delete another process's lock to make progress.
  const lockFile=path.join(dir,'run.lock'),lock=fs.openSync(lockFile,'wx',0o600)
  let db
  try {
    const original=JSON.parse(fs.readFileSync(path.join(dir,'state.json'),'utf8'))
    const correctionFile=path.join(dir,'final-proof-acceptance.json')
    const correction=fs.existsSync(correctionFile)?JSON.parse(fs.readFileSync(correctionFile,'utf8')):null
    const acceptance=assertReferralAcceptance(original,correction)
    if(original.done.withdrawal.txid!==PRESERVED_WITHDRAWAL)throw new Error('this is not the already-paid withdrawal book approved for continuation')
    const stateFile=path.join(dir,'terminal-state.json'),reportFile=path.join(dir,'terminal-report.md')
    const s=fs.existsSync(stateFile)?JSON.parse(fs.readFileSync(stateFile,'utf8')):{version:PLAN.version,orders:{},results:[]}
    if(s.version!==PLAN.version)throw new Error('incompatible terminal rehearsal state')
    const save=()=>fs.writeFileSync(stateFile,json(s),{mode:0o600})
    const files=execFileSync('git',['ls-files','--cached','--others','--exclude-standard','--','server','shared','web','audit','tools'],{encoding:'utf8'}).trim().split(/\r?\n/).filter(f=>/\.(?:m?js|css|html)$/.test(f)&&fs.existsSync(f))
    const manifest=[...new Set(files)].sort().map(file=>({file,sha256:sha(fs.readFileSync(file))}))
    const sourceHash=sha(json(manifest))
    if(s.sourceHash&&s.sourceHash!==sourceHash)throw new Error('terminal source changed since this bound rehearsal; reconcile its existing orders, never repeat them blindly')
    s.sourceHash??=sourceHash;s.started??=new Date().toISOString();s.base??=execFileSync('git',['rev-parse','--short','HEAD'],{encoding:'utf8'}).trim();save()
    fs.writeFileSync(path.join(dir,'terminal-source.json'),json(manifest))
    const bookRpc=process.env.XMRPAD_REF_CHECK_RPC??'http://127.0.0.1:38117/json_rpc',funderRpc=process.env.XMRPAD_REF_FUNDER_RPC??'http://127.0.0.1:38084/json_rpc'
    for(const endpoint of [bookRpc,funderRpc]){const u=new URL(endpoint);if(!['127.0.0.1','localhost','[::1]'].includes(u.hostname))throw new Error('wallet RPC must remain local')}
    if(bookRpc===funderRpc||bookRpc.includes(':38116/'))throw new Error('refusing shared funding/accepted LP wallet RPC')
    const rpc=async(url,method,params={})=>{
      assertReadRpcMethod(method)
      const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:json({jsonrpc:'2.0',id:'terminal-proof',method,params}),signal:AbortSignal.timeout(120000)})
      if(!r.ok)throw new Error(`${method}: HTTP ${r.status}`)
      const b=await r.json();if(b.error)throw new Error(`${method}: ${b.error.message}`);return b.result
    }
    Object.assign(process.env,{XMRPAD_NETWORK:'stagenet',XMRPAD_WALLET:'rpc',XMRPAD_WALLET_RPC_URL:bookRpc,XMRPAD_DB:path.join(dir,'book.db'),XMRPAD_OPERATOR_KEY:path.join(dir,'operator.key'),
      XMRPAD_BALANCES:'on',XMRPAD_REFERRALS_V2:'on',XMRPAD_POOL_LP_FEE:'on',XMRPAD_TERMINAL_ORDERS:'on',XMRPAD_ACCOUNTS:'off',XMRPAD_PAIR_POOLS:'off',XMRPAD_BACKED_CHARACTERS:'off',
      XMRPAD_CONFIRMATIONS:'10',XMRPAD_EXIT_FINALITY:'15',XMRPAD_BATCH_PAYOUTS:'off',XMRPAD_HOT_OUTPUTS_TARGET:'0',XMRPAD_TEST_MIN_BUY_ATOMIC:'10000000',
      XMRPAD_MAX_ORDER_ATOMIC:'150000000000',XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC:'160000000000'})
    const ops=await import('../server/ops.js'),codec=await import('../shared/ops-codec.js')
    codec.setNetworkByte(2)
    if(!/^[a-f0-9]{64}$/i.test(original.keys?.trader??''))throw new Error('the original private test trader key is missing')
    const priv=ops.privateKeyFromSeed(Buffer.from(original.keys.trader,'hex')),pub=ops.rawPublicKey(crypto.createPublicKey(priv)),pk=ops.hex(pub)
    const {openDb}=await import('../server/db.js'),{RpcWallet}=await import('../server/wallet.js'),{Book}=await import('../server/book.js')
    const {nettypeGate}=await import('../server/safety.js'),{spotPrice}=await import('../server/curve.js')
    const {verifyBalanceReceipt}=await import('../server/balances.js'),{checkInvariants}=await import('../audit/invariants.mjs')
    db=openDb(path.join(dir,'book.db'))
    const wallet=forbidPayouts(new RpcWallet({url:bookRpc})),funder=forbidPayouts(new RpcWallet({url:funderRpc}))
    const book=new Book(db,wallet,null,null,{balances:true,referralsV2:true,poolLpFee:true,terminalOrders:true,hotFloat:{target:0}})
    book.safety.nettype=await nettypeGate({wallet,daemons:[book.daemon,book.safety.quorum.secondary],network:'stagenet'})
    await funder.assertNetwork('stagenet')
    if((await rpc(bookRpc,'get_address')).address!==original.bookAddress)throw new Error('the backing wallet changed; refusing all terminal operations')
    const originalProof=acceptance.proofSource==='correction'?correction.proof:JSON.parse(fs.readFileSync(path.join(dir,'reserve-proof.json'),'utf8')).proof
    if(originalProof?.address!==original.bookAddress)throw new Error('the prerequisite proof is for a different backing wallet')
    const rechecked=await rpc(funderRpc,'check_reserve_proof',{address:originalProof.address,message:originalProof.message,signature:originalProof.signature})
    if(!reserveCoverage(rechecked,book.liabilitiesAtomic()).covered)throw new Error('the prerequisite native reserve proof no longer covers unspent liabilities; no terminal trade is allowed')
    const payoutSnapshot=()=>json(db.prepare('SELECT kind,ref,amount_atomic,status,txid FROM payout_intents ORDER BY kind,ref').all())
    if(db.prepare("SELECT 1 FROM payout_intents WHERE status IN ('queued','sending','refused','uncertain') LIMIT 1").get())throw new Error('a prior on-chain payout is unresolved; no terminal rehearsal may start')
    s.payoutsBefore??=payoutSnapshot();s.fundingBefore??=sha(json(original.payments));s.baselineBuys??=db.prepare('SELECT COUNT(*) AS n FROM bal_buys').get().n;save()
    const report=()=>fs.writeFileSync(reportFile,[
      '## Terminal pro features: funded stagenet acceptance','',`Terminal started ${s.started}; base ${s.base}; runtime source manifest SHA-256 ${s.sourceHash}.`,
      'Production Book + RpcWallet on the already-funded isolated referral book, after all original ancestor claims and proof passed. No new funding; the original paid withdrawal is not repeated. The accepted LP wallet is not reused.',
      'Three buys of at most 0.0001 sXMR each, funded from the existing trader balance, followed by whole-note internal sells. Maximum total new buy debits: 0.0003 sXMR. No on-chain payout is permitted. Existing stagenet-only minimum-buy override 0.00001, creator 0%, dynamic LP fees and terminal 1% unchanged. Account-protection tests are separate simulated checks; this funded flow has accounts off.','',
      '| Check | Result | Evidence |','|---|---|---|',...s.results.map(r=>`| ${r.name} | ${r.pass?'PASS':'FAIL'} | ${r.evidence.replaceAll('|','/').replaceAll('\n',' ')} |`),'',
      `Original preserved withdrawal: https://stagenet.xmrchain.net/tx/${PRESERVED_WITHDRAWAL}`,
      `Original balance funding: https://stagenet.xmrchain.net/tx/${original.payments['balance-deposit'].txid}`,''].join('\n'))
    const check=(name,pass,evidence)=>{s.results=s.results.filter(r=>r.name!==name);s.results.push({name,pass:!!pass,evidence:typeof evidence==='string'?evidence:json(evidence)});save();report();console.log(`${pass?'PASS':'FAIL'} ${name}`);if(!pass)throw new Error(name)}
    const ids=()=>new Set(Object.values(s.orders).map(o=>o.id))
    const exclusive=()=>{const known=ids();if(db.prepare("SELECT id FROM terminal_orders WHERE state IN ('open','triggered')").all().some(r=>!known.has(r.id)))throw new Error('another active terminal authorization exists; refusing to execute unapproved orders')}
    exclusive()
    check('real stagenet and original backing wallet',book.safety.nettype.ok&&wallet.mode==='rpc'&&book.withdrawals.bps===100n,book.safety.nettype)
    check('original paid withdrawal remains sent exactly once',db.prepare("SELECT COUNT(*) AS n FROM bal_withdrawals WHERE txid = ? AND status = 'paid'").get(PRESERVED_WITHDRAWAL).n===1,PRESERVED_WITHDRAWAL)
    const random=()=>crypto.randomBytes(32),sign=body=>ops.signOp(body,priv),height=async()=>Number(await wallet.height()),asset=original.market.assetId
    async function ensure(label,side,kind,make,{expiryBlocks=500,marketableLimit=false}={}) {
      if(!s.orders[label]) {
        if(Object.keys(s.orders).length>=PLAN.maxOrders)throw new Error('bounded terminal order budget exceeded')
        const h=await height(),expires=BigInt(h+expiryBlocks),execution=await make(expires,h)
        const p=ops.verifyOp(execution,2),market=book.market(asset,h)
        const q=book.balances.quoteRestingExecution(p,market)
        const trigger=side==='buy'?p.fields.maxPricePerUnit:kind===1?(marketableLimit?q.netAtomic/p.fields.value:(q.netAtomic*2n/p.fields.value)+1n):(spotPrice(market)>0n?spotPrice(market):1n)
        if(trigger<=0n)throw new Error('the market has no representable positive marketable per-unit limit; do not mislabel a stop as a limit fill')
        const op=sign(codec.encodeTerminalOrderBody({ownerPk:pub,nonce:random(),triggerKind:kind,triggerPriceAtomic:trigger,notAfterHeight:expires,executionHash:crypto.createHash('sha256').update(execution).digest()}))
        s.orders[label]={id:ops.hex(ops.opDigest(op,op.length-codec.HEADER_LEN-codec.SIG_LEN)),side,body:{op:ops.hex(op),executionOp:ops.hex(execution)}};save()
      }
      const o=s.orders[label]
      let row=book.terminalOrders.get(o.id)
      if(!row){row=await book.terminalOrders.place(o.body);check(`${label}: signed placement`,verifyBalanceReceipt(row.receipt),row.receipt)}
      if(row.ownerPk!==pk||row.assetId!==asset||row.side!==side||row.triggerKind!==kind)throw new Error('an existing terminal step differs from its owner, market or signed order type')
      return row
    }
    const cycle=async()=>{exclusive();await book.terminalOrders.runCycle()}
    const cancel=async(label)=>{
      const r=book.terminalOrders.get(s.orders[label].id)
      if(r.status==='cancelled')return r
      return book.terminalOrders.cancel(sign(codec.encodeTerminalCancelBody({ownerPk:pub,orderId:codec.unhex(r.orderId),nonce:random(),notAfterHeight:BigInt(await height()+100)})))
    }
    async function buy(label) {
      const row=await ensure(label,'buy',1,async(expires,h)=>{
        const rho=random(),base={balancePk:pub,assetId:codec.unhex(asset),notePk:pub,rho,spendAtomic:PLAN.tradeAtomic,nonce:random(),notAfterHeight:expires,venue:'terminal'}
        const candidate=sign(codec.encodeBalanceBuyBody({...base,maxPricePerUnit:2n**64n-1n}))
        const q=book.balances.quoteRestingExecution(ops.verifyOp(candidate,2),book.market(asset,h))
        return sign(codec.encodeBalanceBuyBody({...base,maxPricePerUnit:(q.spentAtomic+q.unitsOut-1n)/q.unitsOut}))
      })
      if(row.status!=='filled')await cycle()
      const filled=book.terminalOrders.get(row.orderId)
      check(`${label}: one actual terminal fill`,filled.status==='filled'&&verifyBalanceReceipt(filled.fillReceipt)&&BigInt(filled.fillReceipt.terminalFeeAtomic)>0n,filled.fillReceipt??filled.reason)
      const note=db.prepare('SELECT * FROM notes WHERE order_id = ?').get(`bal:${filled.tradeId}`)
      if(!note)throw new Error('the real funded buy did not mint its recorded note')
      return note
    }
    async function sell(label,note,kind,{gap=false,limit=false}={}) {
      const row=await ensure(label,'sell',kind,async(expires,h)=>{
        const base={ownerPk:pub,balancePk:pub,assetId:codec.unhex(asset),rho:codec.unhex(note.rho),value:BigInt(note.units),spendMarker:ops.spendMarkerFor(codec.unhex(note.rho),pub),notAfterHeight:expires,venue:'terminal',terminalNonce:random()}
        const candidate=sign(codec.encodeBalanceSellBody({...base,minProceeds:1n}))
        const q=book.balances.quoteRestingExecution(ops.verifyOp(candidate,2),book.market(asset,h))
        return sign(codec.encodeBalanceSellBody({...base,minProceeds:gap?PLAN.tradeAtomic*2n:q.netAtomic*95n/100n}))
      })
      // A limit sell uses a deliberately unreachable price to prove resting.
      if(row.status==='cancelled'&&(gap||limit))return row
      if(row.status==='filled') {
        check(`${label}: triggered whole-note terminal fill`,verifyBalanceReceipt(row.fillReceipt)&&BigInt(row.fillReceipt.terminalFeeAtomic)>0n,row.fillReceipt)
        return row
      }
      await cycle()
      const r=book.terminalOrders.get(row.orderId)
      if(gap||limit)check(`${label}: waits without consuming the funded note`,r.status===(gap?'triggered':'open')&&db.prepare('SELECT spent FROM notes WHERE id = ?').get(note.id).spent===0,r)
      else check(`${label}: triggered whole-note terminal fill`,r.status==='filled'&&verifyBalanceReceipt(r.fillReceipt)&&BigInt(r.fillReceipt.terminalFeeAtomic)>0n,r.fillReceipt??r.reason)
      return r
    }

    const cancelledBuy=await ensure('cancelled-buy','buy',1,async(expires)=>sign(codec.encodeBalanceBuyBody({balancePk:pub,assetId:codec.unhex(asset),notePk:pub,rho:random(),spendAtomic:PLAN.tradeAtomic,maxPricePerUnit:2n**64n-1n,nonce:random(),notAfterHeight:expires,venue:'terminal'})))
    await cancel('cancelled-buy')
    let refused=false
    try {await book.balances.submitBuy(Buffer.from(s.orders['cancelled-buy'].body.executionOp,'hex'))} catch(err) {refused=/resting terminal order/i.test(err.message)}
    check('signed buy cancellation permanently refuses raw payload replay',book.terminalOrders.get(cancelledBuy.orderId).status==='cancelled'&&refused,cancelledBuy.orderId)

    const first=await buy('buy-1')
    await sell('resting-limit-sell',first,1,{limit:true});await cancel('resting-limit-sell')
    await sell('stop-gap',first,2,{gap:true});await cancel('stop-gap')
    await sell('stop-loss',first,2)
    const second=await buy('buy-2');await sell('take-profit',second,3)
    const third=await buy('buy-3')
    // The helper's limit-sell test above intentionally rests. A marketable
    // limit sell is signed separately with a marketable per-unit net limit.
    const direct=await ensure('limit-sell-fill','sell',SCENARIOS.limitSellFill.triggerKind,async(expires,h)=>{
      const base={ownerPk:pub,balancePk:pub,assetId:codec.unhex(asset),rho:codec.unhex(third.rho),value:BigInt(third.units),spendMarker:ops.spendMarkerFor(codec.unhex(third.rho),pub),notAfterHeight:expires,venue:'terminal',terminalNonce:random()}
      const q=book.balances.quoteRestingExecution(ops.verifyOp(sign(codec.encodeBalanceSellBody({...base,minProceeds:1n})),2),book.market(asset,h))
      return sign(codec.encodeBalanceSellBody({...base,minProceeds:q.netAtomic*95n/100n}))
    },{marketableLimit:SCENARIOS.limitSellFill.marketableLimit})
    if(direct.status!=='filled')await cycle()
    const finalSell=book.terminalOrders.get(direct.orderId)
    check('marketable limit sell fills at both signed net limits',finalSell.status==='filled'&&finalSell.triggerKind===1&&verifyBalanceReceipt(finalSell.fillReceipt),finalSell.fillReceipt??finalSell.reason)

    const expiresBuy=await ensure('expires-buy','buy',1,async(expires)=>sign(codec.encodeBalanceBuyBody({balancePk:pub,assetId:codec.unhex(asset),notePk:pub,rho:random(),spendAtomic:PLAN.tradeAtomic,maxPricePerUnit:2n**64n-1n,nonce:random(),notAfterHeight:expires,venue:'terminal'})),{expiryBlocks:1})
    if(expiresBuy.status!=='expired') {
      const end=Date.now()+45*60*1000
      // No cycle while waiting: this verifies expiry before the next matching
      // pass, without risking an extra buy or sending any on-chain money.
      while(await height()<=expiresBuy.notAfterHeight){if(Date.now()>end)throw new Error('bounded expiry wait timed out; existing orders remain recorded');await new Promise(r=>setTimeout(r,30000))}
      await cycle()
    }
    check('real block-height expiry prevents a new buy fill',book.terminalOrders.get(expiresBuy.orderId).status==='expired',expiresBuy.orderId)

    const buyRows=['buy-1','buy-2','buy-3'].map(label=>book.terminalOrders.get(s.orders[label].id)).map(r=>db.prepare('SELECT spent_atomic FROM bal_buys WHERE id = ?').get(r.tradeId))
    const debits=buyRows.reduce((n,r)=>n+BigInt(r.spent_atomic),0n)
    check('bounded existing-balance buy debits',debits<=PLAN.maxBuyDebitsAtomic&&db.prepare('SELECT COUNT(*) AS n FROM bal_buys').get().n===s.baselineBuys+PLAN.maxBuyFills,{debits,maximum:PLAN.maxBuyDebitsAtomic})
    check('no funding or on-chain payouts repeated',payoutSnapshot()===s.payoutsBefore&&sha(json(JSON.parse(fs.readFileSync(path.join(dir,'state.json'),'utf8')).payments))===s.fundingBefore,'Original funding and payout rows unchanged; native wallet spending is blocked in this process.')
    const violations=checkInvariants(db,{book,outbox:book.outbox});check('all money and terminal I21 invariants',violations.length===0,violations)
    const solvency=await book.safety.liveSolvency(book);check('existing real wallet covers terminal liabilities',solvency.surplusAtomic>=0n,solvency)
    const message=`terminal-funded:${s.started}`,proof={address:original.bookAddress,message,...await wallet.reserveProof({message})}
    const verified=await rpc(funderRpc,'check_reserve_proof',{address:proof.address,message,signature:proof.signature})
    const coverage=reserveCoverage(verified,book.liabilitiesAtomic())
    check('independent real Monero reserve proof',coverage.covered,{...verified,...coverage})
    fs.writeFileSync(path.join(dir,'terminal-reserve-proof.json'),json({proof,verified}))
    s.finished=new Date().toISOString();save();report()
    const marker=`Terminal started ${s.started};`
    if(!fs.readFileSync('docs/stagenet-run.md','utf8').includes(marker))fs.appendFileSync('docs/stagenet-run.md','\n'+fs.readFileSync(reportFile,'utf8'))
    console.log(`COMPLETE ${s.results.filter(r=>r.pass).length}/${s.results.length}`)
  } finally {db?.close();fs.closeSync(lock);fs.unlinkSync(lockFile)}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv[2]!=='run')throw new Error('usage: node tools/terminal-orders-funded.mjs run')
  await run()
}
