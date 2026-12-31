self.addEventListener('push', event => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(self.registration.showNotification(data.title || 'تواصل', {
    body: data.body || 'لديك إشعار جديد',
    tag: data.tag || 'tawasul-notification',
    renotify: !!data.tag,
    dir: 'rtl',
    lang: 'ar',
    data: { url: data.url || '/app-v2.html' }
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/app-v2.html';
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const target = windows.find(client => new URL(client.url).origin === self.location.origin && client.url.includes('app-v2'));
    if (target) {
      if (typeof target.navigate === 'function') await target.navigate(targetUrl);
      await target.focus();
      return;
    }
    await clients.openWindow(targetUrl);
  })());
});
