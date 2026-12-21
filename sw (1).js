/* Every Stream service worker: caches the app shell so the app opens fast; video, API and admin always go to the network. */
const CACHE = 'every-stream-v13';
const SHELL = ['/', '/icon-192.png', '/icon-512.png'];
const SKIP = ['/api/', '/media/', '/admin', '/sub/', '/poster/'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== CACHE).map(x => caches.delete(x)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || r.headers.has('range') || SKIP.some(p => u.pathname.startsWith(p))) return;
  if (r.mode === 'navigate') {
    e.respondWith(fetch(r).then(res => { const copy = res.clone(); caches.open(CACHE).then(c => c.put('/', copy)); return res; }).catch(() => caches.match('/')));
    return;
  }
  e.respondWith(caches.match(r).then(hit => hit || fetch(r).then(res => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(r, copy)); } return res; })));
});

/* phone notifications: the server sends an empty push, we fetch the newest message and show it */
self.addEventListener('push', e => {
  e.waitUntil((async () => {
    let n = { id: 0, title: 'Every Stream', body: 'Something new is waiting for you.', link: '#home' };
    try { const r = await fetch('/api/push/latest', { cache: 'no-store' }); if (r.ok) n = await r.json(); } catch (x) {}
    await self.registration.showNotification(n.title || 'Every Stream', { body: n.body || '', icon: '/icon-192.png', badge: '/icon-192.png', tag: 'es-' + n.id, data: { link: n.link || '#home' } });
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const link = (e.notification.data && e.notification.data.link) || '#home';
  const url = new URL('/' + (String(link).startsWith('#') ? link : '#home'), self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if ('focus' in c) { c.navigate ? c.navigate(url).catch(() => {}) : 0; return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
