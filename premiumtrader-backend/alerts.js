// /api/alerts - price, line and crossover alerts on any Kite instrument
// (indices, options of any expiry, futures, stocks) or an auto-rolling option.
//
// Three kinds (config.watch):
//   price  GIFT NIFTY price crosses above 26500       (live LTP from Kite's WebSocket, fires on the first tick)
//   line   GIFT NIFTY 15m HMA 50 crosses below 26500
//   cross  GIFT NIFTY 15m HMA 50 crosses above HMA 130  (alerts saved before `watch` existed)
//   strategy  runs a whole strategy on GIFT NIFTY 15m (strategyAlerts.js): a message to buy
//          when it signals, another to exit. Never rings, never orders.
//   '>'  crosses above   '<'  crosses below   '='  touches (either way)
// Line and cross alerts are judged on completed candles only. When one fires the alert starts
// ringing: Telegram gets it again every `repeatMin` minutes until it is turned
// off (in the app, with the button under the Telegram message, or /off).
// Turning it back on re-arms it from the next candle; a cross that happened
// while it was off doesn't fire.
//
// An option target ({ underlying, strike, type }) always watches the nearest
// expiry and rolls to the next one after the expiry day's close.
//
// Triggers: config.action says what happens when it fires.
//   { type: 'notify' }                                  ring (above)
//   { type: 'spread', kind, bias, lots }                open a 300-wide NIFTY credit/debit spread
//                                                       automatically (trading.js), once; the alert
//                                                       then turns off. Only fires in NSE hours
//                                                       (09:15-15:30 IST, Mon-Fri): a move outside
//                                                       hours counts at the first tick after the open.

import express from 'express';
import crypto from 'node:crypto';
import { requireSession } from './strategies.js';
import { loadKiteSession } from './kiteSession.js';
import { ensureCandles, getCandles, todayIST } from './candles.js';
import { computeTrendSeries, trendWarmup, INDICATOR_TYPES } from './strategy/indicators.js';
import { getMeta, setMeta } from './db/index.js';
import { escapeHtml } from './telegram.js';
import { validateExits } from './exits.js';
import { STRATEGIES, checkDefA } from './strategyAlerts.js';
import { vapidKeys, validSubscription, saveSubscription, removeSubscription, hasSubscription, checkOffSignature } from './push.js';

export const ALERT_TIMEFRAMES = { minute: 1, '3minute': 3, '5minute': 5, '10minute': 10, '15minute': 15, '30minute': 30, '60minute': 60 };
export const OPS = ['>', '<', '='];
export const OPTION_UNDERLYINGS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'];
export const GIFT_NIFTY = { kind: 'instrument', token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' };

const LINE = { hma: 'HMA', sma: 'SMA' };
const OP_WORDS = { '>': 'crosses above', '<': 'crosses below', '=': 'touches' };
export const WATCHES = ['price', 'line', 'cross', 'strategy'];
export const RISK_DEFAULT = 50000;
export const ACTIONS = ['notify', 'spread'];
const SPREAD_KINDS = ['credit', 'debit'];
const BIAS_LIST = ['bullish', 'bearish'];
/** NSE F&O hours (orders can be placed): Mon-Fri 09:15-15:30 IST. */
export function nseOpen(now) {
  const d = new Date(now + 330 * 60000);
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return d.getUTCDay() >= 1 && d.getUTCDay() <= 5 && m >= 9 * 60 + 15 && m < 15 * 60 + 30;
}
const isSpread = (c) => c?.action?.type === 'spread';
export function actionText(c) {
  if (c?.watch === 'strategy') return 'Notify: buy and exit';
  const a = c?.action;
  if (a?.type !== 'spread') return 'Notify';
  return `${a.bias === 'bullish' ? 'Bullish' : 'Bearish'} ${a.kind} spread · 300W · ${a.lots} lot${a.lots > 1 ? 's' : ''}`;
}
export const watchOf = (c) => c.watch || 'cross';
const PRICE_TF = 'minute';
const IST_OFFSET_MS = 330 * 60000;
const CLOSE_GRACE_MS = 5000;   // let Kite settle a candle before asking for it
const RETRY_MS = 60000;        // no new candle yet / transient error
const NO_LOGIN_RETRY_MS = 5 * 60000;
const REQUEST_GAP_MS = 400;    // Kite: 3 historical requests a second
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tfLabel = (tf) => (tf === 'minute' ? '1m' : tf.replace('minute', 'm'));
const num = (v) => (Number.isFinite(v) ? v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-');
const isoDay = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const dayAdd = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const istMinutes = (ms) => { const d = new Date(ms + IST_OFFSET_MS); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

export function timeIST(ms, now = Date.now()) {
  const fmt = (o) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour12: false, ...o }).format(new Date(ms));
  const hm = fmt({ hour: '2-digit', minute: '2-digit' });
  return todayIST(ms) === todayIST(now) ? hm : `${fmt({ day: 'numeric', month: 'short' })} ${hm}`;
}

// ---------- config ----------

const lineText = (l) => `${LINE[l.type]} ${l.period}`;
const level = (v) => (Number.isFinite(v) ? v.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '-');
export function ruleText(c) {
  const w = watchOf(c);
  if (w === 'strategy') return `${STRATEGIES[c.strategy] || c.strategy} · ₹${Number(c.riskBudget).toLocaleString('en-IN')} risk a trade`;
  if (w === 'price') return `Price ${OP_WORDS[c.op]} ${level(c.value)}`;
  if (w === 'line') return `${lineText(c.left)} ${OP_WORDS[c.op]} ${level(c.value)}`;
  return `${lineText(c.left)} ${OP_WORDS[c.op]} ${lineText(c.right)}`;
}
export function targetText(t, contract) {
  if (t.kind === 'option') return `${t.underlying} ${t.strike} ${t.type}${contract?.symbol ? ` (${contract.symbol})` : ''}`;
  if (t.label) return t.label;
  return t.symbol === 'GIFTNIFTY' ? 'GIFT NIFTY' : t.symbol;
}
const timeframeText = (c) => (watchOf(c) === 'price' ? '' : ` ${tfLabel(c.timeframe)}`);

export function validateAlert(input = {}) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  if (input.watch === 'strategy') {
    // A strategy always watches GIFT NIFTY 15m and only notifies.
    const strategy = input.strategy || 'defA80';
    if (!STRATEGIES[strategy]) err('strategy', 'Pick a strategy');
    const riskBudget = input.riskBudget === undefined || input.riskBudget === '' ? RISK_DEFAULT : Number(input.riskBudget);
    if (!Number.isFinite(riskBudget) || riskBudget < 1000 || riskBudget > 1000000) err('riskBudget', 'Risk a trade must be ₹1,000 to ₹10,00,000');
    const config = { target: { ...GIFT_NIFTY }, watch: 'strategy', strategy, timeframe: '15minute', riskBudget, repeatMin: 5, action: { type: 'notify' } };
    const name = String(input.name || '').trim().slice(0, 80) || `GIFT NIFTY 15m: ${STRATEGIES[strategy] || 'strategy'}`;
    return { errors, value: { name, config } };
  }
  const t = input.target || {};
  let target = null;
  if (t.kind === 'option') {
    const strike = Number(t.strike);
    if (!OPTION_UNDERLYINGS.includes(t.underlying)) err('target.underlying', 'Pick an underlying');
    if (!(strike > 0)) err('target.strike', 'Enter a strike, e.g. 26500');
    if (!['CE', 'PE'].includes(t.type)) err('target.type', 'Pick CE or PE');
    target = { kind: 'option', underlying: t.underlying, strike, type: t.type };
  } else if (t.kind === 'instrument') {
    const token = Number(t.token);
    if (!Number.isInteger(token) || token <= 0) err('target.token', 'Pick an instrument');
    target = { kind: 'instrument', token, symbol: String(t.symbol || token), exchange: String(t.exchange || '') };
    if (t.label) target.label = String(t.label).slice(0, 60);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(t.expiry || ''))) target.expiry = String(t.expiry);
  } else err('target', 'Pick an instrument or an option');

  const watch = input.watch === undefined ? 'cross' : input.watch;
  if (!WATCHES.includes(watch)) err('watch', 'Pick price, line or two lines');
  const timeframe = watch === 'price' ? PRICE_TF : input.timeframe || '15minute';
  if (!ALERT_TIMEFRAMES[timeframe]) err('timeframe', 'Pick a timeframe');
  const line = (l = {}, field) => {
    const period = Number(l.period);
    if (!INDICATOR_TYPES.includes(l.type)) err(`${field}.type`, 'Pick HMA or SMA');
    if (!Number.isInteger(period) || period < 2 || period > 500) err(`${field}.period`, 'Period must be a whole number from 2 to 500');
    return { type: l.type, period };
  };
  const left = watch === 'line' || watch === 'cross' ? line(input.left, 'left') : null;
  const right = watch === 'cross' ? line(input.right, 'right') : null;
  if (left && right && left.type === right.type && left.period === right.period) err('right.period', 'The two lines are the same');
  let value = null;
  if (watch === 'price' || watch === 'line') {
    value = input.value === '' || input.value == null ? NaN : Number(input.value);
    if (!(value > 0)) err('value', 'Enter a price, e.g. 26500');
  }
  const op = input.op;
  if (!OPS.includes(op)) err('op', 'Pick crosses above, crosses below or touches');
  const repeatMin = input.repeatMin === undefined || input.repeatMin === '' ? 5 : Number(input.repeatMin);
  if (!Number.isInteger(repeatMin) || repeatMin < 1 || repeatMin > 120) err('repeatMin', 'Repeat every 1 to 120 minutes');

  const a = input.action || { type: 'notify' };
  let action = { type: 'notify' };
  if (!ACTIONS.includes(a.type)) err('action.type', 'Pick notify or spread trade');
  else if (a.type === 'spread') {
    const lots = Number(a.lots ?? 1);
    if (!SPREAD_KINDS.includes(a.kind)) err('action.kind', 'Pick credit or debit');
    if (!BIAS_LIST.includes(a.bias)) err('action.bias', 'Pick bullish or bearish');
    if (!Number.isInteger(lots) || lots < 1 || lots > 100) err('action.lots', 'Lots must be a whole number from 1 to 100');
    const ex = validateExits(a.exits || []);
    ex.errors.forEach((e) => err(`action.${e.field}`, e.message));
    action = { type: 'spread', kind: a.kind, bias: a.bias, lots, ...(ex.value.length ? { exits: ex.value } : {}) };
  }

  const config = { target, watch, timeframe, ...(left ? { left } : {}), op, ...(right ? { right } : {}), ...(value != null ? { value } : {}), repeatMin, action };
  const name = String(input.name || '').trim().slice(0, 80)
    || (target && !errors.length ? `${targetText(target)}${timeframeText(config)}: ${ruleText(config)}` : '');
  return { errors, value: { name, config } };
}

// ---------- pure helpers (tested) ----------

/** Calendar days of history to load so both lines are warmed up. */
export function lookbackDays({ timeframe, left, right }) {
  const bars = Math.max(trendWarmup(left.type, left.period), right ? trendWarmup(right.type, right.period) : 0) + 5;
  const tradingDays = Math.ceil((bars * ALERT_TIMEFRAMES[timeframe]) / 375); // NSE session = 375 minutes
  return Math.ceil(tradingDays * 1.5) + 4; // weekends and holidays
}

/** Candles that have closed: a later candle exists, or its end (+grace) has passed. */
export function completedCandles(candles, timeframe, now = Date.now()) {
  const ms = ALERT_TIMEFRAMES[timeframe] * 60000;
  return candles.filter((c, i) => i < candles.length - 1 || c.time + ms + CLOSE_GRACE_MS <= now);
}

/** Crosses on candles newer than `afterTs` that match `op`, oldest first. */
export function findCrosses(candles, L, R, op, afterTs = -Infinity) {
  const out = [];
  for (let i = 1; i < candles.length; i += 1) {
    if (candles[i].time <= afterTs) continue;
    if (L[i] == null || R[i] == null || L[i - 1] == null || R[i - 1] == null) continue;
    const prev = L[i - 1] - R[i - 1];
    const cur = L[i] - R[i];
    const up = prev <= 0 && cur > 0;
    const down = prev >= 0 && cur < 0;
    if ((op === '>' && up) || (op === '<' && down) || (op === '=' && (up || down))) {
      out.push({ ts: candles[i].time, close: candles[i].close, left: L[i], right: R[i], direction: up ? 'above' : 'below' });
    }
  }
  return out;
}

/** Nearest-expiry contract for an option target; rolls after 15:30 IST on expiry day. */
export function resolveOption(instruments, { underlying, strike, type }, now = Date.now()) {
  const today = todayIST(now);
  const closed = istMinutes(now) >= 15 * 60 + 30;
  return (instruments || [])
    .filter((i) => (i.exchange === 'NFO' || i.exchange === 'BFO') && i.name === underlying && i.instrument_type === type && Number(i.strike) === Number(strike))
    .map((i) => ({ token: Number(i.instrument_token), symbol: i.tradingsymbol, exchange: i.exchange, expiry: isoDay(i.expiry) }))
    .filter((c) => c.expiry > today || (c.expiry === today && !closed))
    .sort((a, b) => a.expiry.localeCompare(b.expiry))[0] || null;
}

// ---------- instrument search (like Kite's) ----------

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const SEARCH_EXCHANGES = new Set(['NSE', 'BSE', 'NFO', 'BFO', 'NSEIX', 'MCX']);
const KIND_RANK = { index: 0, equity: 1, future: 2, option: 3 };

/** One Kite instrument row → what the alert picker shows and saves. */
export function describeInstrument(i) {
  const type = i.instrument_type;
  const expiry = i.expiry ? isoDay(i.expiry) : '';
  const token = Number(i.instrument_token);
  const kind = type === 'CE' || type === 'PE' ? 'option' : type === 'FUT' ? 'future'
    : i.segment === 'INDICES' || token === GIFT_NIFTY.token ? 'index' : 'equity';
  const d = expiry ? new Date(`${expiry}T00:00:00Z`) : null;
  const mon = d ? MONTHS[d.getUTCMonth()] : '';
  const day = d ? d.getUTCDate() : null;
  const strike = Number(i.strike) || 0;
  const label = kind === 'option' ? `${i.name} ${day} ${mon} ${strike} ${type}`
    : kind === 'future' ? `${i.name} ${mon} FUT`
      : token === GIFT_NIFTY.token ? 'GIFT NIFTY' : i.tradingsymbol;
  return { token, symbol: i.tradingsymbol, exchange: i.exchange, name: i.name || '', label, kind, expiry: expiry || null, strike: strike || null, type, mon, day };
}

/**
 * Words in any order, like Kite: "nifty 26500 ce", "nifty dec fut", "banknifty 16 dec 52000 pe".
 * Expired contracts are left out. Options only show up once a strike or CE/PE is typed
 * (otherwise thousands of them would bury the index and futures).
 */
export function searchInstruments(list, query, { now = Date.now(), limit = 40 } = {}) {
  const words = String(query || '').toUpperCase().replace(/[^A-Z0-9.& -]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const today = todayIST(now);
  const Q = words.join(' ');
  const w0 = words[0];
  const wantsOptions = words.some((w) => w === 'CE' || w === 'PE' || /^\d+$/.test(w));
  const out = [];
  for (const raw of list || []) {
    if (!raw?.tradingsymbol || !SEARCH_EXCHANGES.has(raw.exchange)) continue;
    const i = describeInstrument(raw);
    if (i.expiry && i.expiry < today) continue;
    const sym = i.symbol.toUpperCase();
    const name = i.name.toUpperCase();
    const labelWords = i.label.toUpperCase().split(' ');
    const ok = words.every((w) => {
      if (/^\d+(\.\d+)?$/.test(w)) {
        const n = Number(w);
        return i.strike === n || i.day === n || (i.kind !== 'option' && sym.includes(w));
      }
      return sym.includes(w) || name.startsWith(w) || labelWords.some((x) => x.startsWith(w));
    });
    if (!ok || (i.kind === 'option' && !wantsOptions)) continue;
    const tier = sym === Q || i.label.toUpperCase() === Q ? 0
      : name === w0 || sym === w0 || (i.kind === 'index' && words.length === 1 && sym.startsWith(w0)) ? 1
        : sym.startsWith(w0) || name.startsWith(w0) ? 2 : 3;
    out.push({ i, score: [tier, KIND_RANK[i.kind], i.expiry || '', i.strike || 0, sym] });
  }
  out.sort((a, b) => {
    for (let k = 0; k < a.score.length; k += 1) {
      if (a.score[k] < b.score[k]) return -1;
      if (a.score[k] > b.score[k]) return 1;
    }
    return 0;
  });
  return out.slice(0, limit).map(({ i }) => ({ token: i.token, symbol: i.symbol, exchange: i.exchange, label: i.label, kind: i.kind, expiry: i.expiry, strike: i.strike, type: i.type }));
}

// ---------- storage ----------

const J = (v) => (v == null ? null : JSON.stringify(v));
const P = (v) => (v == null ? null : JSON.parse(v));

export function toPublic(row, now = Date.now()) {
  if (!row) return null;
  const config = P(row.config);
  const contract = P(row.contract);
  return {
    id: row.id, name: row.name, config, state: row.state, contract,
    watch: watchOf(config), target: targetText(config.target, contract), rule: ruleText(config),
    action: config.action || { type: 'notify' }, actionText: actionText(config),
    timeframeLabel: watchOf(config) === 'price' ? null : tfLabel(config.timeframe),
    lastCandleTs: row.last_candle_ts, snapshot: P(row.snapshot), fired: P(row.fired),
    firedText: row.fired ? firedText(config, P(row.fired)) : null,
    firedAt: row.fired_at, lastSentAt: row.last_sent_at, sentCount: row.sent_count,
    error: row.error, checkedAt: row.checked_at, createdAt: row.created_at, updatedAt: row.updated_at,
    nextReminderAt: row.state === 'ringing' && row.last_sent_at ? Math.max(now, row.last_sent_at + config.repeatMin * 60000) : null,
  };
}

const getRow = (db, id) => db.prepare('SELECT * FROM alerts WHERE id = ?').get(id);
export function logEvent(db, alertId, kind, message, now = Date.now()) {
  db.prepare('INSERT INTO alert_events (alert_id, kind, message, created_at) VALUES (?, ?, ?, ?)').run(alertId, kind, message, now);
}
function patch(db, id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE alerts SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
}

/** Arm (or re-arm): judge crosses only from the next completed candle on. */
const ARM = { state: 'armed', last_candle_ts: null, snapshot: null, fired: null, fired_at: null, last_sent_at: null, sent_count: 0, error: null };

export function setAlertState(db, id, on, now = Date.now()) {
  const row = getRow(db, id);
  if (!row) return null;
  if (on) patch(db, id, { ...ARM, contract: null, updated_at: now });
  else patch(db, id, { state: 'off', error: null, updated_at: now });
  if ((row.state !== 'off') !== on) logEvent(db, id, on ? 'on' : 'off', `${row.name}: turned ${on ? 'on' : 'off'}`, now);
  return getRow(db, id);
}

// ---------- engine ----------

/** What happened, in words: "Price crossed above 26,500", "HMA 50 touched 26,500". */
export function firedText(c, f) {
  const w = watchOf(c);
  const what = w === 'price' ? 'Price' : lineText(c.left);
  const to = w === 'cross' ? lineText(c.right) : level(c.value);
  return f.direction === 'touch' ? `${what} touched ${to}` : `${what} crossed ${f.direction} ${to}`;
}

const timeSecIST = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(ms));

function firedDetail(c, f) {
  const w = watchOf(c);
  if (w === 'price') return `${timeSecIST(f.ts)} IST · LTP ${num(f.close)} (was ${num(f.prev)})`;
  const lines = w === 'cross' ? `${lineText(c.left)}: ${num(f.left)} · ${lineText(c.right)}: ${num(f.right)}` : `${lineText(c.left)}: ${num(f.left)}`;
  return `${tfLabel(c.timeframe)} candle ${timeIST(f.ts)} IST · close ${num(f.close)} · ${lines}`;
}

export function alertMessage(row, { reminder = 0 } = {}) {
  const c = P(row.config);
  const f = P(row.fired);
  const contract = P(row.contract);
  const head = reminder ? `⏰ <b>Reminder ${reminder}</b> · ` : '🔔 ';
  return [
    `${head}<b>${escapeHtml(targetText(c.target, contract))}${timeframeText(c)}</b>`,
    escapeHtml(firedText(c, f)),
    escapeHtml(firedDetail(c, f)),
    `<i>Repeats every ${c.repeatMin} min until you turn it off.</i>`,
  ].join('\n');
}

/** The same alert as a desktop notification. */
export function pushMessage(row, { reminder = 0 } = {}) {
  const c = P(row.config);
  const f = P(row.fired);
  return {
    title: `${reminder ? `⏰ Reminder ${reminder} · ` : '🔔 '}${targetText(c.target, P(row.contract))}${timeframeText(c)}`,
    body: `${firedText(c, f)}\n${firedDetail(c, f)}`,
    alertId: row.id,
  };
}

const NOT_SET_UP = /not set up|not turned on/i;

/**
 * @param {object} db
 * @param {object} deps
 *   kiteFor(accessToken) => KiteConnect-like { getHistoricalData }
 *   loadInstruments() => Promise<Kite instrument rows>   (only for option targets)
 *   telegram: { send(text, { alertId, silent }) }
 */
/** Send to Telegram and desktop notifications; fine as long as one of them got it. */
export async function notifyChannels({ telegram = null, push = null }, telegramText, pushMsg, { alertId = null, silent = false } = {}) {
  const results = await Promise.allSettled([
    telegram ? telegram.send(telegramText, { alertId, silent }) : Promise.reject(new Error('Telegram is not set up')),
    push ? push.send(pushMsg) : Promise.reject(new Error('Desktop notifications are not turned on')),
  ]);
  const names = ['Telegram', 'Desktop'];
  const sent = results.filter((r) => r.status === 'fulfilled').length;
  const failed = results.map((r, i) => (r.status === 'rejected' ? { name: names[i], message: r.reason?.message || String(r.reason) } : null)).filter(Boolean);
  // A channel that isn't set up is only an error when nothing was set up at all.
  const real = failed.filter((f) => !NOT_SET_UP.test(f.message));
  const error = !sent && !real.length ? 'Nowhere to send it: connect Telegram or turn on desktop notifications'
    : real.length ? real.map((f) => `${f.name}: ${f.message}`).join(' · ') : null;
  return { sent, error };
}

export function createAlertEngine(db, { kiteFor, loadInstruments, telegram, push = null, feed = null, log = console, onTrade = null, requestGapMs = REQUEST_GAP_MS } = {}) {
  const nextCheck = new Map(); // alert id -> epoch ms
  let running = false;
  let timer = null;
  // Price alerts: token -> [{ id, op, value, key }], and the last LTP each one saw.
  let priceIndex = new Map();
  const lastSeen = new Map(); // `${id}:${updated_at}` -> { prev, savedAt }  (key changes on re-arm / edit)

  const notify = (text, pushMsg, opts) => notifyChannels({ telegram, push }, text, pushMsg, opts);

  /** A trigger with a spread action fired: hand it to the trader once and turn it off (no ringing). */
  function trade(row, cfg, fired, now) {
    patch(db, row.id, { state: 'off', fired: J(fired), fired_at: now, sent_count: 0, last_sent_at: null, error: null, updated_at: now });
    logEvent(db, row.id, 'fired', `${row.name}: ${firedText(cfg, fired)} at ${timeSecIST(fired.ts)} → ${actionText(cfg)}`, now);
    if (!onTrade) { log.warn?.(`[ALERTS] ${row.name}: no trader to place the spread`); return; }
    Promise.resolve(onTrade(row, cfg.action, fired.ts)).catch((e) => log.error?.(`[ALERTS] trade ${row.id}: ${e.message}`));
  }

  async function deliver(id, now, reminder) {
    const row = getRow(db, id);
    const { sent, error } = await notify(alertMessage(row, { reminder }), pushMessage(row, { reminder }), { alertId: id });
    // Still ringing in the app either way; the next reminder tries again.
    patch(db, id, { last_sent_at: now, sent_count: row.sent_count + (sent ? 1 : 0), error });
  }

  /** Fetch candles and judge the newest completed ones. Returns the fresh row. */
  async function check(id, now = Date.now()) {
    let row = getRow(db, id);
    if (!row || row.state !== 'armed') return row;
    const cfg = P(row.config);
    if (watchOf(cfg) === 'price') { await syncLive(now); return getRow(db, id); } // live ticks, not candles
    const fail = (message, retry = RETRY_MS) => {
      if (message !== row.error) logEvent(db, id, 'error', `${row.name}: ${message}`, now);
      patch(db, id, { error: message, checked_at: now });
      nextCheck.set(id, now + retry);
      return getRow(db, id);
    };

    const session = loadKiteSession(db, now);
    if (!session) return fail('Waiting for Kite login', NO_LOGIN_RETRY_MS);

    const w = watchOf(cfg);
    if (w === 'strategy') return checkStrategy(row, cfg, session, now, fail);
    const today = todayIST(now);
    const exp = cfg.target.expiry;
    if (exp && (exp < today || (exp === today && istMinutes(now) >= 15 * 60 + 30))) {
      patch(db, id, { state: 'off', error: null, updated_at: now });
      logEvent(db, id, 'off', `${row.name}: turned off, the contract expired on ${exp}`, now);
      return getRow(db, id);
    }

    let contract;
    if (cfg.target.kind === 'option') {
      try {
        contract = resolveOption(await loadInstruments(), cfg.target, now);
      } catch (e) { return fail(`Instrument list: ${e.message}`); }
      if (!contract) return fail(`No ${cfg.target.underlying} ${cfg.target.strike} ${cfg.target.type} contract is listed`, NO_LOGIN_RETRY_MS);
    } else {
      contract = { token: cfg.target.token, symbol: cfg.target.symbol, exchange: cfg.target.exchange };
    }
    const prevContract = P(row.contract);
    if (prevContract && prevContract.token !== contract.token) {
      logEvent(db, id, 'roll', `${row.name}: rolled from ${prevContract.symbol} to ${contract.symbol}`, now);
      patch(db, id, { last_candle_ts: null, snapshot: null });
      row = getRow(db, id);
    }
    patch(db, id, { contract: J(contract) });

    const from = dayAdd(today, -lookbackDays(cfg));
    const isOption = cfg.target.kind === 'option' || !!exp;
    try {
      const kc = kiteFor(session.access_token);
      await ensureCandles(db, (tok, iv, f, t) => kc.getHistoricalData(tok, iv, f, t, false, isOption), { token: contract.token, interval: cfg.timeframe, from, to: today, now });
    } catch (e) {
      return fail(`Kite: ${e.message}`);
    }
    const done = completedCandles(getCandles(db, { token: contract.token, interval: cfg.timeframe, from, to: today }), cfg.timeframe, now);
    const last = done.length - 1;
    const L = computeTrendSeries(done, cfg.left.type, cfg.left.period);
    const R = w === 'cross' ? computeTrendSeries(done, cfg.right.type, cfg.right.period) : done.map(() => cfg.value);
    if (last < 1 || L[last] == null || R[last] == null) {
      const need = Math.max(trendWarmup(cfg.left.type, cfg.left.period), w === 'cross' ? trendWarmup(cfg.right.type, cfg.right.period) : 0);
      return fail(`Not enough history yet: ${done.length} of ${need} candles`, 10 * 60000);
    }

    const lastTs = done[last].time;
    const snapshot = { ts: lastTs, close: done[last].close, left: L[last], right: R[last] };
    const tfMs = ALERT_TIMEFRAMES[cfg.timeframe] * 60000;
    const isNew = row.last_candle_ts == null || lastTs > row.last_candle_ts;
    nextCheck.set(id, isNew ? Math.max(now + 20000, lastTs + 2 * tfMs + CLOSE_GRACE_MS) : now + RETRY_MS);

    // First look after arming: remember where we are, fire only on later crosses.
    const hits = row.last_candle_ts == null ? [] : findCrosses(done, L, R, cfg.op, row.last_candle_ts);
    patch(db, id, { last_candle_ts: lastTs, snapshot: J(snapshot), error: null, checked_at: now });
    if (hits.length && isSpread(cfg)) {
      // Candle triggers trade only in NSE hours; a cross outside hours waits (judged again later).
      if (!nseOpen(now)) { patch(db, id, { last_candle_ts: row.last_candle_ts }); nextCheck.set(id, now + RETRY_MS); return getRow(db, id); }
      trade(getRow(db, id), cfg, { ...hits[0], ts: hits[0].ts }, now);
      return getRow(db, id);
    }
    if (hits.length) {
      const hit = hits[0]; // the first candle that met it
      patch(db, id, { state: 'ringing', fired: J(hit), fired_at: now, sent_count: 0, last_sent_at: null, updated_at: now });
      logEvent(db, id, 'fired', `${row.name}: ${firedText(cfg, hit)} at ${timeIST(hit.ts, now)} (close ${num(hit.close)})`, now);
      await deliver(id, now, 0);
    }
    return getRow(db, id);
  }

  /** A strategy trigger: run it on the newest GIFT candles; it sends its own messages. */
  async function checkStrategy(row, cfg, session, now, fail) {
    const today = todayIST(now);
    const from = dayAdd(today, -25);
    const kc = kiteFor(session.access_token);
    const candles = async (token, { from: f = from, option = false } = {}) => {
      await ensureCandles(db, (tok, iv, a, b) => kc.getHistoricalData(tok, iv, a, b, false, option), { token, interval: '15minute', from: f, to: today, now });
      if (requestGapMs) await sleep(requestGapMs);
      return completedCandles(getCandles(db, { token, interval: '15minute', from: f, to: today }), '15minute', now);
    };
    let r;
    try {
      r = await checkDefA({
        db, row, cfg, candles, loadInstruments, now, from,
        notify: (html, pushMsg, opts) => notify(html, pushMsg, opts),
        logEvent: (kind, message) => logEvent(db, row.id, kind, message, now),
      });
    } catch (e) { return fail(`Kite: ${e.message}`); }
    if (r.lastTs == null) return fail(r.error || 'Not ready yet', 10 * 60000);
    const isNew = row.last_candle_ts == null || r.lastTs > row.last_candle_ts;
    patch(db, row.id, { last_candle_ts: r.lastTs, snapshot: J(r.snapshot), error: r.error || null, checked_at: now });
    nextCheck.set(row.id, isNew ? Math.max(now + 20000, r.lastTs + 2 * 15 * 60000 + CLOSE_GRACE_MS) : now + 2 * RETRY_MS);
    return getRow(db, row.id);
  }

  async function loginNotice(now) {
    if (loadKiteSession(db, now)) return;
    if (istMinutes(now) < 6 * 60 + 15) return; // Kite tokens die at 06:00; give a moment
    const day = todayIST(now);
    if (getMeta(db, 'alerts_login_notice') === day) return;
    const armed = db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE state = 'armed'").get().n;
    if (!armed) return;
    setMeta(db, 'alerts_login_notice', day);
    const text = `Alerts are waiting: log in to Kite in GoodBuck so ${armed} alert${armed > 1 ? 's' : ''} can watch the market today.`;
    await notify(text, { title: 'Log in to Kite', body: text, tag: 'login' }, { silent: true });
  }

  /** Rebuild the price-alert index, keep the live feed subscribed to exactly those tokens. */
  let instCache = { at: 0, list: null };
  async function syncLive(now = Date.now()) {
    const session = loadKiteSession(db, now);
    const today = todayIST(now);
    const next = new Map();
    const rows = db.prepare("SELECT * FROM alerts WHERE state = 'armed'").all().filter((r) => watchOf(P(r.config)) === 'price');
    for (const row of rows) {
      const cfg = P(row.config);
      const exp = cfg.target.expiry;
      if (exp && (exp < today || (exp === today && istMinutes(now) >= 15 * 60 + 30))) {
        patch(db, row.id, { state: 'off', error: null, updated_at: now });
        logEvent(db, row.id, 'off', `${row.name}: turned off, the contract expired on ${exp}`, now);
        continue;
      }
      let token = cfg.target.token;
      if (cfg.target.kind === 'option') {
        try {
          if (!instCache.list || now - instCache.at > 3600000) instCache = { at: now, list: await loadInstruments() };
          const c = resolveOption(instCache.list, cfg.target, now);
          if (!c) continue;
          if (row.contract !== J(c)) patch(db, row.id, { contract: J(c) });
          token = c.token;
        } catch { continue; }
      }
      const list = next.get(token) || [];
      list.push({ id: row.id, op: cfg.op, value: cfg.value, key: `${row.id}:${row.updated_at}`, spread: isSpread(cfg) });
      next.set(token, list);
    }
    priceIndex = next;
    const keys = new Set([...next.values()].flat().map((x) => x.key));
    for (const k of lastSeen.keys()) if (!keys.has(k)) lastSeen.delete(k);
    if (feed) feed.sync(session?.access_token || null, [...next.keys()], 'alerts');
    // Say why an alert can't watch yet (only write when it changes).
    const st = feed ? feed.status() : { connected: false, error: 'Live prices are not available on this server' };
    const error = !session ? 'Waiting for Kite login' : st.connected ? null : (st.error || 'Connecting to live prices…');
    for (const row of rows) if (row.error !== error && priceIndex.size) patch(db, row.id, { error, checked_at: now });
  }

  /** One live LTP tick: fire any price alert on this token whose level it just reached. */
  function onPrice(token, ltp, now = Date.now()) {
    const list = priceIndex.get(Number(token));
    if (!list) return;
    const open = nseOpen(now);
    for (const a of list) {
      const seen = lastSeen.get(a.key);
      // Spread triggers sleep outside NSE hours, keeping the last in-hours price, so a move
      // through the level while closed counts at the first tick after the open.
      if (a.spread && !open && seen) continue;
      if (!seen) { lastSeen.set(a.key, { prev: ltp, savedAt: now }); patch(db, a.id, { snapshot: J({ ts: now, close: ltp }), error: null, checked_at: now }); continue; }
      const prev = seen.prev;
      seen.prev = ltp;
      const up = prev < a.value && ltp >= a.value;
      const down = prev > a.value && ltp <= a.value;
      const hit = (a.op === '>' && up) || (a.op === '<' && down) || (a.op === '=' && (up || down || ltp === a.value));
      if (!hit) {
        if (now - seen.savedAt >= 5000) { seen.savedAt = now; patch(db, a.id, { snapshot: J({ ts: now, close: ltp }), checked_at: now }); }
        continue;
      }
      const row = getRow(db, a.id);
      if (!row || row.state !== 'armed') continue; // turned off from Telegram since the last sync
      const cfg = P(row.config);
      const fired = { ts: now, close: ltp, prev, value: a.value, direction: up ? 'above' : down ? 'below' : 'touch' };
      if (isSpread(cfg)) {
        priceIndex.set(Number(token), priceIndex.get(Number(token)).filter((x) => x.id !== a.id));
        trade(row, cfg, fired, now);
        continue;
      }
      patch(db, a.id, { state: 'ringing', fired: J(fired), fired_at: now, snapshot: J({ ts: now, close: ltp }), sent_count: 0, last_sent_at: null, error: null, updated_at: now });
      logEvent(db, a.id, 'fired', `${row.name}: ${firedText(cfg, fired)} at ${timeSecIST(now)} (LTP ${num(ltp)})`, now);
      priceIndex.set(Number(token), priceIndex.get(Number(token)).filter((x) => x.id !== a.id));
      deliver(a.id, now, 0).catch((e) => log.error?.(`[ALERTS] deliver ${a.id}: ${e.message}`));
    }
  }

  async function tick(now = Date.now()) {
    if (running) return;
    running = true;
    try {
      await syncLive(now).catch((e) => log.error?.(`[ALERTS] live sync: ${e.message}`));
      for (const row of db.prepare("SELECT * FROM alerts WHERE state = 'ringing'").all()) {
        const every = P(row.config).repeatMin * 60000;
        if (row.last_sent_at == null || now - row.last_sent_at >= every) await deliver(row.id, now, row.sent_count);
      }
      await loginNotice(now);
      for (const row of db.prepare("SELECT id, config FROM alerts WHERE state = 'armed' ORDER BY created_at").all()) {
        if (watchOf(P(row.config)) === 'price' || (nextCheck.get(row.id) || 0) > now) continue;
        try { await check(row.id, now); } catch (e) { log.error?.(`[ALERTS] ${row.id}: ${e.message}`); nextCheck.set(row.id, now + RETRY_MS); }
        await sleep(requestGapMs);
      }
    } finally {
      running = false;
    }
  }

  return {
    tick,
    check,
    deliver,
    notify,
    onPrice,
    syncLive,
    checkSoon: (id) => { nextCheck.delete(id); syncLive().catch(() => {}); },
    start(everyMs = 15000) {
      if (timer) return;
      timer = setInterval(() => tick().catch((e) => log.error?.(`[ALERTS] tick: ${e.message}`)), everyMs);
      timer.unref?.();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}

// Telegram button / commands
export function telegramHooks(db) {
  return {
    onTurnOff: async (id) => {
      const row = setAlertState(db, id, false);
      return row ? `Turned off: ${row.name}` : null;
    },
    onOffAll: async () => {
      const rows = db.prepare("SELECT id, name FROM alerts WHERE state = 'ringing'").all();
      rows.forEach((r) => setAlertState(db, r.id, false));
      return rows.length ? `Turned off ${rows.length} ringing alert${rows.length > 1 ? 's' : ''}.` : 'Nothing is ringing.';
    },
    onStatus: async () => {
      const rows = db.prepare('SELECT * FROM alerts ORDER BY created_at').all().map((r) => toPublic(r));
      if (!rows.length) return 'No alerts yet.';
      const mark = { armed: '🟢 watching', ringing: '🔔 ringing', off: '⚪ off' };
      return rows.map((a) => `${mark[a.state]} · ${escapeHtml(a.name)}${a.error ? ` <i>(${escapeHtml(a.error)})</i>` : ''}`).join('\n');
    },
  };
}

// ---------- HTTP ----------

export function alertsRouter(db, { verifyToken, engine, telegram, telegramApi, push = null, loadInstruments = null }) {
  const r = express.Router();

  // "Turn off" on a desktop notification: the browser's service worker can't send
  // the Kite login, so the push carries a signature for that one alert instead.
  r.post('/push/off', (req, res) => {
    const { id, sig } = req.body || {};
    if (!id || !checkOffSignature(db, String(id), sig)) return res.status(403).json({ error: 'Not allowed' });
    const row = setAlertState(db, String(id), false);
    if (!row) return res.status(404).json({ error: 'Alert not found' });
    res.json({ ok: true, name: row.name });
  });

  r.use(requireSession(db, verifyToken));
  const { publicTelegramConfig, saveTelegramConfig } = telegramApi;

  r.get('/meta', (req, res) => res.json({
    timeframes: Object.keys(ALERT_TIMEFRAMES).map((key) => ({ key, label: tfLabel(key) })),
    ops: OPS, indicators: INDICATOR_TYPES, underlyings: OPTION_UNDERLYINGS, giftNifty: GIFT_NIFTY,
    strategies: Object.entries(STRATEGIES).map(([key, label]) => ({ key, label })), riskDefault: RISK_DEFAULT,
  }));

  // Before the /:id routes so '/telegram' isn't taken for an alert id.
  r.get('/telegram', (req, res) => res.json(publicTelegramConfig(db)));
  r.put('/telegram', (req, res) => {
    const { botToken, chatId } = req.body || {};
    if (botToken !== undefined && botToken !== '' && !/^\d+:[\w-]{20,}$/.test(String(botToken).trim())) {
      return res.status(400).json({ error: 'That does not look like a bot token (it should look like 123456:ABC-...)' });
    }
    saveTelegramConfig(db, { botToken: botToken === '' ? undefined : botToken, chatId });
    res.json(publicTelegramConfig(db));
  });
  r.post('/telegram/test', async (req, res) => {
    try {
      await telegram.send('✅ GoodBuck alerts will arrive here.');
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // Desktop notifications (Web Push)
  r.get('/push', (req, res) => res.json({ publicKey: vapidKeys(db).publicKey, devices: push ? push.count() : 0, thisDevice: hasSubscription(db, req.query.endpoint) }));
  r.post('/push/subscribe', (req, res) => {
    const sub = req.body?.subscription;
    if (!validSubscription(sub)) return res.status(400).json({ error: 'The browser did not give a valid subscription' });
    const host = req.get('x-forwarded-host') || req.get('host');
    const proto = req.get('x-forwarded-proto') || req.protocol;
    saveSubscription(db, sub, { userAgent: req.get('user-agent'), subject: host && proto === 'https' ? `https://${host}` : '' });
    res.json({ ok: true, devices: push ? push.count() : 1 });
  });
  r.post('/push/unsubscribe', (req, res) => { removeSubscription(db, req.body?.endpoint); res.json({ ok: true, devices: push ? push.count() : 0 }); });
  r.post('/push/test', async (req, res) => {
    try {
      if (!push) throw new Error('Desktop notifications are not available on this server');
      await push.send({ title: '✅ GoodBuck alerts', body: 'Desktop notifications will arrive here.', tag: 'test' });
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // Kite-style search over every instrument (indices, all option expiries, futures, stocks).
  r.get('/instruments', async (req, res) => {
    if (!loadInstruments) return res.status(503).json({ error: 'Instrument search is not available' });
    try {
      res.json(searchInstruments(await loadInstruments(), req.query.q));
    } catch (e) {
      res.status(503).json({ error: `Could not load Kite instruments (${e.message}). Log in to Kite and try again.` });
    }
  });

  r.get('/', (req, res) => res.json(db.prepare('SELECT * FROM alerts ORDER BY created_at').all().map((x) => toPublic(x))));

  r.get('/events', (req, res) => {
    const limit = Math.min(200, Number(req.query.limit) || 50);
    res.json(db.prepare('SELECT * FROM alert_events ORDER BY created_at DESC, id DESC LIMIT ?').all(limit));
  });

  r.post('/', (req, res) => {
    const { errors, value } = validateAlert(req.body);
    if (errors.length) return res.status(400).json({ error: 'Check the highlighted fields', errors });
    const id = crypto.randomUUID();
    const now = Date.now();
    db.prepare('INSERT INTO alerts (id, name, config, state, sent_count, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
      .run(id, value.name, J(value.config), req.body.enabled === false ? 'off' : 'armed', now, now);
    logEvent(db, id, 'created', `${value.name}: created`, now);
    res.status(201).json(toPublic(getRow(db, id)));
  });

  r.put('/:id', (req, res) => {
    const row = getRow(db, req.params.id);
    if (!row) return res.status(404).json({ error: 'Alert not found' });
    const { errors, value } = validateAlert(req.body);
    if (errors.length) return res.status(400).json({ error: 'Check the highlighted fields', errors });
    const now = Date.now();
    const changed = J(value.config) !== row.config;
    patch(db, row.id, { name: value.name, config: J(value.config), updated_at: now, ...(changed && row.state !== 'off' ? { ...ARM, contract: null } : {}) });
    engine.checkSoon(row.id);
    res.json(toPublic(getRow(db, row.id)));
  });

  r.delete('/:id', (req, res) => {
    const row = getRow(db, req.params.id);
    if (!row) return res.status(404).json({ error: 'Alert not found' });
    db.prepare('DELETE FROM alerts WHERE id = ?').run(row.id);
    logEvent(db, null, 'deleted', `${row.name}: deleted`);
    res.status(204).end();
  });

  r.post('/:id/on', (req, res) => {
    const row = setAlertState(db, req.params.id, true);
    if (!row) return res.status(404).json({ error: 'Alert not found' });
    engine.checkSoon(row.id);
    res.json(toPublic(row));
  });

  r.post('/:id/off', (req, res) => {
    const row = setAlertState(db, req.params.id, false);
    if (!row) return res.status(404).json({ error: 'Alert not found' });
    res.json(toPublic(row));
  });

  // Fetch candles now and show where the two lines are (doesn't change on/off).
  r.post('/:id/check', async (req, res) => {
    const row = getRow(db, req.params.id);
    if (!row) return res.status(404).json({ error: 'Alert not found' });
    if (row.state !== 'armed') return res.json(toPublic(row));
    try { res.json(toPublic(await engine.check(row.id))); } catch (e) { res.status(500).json({ error: e.message }); }
  });

  return r;
}
