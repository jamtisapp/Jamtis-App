// Audit fixes: real client IP behind cloudflared, global caps, same-origin on spending
// routes, RPC payload caps, swap pair policy, metadata daily cap, CSP, pre-sign checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {Keypair,PublicKey} from '@solana/web3.js';
import {PUMP_PROGRAM_ID} from '@pump-fun/pump-sdk';
import {WXMR_MINT,WSOL_MINT,ZEC_MINT} from '../shared/chain.js';
import {curveQuoteMint} from '../shared/curve.js';
import {clientIp,limit,sameOrigin,rpcPayload,checkSwapPair,metadataBudget,handleApi} from '../server/api.mjs';
import {inlineScriptHashes,htmlCsp,securityHeaders} from '../tools/security-headers.mjs';

const ROOT=join(import.meta.dirname,'..');
const req=(peer,headers={})=>({socket:{remoteAddress:peer},headers});

test('clientIp trusts proxy headers only from a loopback peer',()=>{
 delete process.env.TRUST_PROXY_HEADERS;
 assert.equal(clientIp(req('127.0.0.1',{'cf-connecting-ip':'203.0.113.7','x-forwarded-for':'198.51.100.1'})),'203.0.113.7');
 assert.equal(clientIp(req('::1',{'x-forwarded-for':'198.51.100.1, 10.0.0.1'})),'198.51.100.1');
 assert.equal(clientIp(req('::ffff:127.0.0.1',{'cf-connecting-ip':'not-an-ip','x-forwarded-for':'2001:db8::1'})),'2001:db8::1');
 assert.equal(clientIp(req('127.0.0.1',{'x-forwarded-for':'garbage'})),'127.0.0.1');
 assert.equal(clientIp(req('203.0.113.9',{'cf-connecting-ip':'1.2.3.4','x-forwarded-for':'1.2.3.4'})),'203.0.113.9');
 process.env.TRUST_PROXY_HEADERS='0';
 assert.equal(clientIp(req('127.0.0.1',{'cf-connecting-ip':'203.0.113.7'})),'127.0.0.1');
 delete process.env.TRUST_PROXY_HEADERS;
});

test('per-IP limit keys on the real client, and a global cap holds across addresses',()=>{
 const via=(ip)=>req('127.0.0.1',{'cf-connecting-ip':ip});
 limit(via('192.0.2.1'),'t-ip',1);
 assert.throws(()=>limit(via('192.0.2.1'),'t-ip',1),/Too many requests/);
 limit(via('192.0.2.2'),'t-ip',1);
 for(let i=0;i<30;i++)limit(via('198.18.0.'+i),'t-global',1);
 assert.throws(()=>limit(via('198.18.1.1'),'t-global',1),/busy/);
});

test('sameOrigin needs a matching Origin or Sec-Fetch-Site same-origin',()=>{
 assert.equal(sameOrigin(req('1.1.1.1',{host:'pad.test'})),false);
 assert.equal(sameOrigin(req('1.1.1.1',{host:'pad.test',origin:'https://pad.test'})),true);
 assert.equal(sameOrigin(req('1.1.1.1',{host:'pad.test',origin:'https://evil.test'})),false);
 assert.equal(sameOrigin(req('1.1.1.1',{host:'pad.test',origin:'null'})),false);
 assert.equal(sameOrigin(req('1.1.1.1',{host:'pad.test','sec-fetch-site':'same-origin'})),true);
 assert.equal(sameOrigin(req('1.1.1.1',{host:'pad.test','sec-fetch-site':'cross-site'})),false);
 process.env.ALLOWED_ORIGINS='https://a.test, https://b.test';
 assert.equal(sameOrigin(req('1.1.1.1',{host:'pad.test',origin:'https://b.test'})),true);
 delete process.env.ALLOWED_ORIGINS;
});

test('rpcPayload keeps the allowlist and caps getSignaturesForAddress at 50',()=>{
 assert.throws(()=>rpcPayload({method:'requestAirdrop',params:[]}),/not allowed/);
 assert.throws(()=>rpcPayload([{method:'getBalance'}]),/not allowed/);
 const a='11111111111111111111111111111111';
 assert.equal(rpcPayload({method:'getSignaturesForAddress',params:[a,{limit:1000,before:'x'}]}).params[1].limit,50);
 assert.equal(rpcPayload({method:'getSignaturesForAddress',params:[a]}).params[1].limit,50);
 assert.equal(rpcPayload({method:'getSignaturesForAddress',params:[a,{limit:10}]}).params[1].limit,10);
 assert.throws(()=>rpcPayload({method:'getSignaturesForAddress',params:[a,'bad']}),/not allowed/);
});

const curve=(quote)=>{const data=Buffer.alloc(151);Buffer.from(new PublicKey(quote).toBytes()).copy(data,83);return {owner:PUMP_PROGRAM_ID,data};};
test('swap pair: the other leg is SOL, a quote, or a pump coin paired with that quote',async()=>{
 const coin=Keypair.generate().publicKey.toBase58();
 const conn=(info)=>({getAccountInfo:async()=>info});
 await checkSwapPair({inputMint:WSOL_MINT,outputMint:WXMR_MINT},conn(null));
 await checkSwapPair({inputMint:ZEC_MINT,outputMint:WXMR_MINT},conn(null));
 await checkSwapPair({inputMint:WXMR_MINT,outputMint:coin},conn(curve(WXMR_MINT)));
 await checkSwapPair({inputMint:coin,outputMint:WXMR_MINT},conn(curve(WXMR_MINT)));
 await assert.rejects(checkSwapPair({inputMint:WXMR_MINT,outputMint:coin},conn(curve(ZEC_MINT))),/not a pump.fun coin paired/);
 await assert.rejects(checkSwapPair({inputMint:WXMR_MINT,outputMint:coin},conn(null)),/not a pump.fun coin paired/);
 const notPump={...curve(WXMR_MINT),owner:Keypair.generate().publicKey};
 await assert.rejects(checkSwapPair({inputMint:WXMR_MINT,outputMint:coin},conn(notPump)),/not a pump.fun coin paired/);
});

test('curveQuoteMint reads offset 83 and refuses foreign or short accounts',()=>{
 assert.equal(curveQuoteMint(curve(ZEC_MINT),PUMP_PROGRAM_ID),ZEC_MINT);
 assert.equal(curveQuoteMint({owner:PUMP_PROGRAM_ID,data:Buffer.alloc(100)},PUMP_PROGRAM_ID),null);
 assert.equal(curveQuoteMint(null,PUMP_PROGRAM_ID),null);
});

test('metadata uploads stop at METADATA_DAILY_CAP and reset the next day',()=>{
 process.env.METADATA_DAILY_CAP='2';
 const d=new Date('2099-01-01T12:00:00Z');
 metadataBudget(d);metadataBudget(d);
 assert.throws(()=>metadataBudget(d),/Daily metadata upload limit/);
 metadataBudget(new Date('2099-01-02T00:00:01Z'));
 delete process.env.METADATA_DAILY_CAP;
});

let n=0;
async function call(path,headers,body){
 const chunks=[Buffer.from(JSON.stringify(body))],out={status:0,json:null};
 const r={method:'POST',headers:{host:'127.0.0.1:5199','content-type':'application/json',...headers},socket:{remoteAddress:'10.9.0.'+(n++)},on(){},[Symbol.asyncIterator]:async function*(){for(const c of chunks)yield c;}};
 await handleApi(r,{writeHead(s){out.status=s;},end(t){out.json=t?JSON.parse(t):null;},write(){}},new URL(path,'http://127.0.0.1:5199'));
 return out;
}
test('spending routes refuse requests with neither Origin nor Sec-Fetch-Site',async()=>{
 for(const p of ['/api/rpc','/api/swap/build','/api/fees/build','/api/metadata'])assert.equal((await call(p,{},{})).status,403,p);
 // A matching Origin passes the gate; the disallowed method then fails validation without any network call.
 const ok=await call('/api/rpc',{origin:'http://127.0.0.1:5199'},{method:'requestAirdrop',params:[]});
 assert.equal(ok.status,400);assert.match(ok.json.error,/not allowed/);
 assert.equal((await call('/api/rpc',{'sec-fetch-site':'same-origin'},{method:'requestAirdrop'})).status,400);
});

test('CSP allows exactly the inline scripts served, by hash, with LF normalisation',()=>{
 const h=inlineScriptHashes('<script type="module">a();\r\nb();</script><script src="/x.js"></script>');
 assert.deepEqual(h,inlineScriptHashes('<script type="module">a();\nb();</script>'));
 assert.equal(h.length,1);
 assert.match(htmlCsp('<p></p>'),/script-src 'self'; /);
 assert.ok(htmlCsp('<script>x</script>').includes(h[0])===false);
 const s=securityHeaders();
 assert.match(s['content-security-policy'],/frame-ancestors 'none'/);
 assert.equal(s['x-frame-options'],'DENY');assert.equal(s['referrer-policy'],'no-referrer');
 assert.doesNotMatch(s['content-security-policy'],/script-src[^;]*unsafe/);
});

test('client fails closed on quote decimals and on the coin\'s real pair token',()=>{
 const src=readFileSync(join(ROOT,'client/transactions.js'),'utf8');
 const launch=src.slice(src.indexOf('export async function prepareLaunch'));
 assert.match(launch,/admission\.decimals!=null\?Number\(admission\.decimals\):await mintInfo\(quoteMint\)/);
 assert.ok(launch.indexOf('Could not read the decimals')<launch.indexOf('createV2Instruction'));
 const trade=src.slice(src.indexOf('export async function prepareTrade'),src.indexOf('export async function prepareRecovery'));
 assert.match(trade,/curveQuoteMint\(await connection\.getAccountInfo\(bondingCurvePda/);
 assert.ok(trade.indexOf('actual!==quoteMint')<trade.indexOf('prepareSwap('));
});
