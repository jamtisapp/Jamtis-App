// Transaction packing and RPC fee/rent quotes only. No signing or sending.
import {Connection,Keypair,PublicKey,TransactionMessage,VersionedTransaction,ComputeBudgetProgram} from '@solana/web3.js';
import {getAssociatedTokenAddressSync,createAssociatedTokenAccountIdempotentInstruction,createTransferCheckedInstruction,TOKEN_PROGRAM_ID} from '@solana/spl-token';
import {WXMR_MINT} from '../shared/chain.js';
const conn=new Connection(process.env.SOLANA_RPC_URL||'https://api.mainnet-beta.solana.com','confirmed');
const payer=Keypair.generate().publicKey,mint=new PublicKey(WXMR_MINT),source=getAssociatedTokenAddressSync(mint,payer);
const latest=await conn.getLatestBlockhash(),ataRent=await conn.getMinimumBalanceForRentExemption(165);
const recipients=Array.from({length:30},()=>Keypair.generate().publicKey);
const result={checkedAt:new Date().toISOString(),ataRentLamports:ataRent,cases:[]};
for(const initializeAta of [false,true]){
 let best=null;
 for(let n=1;n<=30;n++){
  const instructions=[ComputeBudgetProgram.setComputeUnitLimit({units:500000})];
  for(const recipient of recipients.slice(0,n)){
   const ata=getAssociatedTokenAddressSync(mint,recipient);
   if(initializeAta)instructions.push(createAssociatedTokenAccountIdempotentInstruction(payer,ata,recipient,mint,TOKEN_PROGRAM_ID));
   instructions.push(createTransferCheckedInstruction(source,mint,ata,payer,1n,12,[],TOKEN_PROGRAM_ID));
  }
  const tx=new VersionedTransaction(new TransactionMessage({payerKey:payer,recentBlockhash:latest.blockhash,instructions}).compileToV0Message());
  let bytes;try{bytes=tx.serialize().length;}catch{break;}
  if(bytes>1232)break;
  best={recipients:n,bytes,message:tx.message};
 }
 const fee=(await conn.getFeeForMessage(best.message)).value;
 const forCount=count=>({holders:count,transactions:Math.ceil(count/best.recipients),estimatedLamports:Math.ceil(count/best.recipients)*fee+(initializeAta?count*ataRent:0)});
 result.cases.push({initializeAta,maximumPackedRecipients:best.recipients,transactionBytes:best.bytes,baseFeeLamports:fee,hundred:forCount(100),thousand:forCount(1000)});
}
result.note='Packet-size and base-fee estimates, not executed payout batches. No priority fees, retries, hosting or account closures included. Runtime compute must be tested before using maximum batch sizes.';
console.log(JSON.stringify(result,null,2));
