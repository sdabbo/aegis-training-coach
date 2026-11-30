// Aegis service worker: shows push notifications and opens the right page when one is tapped.
// It caches nothing; every page needs the server for its data anyway.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'Aegis', {
      body: data.body || '',
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      tag: data.tag,
      data: { url: data.url || '/' },
    })
  );
});

// An open app window is brought forward and routed in place; otherwise a new one opens on the page
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const app = windows.find(client => new URL(client.url).origin === self.location.origin);
      if (app) {
        await app.focus();
        app.postMessage({ type: 'open', path: url.pathname + url.search + url.hash });
        return;
      }
      await self.clients.openWindow(url.href);
    })()
  );
});
