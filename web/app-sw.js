// jamtis app shell service worker, served at /app-sw.js. Caches the shell only, network first,
// so an installed app opens offline. Never touches /api/* or engine modules.
const CACHE = 'jamtis-shell-v11';
const SHELL = ['/app', '/jamtis/css/ui.css', '/jamtis/js/app.js', '/jamtis/js/token-links.js', '/jamtis/js/data.js', '/jamtis/js/glyphs.js', '/jamtis/js/shell.js', '/jamtis/js/boot.js', '/jamtis/js/i18n.js', '/jamtis/js/prefs.js', '/jamtis/i18n//en.json', '/jamtis/mark.svg', '/jamtis/manifest.webmanifest', '/jamtis/icons/icon-192.png', '/jamtis/icons/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  const key = url.pathname === '/app.html' ? '/app' : url.pathname;
  if (!SHELL.includes(key)) return;
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); }
    return res;
  }).catch(() => caches.match(key).then((hit) => hit || Response.error())));
});
