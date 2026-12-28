// Minimal service worker for PWA installability.
//
// Purpose: Chrome / Edge / Android require a registered service worker with a
// `fetch` handler before they surface the "Install app" prompt. This worker
// intentionally does NOT cache or intercept anything, so a bad deploy can't
// get pinned in a client cache.
//
// If you ever want real offline support or asset precaching, swap this out for
// a proper Workbox / Serwist setup (the stack has to be webpack-compatible for
// either plugin to run).

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Deliberately no respondWith(): proxying through fetch() turned every network
// hiccup into an opaque ERR_FAILED page (no retry, no real error). The browser
// handles requests itself; Chrome no longer needs a fetch handler to install.
self.addEventListener('fetch', () => {});
