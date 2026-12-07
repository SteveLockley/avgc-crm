// Service worker for the staff app (/staff). It keeps a copy of the app's
// screen so the app opens straight away, even with a poor signal at the club.
// Clocking in and out always goes to the server: nothing under /api is cached.
const CACHE = 'avgc-staff-v2';

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(['/logo/avgc-mark-square.png', '/staff/icon-192.png'])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  const isApp = url.pathname === '/staff' || url.pathname.startsWith('/staff/') || url.pathname.startsWith('/_astro/');
  if (!isApp) return;
  // Newest from the network when there is one; the saved copy when there is not
  event.respondWith(
    fetch(request).then(response => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE).then(cache => cache.put(request, copy));
      }
      return response;
    }).catch(() => caches.match(request, { ignoreSearch: url.pathname === '/staff' }).then(hit => hit || Response.error()))
  );
});
