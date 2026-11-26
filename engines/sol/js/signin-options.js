/* Sign-in choices shared by the chat window and the account panel.
 *
 * Telegram is a first-class login (the account can live with no wallet at all); the
 * wallet signature is the other door. Both end in the same kind of session: an
 * account id plus a bearer token (js/session.js). */
import { el } from './app.js';
import { notice } from './shell.js';
import { t } from './i18n.js';
import { signIn, signInTelegram, canSign } from './session.js';

let widgets = 0;

/**
 * The official Telegram Login Widget. `onAuth(user)` receives the signed payload;
 * by default it signs in. Returns null when the server has no login bot.
 */
export function telegramWidget(bot, { onAuth = null, done = null } = {}) {
  if (!bot) return null;
  const cb = `monerochanTg${++widgets}${Math.random().toString(36).slice(2, 6)}`;
  window[cb] = async (user) => {
    try {
      if (onAuth) await onAuth(user);
      else { await signInTelegram(user); notice(t('dock.signedTelegram')); }
      done?.();
    } catch (e) { notice(e?.message || t('chat.err.signIn')); }
  };
  const box = el('div', { class: 'signin__tg' });
  const s = document.createElement('script');
  s.async = true;
  s.src = 'https://telegram.org/js/telegram-widget.js?22';
  s.dataset.telegramLogin = bot;
  s.dataset.size = 'large';
  s.dataset.radius = '10';
  s.dataset.requestAccess = '';
  s.dataset.onauth = `${cb}(user)`;
  box.append(s);
  return box;
}

/** Both doors, Telegram first. `done` runs after either succeeds. */
export function signInChoices(bot, { done = null, note = null } = {}) {
  const wrap = el('div', { class: 'signin' });
  const tg = telegramWidget(bot, { done });
  if (tg) wrap.append(tg);
  if (canSign()) {
    if (tg) wrap.append(el('span', { class: 'signin__or' }, t('dock.orTelegram')));
    wrap.append(el('button', {
      type: 'button', class: 'xp-btn signin__wallet',
      onClick: async () => { try { await signIn(); done?.(); } catch (e) { notice(e?.message || t('chat.err.signIn')); } },
    }, t('acct.signWallet')));
  } else if (!tg) {
    wrap.append(el('p', { class: 'chat__note' }, note || t('chat.walletNote')));
  }
  return wrap;
}
