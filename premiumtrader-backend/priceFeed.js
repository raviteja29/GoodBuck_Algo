// Live last traded prices (LTP) from Kite's WebSocket, for price alerts and the live strategy engine.
//
// Our own small client instead of kiteconnect's KiteTicker: KiteTicker keeps one
// shared socket and handler list for the whole process, and the app already uses
// it for the browser's live charts. Kite allows 3 sockets per API key.
//
// Protocol (https://kite.trade/docs/connect/v3/websocket/):
//   wss://ws.kite.trade?api_key=…&access_token=…
//   send {"a":"subscribe","v":[tokens]} and {"a":"mode","v":["ltp",[tokens]]}
//   binary message: int16 packet count, then per packet int16 length + bytes;
//   every packet starts with int32 token, int32 last price (paise; see divisor).
//   A 1-byte message is a heartbeat (about once a second).

import { Buffer } from 'node:buffer';

const URL_ROOT = 'wss://ws.kite.trade';
const STALE_MS = 10000;        // no message (not even a heartbeat) for this long → reconnect
const MAX_BACKOFF_MS = 30000;

/** Price divisor by exchange segment (low byte of the token): CDS 1e7, BCD 1e4, else paise. */
const divisorFor = (token) => { const seg = token & 0xff; return seg === 3 ? 1e7 : seg === 6 ? 1e4 : 100; };

/** Binary message → [{ token, ltp }]. Heartbeats give []. */
export function parseBinary(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < 4) return [];
  const n = b.readInt16BE(0);
  const out = [];
  let off = 2;
  for (let i = 0; i < n && off + 2 <= b.length; i += 1) {
    const len = b.readInt16BE(off);
    off += 2;
    if (len >= 8 && off + len <= b.length) {
      const token = b.readUInt32BE(off);
      out.push({ token, ltp: b.readInt32BE(off + 4) / divisorFor(token) });
    }
    off += len;
  }
  return out;
}

/**
 * @param {object} opts
 *   WebSocketImpl  the `ws` package's WebSocket (injectable for tests)
 *   apiKey         KITE_API_KEY
 *   onPrice(token, ltp, now)
 */
export function createPriceFeed({ WebSocketImpl, apiKey, onPrice, log = console, now = () => Date.now() }) {
  let ws = null;
  let accessToken = null;
  let want = new Set();     // tokens we should be subscribed to
  let sent = new Set();     // tokens subscribed on the current socket
  let open = false;
  let lastMsgAt = 0;
  let backoff = 1000;
  let retryTimer = null;
  let watchdog = null;
  let lastError = null;

  const send = (msg) => { if (ws && open) ws.send(JSON.stringify(msg)); };

  function resubscribe() {
    if (!open) return;
    const add = [...want].filter((t) => !sent.has(t));
    const drop = [...sent].filter((t) => !want.has(t));
    if (drop.length) send({ a: 'unsubscribe', v: drop });
    if (add.length) { send({ a: 'subscribe', v: add }); send({ a: 'mode', v: ['ltp', add] }); }
    sent = new Set(want);
  }

  function close() {
    clearTimeout(retryTimer); retryTimer = null;
    clearInterval(watchdog); watchdog = null;
    if (ws) { const s = ws; ws = null; try { s.removeAllListeners?.(); s.on?.('error', () => {}); s.terminate ? s.terminate() : s.close(); } catch { /* already closed */ } }
    open = false;
    sent = new Set();
  }

  function scheduleRetry() {
    close();
    if (!accessToken || !want.size) return;
    retryTimer = setTimeout(connect, backoff);
    retryTimer.unref?.();
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }

  function connect() {
    close();
    if (!accessToken || !want.size || !apiKey) return;
    const s = new WebSocketImpl(`${URL_ROOT}?api_key=${encodeURIComponent(apiKey)}&access_token=${encodeURIComponent(accessToken)}`, { headers: { 'X-Kite-Version': '3' } });
    ws = s;
    s.on('open', () => {
      if (ws !== s) return;
      open = true; lastMsgAt = now(); backoff = 1000; lastError = null;
      resubscribe();
      watchdog = setInterval(() => { if (now() - lastMsgAt > STALE_MS) { lastError = 'Live prices went quiet; reconnecting'; scheduleRetry(); } }, 2000);
      watchdog.unref?.();
    });
    s.on('message', (data, isBinary) => {
      if (ws !== s) return;
      lastMsgAt = now();
      if (isBinary === false || typeof data === 'string') {
        try { const m = JSON.parse(String(data)); if (m.type === 'error') { lastError = `Kite: ${m.data}`; log.warn?.(`[FEED] ${m.data}`); } } catch { /* not JSON */ }
        return;
      }
      for (const { token, ltp } of parseBinary(data)) if (want.has(token)) onPrice(token, ltp, now());
    });
    s.on('error', (e) => { if (ws === s) { lastError = e.message; log.warn?.(`[FEED] ${e.message}`); } });
    s.on('close', () => { if (ws === s) scheduleRetry(); });
  }

  // Several users share the one socket (price alerts, the live strategy engine):
  // each says which tokens it needs; the socket follows the union.
  const owners = new Map(); // owner -> Set of tokens

  return {
    /** Make the socket match: connected with this login, subscribed to every owner's tokens. */
    sync(token, tokens, owner = 'default') {
      owners.set(owner, new Set(tokens.map(Number)));
      want = new Set([...owners.values()].flatMap((t) => [...t]));
      // One Kite login for the whole server: every owner reads the same saved session.
      const tok = token || null;
      if (!tok || !want.size) { accessToken = tok; close(); return; }
      if (tok !== accessToken) { accessToken = tok; backoff = 1000; connect(); return; }
      if (!ws && !retryTimer) connect();
      else resubscribe();
    },
    status: () => ({ connected: open, subscribed: sent.size, error: open ? null : lastError }),
    stop: () => { owners.clear(); want = new Set(); accessToken = null; close(); },
  };
}
