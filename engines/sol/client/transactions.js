import {Buffer} from 'buffer';
import bs58 from 'bs58';
import {Connection,PublicKey,Keypair,ComputeBudgetProgram,TransactionMessage,VersionedTransaction,SystemProgram} from '@solana/web3.js';
import {VAULT,LAUNCH_FEE_LAMPORTS,PAD_TOKEN} from '../shared/fees.js';
import {coinAuthority,registerCoinIx,resolvePayee,PAYEE_KIND} from '../shared/vault.js';
import {NATIVE_MINT,TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,getMint,getAssociatedTokenAddressSync} from '@solana/spl-token';
import {OnlinePumpSdk,PUMP_SDK,PUMP_PROGRAM_ID,GLOBAL_PDA,QUOTE_CONTROL_PDA,bondingCurvePda} from '@pump-fun/pump-sdk';
import {WXMR_MINT,WSOL_MINT,MAINNET_GENESIS,PAIR_QUOTE_MINTS,units,displayUnits,validateLaunch} from '../shared/chain.js';
import {QUOTES,feeRoute,directSplit,quote as quoteInfo,quoteAvailability,taxMode,launchSplit,validateDevBuy,validateCreatorFee,REWARD_TARGETS,PROGRAM_VERSION,launchTerms} from '../shared/builder.js';
import {curveQuoteMint} from '../shared/curve.js';
import {curveFeeBuckets} from '../shared/curve-fees.js';
import {validateFeeShares,sharesSummary} from '../shared/fee-sharing.js';
import {cosignAfterWallet} from '../third_party/sapling/cosign.js';
import {confirmByPolling} from '../third_party/sapling/confirm.js';
import {checkCost,SWAP_OVERHEAD_CAP_LAMPORTS,LEG_CAP_LAMPORTS,LAUNCH_EXTRA_CAP_LAMPORTS,lamportsText} from '../third_party/sapling/costcap.js';
import {simulateSwap} from '../third_party/sapling/swapguard.js';

const PENDING='monerochan.pending-transaction.v1',RECOVERY='monerochan.trade-recovery.v1',FEE_SHARING_PENDING='monerochan.fee-sharing-pending.v1';
export const connection=new Connection(new URL('/api/rpc',location.href).href,{commitment:'confirmed',disableRetryOnRateLimit:true,fetch:(url,init)=>fetch(url,{...init,signal:AbortSignal.timeout(25000)})});
const wxmr=new PublicKey(WXMR_MINT);
async function api(path,data){const r=await fetch('/api/'+path,{method:data?'POST':'GET',headers:data?{'content-type':'application/json'}:undefined,body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(30000)});const j=await r.json();if(!r.ok)throw new Error(j.error||'Service unavailable');return j;}
export async function wallet(){const w=window.phantom?.solana||window.solana;if(!w?.connect||!w.signTransaction)throw new Error('Open this site in a compatible Solana wallet browser or enable its extension.');if(!w.publicKey)await w.connect();if(!w.publicKey)throw new Error('Wallet connection was not completed.');return w;}
export async function verifyNetwork(){if(await connection.getGenesisHash()!==MAINNET_GENESIS)throw new Error('RPC is not Solana mainnet. Nothing was signed.');}
export function pending(){try{return JSON.parse(localStorage.getItem(PENDING)||'null');}catch{return null;}}
export function recovery(){try{return JSON.parse(localStorage.getItem(RECOVERY)||'null');}catch{return null;}}
function noPending(){if(pending())throw new Error('A transaction is still pending. Check its status before starting another.');}
async function mintInfo(mint){const key=new PublicKey(mint),info=await connection.getAccountInfo(key);if(!info||!([TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID].some(p=>p.equals(info.owner))))throw new Error('Token mint is missing or unsupported.');return getMint(connection,key,'confirmed',info.owner);}

export async function prepareSwap({inputMint,outputMint,amount,slippageBps=100,profile}){
 noPending();const w=await wallet();await verifyNetwork();
 const requested=BigInt(amount);if(requested<=0n)throw new Error('Enter an amount above zero.');
 const built=await api('swap/build',{wallet:w.publicKey.toBase58(),inputMint,outputMint,amount:requested.toString(),slippageBps,...(profile==='trench'?{profile}:{})});
 const q=built.quote;
 if(q.inputMint!==inputMint||q.outputMint!==outputMint||q.inAmount!==requested.toString()||q.swapMode!=='ExactIn'||q.slippageBps!==slippageBps||q.platformFee&&Number(q.platformFee.amount)>0)throw new Error('Swap quote changed the requested assets, amount or fees.');
 const minimum=BigInt(q.otherAmountThreshold),quoted=BigInt(q.outAmount);
 if(minimum<=0n||minimum<quoted*BigInt(10000-slippageBps)/10000n)throw new Error('Swap minimum is below the selected slippage bound.');
 const tx=VersionedTransaction.deserialize(Buffer.from(built.transaction,'base64'));
 const intent={inputMint,outputMint,inputAmount:requested,minOutput:minimum};
 const cap=inputMint===WSOL_MINT?requested+SWAP_OVERHEAD_CAP_LAMPORTS:outputMint===WSOL_MINT?SWAP_OVERHEAD_CAP_LAMPORTS-minimum:LEG_CAP_LAMPORTS;
 const sim=await simulateSwap(connection,tx,w.publicKey,intent);checkCost(sim,cap);
 const output=await mintInfo(outputMint);
 return {kind:'swap',transaction:tx,signers:[],wallet:w.publicKey.toBase58(),lastValidBlockHeight:built.lastValidBlockHeight,expiresAt:Math.min(built.expiresAt,Date.now()+45000),intent,cap,minimum,outputDecimals:output.decimals,quote:{outAmount:quoted,priceImpactPct:Number(q.priceImpactPct),route:(q.routePlan||[]).map(r=>r.swapInfo&&r.swapInfo.label).filter(Boolean)},simulatedCost:sim.cost,summary:`Minimum receive: ${displayUnits(minimum,output.decimals)} ${outputMint===WSOL_MINT?'SOL':quoteLabel(outputMint)||'tokens'}. Simulated SOL cost: ${lamportsText(sim.cost)}.`,validate:()=>simulateSwap(connection,tx,w.publicKey,intent)};
}

/** Label of a pair quote mint (wXMR, ZEC, wNEAR), or null for anything else. */
export function quoteLabel(mint){return PAIR_QUOTE_MINTS.includes(mint)?QUOTES.find(q=>q.mint===mint).label:null;}

/** Two steps through the coin's own pair token: SOL -> quote -> coin, or coin -> quote -> SOL. */
export async function prepareTrade({side,mint,amount,quoteMint=WXMR_MINT}){
 if(!PAIR_QUOTE_MINTS.includes(quoteMint))throw new Error('This coin is not paired with wXMR, ZEC or wNEAR.');
 if(!['buy','sell'].includes(side)||[...PAIR_QUOTE_MINTS,WSOL_MINT].includes(mint))throw new Error('Choose a coin and buy or sell.');
 const label=quoteLabel(quoteMint);
 // Route through the coin's real pair token, read from its pump bonding curve, never a caller's guess.
 const actual=curveQuoteMint(await connection.getAccountInfo(bondingCurvePda(new PublicKey(mint))),PUMP_PROGRAM_ID);
 if(!actual)throw new Error('Could not read this coin\'s pump.fun pair token. Nothing was signed.');
 if(actual!==quoteMint)throw new Error('This coin is paired with '+(quoteLabel(actual)||actual)+', not '+label+'. Nothing was signed.');
 const inputMint=side==='buy'?WSOL_MINT:mint;
 const decimals=side==='buy'?9:(await mintInfo(mint)).decimals;
 const plan=await prepareSwap({inputMint,outputMint:quoteMint,amount:units(amount,decimals).toString()});
 plan.next={wallet:plan.wallet,inputMint:quoteMint,outputMint:side==='buy'?mint:WSOL_MINT,amount:plan.minimum.toString(),coin:mint,side};
 plan.summary=`Step 1 of 2: ${side==='buy'?'SOL':'your coin'} → ${label}. ${plan.summary} You will review and sign the second step separately. If you stop, ${label} stays in your wallet.`;
 return plan;
}

export async function prepareRecovery(){const r=recovery();if(!r)throw new Error('No conversion is waiting.');const w=await wallet();if(w.publicKey.toBase58()!==r.wallet)throw new Error('Connect the wallet used for the first conversion.');const plan=await prepareSwap(r);plan.finishesRecovery=true;plan.summary='Step 2 of 2: '+(quoteLabel(r.inputMint)||'wXMR')+' → '+(r.outputMint===WSOL_MINT?'SOL':'your coin')+'. '+plan.summary;return plan;}

/**
 * Simulate a launch and read back what pump.fun would actually store, so a
 * wrong creator or fee can never be signed by accident.
 * expect: { creator: PublicKey, feeBps: number, coin?: PublicKey, programId?: PublicKey }
 */
async function checkLaunch(tx,user,mint,expect){
  const global=await connection.getAccountInfo(GLOBAL_PDA);
  if(!global?.owner.equals(PUMP_PROGRAM_ID))throw new Error('Could not verify pump.fun fee configuration. Nothing was signed.');
  validateCreatorFee(expect.feeBps,PUMP_SDK.decodeGlobal(global).maxConfigurableCreatorFeeBps);
 const before=BigInt(await connection.getBalance(user));
 const result=await connection.simulateTransaction(tx,{sigVerify:false,replaceRecentBlockhash:true,commitment:'confirmed',accounts:{encoding:'base64',addresses:[user.toBase58(),mint.toBase58(),bondingCurvePda(mint).toBase58(),...(expect.coin?[expect.coin.toBase58()]:[])]}});
 if(result.value.err)return {err:result.value.err,cost:null,logs:result.value.logs};
 if(BigInt(await connection.getBalance(user,'confirmed'))!==before)throw new Error('Your wallet balance changed during simulation. Review the launch again.');
 const a=result.value.accounts;
 if(!a?.[0]||a[1]?.owner!==TOKEN_2022_PROGRAM_ID.toBase58()||a[2]?.owner!==PUMP_PROGRAM_ID.toBase58())throw new Error('Simulation did not create the expected mint and Pump curve.');
 // BondingCurve layout: creator at 49..81, quote mint at 83..115, creator_fee_bps u64 at 115.
 const curve=Buffer.from(a[2].data[0],'base64');
 if(!new PublicKey(curve.subarray(49,81)).equals(expect.creator))throw new Error('Simulation shows a different coin creator than intended. Nothing was signed.');
 if(!new PublicKey(curve.subarray(83,115)).equals(expect.quoteMint||wxmr))throw new Error('Simulation shows a different quote token than you chose. Nothing was signed.');
 if(curve.readBigUInt64LE(115)!==BigInt(expect.feeBps))throw new Error('Simulation shows a creator fee other than '+(expect.feeBps/100).toFixed(2)+'%. Nothing was signed.');
 if(expect.coin&&a[3]?.owner!==expect.programId.toBase58())throw new Error('Simulation did not register the coin with the fee splitter. Nothing was signed.');
 return {err:null,cost:before-BigInt(a[0].lamports),logs:result.value.logs};
}

/**
 * Two kinds of launch:
 *   normal    creator = the coin's splitter PDA; 40/25/25/10 of the chosen fee.
 *   padToken  creator = the treasury multisig directly. Current default fee, never split, never
 *             burned, all of it treasury revenue. Used once, for $MONEROCHAN.
 */
const pctText=(bps)=>(bps/100).toFixed(2)+'%';
function launchSummary({fields,q,feeBps,mode,pledge,devBuy,dest,cost}){
 if(feeRoute(q.id)==='direct'){const s=directSplit(feeBps);return `Create ${fields.name} ($${fields.symbol}) on Pump, paired with ${q.label}. Every trade pays a ${pctText(s.deployer)} ${mode==='tax3'?'buy and sell tax (pump.fun creator fee)':'creator fee'}, paid by pump.fun straight to your wallet as the coin's creator: no fee splitter, so no liquidity, buyback or pad share (splits arrive with fee splitter v2).${devBuy>0n?` Dev buy of ${displayUnits(devBuy,q.decimals)} ${q.label} is a separate swap you sign after launch.`:''} Includes the 0.01 SOL launch fee. Simulated network and rent cost: ${cost}.`;}
 const s=launchSplit(feeBps,{program:PROGRAM_VERSION});
  const tax=`a ${pctText(feeBps)} creator fee`;
 const holders=pledge?` You promise ${pledge}% of your share to holders: the site will prepare those payouts for you to sign; the program does not enforce it.`:'';
 const dev=devBuy>0n?` Dev buy of ${displayUnits(devBuy,q.decimals)} ${q.label} is a separate swap you sign after launch.`:'';
 return `Create ${fields.name} ($${fields.symbol}) on Pump, paired with ${q.label}. Every trade pays ${tax}, split on chain: ${pctText(s.deployer)} to ${dest}, ${pctText(s.liquidity)} liquidity, ${pctText(s.buyback)} buyback wallet ($MOONERO buyback + burn: coming), ${pctText(s.platform)} the pad.${holders}${dev} Includes the 0.01 SOL launch fee. Simulated network and rent cost: ${cost}.`;
}

function sharingLaunchSummary({fields,q,feeBps,shares,creator,devBuy,cost}){
 return `Create ${fields.name} ($${fields.symbol}) on Pump, paired with ${q.label}, with a ${pctText(feeBps)} creator fee split by pump.fun's own fee sharing: ${sharesSummary(shares,{creator})}. Step 1 of 2 is this launch, with your wallet as pump's creator. Step 2, right after it, sets that split: pump.fun locks it the moment it is set, so it can never be changed. Until step 2 lands the whole fee goes to your wallet. No liquidity, buyback or pad share is taken on this route.${devBuy>0n?` Dev buy of ${displayUnits(devBuy,q.decimals)} ${q.label} is a separate swap you sign after launch.`:''} Includes the 0.01 SOL launch fee. Simulated network and rent cost: ${cost}.`;
}

export async function prepareLaunch(input){
 noPending();const fields=validateLaunch(input),w=await wallet();await verifyNetwork();
 const padToken=input.padToken===true;
 // Builder tools: tax mode and quote token. Only quotes whose fees provably reach the
 // deployed splitter pass quoteAvailability (today: wXMR). See shared/builder.js.
  const mode=padToken?'off':(input.taxMode||'off'),feeBps=padToken?VAULT.creatorFeeBps:taxMode(mode).creatorFeeBps;
  validateCreatorFee(feeBps);
  if(input.creatorFeeBps!=null&&input.creatorFeeBps!==feeBps)throw new Error('The saved creator fee changed. Review the current fee before launching.');
 const q=quoteInfo(padToken?'wxmr':(input.pair||'wxmr'));
 if(!padToken){const a=quoteAvailability(q.id,{mode});if(!a.ok)throw new Error(q.label+' cannot be launched with this fee program yet ('+a.reason+'). Your draft is saved. No funds were sent.');}
 const quoteMint=new PublicKey(q.mint);
 // Fee route C (ZEC, wNEAR): no splitter registration; the launcher's wallet is pump's creator.
 const direct=!padToken&&feeRoute(q.id)==='direct';
 // Opt-in route: pump.fun's own fee sharing. The launcher's wallet is pump's creator at
 // launch, then a second transaction (prepareFeeSharing) sets the split once, locked.
 // Without feeShares the default wXMR splitter (mcp-vault v1) route is unchanged.
 const sharing=!padToken&&input.feeShares!=null;
 const shares=sharing?validateFeeShares(input.feeShares,{creator:w.publicKey.toBase58(),wallets:VAULT.wallets}):null;
 if(sharing&&q.id!=='wxmr')throw new Error('pump.fun fee sharing is offered for wXMR pairs only. Your draft is saved. No funds were sent.');
 if(direct&&(input.payee?.kind||'self')!=='self')throw new Error(q.label+' pairs pay the creator fee straight to your wallet until fee splitter v2. Choose "me" as the payee. No funds were sent.');
 const pledge=!padToken&&!direct&&!sharing&&input.payee?.kind==='holders-signed'?Number(input.holdersPct):0;
 if(pledge&&!REWARD_TARGETS.find(r=>r.id==='holders-signed').holdersPct.includes(pledge))throw new Error('Choose how much of your share goes to holders.');
 const devBuy=padToken?0n:validateDevBuy(input.devBuy??'',q.decimals);
 const online=new OnlinePumpSdk(connection),admission=await online.resolveQuoteMint(quoteMint);
 // Fail closed: when pump does not report decimals, read them from the mint itself.
 const quoteDecimals=admission.decimals!=null?Number(admission.decimals):await mintInfo(quoteMint).then(m=>m.decimals,()=>null);
 if(quoteDecimals==null)throw new Error('Could not read the decimals of '+q.label+'. Nothing was signed.');
 if(quoteDecimals!==q.decimals)throw new Error('Chain reports '+quoteDecimals+' decimals for '+q.label+', not '+q.decimals+'. Nothing was signed.');
 if(direct&&admission.source!=='quoteControl')throw new Error('Pump no longer admits '+q.label+' through QuoteControl. Nothing was signed.');
  const accounts=await connection.getMultipleAccountsInfo([GLOBAL_PDA,QUOTE_CONTROL_PDA]);for(const a of accounts)if(a&&!a.owner.equals(PUMP_PROGRAM_ID))throw new Error('Pump configuration ownership mismatch.');
  if(!accounts[0])throw new Error('Could not read pump.fun fee configuration. Nothing was signed.');
  validateCreatorFee(feeBps,PUMP_SDK.decodeGlobal(accounts[0]).maxConfigurableCreatorFeeBps);
 // Every gate runs BEFORE the metadata upload, so a paused pad never spends an IPFS pin.
 if(!VAULT.wallets.treasury)throw new Error('The pad treasury wallet is not set yet, so launches are paused. Your draft is saved. No funds were sent.');
 const treasury=new PublicKey(VAULT.wallets.treasury);
 const programId=new PublicKey(VAULT.programId);
 let payee=null,kind=null;
 if(!padToken&&!direct&&!sharing){
  // A coin pointed at a splitter that does not exist could never collect its fees.
  const programInfo=await connection.getAccountInfo(programId);
  if(!programInfo?.executable)throw new Error('The fee splitter program is not deployed yet, so launches are paused. Your draft is saved. No funds were sent.');
  ({payee,kind}=resolvePayee(input.payee||{kind:'self'},w.publicKey,VAULT.wallets));
 }
 // Metadata is immutable once pinned. The mint secret stays only in this browser.
 let uri=input.metadataUri;
 if(uri){if(!/^(https:\/\/|ipfs:\/\/)/.test(uri)||new TextEncoder().encode(uri).length>200)throw new Error('Use a valid HTTPS or IPFS metadata URI under 200 bytes.');}
 // The creator's promises (holder share, planned dev buy) are pinned in the metadata JSON:
 // public and immutable, and it costs no bytes in the launch transaction (a memo would not fit).
 else uri=(await api('metadata',{...fields,image:input.image,...(padToken?{}:{terms:launchTerms({mode,pledge,devBuy,quote:q})})})).uri;

 const mint=Keypair.generate(),latest=await connection.getLatestBlockhash();
 const creator=padToken?treasury:(direct||sharing)?w.publicKey:coinAuthority(programId,mint.publicKey);
 const create=await PUMP_SDK.createV2Instruction({mint:mint.publicKey,...fields,uri,creator,user:w.publicKey,mayhemMode:false,cashback:false,holderReward:false,creatorFeeBps:feeBps,quoteMint,quoteTokenProgram:admission.quoteTokenProgram});
 const instructions=[ComputeBudgetProgram.setComputeUnitLimit({units:400000}),create];
 if(!padToken){
  if(!direct&&!sharing)instructions.push(registerCoinIx({programId,mint:mint.publicKey,payer:w.publicKey,payee,kind}));
  instructions.push(SystemProgram.transfer({fromPubkey:w.publicKey,toPubkey:treasury,lamports:LAUNCH_FEE_LAMPORTS}));
 }
 const tx=new VersionedTransaction(new TransactionMessage({payerKey:w.publicKey,recentBlockhash:latest.blockhash,instructions}).compileToV0Message());
 if(tx.serialize().length>1232)throw new Error('Launch transaction is too large. Shorten the metadata URI.');
 // The simulation must show the chosen quote mint, creator and fee on the new curve.
 const expect=padToken||direct||sharing?{creator,feeBps,quoteMint}:{creator,feeBps,quoteMint,coin:creator,programId};
 const cap=LAUNCH_EXTRA_CAP_LAMPORTS+(padToken?0n:BigInt(LAUNCH_FEE_LAMPORTS));
 const sim=await checkLaunch(tx,w.publicKey,mint.publicKey,expect);checkCost(sim,cap);
 const summary=padToken
   ?`Create the pad token ${fields.name} ($${fields.symbol}) on Pump, paired with wXMR. Creator is the treasury multisig ${treasury.toBase58()}, so every trade's ${pctText(feeBps)} creator fee is treasury revenue: never split, never burned. Collecting it needs 2 of 3 multisig signers. Your wallet only pays the cost. Simulated network and rent cost: ${lamportsText(sim.cost)}.`
  :sharing?sharingLaunchSummary({fields,q,feeBps,shares,creator:w.publicKey.toBase58(),devBuy,cost:lamportsText(sim.cost)})
  :launchSummary({fields,q,feeBps,mode,pledge,devBuy,dest:direct?'your wallet':kind===PAYEE_KIND.wallet?(payee.equals(w.publicKey)?'your wallet':payee.toBase58()):kind===PAYEE_KIND.holders?'this coin’s holders (permanent)':'a Monero fund (permanent)',cost:lamportsText(sim.cost)});
 return {kind:'launch',transaction:tx,signers:[mint],mint:mint.publicKey.toBase58(),wallet:w.publicKey.toBase58(),lastValidBlockHeight:latest.lastValidBlockHeight,expiresAt:Date.now()+45000,cap,summary,feeSharing:sharing?{mint:mint.publicKey.toBase58(),shares:shares.map(({role,address,shareBps})=>role==='wallet'?{role,address,shareBps}:{role,shareBps})}:null,validate:()=>checkLaunch(tx,w.publicKey,mint.publicKey,expect)};
}

/**
 * Push $MONEROCHAN's waiting creator fees from pump.fun into the treasury.
 * pump.fun's sweep + distribute are permissionless: anyone can pay the network
 * fee, and the wXMR can only go to the fee-sharing shareholders (the treasury).
 * The server builds it; here we refuse anything that is not exactly that.
 */
const PUSH_FEE_CAP_LAMPORTS=5000000n; // 0.005 SOL: network fee plus a safety margin
const COMPUTE_BUDGET=ComputeBudgetProgram.programId.toBase58();
async function checkFeePush(tx,user,treasuryAta){
 const before=BigInt(await connection.getBalance(user,'confirmed'));
 const startAta=await connection.getAccountInfo(treasuryAta,'confirmed');
 const start=startAta?Buffer.from(startAta.data).readBigUInt64LE(64):0n;
 const result=await connection.simulateTransaction(tx,{sigVerify:false,replaceRecentBlockhash:true,commitment:'confirmed',accounts:{encoding:'base64',addresses:[user.toBase58(),treasuryAta.toBase58()]}});
 if(result.value.err)return {err:result.value.err,cost:null,logs:result.value.logs};
 const a=result.value.accounts;
 if(!a?.[0]||!a?.[1])throw new Error('Simulation did not return the expected accounts. Nothing was signed.');
 const after=Buffer.from(a[1].data[0],'base64').readBigUInt64LE(64);
 if(after<=start)throw new Error('Simulation does not move any wXMR to the treasury. Nothing was signed.');
 return {err:null,cost:before-BigInt(a[0].lamports),logs:result.value.logs,moved:after-start};
}
export async function preparePushFees(){
 noPending();const w=await wallet();await verifyNetwork();
 const built=await api('fees/build',{wallet:w.publicKey.toBase58()});
 const treasury=new PublicKey(VAULT.wallets.treasury);
 const treasuryAta=getAssociatedTokenAddressSync(wxmr,treasury,true,TOKEN_PROGRAM_ID);
 if(built.treasuryAta!==treasuryAta.toBase58())throw new Error('Server named a different treasury account. Nothing was signed.');
 const tx=VersionedTransaction.deserialize(Buffer.from(built.transaction,'base64'));
 const m=tx.message;
 if(m.addressTableLookups?.length)throw new Error('Unexpected lookup tables in the fee transaction. Nothing was signed.');
 if(!m.staticAccountKeys[0].equals(w.publicKey))throw new Error('The fee transaction has a different fee payer. Nothing was signed.');
 for(const ix of m.compiledInstructions){const p=m.staticAccountKeys[ix.programIdIndex].toBase58();if(p!==PUMP_PROGRAM_ID.toBase58()&&p!==COMPUTE_BUDGET)throw new Error('The fee transaction calls an unexpected program. Nothing was signed.');}
 // Only the fee payer may sign; nothing else in the transaction can move your funds.
 if(m.header.numRequiredSignatures!==1)throw new Error('The fee transaction asks for extra signers. Nothing was signed.');
 const sim=await checkFeePush(tx,w.publicKey,treasuryAta);checkCost(sim,PUSH_FEE_CAP_LAMPORTS);
 const amount=displayUnits(sim.moved,12);
 return {kind:'fees',transaction:tx,signers:[],wallet:w.publicKey.toBase58(),lastValidBlockHeight:built.lastValidBlockHeight,expiresAt:Math.min(built.expiresAt,Date.now()+45000),cap:PUSH_FEE_CAP_LAMPORTS,moved:amount,summary:`Send ${amount} wXMR of $MONEROCHAN creator fees from pump.fun to the treasury multisig ${treasury.toBase58()}. None of it goes to you, and none of it comes from you. Your wallet only pays the network fee. Simulated cost: ${lamportsText(sim.cost)}.`,validate:()=>checkFeePush(tx,w.publicKey,treasuryAta)};
}

/**
 * Step 2 of a fee-sharing launch: set the coin's pump.fun fee split, once (pump locks it).
 * The server builds it (pump's fee program needs SDK 4); here we re-check programs,
 * payer, signers and that the shares inside the instruction are exactly the ones the
 * creator chose, then simulate.
 */
const FEE_SHARING_CAP_LAMPORTS=20000000n; // 0.02 SOL: config rent, token accounts, network fee
const PUMP_FEE_PROGRAM='pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ',PUMP_AMM_PROGRAM='pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',ATA_PROGRAM='ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const UPDATE_FEE_SHARES_V2='6ffb31064e4e6a12';
export function pendingFeeSharing(){try{return JSON.parse(localStorage.getItem(FEE_SHARING_PENDING)||'null');}catch{return null;}}
async function checkFeeSharing(tx,user){
 const before=BigInt(await connection.getBalance(user,'confirmed'));
 const result=await connection.simulateTransaction(tx,{sigVerify:false,replaceRecentBlockhash:true,commitment:'confirmed',accounts:{encoding:'base64',addresses:[user.toBase58()]}});
 if(result.value.err)return {err:result.value.err,cost:null,logs:result.value.logs};
 const a=result.value.accounts;if(!a?.[0])throw new Error('Simulation did not return your wallet. Nothing was signed.');
 return {err:null,cost:before-BigInt(a[0].lamports),logs:result.value.logs};
}
export async function prepareFeeSharing({mint,shares}={}){
 noPending();const w=await wallet();await verifyNetwork();
 const want=validateFeeShares(shares,{creator:w.publicKey.toBase58(),mint,wallets:VAULT.wallets});
 const built=await api('fees/sharing/build',{wallet:w.publicKey.toBase58(),mint,shares});
 const tx=VersionedTransaction.deserialize(Buffer.from(built.transaction,'base64'));
 const m=tx.message;
 if(m.addressTableLookups?.length)throw new Error('Unexpected lookup tables in the fee-sharing transaction. Nothing was signed.');
 if(!m.staticAccountKeys[0].equals(w.publicKey))throw new Error('The fee-sharing transaction has a different fee payer. Nothing was signed.');
 if(m.header.numRequiredSignatures!==1)throw new Error('The fee-sharing transaction asks for extra signers. Nothing was signed.');
 const allowed=new Set([PUMP_PROGRAM_ID.toBase58(),PUMP_FEE_PROGRAM,PUMP_AMM_PROGRAM,ATA_PROGRAM,COMPUTE_BUDGET]);
 let updates=0;
 for(const ix of m.compiledInstructions){
  const p=m.staticAccountKeys[ix.programIdIndex].toBase58();
  if(!allowed.has(p))throw new Error('The fee-sharing transaction calls an unexpected program. Nothing was signed.');
  const d=Buffer.from(ix.data);
  if(p===PUMP_FEE_PROGRAM&&d.length>=12&&d.subarray(0,8).toString('hex')===UPDATE_FEE_SHARES_V2){
   updates++;const n=d.readUInt32LE(8);
   if(n!==want.length||d.length!==12+n*34)throw new Error('The fee split in the transaction is not the one you chose. Nothing was signed.');
   for(let i=0;i<n;i++){const o=12+i*34;if(new PublicKey(d.subarray(o,o+32)).toBase58()!==want[i].address||d.readUInt16LE(o+32)!==want[i].shareBps)throw new Error('The fee split in the transaction is not the one you chose. Nothing was signed.');}
  }
 }
 // A large split may need a preparation transaction first (sweeps, config); it sets nothing.
 const final=built.final!==false;
 if(updates!==(final?1:0))throw new Error('The fee-sharing transaction does not set the split exactly once. Nothing was signed.');
 const sim=await checkFeeSharing(tx,w.publicKey);checkCost(sim,FEE_SHARING_CAP_LAMPORTS);
 const split=sharesSummary(want,{creator:w.publicKey.toBase58()});
 const summary=final
  ?`Set this coin's creator fee split on pump.fun: ${split}. pump.fun locks it once set: it can never be changed, by you or by this site. Anyone can then pay the fees out to these wallets. Simulated cost: ${lamportsText(sim.cost)}.`
  :`Prepare this coin for pump.fun fee sharing (${(built.steps||[]).join(', ')}). This does not set the split yet: after it confirms, review and sign one more transaction that sets ${split}. Simulated cost: ${lamportsText(sim.cost)}.`;
 return {kind:'feeSharing',finalStep:final,transaction:tx,signers:[],mint,wallet:w.publicKey.toBase58(),lastValidBlockHeight:built.lastValidBlockHeight,expiresAt:Math.min(built.expiresAt,Date.now()+45000),cap:FEE_SHARING_CAP_LAMPORTS,shares:want,summary,validate:()=>checkFeeSharing(tx,w.publicKey)};
}

export async function execute(plan){
 noPending();const w=await wallet();if(w.publicKey.toBase58()!==plan.wallet)throw new Error('Wallet changed. Review a fresh transaction.');
 if(Date.now()>plan.expiresAt||(await connection.getBlockHeight())>plan.lastValidBlockHeight)throw new Error('The quote expired. Review a fresh transaction.');
 checkCost(await plan.validate(),plan.cap);
 const built=VersionedTransaction.deserialize(plan.transaction.serialize());
 const returned=await w.signTransaction(VersionedTransaction.deserialize(plan.transaction.serialize()));
 const signed=cosignAfterWallet(built,returned,w.publicKey,plan.signers);
 if((await connection.getBlockHeight())>plan.lastValidBlockHeight)throw new Error('The transaction expired while signing. Nothing was sent.');
 const signature=bs58.encode(signed.signatures[0]);
 const record={signature,lastValidBlockHeight:plan.lastValidBlockHeight,kind:plan.kind,mint:plan.mint||null,next:plan.next||null,finishesRecovery:!!plan.finishesRecovery,wallet:plan.wallet,feeSharing:plan.feeSharing||null,finalStep:plan.finalStep!==false};
 localStorage.setItem(PENDING,JSON.stringify(record));
 try{
  await connection.sendRawTransaction(signed.serialize(),{skipPreflight:false,maxRetries:0});
  await confirmByPolling(connection,signature,plan.lastValidBlockHeight);
  finalize(record);return record;
 }catch(e){if(e.definitive)localStorage.removeItem(PENDING);throw Object.assign(e,{signature});}
}
function finalize(record){if(record.next)localStorage.setItem(RECOVERY,JSON.stringify(record.next));if(record.feeSharing)localStorage.setItem(FEE_SHARING_PENDING,JSON.stringify({...record.feeSharing,wallet:record.wallet}));if(record.kind==='feeSharing'&&record.finalStep)localStorage.removeItem(FEE_SHARING_PENDING);if(record.finishesRecovery)localStorage.removeItem(RECOVERY);localStorage.removeItem(PENDING);}
export async function checkPending(){const record=pending();if(!record)return null;try{await confirmByPolling(connection,record.signature,record.lastValidBlockHeight,{timeoutMs:12000});finalize(record);return record;}catch(e){if(e.definitive)localStorage.removeItem(PENDING);throw e;}}
export {units,displayUnits};

/**
 * Builder tools, coin page: read-only facts about a coin's fee and its launch wallet.
 * Reads the pump curve, the vault coin record, and the launch transaction (the oldest
 * signature on the coin PDA: register_coin created it). Signs nothing.
 */
export async function readCoinFees(mintText){
 const mint=new PublicKey(mintText),programId=new PublicKey(VAULT.programId),coin=coinAuthority(programId,mint);
 const [curveInfo,coinInfo]=await connection.getMultipleAccountsInfo([bondingCurvePda(mint),coin]);
 if(!curveInfo||!curveInfo.owner.equals(PUMP_PROGRAM_ID))return null;
 const c=Buffer.from(curveInfo.data);
 const out={creatorFeeBps:Number(c.readBigUInt64LE(115)),creator:new PublicKey(c.subarray(49,81)).toBase58(),quoteMint:new PublicKey(c.subarray(83,115)).toBase58(),complete:c[48]===1,unsweptCreatorFee:curveFeeBuckets(c).creatorFee.toString(),padCoin:false,payee:null,payeeKind:null,launchWallet:null,devBalance:null,supply:null};
 if(coinInfo&&coinInfo.owner.equals(programId)&&new PublicKey(c.subarray(49,81)).equals(coin)){
  const d=Buffer.from(coinInfo.data);out.padCoin=true;out.payee=new PublicKey(d.subarray(32,64)).toBase58();out.payeeKind=d[64];
  const sigs=await connection.getSignaturesForAddress(coin,{limit:50});
  const first=sigs.length&&sigs.length<50?sigs[sigs.length-1]:null;
  if(first){const tx=await connection.getTransaction(first.signature,{maxSupportedTransactionVersion:0,commitment:'confirmed'});
   if(tx)out.launchWallet=tx.transaction.message.staticAccountKeys[0].toBase58();}
 }
 if(out.launchWallet){
  const [held,supply]=await Promise.all([connection.getTokenAccountsByOwner(new PublicKey(out.launchWallet),{mint}),connection.getTokenSupply(mint)]);
  out.supply=supply.value.amount;out.devBalance=(held?.value||[]).reduce((n,a)=>n+Buffer.from(a.account.data).readBigUInt64LE(64),0n).toString();
 }
 return out;
}
// For the terminal's read-only test harness (a stand-in wallet needs a real key object). Not a signing path.
export {PublicKey};
