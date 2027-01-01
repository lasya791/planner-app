/* Reminder worker.
 *
 * It does one thing: when a reminder push arrives, show one line, and open the
 * planner when that line is tapped. It reads nothing from the planner and
 * caches nothing, so a new deploy is never held back by a stale copy here.
 */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (err) {
    payload = {};
  }
  const slot = payload.slot === 'evening' ? 'evening' : 'morning';
  const title = payload.title || 'Your planner is waiting.';
  const body = payload.body || "Tap to open today's page.";
  const url = payload.url || '/#/day';
  event.waitUntil(self.registration.showNotification(title, {
    body,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: `planner-${slot}`,
    renotify: false,
    silent: false,
    data: { url, slot },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/#/day';
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.indexOf(self.location.origin) === 0) {
        await client.focus();
        if (client.navigate) await client.navigate(target);
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
