'use strict';
// Keeps the Today page itself on the phone (its data: today.js), for when there is no connection. That page is shown
// from the copy at once and a newer one fetched behind it, for the next time it opens. The rest of Cairn is never kept:
// its pages come from Cairn, and when it cannot be reached you get the Today page instead of the browser's error,
// which has no way back in an app without a browser around it.
const CACHE = 'cairn-today-3';
const SHELL = ['/today', '/today.js', '/phone.css?today', '/phonebar.js?today', '/today.webmanifest', '/today-icon.png', '/apple-touch-icon.png', '/favicon.png'];
const NOT_PAGES = /^\/(api|login|logout|report)(\/|$)/;

// only the page itself, never the login a signed-out visit is sent to
const good = r => r.ok && !r.redirected;
async function keep(url) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (good(r)) await (await caches.open(CACHE)).put(url, r.clone());
  return r;
}

// a page of Cairn, else Today: no connection, or the tunnel answering that Cairn is away (502 and up)
async function page(request) {
  const r = await fetch(request).catch(() => null);
  if (r && r.status < 502) return r;
  return (await caches.match('/today', { cacheName: CACHE })) ? Response.redirect('/today', 302) : r || Response.error();
}

self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(Promise.all(SHELL.map(keep))); });
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('cairn-today-') && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url), navigate = e.request.mode === 'navigate', key = navigate ? url.pathname : url.pathname + url.search;
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (SHELL.includes(key)) {
    e.respondWith((async () => {
      const had = await caches.match(key, { cacheName: CACHE });
      if (!had) return fetch(e.request);
      e.waitUntil(keep(key).catch(() => {}));
      return had;
    })());
  } else if (navigate && !NOT_PAGES.test(url.pathname)) e.respondWith(page(e.request));
});
