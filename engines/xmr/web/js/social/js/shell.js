// Adapter for the vendored chat panel (./chat.js imports notice from here): a
// short status line in the chat's own colours. Text only. Shown inside the open
// chat panel when there is one (a full-screen sheet would hide it otherwise).
// See ../NOTICE.md.

export function notice(message) {
  const host = document.querySelector('dialog.xs-panel[open]') ?? document.body
  let n = host.querySelector(':scope > .xs-toast')
  if (!n) {
    n = document.createElement('p')
    n.className = 'xs-toast'
    n.setAttribute('role', 'status')
    host.append(n)
  }
  n.textContent = String(message)
  clearTimeout(notice.timer)
  notice.timer = setTimeout(() => n.remove(), 6000)
}
