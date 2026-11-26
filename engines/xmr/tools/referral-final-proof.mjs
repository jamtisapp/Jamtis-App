// Read-only financial continuation: all payouts are already paid. Never
// resubmit a claim/withdrawal or fund anything. Only wait for a valid proof
// whose UNSPENT portion covers the production book's current liabilities.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { reserveCoverage } from './reserve-coverage.mjs'

const json=v=>JSON.stringify(v,(_,x)=>typeof x==='bigint'?String(x):x,2)
export async function run() {
  if(process.env.XMRPAD_NETWORK&&process.env.XMRPAD_NETWORK!=='stagenet')throw new Error('stagenet only')
  const dir=path.resolve(process.env.XMRPAD_REF_CHECK_DIR??'data/referral-withdrawal-check')
  const lockFile=path.join(dir,'run.lock'),lock=fs.openSync(lockFile,'wx',0o600)
  let db
  try {
    const original=JSON.parse(fs.readFileSync(path.join(dir,'state.json'),'utf8'))
    if(original.runningStep||!original.done?.withdrawal||['l1','l2','l3'].some(r=>original.done[`claim-${r}`]?.status!=='paid'))throw new Error('claims are not all settled; no payment will be attempted by this proof-only tool')
    Object.assign(process.env,{XMRPAD_NETWORK:'stagenet',XMRPAD_WALLET:'rpc',XMRPAD_WALLET_RPC_URL:process.env.XMRPAD_REF_CHECK_RPC??'http://127.0.0.1:38117/json_rpc',
      XMRPAD_DB:path.join(dir,'book.db'),XMRPAD_OPERATOR_KEY:path.join(dir,'operator.key'),XMRPAD_BALANCES:'on',XMRPAD_REFERRALS_V2:'on',XMRPAD_POOL_LP_FEE:'on',
      XMRPAD_TERMINAL_ORDERS:'off',XMRPAD_ACCOUNTS:'off',XMRPAD_PAIR_POOLS:'off',XMRPAD_BACKED_CHARACTERS:'off',XMRPAD_CONFIRMATIONS:'10',XMRPAD_EXIT_FINALITY:'15',
      XMRPAD_BATCH_PAYOUTS:'off',XMRPAD_HOT_OUTPUTS_TARGET:'0',XMRPAD_TEST_MIN_BUY_ATOMIC:'10000000',XMRPAD_MAX_ORDER_ATOMIC:'150000000000',XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC:'160000000000'})
    const bookRpc=process.env.XMRPAD_WALLET_RPC_URL,funderRpc=process.env.XMRPAD_REF_FUNDER_RPC??'http://127.0.0.1:38084/json_rpc'
    if(bookRpc===funderRpc||bookRpc.includes(':38116/'))throw new Error('refusing shared funding or accepted LP wallet RPC')
    const rpc=async(url,method,params={})=>{
      if(!['get_address','check_reserve_proof'].includes(method))throw new Error('proof-only RPC forbids money-moving calls')
      const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:json({jsonrpc:'2.0',id:'unspent-proof',method,params}),signal:AbortSignal.timeout(120000)})
      if(!r.ok)throw new Error(`${method}: HTTP ${r.status}`)
      const b=await r.json();if(b.error)throw new Error(`${method}: ${b.error.message}`);return b.result
    }
    const {openDb}=await import('../server/db.js'),{RpcWallet}=await import('../server/wallet.js'),{Book}=await import('../server/book.js'),{nettypeGate}=await import('../server/safety.js')
    const wallet=new RpcWallet({url:bookRpc})
    wallet.transfer=wallet.transferMany=async()=>{throw new Error('proof-only continuation forbids all payouts and funding')}
    db=openDb(path.join(dir,'book.db'))
    const book=new Book(db,wallet,null,null,{balances:true,referralsV2:true,poolLpFee:true,terminalOrders:false,hotFloat:{target:0}})
    book.safety.nettype=await nettypeGate({wallet,daemons:[book.daemon,book.safety.quorum.secondary],network:'stagenet'})
    if(!book.safety.nettype.ok||(await rpc(bookRpc,'get_address')).address!==original.bookAddress)throw new Error('original stagenet backing wallet identity could not be verified')
    await new RpcWallet({url:funderRpc}).assertNetwork('stagenet')
    const withdrawal=db.prepare('SELECT status,txid FROM bal_withdrawals WHERE id = ?').get(original.done.withdrawal.withdrawalId)
    if(withdrawal?.status!=='paid'||withdrawal.txid!=='705cf487fd5806078f3d08b85400963676876962fd8ac6b342e19f5960e8483d')throw new Error('the original withdrawal is not confirmed paid; no repeat is permitted')
    const claimTxids={}
    for(const role of ['l1','l2','l3']) {
      const known=original.done[`claim-${role}`],row=db.prepare('SELECT status,txid FROM referral_payouts WHERE id = ?').get(known.claimId),intent=book.outbox.get('referral',known.claimId)
      if(row?.status!=='paid'||intent?.status!=='sent'||row.txid!==known.txid||intent.txid!==known.txid)throw new Error(`the ${role} claim is not independently recorded sent; no repeat is permitted`)
      claimTxids[role]=known.txid
    }
    const snapshot=()=>json(db.prepare('SELECT kind,ref,amount_atomic,status,txid FROM payout_intents ORDER BY kind,ref').all())
    const before=snapshot(),message=`unspent-referral-final:${new Date().toISOString()}`,attempts=[]
    const end=Date.now()+45*60*1000
    let proof,checked,coverage
    while(true) {
      try {
        proof={address:original.bookAddress,message,...await wallet.reserveProof({message})}
        checked=await rpc(funderRpc,'check_reserve_proof',{address:proof.address,message,signature:proof.signature})
        coverage=reserveCoverage(checked,book.liabilitiesAtomic())
        attempts.push({at:new Date().toISOString(),checked,coverage})
        fs.writeFileSync(path.join(dir,'final-proof-attempts.json'),json(attempts))
        if(coverage.covered)break
      } catch(err) {attempts.push({at:new Date().toISOString(),error:String(err.message??err)});fs.writeFileSync(path.join(dir,'final-proof-attempts.json'),json(attempts))}
      if(Date.now()>end)throw new Error('bounded read-only reserve wait timed out; payouts remain untouched and acceptance is NOT granted')
      await new Promise(r=>setTimeout(r,30000))
    }
    if(snapshot()!==before)throw new Error('payout records changed during proof-only verification; reconcile before accepting')
    const acceptance={finishedAt:new Date().toISOString(),withdrawalTxid:withdrawal.txid,claimTxids,proof,checked,...coverage}
    fs.writeFileSync(path.join(dir,'final-proof-acceptance.json'),json(acceptance))
    const lines=['## Referral funded acceptance: unspent-reserve correction','',
      'The earlier total-only reserve check was a false positive: good=true did not make spent outputs available backing. The historical report remains intact, but that reserve PASS is superseded by this check. Regression tests failed before the guard was corrected.',
      'No funding, claim or withdrawal was repeated. This continuation only signs/checks reserve proofs and waits for the native wallet to recognize confirmed unspent change. Native payout methods are disabled in this process.','',
      '| Check | Result | Evidence |','|---|---|---|',
      '| Historical total-only proof | FAIL (superseded) | total 7541744223; spent 7541744223; unspent 0 against 6113191642 atomic liabilities |',
      `| Current native reserve proof | PASS | good=${checked.good}; total=${coverage.totalAtomic}; spent=${coverage.spentAtomic}; unspent=${coverage.unspentAtomic}; liabilities=${coverage.liabilitiesAtomic} atomic |`,
      '| Preserved paid withdrawal and all three ancestor claims | PASS | Business rows and sent outbox transaction IDs match the original records; no payout records changed |','',
      `Verified ${acceptance.finishedAt}.`,
      ...Object.entries(claimTxids).map(([role,txid])=>`${role}: https://stagenet.xmrchain.net/tx/${txid}`),
      `Preserved withdrawal: https://stagenet.xmrchain.net/tx/${withdrawal.txid}`,'']
    const report=lines.join('\n')
    fs.writeFileSync(path.join(dir,'final-proof-report.md'),report)
    const marker=`Verified ${acceptance.finishedAt}.`
    if(!fs.readFileSync('docs/stagenet-run.md','utf8').includes(marker))fs.appendFileSync('docs/stagenet-run.md','\n'+report)
    console.log(json({accepted:true,finishedAt:acceptance.finishedAt,...coverage,claimTxids,withdrawalTxid:withdrawal.txid}))
  } finally {db?.close();fs.closeSync(lock);fs.unlinkSync(lockFile)}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  if(process.argv[2]!=='run')throw new Error('usage: node tools/referral-final-proof.mjs run')
  await run()
}
