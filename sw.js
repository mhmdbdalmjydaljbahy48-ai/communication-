/* تواصل — Service Worker لإشعارات خارج المتصفح */
self.addEventListener('install', (e) => { self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(self.clients.claim()); });

self.addEventListener('push', (event) => {
  let data = { title: 'تواصل', body: 'رسالة جديدة', tag: 'tawasul' };
  try {
    if (event.data) data = Object.assign(data, event.data.json());
  } catch (_) {
    try { if (event.data) data.body = event.data.text(); } catch (_) {}
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'تواصل', {
      body: data.body || 'رسالة جديدة',
      icon: data.icon || '/favicon.ico',
      badge: data.badge || '/favicon.ico',
      tag: data.tag || 'tawasul',
      renotify: true,
      dir: 'rtl',
      lang: 'ar',
      data: { url: data.url || '/app-v2.html' },
      vibrate: [120, 60, 120]
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/app-v2.html';
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if ('focus' in c) {
        await c.focus();
        try { if (c.navigate) await c.navigate(target); } catch (_) {}
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
