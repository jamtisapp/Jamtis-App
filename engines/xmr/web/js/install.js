// "Install jamtis" card for phones. Android/Chrome gets the browser's own
// install prompt; iPhone/iPad Safari, which has none, gets the two taps to
// do it by hand. Shown once a visitor has spent a little time here, never on
// pages with a buy bar, never to someone who already installed, and "Not now"
// keeps it away for a week.

const KEY = 'moonero.install.dismissedAt'
const WEEK = 7 * 24 * 3600 * 1000
const DELAY_MS = 20_000
const SKIP_PAGES = new Set(['/token.html', '/terminal.html', '/create.html', '/wallet.html', '/account.html', '/nft-create.html'])

const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const isPhone = () => matchMedia('(max-width: 760px)').matches

function dismissedRecently() {
  try {
    return Date.now() - Number(localStorage.getItem(KEY) ?? 0) < WEEK
  } catch {
    return false
  }
}

function remember() {
  try {
    localStorage.setItem(KEY, String(Date.now()))
  } catch {}
}

let deferred = null

function card({ ios }) {
  if (document.querySelector('.xp-install')) return
  const box = document.createElement('aside')
  box.className = 'xp-install'
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-label', 'Install the jamtis app')
  const img = document.createElement('img')
  img.src = '/assets/app/icon-192.png'
  img.alt = ''
  img.width = 44
  img.height = 44
  const copy = document.createElement('div')
  const title = document.createElement('strong')
  title.textContent = 'Get the jamtis app'
  const text = document.createElement('p')
  text.textContent = ios ? 'Tap Share, then "Add to Home Screen".' : 'One tap. Opens full screen, right from your home screen.'
  copy.append(title, text)
  const actions = document.createElement('div')
  actions.className = 'xp-install-actions'
  const later = document.createElement('button')
  later.type = 'button'
  later.className = 'xp-install-later'
  later.textContent = 'Not now'
  later.addEventListener('click', () => {
    remember()
    box.remove()
  })
  actions.append(later)
  if (!ios) {
    const go = document.createElement('button')
    go.type = 'button'
    go.className = 'xp-install-go'
    go.textContent = 'Install'
    go.addEventListener('click', async () => {
      box.remove()
      if (!deferred) return
      deferred.prompt()
      const choice = await deferred.userChoice.catch(() => null)
      if (choice?.outcome !== 'accepted') remember()
      deferred = null
    })
    actions.append(go)
  }
  box.append(img, copy, actions)
  document.body.append(box)
}

export function mountInstall() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {})
  if (standalone() || dismissedRecently() || SKIP_PAGES.has(location.pathname)) return
  addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    deferred = event
  })
  addEventListener('appinstalled', () => {
    remember()
    document.querySelector('.xp-install')?.remove()
  })
  setTimeout(() => {
    if (!isPhone() || standalone() || dismissedRecently()) return
    if (deferred) card({ ios: false })
    else if (isIos()) card({ ios: true })
  }, DELAY_MS)
}
