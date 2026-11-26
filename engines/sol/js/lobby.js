import { el, market, money, compact, pct, mountChrome } from './app.js';
import { usdCompact } from './data.js';
import { icon, notice } from './shell.js';
import { trades } from './tape.js';
import { t, tNodes, span, ago, time, number } from './i18n.js';
import { curveProgress } from './curve.js';
import { PAD_TOKEN, isLookalike } from '../shared/fees.js';
const isPad=c=>!!PAD_TOKEN.mint&&c.mint===PAD_TOKEN.mint;
// The withdrawn first launch never shows on the site.
const HIDDEN=new Set([PAD_TOKEN.previousMint].filter(Boolean));

mountChrome('index.html');
const $=s=>document.querySelector(s);

const KEY='monerochan.watchlist.v1';
let saved=[];try{const v=JSON.parse(localStorage.getItem(KEY)||'[]');if(Array.isArray(v))saved=v.filter(x=>typeof x==='string');}catch{}
const watches=new Set(saved);
const params=new URLSearchParams(location.search);
let coins=[], error=null, busy=false, progress=new Map(), progressRead=false;
let tab=params.get('tab')==='watchlist'?'watchlist':'trending';
let win='24h';
let query=params.get('q')||'';

/* Tab -> default sort. The sort menu can override it inside any tab. */
const TAB_SORT={trending:'trending',newest:'newest',curve:'progress',pools:'volume',volume:'volume',watchlist:'volume'};

// A ticker made only of blank or invisible characters reads as a bare "$"; show the mint instead.
const ticker=c=>{const s=c.symbol.replace(/^\$/,'');return s.replace(/[\s\u00ad\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u3164\ufeff\uffa0]/g,'')?'$'+s:c.mint.slice(0,4)+'…'+c.mint.slice(-4);};
const dollars=usdCompact;
const change=c=>el('span',{class:c.chg24>=0?'lp-positive':'lp-negative'},pct(c.chg24));
const vol=c=>win==='1h'?c.vol1h:win==='6h'?c.vol6h:c.vol24;
const href=c=>'coin.html?mint='+encodeURIComponent(c.mint);
const isCurve=c=>c.stage==='curved';
const prog=c=>progress.get(c.pair);
const ageText=c=>c.created?t('coin.age',{age:span(c.created)}):t('coin.ageUnknown');
// Whole-number progress, in the visitor's own percent format: 42%, 42 %, %42.
const pctWhole=p=>number(p,{style:'percent',maximumFractionDigits:0});

function avatar(c,cls='lp-avatar',size=46){const a=el('span',{class:cls+' lp-avatar-fallback'},c.symbol.replace(/^\$/,'').slice(0,2));if(c.image){const img=el('img',{class:cls,src:c.image,alt:'',loading:'lazy',width:size,height:size});img.addEventListener('error',()=>img.replaceWith(a),{once:true});return img;}return a;}

function stageBadge(c){
  if(isPad(c)){const p=prog(c);return el('span',{class:'lp-badge lp-badge-pad'},t('badge.pad')+(isCurve(c)&&p?' · '+pctWhole(p.progress):''));}
  // Same name or ticker as the pad token, different mint: say so on the card.
  if(PAD_TOKEN.mint&&(isLookalike(c.mint)||c.symbol.replace(/^\$/,'').toUpperCase()===PAD_TOKEN.symbol.toUpperCase()))return el('span',{class:'lp-badge lp-badge-lookalike',title:t('badge.notPadTitle',{mint:PAD_TOKEN.mint})},t('badge.notPad'));
  if(isCurve(c)){const p=prog(c);return el('span',{class:'lp-badge lp-badge-curve'},p?t('badge.curvePct',{pct:pctWhole(p.progress)}):t('badge.onCurve'));}
  if(c.venue==='pumpswap')return el('span',{class:'lp-badge lp-badge-grad'},t('badge.graduated'));
  return el('span',{class:'lp-badge lp-badge-pool'},c.venue);
}

function curveBar(c){
  const p=prog(c);
  if(!p)return el('div',{class:'lp-curve lp-curve-unknown'},el('small',{},progressRead?t('curve.unavailable'):t('curve.reading')));
  const n=Math.round(p.progress*100);
  return el('div',{class:'lp-curve'},
    el('div',{class:'lp-curve-track',role:'progressbar','aria-valuemin':'0','aria-valuemax':'100','aria-valuenow':String(n),'aria-label':t('curve.aria',{ticker:ticker(c)})},el('i',{style:'width:'+n+'%'})),
    el('small',{},t('curve.sold',{pct:pctWhole(p.progress)})));
}

/* Framed art tile, for the two shelves. */
function tile(c,{showCurve=false}={}){
  return el('a',{class:'lp-tile',href:href(c)},
    el('span',{class:'lp-tile-frame'},avatar(c,'lp-tile-art',180),stageBadge(c)),
    el('strong',{class:'lp-tile-name'},c.name),
    el('span',{class:'lp-tile-ticker'},ticker(c)),
    showCurve?curveBar(c):el('span',{class:'lp-tile-meta'},t('tile.liq',{v:dollars(c.liq)})+' · '+ageText(c)));
}

function tokenCard(c){
  const card=el('article',{class:'lp-token'});
  const label=on=>t(on?'card.unwatch':'card.watch',{ticker:ticker(c)});
  const watch=el('button',{class:'lp-icon-button lp-watch',type:'button','aria-label':label(watches.has(c.mint)),'aria-pressed':String(watches.has(c.mint))},icon('star'));
  watch.addEventListener('click',()=>{const selected=!watches.has(c.mint);if(selected)watches.add(c.mint);else watches.delete(c.mint);try{localStorage.setItem(KEY,JSON.stringify([...watches]));}catch{notice(t('card.storageOff'));}watch.setAttribute('aria-pressed',String(selected));watch.setAttribute('aria-label',label(selected));if(tab==='watchlist')render();});
  const main=el('a',{class:'lp-token-main',href:href(c)},
    el('div',{class:'lp-token-top'},avatar(c),el('div',{class:'lp-token-name'},el('strong',{},ticker(c)),el('small',{},c.name))),
    el('span',{class:'lp-subtle'},t('sort.volume')+' · '+win),el('div',{class:'lp-token-cap'},dollars(vol(c))),
    el('div',{class:'lp-token-pair'},t('card.paired'),el('b',{},'wXMR'),stageBadge(c)),
    isCurve(c)?curveBar(c):null,
    el('div',{class:'lp-token-bottom'},el('span',{},t('tile.liq',{v:dollars(c.liq)})),change(c)));
  const open=el('a',{class:'lp-token-open',href:href(c)},t('card.open'),icon('arrow'));
  card.append(watch,main,open);return card;
}

const SORT={
  trending:(a,b)=>(b.tx1h-a.tx1h)||(b.vol1h-a.vol1h)||(b.vol24-a.vol24),
  volume:(a,b)=>vol(b)-vol(a),
  cap:(a,b)=>b.mc-a.mc,
  newest:(a,b)=>(b.created?.getTime()||0)-(a.created?.getTime()||0),
  oldest:(a,b)=>(a.created?.getTime()||Infinity)-(b.created?.getTime()||Infinity),
  progress:(a,b)=>(prog(b)?.progress??-1)-(prog(a)?.progress??-1),
};

function emptyBox(title,body,action){return el('div',{class:'lp-empty'},el('strong',{},title),body,action||'');}

/* The pad token is the centre of the board: one spotlight card above every shelf.
   /api/pad/stats is the same source the Telegram bot reads (on-chain curve and
   burn, GeckoTerminal volume), so the site and the group never disagree. */
let padStats=null;
async function loadPadStats(){try{const r=await fetch('/api/pad/stats',{signal:AbortSignal.timeout(15000)});if(r.ok){padStats=await r.json();spotlight();if(padStats.padVolumePending&&(loadPadStats.tries=(loadPadStats.tries||0)+1)<4)setTimeout(loadPadStats,20000);}}catch{/* spotlight keeps the market-feed numbers */}}
function copyButton(value,label,idle){const b=el('button',{type:'button',class:'lp-official-copy','aria-label':label,onClick:async()=>{try{await navigator.clipboard.writeText(value);b.textContent=t('copy.done');}catch{b.textContent=t('copy.failed');}setTimeout(()=>{b.textContent=idle;},1600);}},idle);return b;}
function spotlight(){
  const host=$('#pad-spot');if(!host)return;
  const c=coins.find(isPad);
  if(!c){host.hidden=true;return;}
  const p=padStats?.curve||prog(c);
  if(padStats?.volume){c.vol24=padStats.volume.h24;c.volSource='GeckoTerminal';c.pools=(padStats.pools||[]).length||c.pools;}
  const stat=(k,v)=>el('div',{class:'lp-spot-stat'},el('small',{},k),el('b',{},v));
  const pctN=p?Math.round(p.progress*1000)/10:null;
  const pctLabel=p?number(pctN/100,{style:'percent',maximumFractionDigits:1}):'';
  const bar=isCurve(c)&&p?el('div',{class:'lp-spot-curve'},
    el('div',{class:'lp-curve-track',role:'progressbar','aria-valuemin':'0','aria-valuemax':'100','aria-valuenow':String(pctN),'aria-label':t('spot.aria',{ticker:ticker(c)})},el('i',{style:'width:'+pctN+'%'})),
    el('small',{},p.complete?t('spot.graduated')+' 🎓':t('spot.toGrad',{pct:pctLabel})+' 🎓')):null;
  host.replaceChildren(
    el('a',{class:'lp-spot-art',href:href(c),tabindex:'-1','aria-hidden':'true'},avatar(c,'lp-spot-img',120)),
    el('div',{class:'lp-spot-body'},
      el('p',{class:'lp-spot-kicker'},t('spot.kicker')),
      el('h2',{class:'lp-spot-title'},el('a',{href:href(c)},ticker(c)),el('span',{},c.name)),
      el('p',{class:'lp-spot-copy'},t('spot.copy',{ticker:ticker(c)})),
      el('div',{class:'lp-spot-stats'},
        // Volume through every pad coin, not price or market cap (owner direction 2026-10-13).
        stat(t('spot.padVolAll'),padStats?.padVolumeAllTime?dollars(padStats.padVolumeAllTime.usd):'—'),
        stat(t('spot.padVol24'),padStats?.padVolume24h?dollars(padStats.padVolume24h.usd):'—'),
        stat(t('spot.padTrades24'),padStats?.padVolume24h?number(padStats.padVolume24h.trades):'—'),
        stat(padStats?.graduationBurn?t('spot.burnedGrad'):t('spot.burned'),padStats&&padStats.burned!=null?compact(padStats.burned):'—')),
      bar,
      el('div',{class:'lp-spot-actions'},
        el('a',{class:'lp-button lp-button-primary',href:href(c)},t('spot.trade',{ticker:ticker(c)})),
        el('span',{class:'lp-spot-ca'},el('code',{title:c.mint},c.mint.slice(0,4)+'…'+c.mint.slice(-4)),
          copyButton(c.mint,t('copy.mintAria',{ticker:ticker(c)}),t('copy.ca')))),
      padStats?.padVolumeAllTime?el('small',{class:'lp-spot-note'},t('spot.padVolNote')):c.volSource?el('small',{class:'lp-spot-note'},t('spot.note',{count:c.pools,n:c.pools,source:c.volSource})):null));
  host.hidden=false;
}

function shelves(){
  spotlight();loadPadStats();
  const pools=$('#pools'),soon=$('#soon');
  for(const h of [pools,soon]){h.replaceChildren();h.setAttribute('aria-busy','false');}
  if(error){pools.append(emptyBox(t('empty.loadFail'),t('empty.tryAgain')));soon.replaceChildren();return;}
  const inPools=coins.filter(c=>!isCurve(c)).sort(SORT.cap).slice(0,10);
  const onCurve=coins.filter(isCurve).sort(SORT.progress).slice(0,5);
  if(inPools.length)pools.append(...inPools.map(c=>tile(c)));else pools.append(emptyBox(t('empty.noPools'),t('empty.noPoolsBody')));
  if(onCurve.length)soon.append(...onCurve.map(c=>tile(c,{showCurve:true})));else soon.append(emptyBox(t('empty.noCurve'),t('empty.noCurveBody')));
}

// The pad's own token counts as launched here. Coins launched through the splitter
// get added once the registry is read on chain.
const LAUNCHED_HERE=[PAD_TOKEN.mint].filter(Boolean);
let origin='ecosystem';
const ORIGIN_NOTE={ecosystem:t('home.origin.noteEco'),ours:PAD_TOKEN.mint?t('home.origin.noteOurs'):t('home.origin.noteOursSoon')};

function render(){
  document.querySelectorAll('[data-origin]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.origin===origin)));
  $('#origin-note').textContent=ORIGIN_NOTE[origin];
  document.querySelectorAll('[data-filter]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.filter===tab)));
  document.querySelectorAll('[data-window]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.window===win)));
  const grid=$('#market-grid');grid.replaceChildren();grid.setAttribute('aria-busy','false');
  if(origin==='ours'){
    const mine=coins.filter(c=>LAUNCHED_HERE.includes(c.mint));
    if(!mine.length){grid.append(emptyBox(t('empty.noneHere'),t('empty.noneHereBody'),el('a',{class:'lp-button lp-button-primary',href:'plant.html'},t('nav.create'))));$('#market-status').textContent=t('home.launchedHere',{count:0,n:0});return;}
  }
  if(error){grid.append(emptyBox(t('empty.loadFail'),t('empty.tryFeed'),el('button',{class:'lp-button lp-button-soft',onClick:refresh},t('empty.retry'))));return;}
  let list=(origin==='ours'?coins.filter(c=>LAUNCHED_HERE.includes(c.mint)):coins).filter(c=>tab==='watchlist'?watches.has(c.mint):tab==='curve'?isCurve(c):tab==='pools'?!isCurve(c):true);
  const q=query.trim().toLowerCase();if(q)list=list.filter(c=>(c.name+' '+c.symbol+' '+c.mint).toLowerCase().includes(q));
  list.sort(SORT[$('#sort').value]||SORT.volume);
  // The pad token always leads the list, whatever the sort.
  const padAt=list.findIndex(isPad);if(padAt>0)list.unshift(...list.splice(padAt,1));
  if(!list.length)grid.append(emptyBox(tab==='watchlist'?t('empty.watchTitle'):t('empty.noMatch'),tab==='watchlist'?t('empty.watchBody'):t('empty.noMatchBody'),el('button',{class:'lp-button lp-button-soft',onClick:()=>{query='';$('.lp-global-search input').value='';setTab('trending');}},t('empty.showAll'))));
  else grid.append(...list.map(tokenCard));
  $('#market-status').textContent=t('home.marketCount',{count:list.length,n:list.length});
}

function setTab(tb){
  tab=tb;
  const s=TAB_SORT[tb];
  const sel=$('#sort');
  if(s==='progress'){if(!sel.querySelector('[value=progress]'))sel.append(el('option',{value:'progress'},t('sort.progress')));}
  else sel.querySelector('[value=progress]')?.remove();
  sel.value=s;
  render();
}

function stats(){
  const bar=$('#statsbar');
  if(error){bar.textContent=t('stats.unavailable',{error});return;}
  const sum=k=>coins.reduce((n,c)=>n+((k==='vol24'?c.vol24Wxmr:k==='liq'?c.liqWxmr:undefined)??c[k]??0),0);
  const curve=coins.filter(isCurve).length;
  const grad=coins.filter(c=>c.venue==='pumpswap').length;
  const b=v=>el('b',{},v);
  bar.replaceChildren(
    el('span',{},...tNodes('stats.coins',{count:coins.length,n:b(String(coins.length))})),
    el('span',{},...tNodes('stats.traded',{v:b(dollars(sum('vol24')))})),
    el('span',{},...tNodes('stats.liq',{v:b(dollars(sum('liq')))})),
    el('span',{},...tNodes('stats.curve',{count:curve,n:b(String(curve))})),
    el('span',{},...tNodes('stats.grad',{count:grad,n:b(String(grad))})),
    el('span',{class:'lp-statsbar-src'},t('stats.src')));
}

function newest(){
  const host=$('#newest');host.replaceChildren();
  const list=coins.filter(c=>c.created).sort(SORT.newest).slice(0,5);
  if(!list.length){host.append(el('p',{class:'lp-subtle',style:'padding:18px'},error?t('newest.unavailable'):t('newest.none')));return;}
  for(const c of list)host.append(el('a',{class:'lp-new-row',href:href(c)},avatar(c,'lp-avatar lp-avatar-sm',32),el('div',{},el('b',{},ticker(c)),el('small',{},c.name)),el('div',{class:'lp-new-right'},el('small',{},span(c.created)),stageBadge(c))));
}

async function activity(){const host=$('#activity');const result=await trades(coins.slice().sort((a,b)=>b.vol24-a.vol24).slice(0,2),{limit:8});host.replaceChildren();$('#activity-state').textContent=result.error?t('activity.unavailable'):t('activity.recent');if(!result.trades.length){host.append(el('p',{class:'lp-subtle',style:'padding:18px'},result.error?t('activity.feedDown'):t('activity.none')));return;}
  for(const tr of result.trades){host.append(el('a',{class:'lp-trade-row',href:'https://solscan.io/tx/'+encodeURIComponent(tr.tx),target:'_blank',rel:'noopener noreferrer'},el('span',{class:'lp-trade-dot '+tr.side}),el('div',{},el('b',{},ticker(tr)),el('small',{},(tr.side==='buy'?t('activity.buy'):t('activity.sell'))+' · '+ago(tr.at))),el('strong',{class:tr.side==='buy'?'lp-positive':'lp-negative'},money(tr.usd))));}
  host.append(el('p',{class:'lp-subtle',style:'padding:12px 15px;font-size:10px'},t('activity.source')));
}

async function refresh(){if(busy)return;busy=true;try{
  const m=await market();error=m.error;coins=m.coins;
  stats();shelves();render();newest();
  $('#source-note').textContent=t('home.sourceLive',{updated:m.fetchedAt?t('home.updated',{time:time(m.fetchedAt)}):t('home.feedDown')});
  if(!error){
    progress=await curveProgress(coins.filter(isCurve).map(c=>c.pair));progressRead=true;
    shelves();render();newest();
    await activity();
  }
}finally{busy=false;}}

document.querySelectorAll('[data-filter]').forEach(b=>b.addEventListener('click',()=>setTab(b.dataset.filter)));
document.querySelectorAll('[data-origin]').forEach(b=>b.addEventListener('click',()=>{origin=b.dataset.origin;render();}));
document.querySelectorAll('[data-window]').forEach(b=>b.addEventListener('click',()=>{win=b.dataset.window;render();}));
document.querySelectorAll('[data-jump]').forEach(b=>b.addEventListener('click',()=>{setTab(b.dataset.jump);$('#markets').scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});}));
$('#sort').addEventListener('change',render);
$('.lp-global-search').addEventListener('submit',e=>e.preventDefault());
$('.lp-global-search input').addEventListener('input',e=>{query=e.target.value;render();});
setTab(tab);
refresh();setInterval(()=>{if(!document.hidden)refresh();},60000);
