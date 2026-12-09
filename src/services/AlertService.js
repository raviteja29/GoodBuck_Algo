// Client for /api/alerts (price, line and crossover alerts → Telegram and desktop notifications).

const authHeaders = () => {
  const token = localStorage.getItem('access_token');
  return token ? { Authorization: `Bearer ${token}` } : {};
};

export class AlertApiError extends Error {
  constructor(message, status, errors = []) {
    super(message);
    this.status = status;
    this.errors = errors; // [{ field, message }]
  }
}

async function request(method, path = '', body) {
  const res = await fetch(`/api/alerts${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new AlertApiError(data.error || `Request failed (${res.status})`, res.status, data.errors || []);
  return data;
}

const id = (x) => `/${encodeURIComponent(x)}`;

const AlertService = {
  meta: () => request('GET', '/meta'),
  list: () => request('GET'),
  events: (limit = 30) => request('GET', `/events?limit=${limit}`),
  create: (alert) => request('POST', '', alert),
  update: (alertId, alert) => request('PUT', id(alertId), alert),
  remove: (alertId) => request('DELETE', id(alertId)),
  turnOn: (alertId) => request('POST', `${id(alertId)}/on`),
  turnOff: (alertId) => request('POST', `${id(alertId)}/off`),
  checkNow: (alertId) => request('POST', `${id(alertId)}/check`),
  telegram: () => request('GET', '/telegram'),
  saveTelegram: (settings) => request('PUT', '/telegram', settings),
  testTelegram: () => request('POST', '/telegram/test'),
  searchInstruments: (q) => request('GET', `/instruments?q=${encodeURIComponent(q)}`),
  pushStatus: (endpoint) => request('GET', `/push${endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : ''}`),
  testPush: () => request('POST', '/push/test'),
};

// ---------- desktop notifications (this browser) ----------

const b64ToBytes = (b64) => {
  const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (ch) => ch.charCodeAt(0));
};

export const pushSupported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function registration() {
  return (await navigator.serviceWorker.getRegistration('/')) || navigator.serviceWorker.register('/sw.js');
}

/** This browser's current subscription, or null. */
export async function currentSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration('/');
  return reg ? reg.pushManager.getSubscription() : null;
}

/** Ask permission, subscribe this browser and tell the server. */
export async function enablePush() {
  if (!pushSupported()) throw new Error('This browser does not support desktop notifications');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Notifications are blocked. Allow them for this site in the browser settings, then try again.');
  const reg = await registration();
  await navigator.serviceWorker.ready;
  const { publicKey } = await AlertService.pushStatus();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
  return request('POST', '/push/subscribe', { subscription: sub.toJSON() });
}

export async function disablePush() {
  const sub = await currentSubscription();
  if (sub) { await request('POST', '/push/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe(); }
}

export default AlertService;
