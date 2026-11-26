// Read-only route and simulation check. Uses a public funded account with signature verification disabled.
import {Connection,PublicKey,VersionedTransaction} from '@solana/web3.js';
import {buildSwap} from '../server/api.mjs';
import {simulateSwap} from '../third_party/sapling/swapguard.js';
import {checkCost,SWAP_OVERHEAD_CAP_LAMPORTS} from '../third_party/sapling/costcap.js';
import {WSOL_MINT,WXMR_MINT} from '../shared/chain.js';
const user=new PublicKey('FauKh2enCxjqMDaEEmo3qMmA9toxyZPFvPhGEZNMzChr');
const conn=new Connection(process.env.SOLANA_RPC_URL||'https://api.mainnet-beta.solana.com',{commitment:'confirmed',disableRetryOnRateLimit:true,fetch:(url,init)=>fetch(url,{...init,signal:AbortSignal.timeout(20000)})});
try{
 const built=await buildSwap({wallet:user.toBase58(),inputMint:WSOL_MINT,outputMint:WXMR_MINT,amount:'10000000',slippageBps:100});
 const tx=VersionedTransaction.deserialize(Buffer.from(built.transaction,'base64'));
 const sim=await simulateSwap(conn,tx,user,{inputMint:WSOL_MINT,outputMint:WXMR_MINT,inputAmount:10000000n,minOutput:BigInt(built.quote.otherAmountThreshold)});
 checkCost(sim,10000000n+SWAP_OVERHEAD_CAP_LAMPORTS);
 console.log(JSON.stringify({verifiedAt:new Date().toISOString(),input:'0.01 SOL',minWxmrBaseUnits:built.quote.otherAmountThreshold,simulationError:sim.err,simulatedSolCostLamports:sim.cost.toString(),bytes:tx.serialize().length,source:'Jupiter swap/v1; live mainnet simulation',note:'No user wallet signature, no broadcast, no funds moved.'},null,2));
}catch(e){console.error(e.message);process.exitCode=1;}
