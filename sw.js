self.addEventListener('push', e => {
  const d = e.data ? e.data.json() : {};
  e.waitUntil(self.registration.showNotification(d.title || 'تواصل', { body: d.body, tag: d.tag, renotify: !!d.tag, dir: 'rtl', lang: 'ar' }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then(list => {
    const open = list.find(c => c.url.includes('app-v2'));
    return open ? open.focus() : clients.openWindow('app-v2.html');
  }));
});
