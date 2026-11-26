// Extras around the shared chat panel (js/chat.js, reused unchanged), added
// from the outside so the panel itself is never forked:
//   - @mention autocomplete from the universe's handle list
//   - Reply: quotes the first words of a message and @mentions its author
//   - tapping an author opens their profile card instead of leaving the page
// All text goes in as text; nothing here renders HTML.

const MENTION = /(^|\s)@([a-z0-9_]{1,20})$/i

export function enhanceChat(host, { openCard }) {
  // author names -> profile cards ("checkin.html?w=@handle" is the panel's own link)
  host.addEventListener('click', (e) => {
    const a = e.target.closest?.('a.chat__who')
    if (!a) return
    const w = new URL(a.href, location.href).searchParams.get('w') || ''
    if (!/^@[a-z0-9_]{3,20}$/.test(w)) return
    e.preventDefault()
    openCard(w, {})
  })

  // a Reply button on every message, re-added whenever the panel repaints
  const addReplies = () => {
    for (const li of host.querySelectorAll('li.chat__msg:not(.is-deleted)')) {
      const actions = li.querySelector('.chat__actions')
      if (!actions || actions.querySelector('[data-reply]')) continue
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'chat__act'
      b.dataset.reply = ''
      b.textContent = 'Reply'
      b.setAttribute('aria-label', 'Reply to this message')
      b.addEventListener('click', () => {
        const input = host.querySelector('textarea.chat__input')
        if (!input) return
        const who = new URL(li.querySelector('a.chat__who')?.href || location.href, location.href).searchParams.get('w') || ''
        const said = (li.querySelector('.chat__body')?.textContent || '').replace(/\s+/g, ' ').slice(0, 60)
        input.value = `${/^@/.test(who) ? `${who} ` : ''}\u201c${said}${said.length >= 60 ? '\u2026' : ''}\u201d \u2014 `
        input.focus()
      })
      actions.prepend(b)
    }
  }
  new MutationObserver(addReplies).observe(host, { childList: true, subtree: true })

  // @mention autocomplete
  let list = null
  let timer = null
  const close = () => (list?.remove(), (list = null))
  host.addEventListener('input', (e) => {
    const input = e.target
    if (!input.matches?.('textarea.chat__input')) return
    const m = MENTION.exec(input.value.slice(0, input.selectionStart))
    clearTimeout(timer)
    if (!m) return close()
    timer = setTimeout(async () => {
      let handles = []
      try {
        handles = (await (await fetch(`/api/u/handles?q=${encodeURIComponent(m[2].toLowerCase())}`)).json()).handles || []
      } catch {
        handles = []
      }
      close()
      if (!handles.length) return
      list = document.createElement('ul')
      list.className = 'xs-mention'
      list.setAttribute('role', 'listbox')
      for (const hd of handles) {
        const li = document.createElement('li')
        const b = document.createElement('button')
        b.type = 'button'
        b.textContent = `@${hd}`
        b.addEventListener('click', () => {
          const caret = input.selectionStart
          const before = input.value.slice(0, caret).replace(MENTION, (all, sp) => `${sp}@${hd} `)
          input.value = before + input.value.slice(caret)
          input.focus()
          close()
        })
        li.append(b)
        list.append(li)
      }
      input.closest('form')?.append(list)
    }, 150)
  })
  host.addEventListener('focusout', (e) => {
    if (!list?.contains(e.relatedTarget)) setTimeout(close, 150)
  })
}
