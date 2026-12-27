const assets = ['/', '/style.css', '/app.js', '/matchday.svg', '/stadium-bg.svg', '/icon.svg', '/icon.png', '/manifest.webmanifest'];
const version = 'krikbuzz-v11';
const scoreCache = 'krikbuzz-score-v1';
const snapshotPath = '/api/matches/demo';
let scoreWrites = Promise.resolve();

function remember(data) {
  if (!Number.isSafeInteger(data?.seq) || data.seq < 0 || !Array.isArray(data.balls)) return Promise.resolve();
  const { match, seq, balls, scorecard, prediction, leaderboard, summary } = data;
  const snapshot = { match, seq, balls, scorecard, prediction, leaderboard, summary, chat: [] };
  scoreWrites = scoreWrites.then(async () => {
    const cache = await caches.open(scoreCache);
    const previous = await cache.match(snapshotPath);
    if (previous && (await previous.json()).seq > seq) return;
    await cache.put(snapshotPath, new Response(JSON.stringify(snapshot), {
      headers: { 'Content-Type': 'application/json', 'X-Krikbuzz-Cache': 'scorecard' }
    }));
  }).catch(() => { /* The live response remains available if local storage is unavailable. */ });
  return scoreWrites;
}

async function cachedScore() {
  return (await caches.open(scoreCache)).match(snapshotPath);
}

self.addEventListener('install', event => {
  event.waitUntil(caches.open(version).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const oldVersions = (await caches.keys()).filter(key => /^krikbuzz-v\d+$/.test(key) && key !== version);
    for (const key of oldVersions) {
      const cache = await caches.open(key);
      const oldScore = await cache.match(snapshotPath);
      if (oldScore) await remember(await oldScore.json().catch(() => null));
      await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

async function serveScore(request) {
  try {
    const response = await fetch(request, { signal: AbortSignal.timeout(4000) });
    if (response.ok) {
      await remember(await response.clone().json().catch(() => null));
    } else if (response.status >= 500) {
      return (await cachedScore()) ?? response;
    }
    return response;
  } catch {
    return (await cachedScore()) ?? new Response('{"error":"Scorecard not cached yet."}', {
      status: 503, headers: { 'Content-Type': 'application/json' }
    });
  }
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.search) return;
  if (url.pathname === snapshotPath && !event.request.headers.has('Authorization')) {
    event.respondWith(serveScore(event.request));
  } else if (assets.includes(url.pathname)) {
    event.respondWith(fetch(event.request).catch(() => caches.match(url.pathname, { cacheName: version })));
  }
});
self.addEventListener('message', event => {
  if (event.data?.type === 'save-scorecard') event.waitUntil(remember(event.data.snapshot));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window' }).then(clients => clients[0]?.focus() ?? self.clients.openWindow('/')));
});
