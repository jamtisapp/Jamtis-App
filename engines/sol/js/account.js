/* The account panel: sign in (Telegram or wallet), then see and manage the identities
   linked to the account. Mounted on the Daily page.

   The account is the thing that holds XP, streaks and chat. Telegram is a first-class
   login, so an account may have no wallet; a wallet, an X handle and Telegram are
   linked to it with a fresh proof each. Nothing here moves funds. */
import { el } from './app.js';
import { notice } from './shell.js';
import { t } from './i18n.js';
import { isSignedIn, signOut, authHeaders, signChallenge, canSign } from './session.js';
import { signInChoices, telegramWidget } from './signin-options.js';

const short = (s) => (s && s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s || '');

async function call(path, { method = 'GET', json = null } = {}) {
  let res;
  try {
    res = await fetch(path, { method, headers: { accept: 'application/json', ...(json ? { 'content-type': 'application/json' } : {}), ...authHeaders() }, body: json ? JSON.stringify(json) : undefined });
  } catch { throw new Error(t('acct.err.network')); }
  const data = await res.json().catch(() => null);
  if (res.status === 401) { signOut(); throw new Error(t('chat.err.session')); }
  if (!res.ok) {
    const e = new Error(res.status === 409 ? t('acct.err.conflict') : (data?.error || t('acct.err.generic')));
    e.status = res.status;
    throw e;
  }
  return data;
}

export async function mountAccount(host, { telegramBot = null } = {}) {
  host.classList.add('acct');
  if (!document.querySelector('link[href="css/account.css"]')) document.head.append(el('link', { rel: 'stylesheet', href: 'css/account.css' }));
  let me = null;
  let xCode = null;
  let busy = false;

  async function load() {
    if (!isSignedIn()) { me = null; return paint(); }
    try { me = await call('/api/account/me'); } catch (e) { notice(e.message); me = null; }
    paint();
  }
  const after = (r) => {
    if (r?.moved) notice(t('acct.moved'));
    else notice(t('acct.linked'));
    return load();
  };
  async function run(fn) {
    if (busy) return;
    busy = true; paint();
    try { await fn(); } catch (e) { notice(e?.message || t('acct.err.generic')); }
    busy = false; paint();
  }

  function row(label, value, actions) {
    return el('li', { class: 'acct__row' },
      el('span', { class: 'acct__label' }, label),
      el('span', { class: 'acct__value' + (value ? '' : ' is-empty') }, value || t('acct.notLinked')),
      el('span', { class: 'acct__actions' }, ...actions.filter(Boolean)));
  }
  const unlinkBtn = (source, canDrop) => (canDrop
    ? el('button', { type: 'button', class: 'xp-btn xp-btn--ghost acct__btn', disabled: busy, onClick: () => run(async () => { await call('/api/account/unlink', { method: 'POST', json: { source } }); notice(t('acct.unlinked')); await load(); }) }, t('acct.unlink'))
    : null);

  function paint() {
    if (!isSignedIn()) {
      host.replaceChildren(
        el('h2', { class: 'acct__title' }, t('acct.title')),
        el('p', { class: 'acct__lede' }, t('acct.ledeOut')),
        signInChoices(telegramBot, { done: () => location.reload(), note: t('ci.signin.noWallet') }),
      );
      return;
    }
    if (!me) { host.replaceChildren(el('h2', { class: 'acct__title' }, t('acct.title')), el('p', { class: 'acct__lede' }, t('chat.loading'))); return; }
    const i = me.identities || {};
    const ways = ['telegram', 'solana', 'xmrpad'].filter((s) => i[s]).length;

    const tgActions = i.telegram
      ? [unlinkBtn('telegram', ways > 1)]
      : [telegramWidget(telegramBot, { onAuth: (user) => run(async () => after(await call('/api/account/link/telegram', { method: 'POST', json: { login: user } }))) }) || el('span', { class: 'acct__hint' }, t('acct.tgUnavailable'))];

    const walletActions = i.solana
      ? [unlinkBtn('solana', ways > 1)]
      : [canSign()
        ? el('button', { type: 'button', class: 'xp-btn acct__btn', disabled: busy, onClick: () => run(async () => {
          const { c, signature, wallet } = await signChallenge();
          after(await call('/api/account/link/solana', { method: 'POST', json: { commit: c.commit, message: c.message, signature, wallet } }));
        }) }, t('acct.linkWallet'))
        : el('span', { class: 'acct__hint' }, t('acct.walletHint'))];

    const xActions = i.x ? [unlinkBtn('x', true)] : [el('button', { type: 'button', class: 'xp-btn acct__btn', disabled: busy, onClick: () => run(async () => { xCode = await call('/api/account/link/x/code', { method: 'POST', json: {} }); }) }, xCode ? t('acct.xNewCode') : t('acct.linkX'))];

    const xFlow = !i.x && xCode ? xPanel() : null;

    host.replaceChildren(...[
      el('h2', { class: 'acct__title' }, t('acct.title')),
      el('p', { class: 'acct__lede' }, t('acct.signedAs', { name: me.display })),
      el('ul', { class: 'acct__list' },
        row('Telegram', i.telegram ? (i.telegram.handle ? '@' + i.telegram.handle : t('acct.tgNoHandle')) : null, tgActions),
        row(t('acct.wallet'), i.solana ? short(i.solana.address) : null, walletActions),
        row('X', i.x ? '@' + i.x.handle : null, xActions),
        i.xmrpad ? row('xmrpad', short(i.xmrpad.address), [unlinkBtn('xmrpad', ways > 1)]) : null,
      ),
      xFlow,
      el('p', { class: 'acct__note' }, t('acct.note')),
      el('button', { type: 'button', class: 'xp-btn xp-btn--ghost acct__btn', onClick: () => { signOut(); location.reload(); } }, t('acct.signOut')),
    ].filter(Boolean));
  }

  function xPanel() {
    const text = t('acct.xTweet', { code: xCode.code });
    const input = el('input', { type: 'url', class: 'acct__input', placeholder: 'https://x.com/you/status/…', 'aria-label': t('acct.xPaste'), inputmode: 'url' });
    return el('div', { class: 'acct__x' },
      el('p', {}, t('acct.xStep1')),
      el('code', { class: 'acct__code' }, xCode.code),
      el('a', { class: 'xp-btn acct__btn', href: `https://x.com/intent/post?text=${encodeURIComponent(text)}`, target: '_blank', rel: 'noopener noreferrer' }, t('acct.xPost')),
      el('p', {}, t('acct.xStep2')),
      el('form', { class: 'acct__xform', onSubmit: (e) => { e.preventDefault(); run(async () => { after(await call('/api/account/link/x', { method: 'POST', json: { url: input.value } })); xCode = null; }); } },
        input, el('button', { type: 'submit', class: 'xp-btn acct__btn', disabled: busy }, t('acct.xVerify'))),
    );
  }

  window.addEventListener('monerochan:session', load);
  await load();
}
