import {Connection,PublicKey} from '@solana/web3.js';
import {OnlinePumpSdk} from '@pump-fun/pump-sdk';
import {WXMR_MINT,WSOL_MINT,PAIR_QUOTE_MINTS,MAINNET_GENESIS,MAX_SLIPPAGE_BPS,TRENCH_MAX_SLIPPAGE_BPS,validateLaunch} from '../shared/chain.js';
import {feeStatus,buildFeePush} from './fees.mjs';
import {buildFeeSharing,feeSharingStatus} from './fee-sharing.mjs';
import {padStats} from './pad-stats.mjs';
import {chainStatus} from './status.mjs';
import {burnHistory} from './burns.mjs';
import {padVolume} from './pad-volume.mjs';
import {PAD_TOKEN,MAX_CREATOR_FEE_BPS,DEFAULT_CREATOR_FEE_BPS} from '../shared/fees.js';
import {parseLaunchTerms} from '../shared/builder.js';
import {createV1,PREFIX as V1_PREFIX} from './api-v1/router.mjs';
import {apiV1Enabled} from './api-v1/enable.mjs';
import {handleSocial} from './social.mjs';
import {solTrenches,ticker,coinMeta,trenchQuote} from './trenches.mjs';
import {censusMarket,censusParams,iconProxy} from './census.mjs';
import {tokenArt} from './token-art.mjs';
import {getTokenMetadata} from '@solana/spl-token';
import {isIP} from 'node:net';
import {bondingCurvePda,PUMP_PROGRAM_ID} from '@pump-fun/pump-sdk';
import {curveQuoteMint} from '../shared/curve.js';
import {handleSwapRoutes} from './swap/index.mjs';
import {createAgentReads} from './agents.mjs';

const RPC_METHODS=new Set(['getGenesisHash','getAccountInfo','getMultipleAccounts','getBalance','getLatestBlockhash','getFeeForMessage','simulateTransaction','getBlockHeight','getSignatureStatuses','getTransaction','getTokenAccountsByOwner','sendTransaction','getTokenLargestAccounts','getTokenSupply','getSignaturesForAddress']);
/* One free public endpoint 429s the moment several pages read at once, and a
       keyed endpoint is the only reliable fix. A tiny rotation of public fallbacks
       keeps read-only pages alive without a key; SOLANA_RPC_URL always wins. */
    const RPC_POOL=['https://api.mainnet-beta.solana.com','https://solana-rpc.publicnode.com','https://rpc.ankr.com/solana','https://solana.drpc.org'];
    let rpcAt=0;
    const rpcUrl=()=>process.env.SOLANA_RPC_URL||RPC_POOL[rpcAt%RPC_POOL.length];
    const rpcFetch=(url,init)=>fetch(url,{...init,signal:AbortSignal.timeout(20000)});
    const client=()=>new Connection(rpcUrl(),{commitment:'confirmed',disableRetryOnRateLimit:true,fetch:rpcFetch});
const rate=new Map();
let platformCache=null;
export function validateSwap(input){
 const wallet=new PublicKey(input.wallet).toBase58(),inputMint=new PublicKey(input.inputMint).toBase58(),outputMint=new PublicKey(input.outputMint).toBase58();
 if(inputMint===outputMint||![inputMint,outputMint].some(m=>PAIR_QUOTE_MINTS.includes(m)))throw new Error('Every swap leg must include wXMR, ZEC or wNEAR.');
 const amount=String(input.amount);if(!/^[1-9]\d{0,19}$/.test(amount)||BigInt(amount)>18446744073709551615n)throw new Error('Invalid base-unit amount.');
 // The terminal's quick buy (profile 'trench') may go to 10%; the page warns above 5% and needs a tick. Everything else stays at 3%.
 const max=input.profile==='trench'?TRENCH_MAX_SLIPPAGE_BPS:MAX_SLIPPAGE_BPS;
 const slippageBps=Number(input.slippageBps??100);if(!Number.isInteger(slippageBps)||slippageBps<1||slippageBps>max)throw new Error('Slippage must be between 1 and '+max+' basis points.');
 return {wallet,inputMint,outputMint,amount,slippageBps};
}
export async function getPlatform(){
 if(platformCache&&Date.now()-platformCache.at<30000)return platformCache.value;
 const conn=client();let admission=null,error=null,maxCreatorFeeBps=null;
 try{const sdk=new OnlinePumpSdk(conn);const [genesis,quote,global]=await Promise.all([conn.getGenesisHash(),sdk.resolveQuoteMint(new PublicKey(WXMR_MINT)),sdk.fetchGlobal()]);if(genesis!==MAINNET_GENESIS)throw new Error('RPC network mismatch');const cap=Number(global.maxConfigurableCreatorFeeBps?.toString());if(!Number.isSafeInteger(cap)||cap<0)throw new Error('Creator fee limit unavailable');maxCreatorFeeBps=Math.min(cap,MAX_CREATOR_FEE_BPS);admission={supported:maxCreatorFeeBps>=DEFAULT_CREATOR_FEE_BPS,source:quote.source,decimals:quote.decimals,tokenProgram:quote.quoteTokenProgram.toBase58()};}catch(e){error='Could not verify wXMR launch support: '+e.message;}
 const value={network:'mainnet-beta',backend:'monerochan',wxmrMint:WXMR_MINT,solMint:WSOL_MINT,pump:admission,maxCreatorFeeBps,defaultCreatorFeeBps:DEFAULT_CREATOR_FEE_BPS,metadataUploadConfigured:!!process.env.PINATA_JWT,swapApiKeyConfigured:!!process.env.JUPITER_API_KEY,feeModel:'wXMR: Monerochan v1 splitter; optional Pump fee sharing. ZEC/wNEAR: direct to creator. New creator fees capped at 1%.',checkedAt:new Date().toISOString(),error};
 platformCache={at:Date.now(),value};return value;
}
/* Behind cloudflared every peer is loopback, so the real client comes from the proxy's
   headers. Headers are trusted only from a loopback peer, never from the open network. */
const LOOPBACK=new Set(['127.0.0.1','::1','::ffff:127.0.0.1']);
const firstIp=(v)=>{const s=String(Array.isArray(v)?v[0]:v??'').split(',')[0].trim();return isIP(s)?s:null;};
export function clientIp(req){
 const peer=req.socket?.remoteAddress||'unknown';
 if(!LOOPBACK.has(peer)||process.env.TRUST_PROXY_HEADERS==='0')return peer;
 return firstIp(req.headers['cf-connecting-ip'])||firstIp(req.headers['x-forwarded-for'])||peer;
}
// Per-minute cap per route bucket across all clients, so many addresses cannot drain an upstream budget.
const GLOBAL_CAPS={api:6000,agents:120,'coin-meta':1200,swap:300,fees:60,metadata:30,'rpc-send':120,'swap-quote':900,'swap-create':60,'swap-status':900};
function bump(key,max,now){const old=rate.get(key);if(!old||old.until<now){if(rate.size>5000)for(const [k,v] of rate)if(v.until<now)rate.delete(k);rate.set(key,{n:1,until:now+60000});return true;}return ++old.n<=max;}
export function limit(req,kind,max){
 const now=Date.now();
 if(!bump(clientIp(req)+':'+kind,max,now))throw Object.assign(new Error('Too many requests. Try again in a minute.'),{status:429});
 if(!bump('*:'+kind,GLOBAL_CAPS[kind]??max*30,now))throw Object.assign(new Error('This service is busy. Try again in a minute.'),{status:429});
}
const hostOf=(o)=>{try{return new URL(o).host;}catch{return null;}};
function allowedHosts(req){return [req.headers.host,process.env.TRAFORO_URL?hostOf(process.env.TRAFORO_URL):null,...String(process.env.ALLOWED_ORIGINS||'').split(',').map(s=>hostOf(s.trim()))].filter(Boolean);}
/** Browser same-origin proof: a matching Origin, or Sec-Fetch-Site same-origin. Neither => refuse. */
export function sameOrigin(req){
 const origin=req.headers.origin;
 if(origin){const host=hostOf(origin);return !!host&&allowedHosts(req).includes(host);}
 return req.headers['sec-fetch-site']==='same-origin';
}
function requireSameOrigin(req){if(!sameOrigin(req))throw Object.assign(new Error('Same-origin request required.'),{status:403});}
const SIG_LIMIT=50;
/** Allowlisted RPC payload; getSignaturesForAddress is capped at 50 signatures. */
export function rpcPayload(payload){
 if(!payload||typeof payload!=='object'||Array.isArray(payload)||!RPC_METHODS.has(payload.method)||!Array.isArray(payload.params??[]))throw new Error('RPC method is not allowed.');
 if(payload.method!=='getSignaturesForAddress')return payload;
 const params=[...(payload.params??[])],opts=params[1]??{};
 if(typeof opts!=='object'||Array.isArray(opts))throw new Error('RPC method is not allowed.');
 const n=Number(opts.limit);params[1]={...opts,limit:Number.isInteger(n)&&n>0?Math.min(n,SIG_LIMIT):SIG_LIMIT};
 return {...payload,params};
}
/** The non-quote leg must be SOL, another pair quote, or a pump coin whose curve is paired with the quote leg. */
export async function checkSwapPair({inputMint,outputMint},conn){
 const plain=(m)=>m===WSOL_MINT||PAIR_QUOTE_MINTS.includes(m);
 if(plain(inputMint)&&plain(outputMint))return;
 const [coin,quote]=PAIR_QUOTE_MINTS.includes(inputMint)?[outputMint,inputMint]:[inputMint,outputMint];
 const info=await conn.getAccountInfo(bondingCurvePda(new PublicKey(coin)));
 if(curveQuoteMint(info,PUMP_PROGRAM_ID)!==quote)throw new Error('This token is not a pump.fun coin paired with the other leg of the swap.');
}
const metaDay={day:'',n:0};
export function metadataBudget(now=new Date()){
 const day=now.toISOString().slice(0,10),cap=Number(process.env.METADATA_DAILY_CAP||200);
 if(metaDay.day!==day){metaDay.day=day;metaDay.n=0;}
 if(metaDay.n>=cap)throw Object.assign(new Error('Daily metadata upload limit reached. Try again tomorrow.'),{status:429});
 metaDay.n++;
}
async function body(req,max=250000){let size=0;const parts=[];for await(const part of req){size+=part.length;if(size>max)throw Object.assign(new Error('Request is too large.'),{status:413});parts.push(part);}return JSON.parse(Buffer.concat(parts).toString('utf8'));}
function respond(res,status,value){res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(value));}
async function remoteJson(url,options={}){const res=await fetch(url,{...options,signal:AbortSignal.timeout(25000)});const result=await res.json();if(!res.ok)throw Object.assign(new Error('Upstream service refused the request ('+res.status+').'),{status:502});return result;}

export async function buildSwap(input,conn=client()){
 const request=validateSwap(input);await checkSwapPair(request,conn);const headers=process.env.JUPITER_API_KEY?{'x-api-key':process.env.JUPITER_API_KEY}:{};
 const query=new URLSearchParams({inputMint:request.inputMint,outputMint:request.outputMint,amount:request.amount,slippageBps:String(request.slippageBps),restrictIntermediateTokens:'true',instructionVersion:'V2'});
 const quote=await remoteJson('https://api.jup.ag/swap/v1/quote?'+query,{headers});
 if(quote.inputMint!==request.inputMint||quote.outputMint!==request.outputMint||quote.inAmount!==request.amount||quote.swapMode!=='ExactIn'||quote.slippageBps!==request.slippageBps||!Array.isArray(quote.routePlan)||!quote.routePlan.length)throw new Error('Jupiter quote does not match the requested swap.');
 if(!/^[1-9]\d*$/.test(String(quote.otherAmountThreshold)))throw new Error('No positive minimum output was quoted.');
 const built=await remoteJson('https://api.jup.ag/swap/v1/swap',{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({quoteResponse:quote,userPublicKey:request.wallet,wrapAndUnwrapSol:true,useSharedAccounts:false,dynamicComputeUnitLimit:true,dynamicSlippage:false,prioritizationFeeLamports:{priorityLevelWithMaxLamports:{maxLamports:500000,priorityLevel:'high'}}})});
 if(built.simulationError||!built.swapTransaction||!Number.isSafeInteger(built.lastValidBlockHeight))throw new Error('Jupiter could not build a valid swap transaction.');
 return {request,quote,transaction:built.swapTransaction,lastValidBlockHeight:built.lastValidBlockHeight,expiresAt:Date.now()+45000};
}

async function uploadMetadata(input){
 if(!process.env.PINATA_JWT)throw Object.assign(new Error('Metadata storage is not configured. The operator must set PINATA_JWT before coins can launch.'),{status:503});
 const fields=validateLaunch(input);
 const match=/^data:image\/webp;base64,([A-Za-z0-9+/=]+)$/.exec(String(input.image||''));if(!match)throw new Error('Add a coin image before launching.');
 const image=Buffer.from(match[1],'base64');if(image.length>1500000||image.length<12||image.toString('ascii',0,4)!=='RIFF'||image.toString('ascii',8,12)!=='WEBP')throw new Error('Invalid or oversized WebP image.');
 const pin=async(blob,name)=>{const form=new FormData();form.set('network','public');form.set('file',blob,name);const j=await remoteJson('https://uploads.pinata.cloud/v3/files',{method:'POST',headers:{Authorization:'Bearer '+process.env.PINATA_JWT},body:form});const cid=j.data?.cid;if(typeof cid!=='string'||!/^([a-zA-Z0-9]{40,120})$/.test(cid))throw new Error('Storage returned an invalid content identifier.');return 'https://ipfs.io/ipfs/'+cid;};
 const imageUri=await pin(new Blob([image],{type:'image/webp'}),'coin.webp');
 // Builder tools: the creator's public launch terms (shared/builder.js), validated, never trusted raw.
 const terms=input.terms==null?null:parseLaunchTerms(input.terms);
 const metadata={...fields,image:imageUri,createdOn:'Monerochan Launchpad',...(terms?{moonero:terms}:{})};
 const uri=await pin(new Blob([JSON.stringify(metadata)],{type:'application/json'}),'metadata.json');return {uri,image:imageUri,...fields};
}

/* GeckoTerminal trades proxy. Browsers hit CORS errors whenever GeckoTerminal
   answers 429 (no CORS headers on errors), and every page polling it directly
   burns the shared 30 requests/minute. One server-side queue + 45 s cache fixes both.
   Only GET pools/<address>/trades is allowed. */
const GT_BASE='https://api.geckoterminal.com/api/v2/networks/solana/';
// tokens/<mint>/pools: per-pool 24h volume and trade counts. DexScreener's
// pump.fun curve stats undercount (measured 2026-10-10: 291 vs 538 trades),
// so the pad token's volume reads GeckoTerminal, which matches wallets like Trojan.
// pools/<address>/ohlcv/<tf>: burn receipts price each burn at the candle it happened in (server/burns.mjs).
const GT_PATH=/^(?:pools\/[1-9A-HJ-NP-Za-km-z]{32,44}\/(?:trades|ohlcv\/(?:minute|hour|day))|tokens\/[1-9A-HJ-NP-Za-km-z]{32,44}\/pools)$/;
const GT_QUERY=new Set(['trade_volume_in_usd_greater_than','token','aggregate','before_timestamp','limit','currency']);
const gtCache=new Map();let gtChain=Promise.resolve();let gtLast=0;
async function geckoTrades(url){
 const path=url.pathname.slice('/api/gt/'.length);
 if(!GT_PATH.test(path))throw Object.assign(new Error('GeckoTerminal path is not allowed.'),{status:400});
 const q=new URLSearchParams();for(const [k,v] of url.searchParams)if(GT_QUERY.has(k)&&/^[\w.]{1,64}$/.test(v))q.set(k,v);
 const key=path+'?'+q;const hit=gtCache.get(key);
 if(hit&&Date.now()-hit.at<45000)return hit.body;
 const run=gtChain.then(async()=>{
  const wait=2100-(Date.now()-gtLast);if(wait>0)await new Promise(r=>setTimeout(r,wait));
  gtLast=Date.now();
  const r=await fetch(GT_BASE+key,{headers:{accept:'application/json'},signal:AbortSignal.timeout(12000)});
  if(!r.ok){
   if(hit)return hit.body;
   // 404 means GeckoTerminal does not index this pool. That is an answer, not a
   // failure: cache an empty tape so the UI shows "no trades" instead of an error.
   if(r.status===404){const body={data:[]};gtCache.set(key,{at:Date.now(),body});return body;}
   throw Object.assign(new Error('GeckoTerminal returned '+r.status),{status:r.status===429?429:502});
  }
  const body=await r.json();gtCache.set(key,{at:Date.now(),body});if(gtCache.size>400)gtCache.delete(gtCache.keys().next().value);return body;
 });
 gtChain=run.catch(()=>{});
 return run;
}

/* Public API v1 shares this file's RPC rotation, GeckoTerminal queue, fee status and
   swap builder, so v1 opens no second upstream budget. */
const handleV1=createV1({deps:{rpc:()=>client(),gecko:(pool)=>geckoTrades(new URL('http://local/api/gt/pools/'+pool+'/trades')),feeStatus:()=>feeStatus(client()),buildFeePush:(wallet)=>buildFeePush(client(),{wallet}),buildSwap}});

const handleAgents=createAgentReads({rpc:client});
export async function handleApi(req,res,url){
 if(!url.pathname.startsWith('/api/'))return false;
 // Public API v1 (server/api-v1): own CORS, errors and limits, so it runs before the
 // same-origin check. Off unless API_V1_ENABLED=1; while off the prefix answers 404 and
 // never falls through to the private routes below. See docs/api/GO-LIVE.md.
 if(url.pathname===V1_PREFIX||url.pathname.startsWith(V1_PREFIX+'/')){
  if(!apiV1Enabled()){respond(res,404,{error:{code:'not_found',message:'The public API is not switched on for this deployment. Set API_V1_ENABLED=1.'}});return true;}
  return handleV1(req,res,url);
 }
 try{
  const origin=req.headers.origin;if(origin&&!allowedHosts(req).includes(hostOf(origin)))throw Object.assign(new Error('Origin is not allowed.'),{status:403});
  // Coin icons for Markets, same-origin (server/census.mjs). Own bucket so icons never spend the api budget.
  if(req.method==='GET'&&(url.pathname==='/api/icon'||url.pathname==='/api/token-icon')){limit(req,'icon',900);const u=String(url.searchParams.get('u')||'');const r=url.pathname==='/api/token-icon'?await tokenArt(String(url.searchParams.get('mint')||''),{url:u,rpc:client(),getTokenMetadata}):await iconProxy(u);res.writeHead(r.status,{'content-type':r.type,'cache-control':`public, max-age=${r.maxAge}`,'x-content-type-options':'nosniff','content-security-policy':"default-src 'none'",'cross-origin-resource-policy':'same-origin'});res.end(r.body);return true;}
  limit(req,'api',180);
  if(await handleAgents(req,res,url,{limit,respond}))return true;
  // Sessions, coin chats and the launcher leaderboard (server/social.mjs). Off unless V2_SOCIAL_ENABLED=1; while off its prefixes answer 404.
  if(await handleSocial(req,res,url,{body,limit,respond}))return true;
  // The terminal (terminal.html): coins in three columns, and the ticker. Read-only.
  // ?quote=wxmr (default) | zec | wnear: coins paired with that token. Only wXMR coins can be "ours" (vault-registered).
  if(req.method==='GET'&&url.pathname==='/api/trenches'){const q=trenchQuote(url.searchParams.get('quote'));const st=q.id==='wxmr'?await Promise.race([chainStatus(client()).catch(()=>null),new Promise(r=>setTimeout(r,4000,null))]):null;respond(res,200,await solTrenches({quote:q.id,rpc:client(),ours:new Set(((st&&st.coins)||[]).map(c=>c.mint))}));return true;}
  // Markets from the quote-mint census, filtered by launchpad and paged (server/census.mjs). Falls back to /api/trenches.
  if(req.method==='GET'&&url.pathname==='/api/census'){limit(req,'census',120);const q=trenchQuote(url.searchParams.get('quote'));const params=censusParams(url.searchParams);const st=q.id==='wxmr'?await Promise.race([chainStatus(client()).catch(()=>null),new Promise(r=>setTimeout(r,4000,null))]):null;const ours=new Set(((st&&st.coins)||[]).map(c=>c.mint));respond(res,200,await censusMarket({quote:q,params,ours,trenches:()=>solTrenches({quote:q.id,rpc:client(),ours})}));return true;}
  if(req.method==='GET'&&url.pathname==='/api/ticker'){respond(res,200,await ticker());return true;}
  if(req.method==='GET'&&url.pathname==='/api/coin-meta'){limit(req,'coin-meta',60);respond(res,200,await coinMeta({mint:String(url.searchParams.get('mint')||''),rpc:client(),getTokenMetadata}));return true;}
  if(req.method==='GET'&&url.pathname==='/api/platform'){respond(res,200,await getPlatform());return true;}
  if(req.method==='GET'&&url.pathname==='/api/pad/stats'){const gt=(path)=>geckoTrades(new URL('http://local/api/gt/'+path));const [s,st]=await Promise.all([padStats(client(),{gt}),chainStatus(client()).catch(()=>null)]);
   // Volume through every pad coin plus $MONEROCHAN (server/pad-volume.mjs). Never waits on the slow read.
   respond(res,200,{...s,...padVolume({gt,mints:[PAD_TOKEN.mint,...((st&&st.coins)||[]).map((c)=>c.mint)]})});return true;}
     if(req.method==='GET'&&url.pathname==='/api/status'){respond(res,200,await chainStatus(client()));return true;}
     if(req.method==='GET'&&url.pathname==='/api/burns'){respond(res,200,await burnHistory({rpcUrl,gt:(path)=>geckoTrades(new URL('http://local/api/gt/'+path))}));return true;}
   if(req.method==='GET'&&url.pathname==='/api/fees/status'){respond(res,200,await feeStatus(client()));return true;}
   if(req.method==='GET'&&url.pathname==='/api/fees/sharing'){limit(req,'fees',30);respond(res,200,await feeSharingStatus(client(),url.searchParams.get('mint')));return true;}
   if(req.method==='GET'&&url.pathname.startsWith('/api/gt/')){respond(res,200,await geckoTrades(url));return true;}
    // Cross-chain swap aggregator (server/swap/, docs/SWAP-BACKEND.md): providers, quote, create, status. Same-origin only.
    if(url.pathname.startsWith('/api/swap/')&&await handleSwapRoutes(req,res,url,{body,limit,respond,requireSameOrigin}))return true;
  if(req.method!=='POST')throw Object.assign(new Error('Method not allowed'),{status:405});
  if(!String(req.headers['content-type']||'').startsWith('application/json'))throw new Error('JSON request required.');
   // Routes that spend an upstream budget or build transactions answer this site's pages only.
   if(['/api/rpc','/api/swap/build','/api/fees/build','/api/fees/sharing/build','/api/metadata'].includes(url.pathname))requireSameOrigin(req);
  if(url.pathname==='/api/rpc'){
   const payload=rpcPayload(await body(req));
    // The site's own wallet flow broadcasts through here (client/transactions.js execute), so it stays, on a tighter limit.
    if(payload.method==='sendTransaction')limit(req,'rpc-send',10);
   // Try the current endpoint, then the rest of the pool. Rate limits move around.
   let lastErr=null;
   for(let attempt=0;attempt<(process.env.SOLANA_RPC_URL?1:RPC_POOL.length);attempt++){
    rpcAt=(rpcAt+1)%RPC_POOL.length;
    let upstream;try{upstream=await rpcFetch(rpcUrl(),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...payload,jsonrpc:'2.0'})});}catch(e){lastErr=new Error('Solana RPC is unavailable ('+(e?.message||'network error')+').');continue;}
    if(upstream.ok){const j=await upstream.json();if(j.error)throw Object.assign(new Error(j.error.message||'RPC error'),{status:502});respond(res,200,j);return true;}
    lastErr=new Error('Solana RPC is unavailable ('+upstream.status+').');
   }
   throw Object.assign(lastErr||new Error('Solana RPC is unavailable.'),{status:502});
  }
  if(url.pathname==='/api/swap/build'){limit(req,'swap',15);respond(res,200,await buildSwap(await body(req)));return true;}
  if(url.pathname==='/api/fees/build'){limit(req,'fees',6);respond(res,200,await buildFeePush(client(),await body(req,2000)));return true;}
  if(url.pathname==='/api/fees/sharing/build'){limit(req,'fees',6);respond(res,200,await buildFeeSharing(client(),await body(req,4000)));return true;}
   if(url.pathname==='/api/metadata'){limit(req,'metadata',3);metadataBudget();respond(res,200,await uploadMetadata(await body(req,2200000)));return true;}
  throw Object.assign(new Error('API route not found'),{status:404});
 }catch(e){respond(res,e.status||400,{error:e.message});return true;}
}
