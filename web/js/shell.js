// jamtis app shell: apps sheet, install prompt, first-run intro, service worker.
// Talks to js/app.js only through the 'jamtis:go' event and the existing privacy button.
import { t as tr, ready } from './i18n.js';
await ready;
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const FOCUSABLE = 'button:not([disabled]), a[href], input, [tabindex]:not([tabindex="-1"])';
if (!document.body.dataset.view) document.body.dataset.view = 'trade';

function trapTab(e, root) {
  if (e.key !== 'Tab') return;
  const f = $$(FOCUSABLE, root).filter((x) => x.offsetParent !== null);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

/* ---------- apps sheet ---------- */
const apps = $('#apps'), panel = $('#apps-panel'), appsBtn = $('#appsbtn');
let appsReturn = null;
function openApps() {
  appsReturn = document.activeElement;
  const v = document.body.dataset.view;
  $$('.tile[data-go]', apps).forEach((t) => t.classList.toggle('cur', t.dataset.go === v));
  $('[data-act=priv]', apps).setAttribute('aria-pressed', String(document.body.classList.contains('priv-on')));
  panel.style.removeProperty('--dy');
  apps.inert = false; apps.classList.add('open');
  appsBtn?.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => $('.tile', apps).focus({ preventScroll: true }));
}
function closeApps() {
  if (!apps.classList.contains('open')) return;
  apps.classList.remove('open'); apps.inert = true;
  panel.style.removeProperty('--dy');
  appsBtn?.setAttribute('aria-expanded', 'false');
  (appsReturn && document.contains(appsReturn) ? appsReturn : appsBtn)?.focus({ preventScroll: true });
}
appsBtn?.addEventListener('click', () => apps.classList.contains('open') ? closeApps() : openApps());
apps.addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) { closeApps(); return; }
  const go = e.target.closest('[data-go]');
  if (go) { dispatchEvent(new CustomEvent('jamtis:go', { detail: { view: go.dataset.go } })); closeApps(); return; }
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'watch') { dispatchEvent(new CustomEvent('jamtis:go', { detail: { view: 'trade', list: 'watch' } })); closeApps(); }
  else if (act === 'priv') { $('#privbtn').click(); e.target.closest('[data-act]').setAttribute('aria-pressed', String(document.body.classList.contains('priv-on'))); }
  else if (act === 'install') { closeApps(); install(true); }
  else if (e.target.closest('[data-pick]')) closeApps(); // js/prefs.js opens the picker
});
apps.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeApps(); } else trapTab(e, panel); });
// Swipe down on the box to dismiss.
{
  let y0 = null, dy = 0, t0 = 0;
  panel.addEventListener('pointerdown', (e) => { if (e.target.closest('.grid-apps') && e.pointerType === 'mouse') return; y0 = e.clientY; dy = 0; t0 = performance.now(); });
  panel.addEventListener('pointermove', (e) => {
    if (y0 == null) return;
    dy = e.clientY - y0;
    if (dy > 6 && !panel.classList.contains('drag')) { panel.classList.add('drag'); panel.setPointerCapture(e.pointerId); }
    if (panel.classList.contains('drag')) panel.style.setProperty('--dy', Math.max(0, dy) + 'px');
  });
  const end = () => {
    if (y0 == null) return;
    const dragging = panel.classList.contains('drag'), v = dy / Math.max(1, performance.now() - t0);
    y0 = null; panel.classList.remove('drag');
    if (dragging && (dy > 90 || v > .6)) closeApps(); else panel.style.removeProperty('--dy');
  };
  panel.addEventListener('pointerup', end); panel.addEventListener('pointercancel', end);
  // A drag that started on a tile must not also activate it.
  panel.addEventListener('click', (e) => { if (dy > 6) { e.stopPropagation(); e.preventDefault(); dy = 0; } }, true);
}

/* ---------- install ---------- */
const inst = $('#inst');
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const SHARE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M8 7l4-4 4 4M7 11H5v10h14V11h-2"/></svg>';
const ADD = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8v8M8 12h8"/></svg>';
let deferred = null;
function showInst(force = false) {
  if (standalone() || (!force && store.get('jamtis.install.dismissed')) || !$('#intro').hidden) return;
  if (deferred) { $('#inst-msg').textContent = tr('in.msg'); $('#inst-go').hidden = false; }
  else if (isIOS) { $('#inst-msg').innerHTML = tr('in.ios', { a: SHARE, b: ADD }); $('#inst-go').hidden = true; }
  else return;
  inst.hidden = false;
}
async function install(fromMenu) {
  if (standalone()) { toast(tr('in.already')); return; }
  if (deferred) {
    const p = deferred; deferred = null;
    p.prompt();
    const r = await p.userChoice.catch(() => null);
    inst.hidden = true;
    if (r?.outcome === 'accepted') store.set('jamtis.install.dismissed', '1');
    return;
  }
  if (isIOS) { showInst(fromMenu); return; }
  toast(tr('in.menu'));
}
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; showInst(); });
addEventListener('appinstalled', () => { inst.hidden = true; deferred = null; store.set('jamtis.install.dismissed', '1'); });
$('#inst-go').addEventListener('click', () => install(false));
$('#inst-x').addEventListener('click', () => { inst.hidden = true; store.set('jamtis.install.dismissed', '1'); });
function toast(msg) {
  let n = $('#toast');
  if (!n) { n = document.createElement('p'); n.id = 'toast'; n.className = 'toast'; n.setAttribute('role', 'status'); document.body.append(n); }
  n.textContent = msg; clearTimeout(toast.t); toast.t = setTimeout(() => n.remove(), 5000);
}

/* ---------- first-run intro ---------- */
const intro = $('#intro');
const forceIntro = new URLSearchParams(location.search).has('intro');
if (forceIntro || (!store.get('jamtis.intro.seen') && !standalone())) runIntro();
else afterIntro();

function afterIntro() { showInst(); }
// One card, then straight into Markets with the first coin's trade panel ready.
function runIntro() {
  intro.hidden = false;
  document.documentElement.style.overflow = 'hidden';
  const enter = $('#intro-next');
  const done = () => {
    store.set('jamtis.intro.seen', '1');
    intro.classList.add('bye');
    document.documentElement.style.overflow = '';
    setTimeout(() => { intro.hidden = true; intro.classList.remove('bye'); afterIntro(); }, reduced() ? 0 : 220);
    dispatchEvent(new CustomEvent('jamtis:go', { detail: { view: 'trade' } }));
    $('#rows')?.focus?.({ preventScroll: true });
  };
  enter.addEventListener('click', done);
  intro.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(); } else trapTab(e, intro); });
  requestAnimationFrame(() => enter.focus({ preventScroll: true }));
}

/* ---------- service worker ---------- */
if ('serviceWorker' in navigator && location.pathname === '/app' && (location.protocol === 'https:' || location.hostname === '127.0.0.1' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('/app-sw.js', { scope: '/' }).catch(() => {});
}
