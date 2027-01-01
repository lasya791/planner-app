/* Install worker.
 *
 * It exists for one reason: Chrome offers "Install the app" to a site that has
 * a worker, and this app is meant to sit on a home screen. It does nothing
 * else. It caches nothing and it answers no request, so a new deploy can never
 * be held back by a stale copy kept here. There is no push and no background
 * work: reminders are not part of this version.
 */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Deliberately no respondWith: every request goes to the network exactly as it
// would without a worker. The listener is here only because some browsers look
// for a worker that handles fetches before they offer an install.
self.addEventListener('fetch', () => {});
