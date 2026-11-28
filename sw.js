/* JARVIS 0.1 spike service worker.
 *
 * Why this exists: the kiosk must not show a blank screen when the
 * home wifi drops. The app shell is cached on install and served
 * network-first with revalidation, so a deploy reaches the wall on the
 * next load; the cache only answers when the network does not. Everything
 * else (the Apps Script API) is network-only, because stale tasks are
 * worse than an error message.
 */
const VERSION = 'jarvis-spike-v3';
const SHELL = [
  './',
  './index.html',
  './app.js',
  './todoist.js',
  './styles.css',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;

  // Never cache the API. Only GETs from our own origin are cacheable.
  if (req.method !== 'GET') return;
  if (new URL(req.url).origin !== self.location.origin) return;

  // Network-first, cache fallback.
  //
  // Cache-first would mean every deploy runs the OLD app.js at least once -
  // the same "my fix did not take effect" trap as forgetting to publish a new
  // Apps Script version. Offline still works: the cache answers when the
  // network does not.
  //
  // cache: 'no-cache' is not belt-and-braces. fetch() inside a service worker
  // still goes through the browser HTTP cache, and GitHub Pages serves the
  // shell with max-age=600 - so plain network-first kept serving a ten-minute
  // old app.js after a deploy. Measured on the Pixel: a pushed fix did not
  // reach the device until the HTTP cache entry was dropped by hand.
  // no-cache still revalidates rather than refetching, so a 304 is the normal
  // case and offline is unaffected.
  e.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html')))
  );
});
