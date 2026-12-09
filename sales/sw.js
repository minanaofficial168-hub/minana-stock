// Offline support: app shell cache-first, data network-first (falls back to cache in the field).
const V = 'minana-v7';
const SHELL = ['./', 'index.html', 'css/app.css', 'js/app.js', 'js/score.js', 'js/store.js', 'js/sync.js', 'js/field-core.js', 'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css', 'img/minana-logo.png', 'img/minana-logo-white.png', 'img/icon-192.png',
  'fonts/LINESeedSansTH_Rg.woff2', 'fonts/LINESeedSansTH_Bd.woff2', 'fonts/LINESeedSansTH_XBd.woff2', 'data/geo.json', 'data/shops.json', 'manifest.webmanifest'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  const isData = u.pathname.includes('/data/') || u.pathname.endsWith('.js') || u.pathname.endsWith('.css') || u.pathname.endsWith('.html') || u.pathname.endsWith('/');
  if (isData) {
    e.respondWith(fetch(e.request).then((r) => { const cp = r.clone(); caches.open(V).then((c) => c.put(e.request, cp)); return r; }).catch(() => caches.match(e.request)));
  } else {
    e.respondWith(caches.match(e.request).then((m) => m || fetch(e.request)));
  }
});
