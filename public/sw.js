const assets = ['/','/style.css','/app.js','/stadium.jpg','/icon.svg','/icon.png','/manifest.webmanifest'];
const version = 'krikbuzz-v1';
const snapshotPath = '/api/matches/demo';

self.addEventListener('install', event => {
  event.waitUntil(caches.open(version).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('krikbuzz-') && key !== version).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.search) return;
  if (url.pathname === snapshotPath) {
    if (event.request.headers.has('Authorization')) return;
    event.respondWith((async () => {
      const cache = await caches.open(version);
      try {
        const response = await fetch(event.request);
        if (response.ok) {
          const data = await response.clone().json();
          data.chat = [];
          await cache.put(snapshotPath, new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } }));
        }
        return response;
      } catch {
        return (await cache.match(snapshotPath)) ?? new Response('{"error":"Scorecard not cached yet."}', {
          status: 503, headers: { 'Content-Type': 'application/json' }
        });
      }
    })());
    return;
  }
  if (assets.includes(url.pathname)) event.respondWith(fetch(event.request).catch(() => caches.match(url.pathname)));
});
self.addEventListener('message', event => {
  if (event.data?.type !== 'save-scorecard') return;
  const data = event.data.snapshot;
  event.waitUntil(caches.open(version).then(async cache => {
    const prior = await cache.match(snapshotPath);
    if (prior && (await prior.json()).seq > data.seq) return;
    await cache.put(snapshotPath, new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } }));
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window' }).then(clients => clients[0]?.focus() ?? self.clients.openWindow('/')));
});
