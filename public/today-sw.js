'use strict';
// Keeps the Today page itself on the phone (its data: today.js), for when there is no connection. Only that page: its
// scope is /today, the rest of Cairn never passes here. The copy is shown at once and a newer one fetched behind it,
// for the next time it opens.
const CACHE = 'cairn-today-1';
const SHELL = ['/today', '/today.js', '/today.webmanifest', '/today-icon.png'];

// only the page itself, never the login a signed-out visit is sent to
const good = r => r.ok && !r.redirected;
async function keep(url) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (good(r)) await (await caches.open(CACHE)).put(url, r.clone());
  return r;
}

self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(Promise.all(SHELL.map(keep))); });
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('cairn-today-') && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || !SHELL.includes(url.pathname)) return;
  e.respondWith((async () => {
    const had = await caches.match(url.pathname, { cacheName: CACHE });
    if (!had) return fetch(e.request);
    e.waitUntil(keep(url.pathname).catch(() => {}));
    return had;
  })());
});
