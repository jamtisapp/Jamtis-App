// Read-only mainnet verification. Never signs or broadcasts a transaction.
import { Connection, PublicKey } from '@solana/web3.js';
import { OnlinePumpSdk, GLOBAL_PDA, QUOTE_CONTROL_PDA, PUMP_PROGRAM_ID } from '@pump-fun/pump-sdk';

const endpoint=process.env.SOLANA_RPC_URL||'https://api.mainnet-beta.solana.com';
const connection=new Connection(endpoint,{commitment:'confirmed',disableRetryOnRateLimit:true,fetch:(url,init)=>fetch(url,{...init,signal:AbortSignal.timeout(15000)})});
const mint=new PublicKey('WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp');
try{
  const [genesis,accounts,quote]=await Promise.all([
    connection.getGenesisHash(),
    connection.getMultipleAccountsInfoAndContext([GLOBAL_PDA,QUOTE_CONTROL_PDA,mint]),
    new OnlinePumpSdk(connection).resolveQuoteMint(mint),
  ]);
  if(genesis!=='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d')throw new Error('Unexpected genesis hash: '+genesis);
  for(const i of [0,1])if(accounts.value[i]&&!accounts.value[i].owner.equals(PUMP_PROGRAM_ID))throw new Error('Unexpected configuration account owner');
  console.log(JSON.stringify({checkedAt:new Date().toISOString(),sdk:'@pump-fun/pump-sdk@2.0.0',genesis,slot:accounts.context.slot,pumpProgram:PUMP_PROGRAM_ID.toBase58(),global:GLOBAL_PDA.toBase58(),quoteControl:QUOTE_CONTROL_PDA.toBase58(),mint:mint.toBase58(),admitted:true,source:quote.source,decimals:quote.decimals,quoteTokenProgram:quote.quoteTokenProgram.toBase58(),initialVirtualQuoteReserves:quote.initialVirtualQuoteReserves.toString(),note:'Admission verified from chain configuration. This alone does not prove a complete creation transaction succeeds.'},null,2));
}catch(error){console.error(JSON.stringify({admitted:null,error:error.message,note:'Unknown is not unsupported. No transaction signed or broadcast.'}));process.exitCode=1;}
