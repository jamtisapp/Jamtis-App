import { t, langButton } from './i18n.js';

const paths = {
  explore:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  create:'M12 4v16 M4 12h16',
  wallet:'M3 6h17v14H3z M3 6V3h14v3 M16 11h5v5h-5z',
  book:'M12 5c-3-2-6-2-9-1v15c3-1 6-1 9 1 3-2 6-2 9-1V4c-3-1-6-1-9 1z M12 5v15',
  star:'m12 3 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z',
  chart:'M3 3v18h18 M6 15l5-6 4 3 6-8',
  search:'M16 16l5 5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  arrow:'M5 12h14 M13 6l6 6-6 6',
  close:'M6 6l12 12 M18 6 6 18',
  image:'M3 3h18v18H3z M3 16l6-6 5 5 3-3 4 4 M16 7h.01',
  shield:'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z M9 12l2 2 4-4',
  chat:'M4 5h16v11H9l-5 4z M8 9h8 M8 12h5',
  more:'M5 12h.01 M12 12h.01 M19 12h.01'
};
export function icon(name) {
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  for(const [k,v] of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.7','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'})) svg.setAttribute(k,v);
  const p=document.createElementNS(svg.namespaceURI,'path');p.setAttribute('d',paths[name]||paths.explore);svg.append(p);return svg;
}
function text(tag,cls,value){const e=document.createElement(tag);e.className=cls;e.textContent=value;return e;}
export function notice(message){let n=document.querySelector('.lp-toast');if(!n){n=text('p','lp-toast','');n.setAttribute('role','status');document.body.append(n);}n.textContent=message;clearTimeout(notice.timer);notice.timer=setTimeout(()=>n.remove(),6000);}

/* Chat exists only when the server's V2_SOCIAL_ENABLED switch is on.
   A yes is cached for the tab's session so the nav does not reflow on every page; a no
   is not, so flipping the switch on shows up on the next page load.
   Chat is not a page: the Chat entry (sidebar, and the bottom bar on phones) opens the
   floating chat window (js/chat-dock.js), which stays open across page loads. */
export function socialStatus(){
  if(!socialStatus.p){
    let cached=null;try{cached=JSON.parse(sessionStorage.getItem('social-status')||'null');}catch{}
    socialStatus.p=cached&&cached.enabled===true?Promise.resolve(cached):fetch('/api/social/status',{cache:'no-store',headers:{accept:'application/json'}})
      .then((r)=>{if(r.ok)return r.json();r.body?.cancel().catch(()=>{});return null;}).catch(()=>null)
      .then((j)=>{const on=j?.enabled===true?{enabled:true,sessions:j.sessions!==false,telegramBot:j.telegramBot||null}:null;if(on){try{sessionStorage.setItem('social-status',JSON.stringify(on));}catch{}}return on;});
  }
  return socialStatus.p;
}
function mountSocialNav(menu,page){
  socialStatus().then((s)=>{
    if(!s)return;
    const after=menu.querySelector('a[href="plant.html"]');
    const links=(s.sessions?[['chat.html','nav.chat','chat']]:[]).map(([href,label,key])=>{
      const a=text('a','lp-nav-item',t(label));a.prepend(icon(key));a.href=href;if(href===page)a.setAttribute('aria-current','page');return a;
    });
    if(after)after.after(...links);else menu.append(...links);
    if(s.sessions)mountTabbar(page);
    // Rooms cannot even be read without sessions, so no window without them.
    if(s.sessions)import('./chat-dock.js').then(({mountChatDock})=>mountChatDock({telegram:s.telegramBot})).catch(()=>{});
  });
}

/* Phones, social layer on: a five-tab bar replaces the crowded bottom row.
   Explore · Chat (opens the chat sheet) · Create (raised) · Terminal · More (a sheet
   with everything else). */
function mountTabbar(page){
  if(document.querySelector('.lp-tabbar'))return;
  if(!document.querySelector('link[href="css/tabbar.css"]')){const l=document.createElement('link');l.rel='stylesheet';l.href='css/tabbar.css';document.head.append(l);}
  document.documentElement.classList.add('lp-tabbar-on');
  const bar=document.createElement('nav');bar.className='lp-tabbar';bar.setAttribute('aria-label',t('nav.main'));
  const tab=(href,label,key,extra='')=>{const a=text('a','lp-tabbar__item'+extra,'');a.href=href;a.append(icon(key),text('span','lp-tabbar__label',t(label)));if(href===page&&!location.search)a.setAttribute('aria-current','page');return a;};
  const create=tab('plant.html','nav.createShort','create',' lp-tabbar__create');
  const more=text('button','lp-tabbar__item','');more.type='button';more.setAttribute('aria-haspopup','dialog');more.setAttribute('aria-expanded','false');more.append(icon('more'),text('span','lp-tabbar__label',t('nav.more')));
  bar.append(tab('index.html','nav.explore','explore'),tab('chat.html','nav.chat','chat'),create,tab('terminal.html','nav.terminal','chart'),more);
  document.body.append(bar);

  // The More sheet: every page the five tabs leave out.
  const sheet=document.createElement('div');sheet.className='lp-more';sheet.hidden=true;sheet.setAttribute('role','dialog');sheet.setAttribute('aria-label',t('nav.moreTitle'));
  const panel=document.createElement('div');panel.className='lp-more__panel';
  const head=text('div','lp-more__head','');const close=text('button','lp-more__close','×');close.type='button';close.setAttribute('aria-label',t('nav.closeMore'));head.append(text('strong','',t('nav.moreTitle')),close);
  const list=document.createElement('div');list.className='lp-more__grid';
  for(const [href,label,key] of [['index.html?tab=watchlist','nav.watchlist','star'],['leaders.html','nav.leaders','chart'],['bringxmr.html','nav.getwxmr','wallet'],['burns.html','nav.burns','shield'],['resources.html','nav.directory','book'],['docs.html','nav.docs','book'],['roadmap.html','nav.roadmap','chart'],['ledger.html','nav.ledger','shield'],['status.html','nav.status','shield']]){
    const a=text('a','lp-more__item','');a.href=href;a.append(icon(key),text('span','',t(label)));if(href===page)a.setAttribute('aria-current','page');list.append(a);
  }
  panel.append(head,list);sheet.append(panel);document.body.append(sheet);
  sheet.setAttribute('aria-modal','true');
  // Modal: focus goes in, Tab stays inside, closing hands focus back to More.
  const setMore=(open)=>{const had=sheet.contains(document.activeElement);sheet.hidden=!open;more.setAttribute('aria-expanded',String(open));document.documentElement.classList.toggle('lp-more-open',open);if(open)close.focus();else if(had)more.focus();};
  more.addEventListener('click',()=>setMore(sheet.hidden));
  close.addEventListener('click',()=>setMore(false));
  sheet.addEventListener('click',(e)=>{if(e.target===sheet)setMore(false);});
  document.addEventListener('keydown',(e)=>{
    if(sheet.hidden)return;
    if(e.key==='Escape'){e.stopImmediatePropagation();setMore(false);return;}
    if(e.key!=='Tab')return;
    const f=[close,...list.querySelectorAll('a')];const first=f[0],last=f[f.length-1];
    if(!sheet.contains(document.activeElement)){e.preventDefault();first.focus();}
    else if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}
    else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
  });

}

/* The Monero side's address; from the terminal, its terminal. Local dev uses its dev server.
   Empty means there is no Monero side to link to yet, and the switch shows it as unavailable. */
// TODO: set when jamtis domain is registered
const XMR_ORIGIN_PROD='';
export const XMR_ORIGIN=/^(localhost|127\.0\.0\.1)$/.test(location.hostname)?'http://127.0.0.1:5190':XMR_ORIGIN_PROD;
const padUrl=(page)=>XMR_ORIGIN?XMR_ORIGIN+(page==='terminal.html'?'/terminal.html':'/'):'';
const MARK='assets/jamtis/mark.svg';

export function mountChrome(page) {
  if(!document.querySelector('[data-lp-style]')){const l=document.createElement('link');l.rel='stylesheet';l.href='css/launchpad.css';l.dataset.lpStyle='';document.head.append(l);}
  document.body.classList.add('lp-app');
  const nav=document.createElement('aside');nav.className='lp-sidebar';nav.setAttribute('aria-label',t('nav.main'));
  if(!document.querySelector('link[href="css/jamtis.css"]')){const l=document.createElement('link');l.rel='stylesheet';l.href='css/jamtis.css';document.head.append(l);}
  nav.innerHTML=`<a class="lp-brand mo-brand" href="index.html" aria-label="jamtis · ${t('mo.solanaSide')}"><img src="${MARK}" width="32" height="32" alt=""><span><b>jamtis</b><span class="lp-brand-sub">· ${t('mo.solanaSide')}</span></span></a><nav class="lp-nav"></nav><div class="lp-side-bottom"><p>${t('side.tagline')}</p><a href="resources.html">${t('side.resources')}</a></div>`;
  const items=[['index.html','nav.explore','explore'],['terminal.html','nav.terminal','chart'],['index.html?tab=watchlist','nav.watchlist','star'],['plant.html','nav.create','create'],['bringxmr.html','nav.getwxmr','wallet'],['resources.html','nav.directory','book']];
  const menu=nav.querySelector('nav');
  for(const [href,label,key] of items){const a=text('a','lp-nav-item',t(label));a.prepend(icon(key));a.href=href;if(href===page&&!location.search)a.setAttribute('aria-current','page');menu.append(a);}
  mountSocialNav(menu,page);
  const docPages=['docs.html','litepaper.html','risk.html'];
  const docs=text('a','lp-nav-item lp-nav-docs',t('nav.docs'));docs.href='docs.html';docs.prepend(icon('book'));if(docPages.includes(page))docs.setAttribute('aria-current','page');menu.append(docs);
  const roadmap=text('a','lp-nav-item lp-nav-docs',t('nav.roadmap'));roadmap.href='roadmap.html';roadmap.prepend(icon('chart'));if(page==='roadmap.html')roadmap.setAttribute('aria-current','page');menu.append(roadmap);
  const ledger=text('a','lp-nav-item lp-nav-docs',t('nav.ledger'));ledger.href='ledger.html';ledger.prepend(icon('shield'));if(page==='ledger.html')ledger.setAttribute('aria-current','page');menu.append(ledger);
  const status=text('a','lp-nav-item lp-nav-docs',t('nav.status'));status.href='status.html';status.prepend(icon('shield'));if(page==='status.html')status.setAttribute('aria-current','page');menu.append(status);document.body.prepend(nav);
  const head=document.querySelector('[data-topbar]');
  // Two sides: this site (Solana) and the Monero side at XMR_ORIGIN.
  if(!document.querySelector('.mo-sides')){
    const sides=document.createElement('nav');sides.className='mo-sides';sides.setAttribute('aria-label',t('mo.sidesLabel'));
    const xmr=padUrl(page)?`<a href="${padUrl(page)}">${t('mo.moneroSide')}</a>`:`<span aria-disabled="true">${t('mo.moneroSide')}</span>`;
    sides.innerHTML=`<a class="mo-sides__label" href="index.html" aria-label="jamtis · ${t('mo.solanaSide')}"><img src="${MARK}" width="28" height="28" alt=""><span>jamtis</span></a><span class="mo-switch">${xmr}<a href="${page==='terminal.html'?'terminal.html':'index.html'}" aria-current="page">${t('mo.solanaSide')}</a></span>`;
    head.before(sides);
  }
  head.className='lp-top';head.replaceChildren();
  const search=document.createElement('form');search.className='lp-global-search';search.action='index.html';
  const input=document.createElement('input');input.type='search';input.name='q';input.placeholder=t('top.searchPlaceholder');input.setAttribute('aria-label',t('top.searchLabel'));input.value=new URLSearchParams(location.search).get('q')||'';search.append(icon('search'),input);head.append(search);
  const actions=document.createElement('div');actions.className='lp-top-actions';
  const create=text('a','lp-button lp-button-soft',t('nav.create'));create.href='plant.html';create.prepend(icon('create'));
  const wallet=text('button','lp-button lp-button-primary lp-wallet-button','');wallet.type='button';wallet.setAttribute('aria-label',t('top.connect'));wallet.append(icon('wallet'),text('span','lp-wallet-label',t('top.connect')));
  wallet.addEventListener('click',async()=>{const provider=window.phantom?.solana||window.solana;if(!provider?.connect){walletDialog.showModal();return;}wallet.disabled=true;try{const result=await provider.connect();const address=(result?.publicKey||provider.publicKey)?.toString();if(!address)throw new Error('No address returned');wallet.removeAttribute('aria-label');wallet.replaceChildren(icon('wallet'),document.createTextNode(address.slice(0,4)+'…'+address.slice(-4)));notice(t('top.walletConnected'));}catch{notice(t('top.walletFailed'));}finally{wallet.disabled=false;}});
  actions.append(langButton(),create,wallet);head.append(actions);
  const makeDialog=(title,body)=>{const d=document.createElement('dialog');d.className='lp-dialog';const x=text('button','lp-icon-button','');x.type='button';x.setAttribute('aria-label',t('ui.close'));x.append(icon('close'));x.addEventListener('click',()=>d.close());d.append(x,text('h2','',title));const wrap=document.createElement('div');wrap.innerHTML=body;d.append(wrap);d.addEventListener('click',e=>{if(e.target===d)d.close();});document.body.append(d);return d;};
  const fund=makeDialog(t('fund.title'),`<p>${t('fund.body')}</p><a class="lp-button lp-button-primary" href="https://wxmr.io/" target="_blank" rel="noopener noreferrer">${t('fund.open')}</a><p class="lp-subtle">${t('fund.note')}</p><a href="risk.html">${t('fund.risks')}</a>`);
  const walletDialog=makeDialog(t('walletDlg.title'),`<p>${t('walletDlg.body')}</p><a class="lp-button lp-button-primary" href="https://phantom.com/" target="_blank" rel="noopener noreferrer">${t('walletDlg.visit')}</a><p class="lp-subtle">${t('walletDlg.note')}</p>`);
  document.addEventListener('click',e=>{if(e.target.closest('[data-fund]')){e.preventDefault();import('./transactions-ui.js').then(m=>m.openFunding());}});
  const foot=document.querySelector('[data-foot]');if(foot){foot.className='lp-footer';foot.innerHTML=`<span>jamtis · ${t('mo.solanaSide')}${XMR_ORIGIN?` · <a href="${XMR_ORIGIN}/">${t('mo.moneroSide')}</a>`:''}</span><div><a href="resources.html">${t('foot.resources')}</a><a href="docs.html">${t('nav.docs')}</a><a href="litepaper.html">${t('foot.litepaper')}</a><a href="roadmap.html">${t('nav.roadmap')}</a><a href="ledger.html">${t('nav.ledger')}</a><a href="status.html">${t('nav.status')}</a><a href="burns.html">${t('nav.burns')}</a><a href="bounties.html">${t('nav.bounties')}</a><a href="bringxmr.html">${t('nav.getwxmr')}</a><a href="risk.html">${t('foot.risks')}</a></div><p>${t('foot.note')}</p><p class="jt-disclaimer">${t('foot.disclaimer')}</p>`;}
}
