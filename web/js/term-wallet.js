// Terminal wallet + trade: the same wallet handling and trade dialog the app uses (js/app.js).
// Quick Buy opens the engine's trade dialog (engines/sol/js/transactions-ui.js) with the amount
// filled in and starts its build + simulation. Nothing is sent until the user presses Sign there
// and approves in the wallet.

const engineUi = () => import('/js/transactions-ui.js');

export const provider = () => window.phantom?.solana || window.solana || window.solflare || null;

export async function rpc(method, params) {
  const r = await fetch('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, params }) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.error) throw new Error(j?.error?.message || j?.error || 'RPC failed');
  return j.result;
}

export function wallet({ onChange, toast, t }) {
  const w = { address: null, sol: null };
  const emit = () => onChange({ ...w });
  async function refresh() {
    if (!w.address) { w.sol = null; emit(); return; }
    try { w.sol = (await rpc('getBalance', [w.address, { commitment: 'confirmed' }])).value / 1e9; } catch { w.sol = null; }
    emit();
  }
  async function connect({ silent = false, btn } = {}) {
    const p = provider();
    if (silent && !window.phantom?.solana?.isPhantom) return; // only Phantom reconnects without a prompt
    if (!p) { if (!silent) toast(t('toast.noWallet')); return; }
    // The engine's signer looks at window.phantom.solana / window.solana; point Solflare there when it is the only wallet.
    if (!window.phantom?.solana && !window.solana && window.solflare) window.solana = window.solflare;
    if (!silent) btn?.setAttribute('aria-busy', 'true');
    try {
      const r = await p.connect(silent ? { onlyIfTrusted: true } : undefined);
      const key = r?.publicKey || p.publicKey;
      w.address = key ? key.toString() : null;
    } catch (e) { if (!silent) toast(e?.message || t('toast.cancel')); return; } finally { btn?.removeAttribute('aria-busy'); }
    if (!p._jamtisBound && p.on) { p._jamtisBound = true; p.on('accountChanged', (k) => { w.address = k ? k.toString() : null; refresh(); }); p.on('disconnect', () => { w.address = null; refresh(); }); }
    refresh();
  }
  async function toggle(btn) {
    if (w.address) { try { await provider()?.disconnect?.(); } catch {} w.address = null; refresh(); return; }
    connect({ btn });
  }
  return { connect, toggle, refresh, get address() { return w.address; } };
}

// coin: card model from term-data.js; pair: PAIRS entry. Resolves once the dialog is open.
export function quickBuy(coin, pair, amount) {
  return engineUi().then((ui) => {
    ui.openTrade({ mint: coin.mint, symbol: coin.symbol, side: 'buy', amount: String(amount), quoteMint: coin.quoteMint || pair.mint, quoteLabel: pair.label });
    // Review = build + simulate only (no signature); the same auto-start the app's slide-to-confirm uses.
    setTimeout(() => document.querySelector('dialog.lp-dialog form')?.requestSubmit(), 0);
  });
}

// Same result-line states as js/app.js, so ui.css shows the error / busy / done mark in the dialog.
const BUSY = [/^Building and simulating/, /^Approve in your wallet/];
const OK = [/^Fees sent/, /^Your token is created/, /^First swap confirmed/, /^Swap confirmed/, /^Your first conversion was confirmed/];
const INFO = [/^No transaction is pending/];
function classify(r) {
  const s0 = r.textContent.trim(), sign = r.closest('dialog')?.querySelector('[data-sign]');
  const s = !s0 || INFO.some((x) => x.test(s0)) ? '' : BUSY.some((x) => x.test(s0)) ? 'busy' : OK.some((x) => x.test(s0)) ? 'ok' : sign && !sign.hidden ? '' : 'error';
  if (s) r.dataset.state = s; else delete r.dataset.state;
}
export function watchDialogs() {
  new MutationObserver((ms) => {
    for (const m of ms) for (const n of m.addedNodes) {
      if (n.nodeType !== 1 || !n.matches('dialog.lp-dialog')) continue;
      const r = n.querySelector('[data-result]'); if (!r) continue;
      new MutationObserver(() => classify(r)).observe(n, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
    }
  }).observe(document.body, { childList: true });
}
