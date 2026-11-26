/*
 * Error boundary for every page. A classic script on purpose, written in old,
 * plain JavaScript: it must still run when the page's modules cannot (an old
 * engine, a blocked script, an exception in a module at load). Privacy
 * browsers block or change many things; a page that fails must say so in
 * words, never go blank.
 *
 * - Any uncaught error or rejected promise from this site's own scripts shows
 *   a short notice, with the browser's own message underneath.
 * - If the app shell has not started after 8 seconds, the notice says the
 *   scripts did not run, and what usually causes that.
 */
(function () {
  'use strict'
  var shown = false
  var origin = location.origin

  function ownScript(file) {
    // Extensions and injected scripts are not ours to report on.
    return !file || file.indexOf(origin) === 0
  }

  function show(title, detail) {
    if (shown) return
    shown = true
    var box = document.createElement('div')
    box.id = 'xp-bootfail'
    box.setAttribute('role', 'alert')
    var h = document.createElement('strong')
    h.textContent = title
    var p = document.createElement('p')
    p.textContent =
      'Your browser or an extension may have blocked part of it. Everything on jamtis comes from this site only; nothing loads from anywhere else. ' +
      'Try reloading. In Tor Browser, the Standard and Safer levels work; Safest turns JavaScript off. ' +
      'If you block scripts, allow them for this site.'
    box.appendChild(h)
    box.appendChild(p)
    if (detail) {
      var d = document.createElement('code')
      d.textContent = String(detail).slice(0, 200)
      box.appendChild(d)
    }
    var close = document.createElement('button')
    close.type = 'button'
    close.textContent = 'Dismiss'
    close.onclick = function () {
      box.parentNode && box.parentNode.removeChild(box)
    }
    box.appendChild(close)
    ;(document.body || document.documentElement).appendChild(box)
  }

  window.addEventListener(
    'error',
    function (e) {
      // A <script> that failed to load fires a non-bubbling error event; the
      // capture phase still sees it.
      var t = e.target
      if (t && t !== window && t.tagName === 'SCRIPT') {
        if (ownScript(t.src)) show('Part of this page did not load.', 'Blocked or failed: ' + t.src.replace(origin, ''))
        return
      }
      if (!ownScript(e.filename)) return
      var msg = e.message || (e.error && e.error.message) || ''
      // Harmless layout noise that some browsers report as an error.
      if (/ResizeObserver loop/.test(msg)) return
      show('Something on this page stopped working.', msg)
    },
    true,
  )
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason
    var msg = (r && (r.message || r.name)) || String(r || '')
    show('Something on this page stopped working.', msg)
  })

  // Installable app: the manifest and home-screen icon, added here once so
  // every page has them without repeating the tags in each HTML file.
  ;(function () {
    var head = document.head
    if (!head || document.querySelector('link[rel="manifest"]')) return
    var add = function (rel, href, extra) {
      var l = document.createElement('link')
      l.rel = rel
      l.href = href
      if (extra) for (var k in extra) l.setAttribute(k, extra[k])
      head.appendChild(l)
    }
    add('manifest', '/manifest.json')
    add('apple-touch-icon', '/assets/app/apple-touch-icon.png')
    if (!document.querySelector('meta[name="theme-color"]')) {
      var m = document.createElement('meta')
      m.name = 'theme-color'
      m.content = '#000000'
      head.appendChild(m)
    }
    var cap = document.createElement('meta')
    cap.name = 'apple-mobile-web-app-capable'
    cap.content = 'yes'
    head.appendChild(cap)
    var title = document.createElement('meta')
    title.name = 'apple-mobile-web-app-title'
    title.content = 'jamtis'
    head.appendChild(title)
  })()

  setTimeout(function () {
    if (document.documentElement.getAttribute('data-app') !== 'ready') {
      show('This page could not start its scripts.', 'The app scripts did not run within 8 seconds.')
    }
  }, 8000)
})()
