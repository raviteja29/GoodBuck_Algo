// Client for /api/alerts (crossover alerts sent to Telegram).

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
};

export default AlertService;
