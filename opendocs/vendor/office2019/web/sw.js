/* Office 2019 web app shell — offline/PWA */
const VERSION = 'office2019-opendocs-v1';
const CORE = [
  '/office/', '/office/index.html', '/office/manifest.webmanifest', '/office/css/office.css',
  '/office/js/main.js', '/office/js/selftest.js',
  '/office/js/core/dom.js', '/office/js/core/icons.js', '/office/js/core/api.js', '/office/js/core/shell.js',
  '/office/js/apps/hub.js', '/office/js/apps/word.js', '/office/js/apps/excel.js', '/office/js/apps/excel-core.js',
  '/office/js/apps/powerpoint.js', '/office/js/apps/onenote.js', '/office/js/apps/outlook.js', '/office/js/apps/registry.js',
  '/office/icons/office2019-192.png', '/office/icons/office2019-512.png'
];
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((cache) => cache.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/office-api/')) return;
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).then((res) => { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); return res; }).catch(() => caches.match('/office/')));
    return;
  }
  event.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => { if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); } return res; })));
});
