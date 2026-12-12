// GoodBuck service worker: shows alert pushes as desktop notifications, even
// when the GoodBuck tab is closed. Nothing is cached; it only handles pushes.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = { title: 'GoodBuck', body: event.data?.text() || '' }; }
  const isAlert = !!(d.alertId && d.sig);
  const act = d.act && d.act.op && d.act.sig ? d.act : null; // e.g. "Place 300W spread"
  event.waitUntil(self.registration.showNotification(d.title || 'GoodBuck', {
    body: d.body || '',
    tag: d.tag || 'goodbuck',
    renotify: true,             // a reminder pops up again instead of replacing silently
    requireInteraction: isAlert || !!act, // stays on screen until you act on it
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: d.url || '/#triggers', alertId: d.alertId, sig: d.sig, act },
    actions: act ? [{ action: 'act', title: act.label }, { action: 'open', title: 'Open' }]
      : isAlert ? [{ action: 'off', title: 'Turn off' }, { action: 'open', title: 'Open' }] : [],
  }));
});

self.addEventListener('notificationclick', (event) => {
  const { url, alertId, sig, act } = event.notification.data || {};
  event.notification.close();
  if (event.action === 'act' && act) {
    event.waitUntil(fetch('/api/trading/act', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: act.op, sig: act.sig }),
    }).then((r) => r.json()).then((r) => self.registration.showNotification('GoodBuck', { body: r.message || r.error || 'Done', tag: 'trade-result' })).catch(() => {}));
    return;
  }
  if (event.action === 'off' && alertId) {
    event.waitUntil(fetch('/api/alerts/push/off', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: alertId, sig }),
    }).catch(() => {}));
    return;
  }
  event.waitUntil((async () => {
    const target = new URL(url || '/#triggers', self.location.origin).href;
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const tab = open.find((c) => c.url.startsWith(self.location.origin));
    if (tab) { await tab.focus(); return tab.navigate(target).catch(() => {}); }
    return self.clients.openWindow(target);
  })());
});
