// Desktop notifications for alerts (Web Push). Each browser that presses
// "Turn on desktop notifications" saves a subscription; alerts are pushed to
// every saved subscription. The browser shows them even when the GoodBuck tab
// is closed (as long as the browser itself is running).
//
// VAPID keys are made once and kept in the database (never in git).
// VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT env vars override them.
// The "Turn off" button on a notification can't send the Kite login, so each
// push carries a signature for that one alert id instead.

import crypto from 'node:crypto';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import webpush from 'web-push';
import { getMeta, setMeta } from './db/index.js';

const KEYS = 'webpush_vapid';

export function vapidKeys(db) {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY, secret: getMeta(db, KEYS)?.secret || ensureSecret(db) };
  }
  let k = getMeta(db, KEYS);
  if (!k?.publicKey) {
    k = { ...webpush.generateVAPIDKeys(), secret: crypto.randomBytes(32).toString('hex') };
    setMeta(db, KEYS, k);
  }
  return k;
}

function ensureSecret(db) {
  const k = getMeta(db, KEYS) || {};
  if (!k.secret) setMeta(db, KEYS, { ...k, secret: crypto.randomBytes(32).toString('hex') });
  return getMeta(db, KEYS).secret;
}

/** Signature for a notification button that acts without a login (e.g. trade:<id>:open). */
export const actionSignature = (db, action) => crypto.createHmac('sha256', vapidKeys(db).secret).update(`act:${action}`).digest('hex').slice(0, 32);
export function checkActionSignature(db, action, sig) {
  const want = Buffer.from(actionSignature(db, action));
  const got = Buffer.from(String(sig || ''));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/** Signature for the notification's "Turn off" button (one alert id). */
export const offSignature = (db, alertId) => crypto.createHmac('sha256', vapidKeys(db).secret).update(`off:${alertId}`).digest('hex').slice(0, 32);
export function checkOffSignature(db, alertId, sig) {
  const want = Buffer.from(offSignature(db, alertId));
  const got = Buffer.from(String(sig || ''));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

export function validSubscription(s) {
  return !!(s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.keys?.p256dh && s.keys?.auth);
}

export function saveSubscription(db, sub, { userAgent = '', subject = '' } = {}, now = Date.now()) {
  db.prepare(`INSERT INTO push_subscriptions (endpoint, keys, user_agent, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET keys = excluded.keys, user_agent = excluded.user_agent`)
    .run(sub.endpoint, JSON.stringify(sub.keys), String(userAgent).slice(0, 200), now);
  // The site's own address identifies us to the push services (no email needed).
  if (subject && !getMeta(db, 'webpush_subject')) setMeta(db, 'webpush_subject', subject);
}

export const removeSubscription = (db, endpoint) => db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(String(endpoint || '')).changes;
export const subscriptionCount = (db) => db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n;
export const hasSubscription = (db, endpoint) => !!db.prepare('SELECT 1 FROM push_subscriptions WHERE endpoint = ?').get(String(endpoint || ''));

/**
 * @param {object} db
 * @param {object} [opts]  sendNotification: injectable for tests (defaults to web-push)
 */
export function createPush(db, { sendNotification = (...a) => webpush.sendNotification(...a), log = console } = {}) {
  /** Push to every saved browser. Returns how many got it; throws if none did. */
  /** action: { op, label } adds a button that POSTs /api/trading/act (e.g. "Place 300W spread"). */
  async function send({ title, body, alertId = null, tag, url = '/', action = null }) {
    const subs = db.prepare('SELECT endpoint, keys FROM push_subscriptions').all();
    if (!subs.length) throw new Error('Desktop notifications are not turned on');
    const keys = vapidKeys(db);
    const subject = process.env.VAPID_SUBJECT || getMeta(db, 'webpush_subject') || 'https://goodbuck.invalid';
    const act = action ? { op: action.op, label: action.label, sig: actionSignature(db, action.op) } : null;
    const payload = JSON.stringify({ title, body, tag: tag || (alertId ? `alert-${alertId}` : 'goodbuck'), url, alertId, sig: alertId ? offSignature(db, alertId) : null, act });
    let ok = 0;
    let lastErr = null;
    for (const s of subs) {
      try {
        await sendNotification({ endpoint: s.endpoint, keys: JSON.parse(s.keys) }, payload, {
          vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey }, TTL: 600, urgency: 'high',
        });
        ok += 1;
      } catch (e) {
        // 404/410: the browser dropped this subscription; forget it.
        if (e.statusCode === 404 || e.statusCode === 410) removeSubscription(db, s.endpoint);
        else log.warn?.(`[PUSH] send failed (${e.statusCode || ''}): ${e.message}`);
        lastErr = e;
      }
    }
    if (!ok) throw new Error(lastErr?.statusCode === 404 || lastErr?.statusCode === 410 ? 'Desktop notifications were turned off in the browser' : `Push failed: ${lastErr?.message || 'unknown'}`);
    return ok;
  }
  return { send, count: () => subscriptionCount(db) };
}
