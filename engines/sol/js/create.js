import { mountChrome, el } from './app.js';
import { icon, notice } from './shell.js';
import { t, has, number } from './i18n.js';
// shared/fees.js is also read by the server and the bot, so its English labels stay
// there and are looked up here by id: pair.<id>.note, payee.<id>.label / .blurb.
const tr=(key,fallback)=>has(key)?t(key):fallback;
const ERR={'Choose where your share goes.':'create.err.payee','Enter a valid Solana address.':'create.err.address','Choose a fund.':'create.err.fund'}; // i18n-allow: keys are shared/fees.js error text
import { PAYEE_KINDS, MONERO_FUNDS, validatePayee, LAUNCH_FEE_LAMPORTS } from '../shared/fees.js';
import { QUOTES, TAX_MODES, quote, quoteAvailability, taxMode, rewardsPlan, validateDevBuy, REWARD_TARGETS, PROGRAM_VERSION } from '../shared/builder.js';
mountChrome('plant.html');
const $=s=>document.querySelector(s), KEY='monerochan.launch-draft.v1';
const form=$('#create-form');let artwork='',processing=false;
const HOLDER_PCTS=REWARD_TARGETS.find(r=>r.id==='holders-signed').holdersPct;
const state={pair:'wxmr',mode:'off',holdersPct:HOLDER_PCTS[1],devBuy:'',payee:{kind:'self',address:null,fund:null}};
// plant.html?mode=pad-token: the one-time launch of the pad's own coin. Creator is
// the treasury multisig, the 2% fee is never split or burned. Not linked anywhere.
const PAD_TOKEN_MODE=new URLSearchParams(location.search).get('mode')==='pad-token';
const tk=(key,vars)=>t(key,vars); // dynamic keys, all defined in i18n/src/builder.json
const pct=b=>number(b/100,{minimumFractionDigits:2,maximumFractionDigits:2})+'%';

function pick(pressed,onClick,label,note,disabled){
  const b=el('button',{type:'button',class:'lp-pick','aria-pressed':String(pressed),onClick:()=>{if(!disabled)onClick();}},label,el('small',{},note));
  if(disabled)b.setAttribute('aria-disabled','true');
  return b;
}

/* ---- tax, pair, payee and rewards choices ---- */

function paintChoices(){
  // A pair that stops being launchable (e.g. after a mode change) falls back to wXMR.
  if(!quoteAvailability(state.pair,{mode:state.mode}).ok)state.pair='wxmr';
  $('[data-tax-row]').replaceChildren(...TAX_MODES.map(m=>pick(state.mode===m.id,()=>{state.mode=m.id;paintChoices();preview();},
    el('span',{},pct(m.creatorFeeBps)),tk('bt.tax.off.note',{pct:pct(m.creatorFeeBps)}))));
  $('[data-pair-row]').replaceChildren(...QUOTES.map(q=>{
    const a=quoteAvailability(q.id,{mode:state.mode});
    return pick(state.pair===q.id,()=>{state.pair=q.id;paintChoices();preview();},
      el('span',{},q.label,a.ok||a.reason==='scheduleFee'?null:el('em',{},t('create.soon'))),a.ok?tr('pair.'+q.id+'.note',''):tk('bt.pair.'+a.reason),!a.ok);
  }));
  const plan=rewardsPlan({quoteId:state.pair,mode:state.mode,target:'self'});
  $('#payee-title').textContent=t('bt.payeeTitle',{pct:pct(plan.split.deployer)});
  $('#payee-lead').textContent=t('bt.payeeLead',{fee:pct(plan.feeBps),pct:pct(plan.split.deployer)});
  $('[data-payee-row]').replaceChildren(...PAYEE_KINDS.map(k=>pick(state.payee.kind===k.id,()=>{state.payee.kind=k.id;paintChoices();},
    el('span',{},tr('payee.'+k.id+'.label',k.label),k.permanent?el('em',{},t('create.permanent')):null),tr('payee.'+k.id+'.blurb',k.blurb))));
  const extra=$('[data-payee-extra]');
  const kind=PAYEE_KINDS.find(k=>k.id===state.payee.kind);
  extra.hidden=!(kind.needsAddress||kind.needsChoice||kind.needsPct);
  extra.replaceChildren();
  if(kind.needsAddress)extra.append(el('label',{for:'payee-address'},t('create.walletAddress')),el('input',{id:'payee-address',placeholder:t('create.addressPlaceholder'),autocomplete:'off',value:state.payee.address||'',
    onInput:e=>{state.payee.address=e.target.value;}}));
  if(kind.needsChoice)extra.append(el('label',{for:'payee-fund'},t('create.fund')),el('select',{id:'payee-fund',onChange:e=>{state.payee.fund=e.target.value;}},
    ...MONERO_FUNDS.map(f=>el('option',{value:f.id},f.label))));
  if(kind.needsPct)extra.append(el('p',{class:'lp-choice-lead'},t('bt.holdersPct')),el('div',{class:'lp-choice-row'},...HOLDER_PCTS.map(p=>
    pick(state.holdersPct===p,()=>{state.holdersPct=p;paintChoices();},el('span',{},p+'%'),'',false))));
  paintRewards();
  const q=quote(state.pair);
  $('#dev-label').textContent=t('bt.devAmount',{quote:q.label});
  const foot=$('#preview-pair');
  if(foot)foot.replaceChildren(t('card.paired')+' ',el('b',{},q.label));
}

function paintRewards(){
  const holders=state.payee.kind==='holders-signed';
  const plan=rewardsPlan({quoteId:state.pair,mode:state.mode,target:holders?'holders-signed':'self',holdersPct:holders?state.holdersPct:0});
  const s=plan.split,c=plan.ceiling;
  const row=(label,bps)=>el('tr',{},el('th',{scope:'row'},label),el('td',{},pct(bps)));
  const you=state.payee.kind==='wallet'?t('bt.row.wallet'):state.payee.kind==='monero-fund'?tr('payee.monero-fund.label','A Monero fund'):t('bt.row.creator');
  $('[data-rewards]').replaceChildren(el('tbody',{},
    row(you,plan.creatorBps),
    holders?row(t('bt.row.holders'),plan.holdersBps):null,
    row(t('bt.row.liquidity'),s.liquidity),row(t('bt.row.buyback'),s.buyback),row(t('bt.row.pad'),s.platform),
    row(t('bt.row.pump'),c.curve.protocolBps)));
  const lines=[t('bt.total',{curve:pct(c.curve.totalBps),amm:pct(c.amm.totalBps),cap:pct(c.capBps)})];
  if(!c.withinCap)lines.push(t('bt.overCap',{cap:pct(c.capBps)}));
  const known=c.hops.find(h=>h.bps!=null);
  lines.push(known&&!c.withinCapWithHops?t('bt.hopsOver',{quote:quote(state.pair).label,bps:pct(known.bps),cap:pct(c.capBps)}):t('bt.hops',{quote:quote(state.pair).label}));
  $('[data-ceiling]').replaceChildren(...lines.map(l=>el('p',{class:'lp-choice-lead'},l)));
  $('[data-v1-note]').hidden=!(PROGRAM_VERSION===1&&state.mode==='tax3');
}

$('#upload-icon').append(icon('image'));
function values(){return {version:1,name:$('#coin-name').value.trim(),symbol:$('#coin-symbol').value.trim().toUpperCase(),description:$('#coin-description').value.trim(),image:artwork,pair:state.pair,taxMode:PAD_TOKEN_MODE?'off':state.mode,holdersPct:state.payee.kind==='holders-signed'?state.holdersPct:0,devBuy:PAD_TOKEN_MODE?'':state.devBuy,payee:PAD_TOKEN_MODE?null:state.payee,padToken:PAD_TOKEN_MODE,creatorFeeBps:taxMode(PAD_TOKEN_MODE?'off':state.mode).creatorFeeBps,launchFeeLamports:LAUNCH_FEE_LAMPORTS,status:'draft',savedAt:new Date().toISOString()};}
function preview(){const v=values();$('#preview-name').textContent=v.name||t('create.previewName');$('#preview-symbol').textContent='$'+(v.symbol||'TICKER');$('#preview-description').textContent=v.description||t('create.previewDesc');$('#description-count').textContent=$('#coin-description').value.length+' / 280';$('#preview-art').replaceChildren(artwork?el('img',{src:artwork,alt:t('create.artAlt')}):el('span',{class:'lp-placeholder'},v.symbol.slice(0,3)||'?'),el('small',{},t('create.draftPreview')));}
function showError(message){$('#form-error').textContent=message;$('#form-error').hidden=!message;}
form.addEventListener('input',()=>{preview();$('#saved-message').hidden=true;$('#download').hidden=true;});
$('#dev-buy').addEventListener('input',e=>{state.devBuy=e.target.value.trim();});
form.addEventListener('submit',e=>{e.preventDefault();if(processing)return;if(!form.reportValidity())return;const v=values();if(!v.name||new TextEncoder().encode(v.name).length>32){showError(t('create.err.name'));$('#coin-name').focus();return;}showError('');try{localStorage.setItem(KEY,JSON.stringify(v));$('#saved-message').textContent=t('create.saved');$('#saved-message').hidden=false;$('#download').hidden=false;$('#coach-copy').textContent=t('create.coachSaved');notice(t('create.savedNotice'));}catch{showError(t('create.err.storage'));$('#download').hidden=false;}});
$('#upload').addEventListener('click',()=>$('#art-file').click());
$('#art-file').addEventListener('change',async()=>{const file=$('#art-file').files[0];if(!file)return;if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>5*1024*1024){showError(t('create.err.file'));return;}processing=true;$('#next').disabled=true;const url=URL.createObjectURL(file);try{const img=new Image();img.src=url;await img.decode();const canvas=document.createElement('canvas'),scale=Math.min(1,512/Math.max(img.width,img.height));canvas.width=Math.max(1,Math.round(img.width*scale));canvas.height=Math.max(1,Math.round(img.height*scale));canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height);artwork=canvas.toDataURL('image/webp',.85);$('#upload-icon').replaceChildren(el('img',{src:artwork,alt:''}));$('#upload-title').textContent=t('create.changeImage');showError('');preview();$('#saved-message').hidden=true;}catch{showError(t('create.err.image'));}finally{URL.revokeObjectURL(url);processing=false;$('#next').disabled=false;}});
$('#download').addEventListener('click',()=>{const url=URL.createObjectURL(new Blob([JSON.stringify(values(),null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='monerochan-coin-draft.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);});
try{const d=JSON.parse(localStorage.getItem(KEY)||'null');if(d&&d.version===1){$('#coin-name').value=String(d.name||'').slice(0,32);$('#coin-symbol').value=String(d.symbol||'').slice(0,10);$('#coin-description').value=String(d.description||'').slice(0,280);if(QUOTES.some(p=>p.id===d.pair))state.pair=d.pair;if(TAX_MODES.some(m=>m.id===d.taxMode))state.mode=d.taxMode;if(HOLDER_PCTS.includes(d.holdersPct))state.holdersPct=d.holdersPct;if(typeof d.devBuy==='string'){state.devBuy=d.devBuy.slice(0,24);$('#dev-buy').value=state.devBuy;}if(d.payee&&PAYEE_KINDS.some(k=>k.id===d.payee.kind))state.payee={kind:d.payee.kind,address:d.payee.address||null,fund:d.payee.fund||null};if(typeof d.image==='string'&&d.image.startsWith('data:image/webp;base64,')&&d.image.length<1500000){artwork=d.image;$('#upload-icon').replaceChildren(el('img',{src:artwork,alt:''}));$('#upload-title').textContent=t('create.changeImage');}$('#saved-message').textContent=t('create.restored');$('#saved-message').hidden=false;}}catch{}
paintChoices();
if(PAD_TOKEN_MODE){
  for(const id of ['payee-choice','pair-choice','tax-choice','rewards-summary','dev-choice'])document.getElementById(id).hidden=true;
  const h=document.querySelector('.lp-create-heading h1');if(h)h.textContent=t('create.padTitle');
  const note=el('div',{class:'lp-saved',role:'note'},el('strong',{},t('create.padMode')+' '),t('create.padBody'));
  document.getElementById('create-form').prepend(note);
}
preview();
$('#launch').addEventListener('click',async()=>{
  if(processing||!form.reportValidity())return;
  if(!PAD_TOKEN_MODE){
    try{validatePayee(state.payee);}catch(err){showError(ERR[err.message]?t(ERR[err.message]):err.message);return;}
    try{validateDevBuy(state.devBuy,quote(state.pair).decimals);}catch{showError(t('bt.devErr'));$('#dev-buy').focus();return;}
    if(!quoteAvailability(state.pair,{mode:state.mode}).ok){showError(t('bt.pair.needsUpgrade'));return;}
  }
  showError('');
  const module=await import('./transactions-ui.js');module.openLaunch(values());});
fetch('/api/platform').then(r=>r.json()).then(status=>{const label=document.querySelector('.lp-draft-label');if(label)label.textContent=status.pump?.supported?(status.metadataUploadConfigured?t('create.status.ready'):t('create.status.metadata')):t('create.status.unavailable');}).catch(()=>{});
