/* "Push fees to treasury" for the pad token.

   pump.fun keeps $MONEROCHAN's creator fees in its own accounts until someone
   calls sweep_creator_fee + distribute_creator_fees_v2. Both are permissionless:
   the caller only pays the network fee, and the wXMR can only go to the
   shareholders in the fee-sharing config.

   As of 2026-10-13 NO fee-sharing config exists for this mint: pump.fun's creator
   is the launch wallet 2cJ4ZMr8… (PAD_TOKEN.creator), so the creator fee goes to
   that wallet, not the treasury. feeStatus() reports sharing:false and the push
   is refused. The code stays so a push works if a config paying 100% to the
   treasury is ever created; checkSharing() refuses anything else.

   The server builds the unsigned transaction because pump.fun's SDK 4 (needed
   since its 2026-10-08 upgrade) is heavy. The browser re-checks everything
   before the wallet signs: programs, fee payer, and a simulation that must
   show the treasury balance going up. */
import {Connection,PublicKey,ComputeBudgetProgram,TransactionMessage,VersionedTransaction} from '@solana/web3.js';
import {getAssociatedTokenAddressSync,TOKEN_PROGRAM_ID} from '@solana/spl-token';
import {OnlinePumpSdk,PUMP_SDK,PUMP_PROGRAM_ID,feeSharingConfigPda} from 'pump-sdk-v4';
import {WXMR_MINT} from '../shared/chain.js';
import {PAD_TOKEN,VAULT} from '../shared/fees.js';
import {PUMP_AMM_PROGRAM_ID,bondingCurveAddress,canonicalPool,curveFeeBuckets,poolCreatorBucket} from '../shared/curve-fees.js';

// No pad token live (between launches): the endpoints answer, they never crash the server.
const MINT=PAD_TOKEN.mint?new PublicKey(PAD_TOKEN.mint):null;
const WXMR=new PublicKey(WXMR_MINT);
const TREASURY=new PublicKey(VAULT.wallets.treasury);
const TREASURY_ATA=getAssociatedTokenAddressSync(WXMR,TREASURY,true,TOKEN_PROGRAM_ID);
// Funded account pump's own SDK uses as a simulation signer. Only used to read
// how much is waiting; it never signs anything.
const PREVIEW_PAYER=new PublicKey('UqN2p5bAzBqYdHXcgB6WLtuVrdvmy9JSAtgqZb3CMKw');
const ALLOWED_PROGRAMS=new Set([PUMP_PROGRAM_ID.toBase58(),ComputeBudgetProgram.programId.toBase58()]);

let statusCache=null;

async function checkSharing(conn){
 const info=await conn.getAccountInfo(feeSharingConfigPda(MINT));
 if(!info)throw new Error('Fee-sharing config not found for the pad token.');
 const cfg=PUMP_SDK.decodeSharingConfig(info);
 const holders=cfg.shareholders.map(s=>[s.address.toBase58(),Number(s.shareBps)]);
 if(holders.length!==1||holders[0][0]!==TREASURY.toBase58()||holders[0][1]!==10000)throw new Error('Fee sharing no longer pays 100% to the treasury. Nothing was built.');
 return {adminRevoked:!!cfg.adminRevoked};
}

async function build(conn,payer){
 const sdk=new OnlinePumpSdk(conn);
 const {instructions,sweepCount}=await sdk.buildDistributeCreatorFeesInstructions(MINT,{payer,quoteMint:WXMR});
 for(const ix of instructions)if(!ALLOWED_PROGRAMS.has(ix.programId.toBase58()))throw new Error('Unexpected program in the fee transaction.');
 const latest=await conn.getLatestBlockhash('confirmed');
 const tx=new VersionedTransaction(new TransactionMessage({payerKey:payer,recentBlockhash:latest.blockhash,instructions:[ComputeBudgetProgram.setComputeUnitLimit({units:200000}),ComputeBudgetProgram.setComputeUnitPrice({microLamports:20000}),...instructions]}).compileToV0Message());
 return {tx,latest,sweepCount};
}

/** What a push would move right now, by simulation. */
async function preview(conn,tx){
 const before=await conn.getTokenAccountBalance(TREASURY_ATA).then(r=>BigInt(r.value.amount)).catch(()=>0n);
 const sim=await conn.simulateTransaction(tx,{sigVerify:false,replaceRecentBlockhash:true,commitment:'confirmed',accounts:{encoding:'base64',addresses:[TREASURY_ATA.toBase58()]}});
 if(sim.value.err)return {before,after:before,moved:0n,err:sim.value.err};
 // SPL token account: amount is a little-endian u64 at byte 64.
 const raw=sim.value.accounts?.[0]?.data?.[0];
 const after=raw?Buffer.from(raw,'base64').readBigUInt64LE(64):before;
 return {before,after,moved:after-before,err:null};
}

const ui=(n)=>(Number(n)/1e12).toFixed(6);

/** Creator fees still in the curve / pool buckets (v3 and pool-v2 trades), before any sweep. Never throws. */
export async function unsweptBuckets(conn,mint=MINT,quoteMint=WXMR){
 try{
  const [curve,pool]=await conn.getMultipleAccountsInfo([bondingCurveAddress(mint),canonicalPool(mint,quoteMint)]);
  return {
   curve:curve&&curve.owner.equals(PUMP_PROGRAM_ID)?curveFeeBuckets(curve.data).creatorFee:0n,
   pool:pool&&pool.owner.equals(PUMP_AMM_PROGRAM_ID)?poolCreatorBucket(pool.data):0n,
  };
 }catch{return null;}
}
const unsweptUi=(u)=>u?{curve:ui(u.curve),pool:ui(u.pool)}:null;

export async function feeStatus(conn){
 if(!MINT)throw Object.assign(new Error('No pad token is live right now.'),{status:404});
 if(statusCache&&Date.now()-statusCache.at<30000)return statusCache.value;
 const unswept=await unsweptBuckets(conn);
 // A pad token without fee sharing to the treasury is a valid state: report it.
 let sharing;try{sharing=await checkSharing(conn);}catch(e){const value={mint:MINT.toBase58(),treasury:TREASURY.toBase58(),sharing:false,canPush:false,reason:e.message,unsweptWxmr:unsweptUi(unswept),checkedAt:new Date().toISOString()};statusCache={at:Date.now(),value};return value;}
 if(statusCache&&Date.now()-statusCache.at<30000)return statusCache.value;
 // pump's buildDistributeCreatorFeesInstructions puts the curve and pool sweeps first,
 // so the simulated amount already includes fees still sitting in the buckets.
 const {tx,sweepCount}=await build(conn,PREVIEW_PAYER);
 const p=await preview(conn,tx);
 const value={mint:MINT.toBase58(),treasury:TREASURY.toBase58(),sharing:true,treasuryWxmr:ui(p.before),waitingWxmr:ui(p.moved>0n?p.moved:0n),unsweptWxmr:unsweptUi(unswept),sweepCount,canPush:!p.err&&p.moved>0n,adminRevoked:sharing.adminRevoked,checkedAt:new Date().toISOString()};
 statusCache={at:Date.now(),value};return value;
}

export async function buildFeePush(conn,input){
 if(!MINT)throw Object.assign(new Error('No pad token is live right now.'),{status:404});
 const payer=new PublicKey(String(input?.wallet||''));
 await checkSharing(conn);
 const {tx,latest,sweepCount}=await build(conn,payer);
 const p=await preview(conn,tx);
 if(p.err)throw new Error('Pump.fun would reject this right now: '+JSON.stringify(p.err).slice(0,120)+'. Nothing was built.');
 if(p.moved<=0n)throw new Error('No fees are waiting yet. Try again after more trades.');
 statusCache=null;
 return {transaction:Buffer.from(tx.serialize()).toString('base64'),lastValidBlockHeight:latest.lastValidBlockHeight,treasuryAta:TREASURY_ATA.toBase58(),waitingWxmr:ui(p.moved),sweepCount,expiresAt:Date.now()+45000};
}
