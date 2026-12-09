// /api/alerts - crossover alerts on any instrument or an auto-rolling option.
//
// An alert compares two lines (HMA or SMA, any periods) on one instrument and
// timeframe, e.g. GIFT NIFTY 15m HMA 50 > HMA 130, or NIFTY 26500 CE 5m HMA 50 > SMA 200.
//   '>'  fires when the left line crosses above the right line
//   '<'  fires when it crosses below
//   '='  fires on a cross either way
// Crosses are judged on completed candles only. When one fires the alert starts
// ringing: Telegram gets it again every `repeatMin` minutes until it is turned
// off (in the app, with the button under the Telegram message, or /off).
// Turning it back on re-arms it from the next candle; a cross that happened
// while it was off doesn't fire.
//
// An option target ({ underlying, strike, type }) always watches the nearest
// expiry and rolls to the next one after the expiry day's close.

import express from 'express';
import crypto from 'node:crypto';
import { requireSession } from './strategies.js';
import { loadKiteSession } from './kiteSession.js';
import { ensureCandles, getCandles, todayIST } from './candles.js';
import { computeTrendSeries, trendWarmup, INDICATOR_TYPES } from './strategy/indicators.js';
import { getMeta, setMeta } from './db/index.js';
import { escapeHtml } from './telegram.js';

export const ALERT_TIMEFRAMES = { minute: 1, '3minute': 3, '5minute': 5, '10minute': 10, '15minute': 15, '30minute': 30, '60minute': 60 };
export const OPS = ['>', '<', '='];
export const OPTION_UNDERLYINGS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'];
export const GIFT_NIFTY = { kind: 'instrument', token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' };

const LINE = { hma: 'HMA', sma: 'SMA' };
const OP_WORDS = { '>': 'crosses above', '<': 'crosses below', '=': 'crosses' };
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
export const ruleText = (c) => `${lineText(c.left)} ${OP_WORDS[c.op]} ${lineText(c.right)}`;
export function targetText(t, contract) {
  if (t.kind === 'option') return `${t.underlying} ${t.strike} ${t.type}${contract?.symbol ? ` (${contract.symbol})` : ''}`;
  return t.symbol === 'GIFTNIFTY' ? 'GIFT NIFTY' : t.symbol;
}

export function validateAlert(input = {}) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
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
  } else err('target', 'Pick an instrument or an option');

  const timeframe = input.timeframe || '15minute';
  if (!ALERT_TIMEFRAMES[timeframe]) err('timeframe', 'Pick a timeframe');
  const line = (l = {}, field) => {
    const period = Number(l.period);
    if (!INDICATOR_TYPES.includes(l.type)) err(`${field}.type`, 'Pick HMA or SMA');
    if (!Number.isInteger(period) || period < 2 || period > 500) err(`${field}.period`, 'Period must be a whole number from 2 to 500');
    return { type: l.type, period };
  };
  const left = line(input.left, 'left');
  const right = line(input.right, 'right');
  if (left.type === right.type && left.period === right.period) err('right.period', 'The two lines are the same');
  const op = input.op;
  if (!OPS.includes(op)) err('op', 'Pick >, < or =');
  const repeatMin = input.repeatMin === undefined || input.repeatMin === '' ? 5 : Number(input.repeatMin);
  if (!Number.isInteger(repeatMin) || repeatMin < 1 || repeatMin > 120) err('repeatMin', 'Repeat every 1 to 120 minutes');

  const config = { target, timeframe, left, op, right, repeatMin };
  const name = String(input.name || '').trim().slice(0, 80)
    || (target && !errors.length ? `${targetText(target)} ${tfLabel(timeframe)}: ${ruleText(config)}` : '');
  return { errors, value: { name, config } };
}

// ---------- pure helpers (tested) ----------

/** Calendar days of history to load so both lines are warmed up. */
export function lookbackDays({ timeframe, left, right }) {
  const bars = Math.max(trendWarmup(left.type, left.period), trendWarmup(right.type, right.period)) + 5;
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

// ---------- storage ----------

const J = (v) => (v == null ? null : JSON.stringify(v));
const P = (v) => (v == null ? null : JSON.parse(v));

export function toPublic(row, now = Date.now()) {
  if (!row) return null;
  const config = P(row.config);
  const contract = P(row.contract);
  return {
    id: row.id, name: row.name, config, state: row.state, contract,
    target: targetText(config.target, contract), rule: ruleText(config), timeframeLabel: tfLabel(config.timeframe),
    lastCandleTs: row.last_candle_ts, snapshot: P(row.snapshot), fired: P(row.fired),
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

export function alertMessage(row, { reminder = 0 } = {}) {
  const c = P(row.config);
  const f = P(row.fired);
  const contract = P(row.contract);
  const head = reminder ? `⏰ <b>Reminder ${reminder}</b> · ` : '🔔 ';
  const crossed = `${lineText(c.left)} crossed ${f.direction} ${lineText(c.right)}`;
  return [
    `${head}<b>${escapeHtml(targetText(c.target, contract))} · ${tfLabel(c.timeframe)}</b>`,
    escapeHtml(crossed),
    `Candle ${timeIST(f.ts)} IST · close ${num(f.close)}`,
    `${lineText(c.left)}: ${num(f.left)} · ${lineText(c.right)}: ${num(f.right)}`,
    `<i>Repeats every ${c.repeatMin} min until you turn it off.</i>`,
  ].join('\n');
}

/**
 * @param {object} db
 * @param {object} deps
 *   kiteFor(accessToken) => KiteConnect-like { getHistoricalData }
 *   loadInstruments() => Promise<Kite instrument rows>   (only for option targets)
 *   telegram: { send(text, { alertId, silent }) }
 */
export function createAlertEngine(db, { kiteFor, loadInstruments, telegram, log = console } = {}) {
  const nextCheck = new Map(); // alert id -> epoch ms
  let running = false;
  let timer = null;

  async function deliver(id, now, reminder) {
    const row = getRow(db, id);
    try {
      await telegram.send(alertMessage(row, { reminder }), { alertId: id });
      patch(db, id, { last_sent_at: now, sent_count: row.sent_count + 1, error: null });
    } catch (e) {
      // Still ringing in the app; the next tick tries Telegram again.
      patch(db, id, { last_sent_at: now, error: `Telegram: ${e.message}` });
    }
  }

  /** Fetch candles and judge the newest completed ones. Returns the fresh row. */
  async function check(id, now = Date.now()) {
    let row = getRow(db, id);
    if (!row || row.state !== 'armed') return row;
    const cfg = P(row.config);
    const fail = (message, retry = RETRY_MS) => {
      if (message !== row.error) logEvent(db, id, 'error', `${row.name}: ${message}`, now);
      patch(db, id, { error: message, checked_at: now });
      nextCheck.set(id, now + retry);
      return getRow(db, id);
    };

    const session = loadKiteSession(db, now);
    if (!session) return fail('Waiting for Kite login', NO_LOGIN_RETRY_MS);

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

    const today = todayIST(now);
    const from = dayAdd(today, -lookbackDays(cfg));
    const isOption = cfg.target.kind === 'option';
    try {
      const kc = kiteFor(session.access_token);
      await ensureCandles(db, (tok, iv, f, t) => kc.getHistoricalData(tok, iv, f, t, false, isOption), { token: contract.token, interval: cfg.timeframe, from, to: today, now });
    } catch (e) {
      return fail(`Kite: ${e.message}`);
    }
    const done = completedCandles(getCandles(db, { token: contract.token, interval: cfg.timeframe, from, to: today }), cfg.timeframe, now);
    const L = computeTrendSeries(done, cfg.left.type, cfg.left.period);
    const R = computeTrendSeries(done, cfg.right.type, cfg.right.period);
    const last = done.length - 1;
    if (last < 1 || L[last] == null || R[last] == null) {
      const need = Math.max(trendWarmup(cfg.left.type, cfg.left.period), trendWarmup(cfg.right.type, cfg.right.period));
      return fail(`Not enough history yet: ${done.length} of ${need} candles`, 10 * 60000);
    }

    const lastTs = done[last].time;
    const snapshot = { ts: lastTs, close: done[last].close, left: L[last], right: R[last] };
    const tfMs = ALERT_TIMEFRAMES[cfg.timeframe] * 60000;
    const isNew = row.last_candle_ts == null || lastTs > row.last_candle_ts;
    nextCheck.set(id, isNew ? Math.max(now + 20000, lastTs + 2 * tfMs + CLOSE_GRACE_MS) : now + RETRY_MS);

    // First look after arming: remember where we are, fire only on later crosses.
    const crosses = row.last_candle_ts == null ? [] : findCrosses(done, L, R, cfg.op, row.last_candle_ts);
    patch(db, id, { last_candle_ts: lastTs, snapshot: J(snapshot), error: null, checked_at: now });
    if (crosses.length) {
      const hit = crosses[crosses.length - 1];
      patch(db, id, { state: 'ringing', fired: J(hit), fired_at: now, sent_count: 0, last_sent_at: null, updated_at: now });
      logEvent(db, id, 'fired', `${row.name}: ${lineText(cfg.left)} crossed ${hit.direction} ${lineText(cfg.right)} at ${timeIST(hit.ts, now)} (close ${num(hit.close)})`, now);
      await deliver(id, now, 0);
    }
    return getRow(db, id);
  }

  async function loginNotice(now) {
    if (loadKiteSession(db, now)) return;
    if (istMinutes(now) < 6 * 60 + 15) return; // Kite tokens die at 06:00; give a moment
    const day = todayIST(now);
    if (getMeta(db, 'alerts_login_notice') === day) return;
    const armed = db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE state = 'armed'").get().n;
    if (!armed) return;
    setMeta(db, 'alerts_login_notice', day);
    await telegram.send(`Alerts are waiting: log in to Kite in GoodBuck so ${armed} alert${armed > 1 ? 's' : ''} can watch the market today.`, { silent: true }).catch(() => {});
  }

  async function tick(now = Date.now()) {
    if (running) return;
    running = true;
    try {
      for (const row of db.prepare("SELECT * FROM alerts WHERE state = 'ringing'").all()) {
        const every = P(row.config).repeatMin * 60000;
        if (row.last_sent_at == null || now - row.last_sent_at >= every) await deliver(row.id, now, row.sent_count);
      }
      await loginNotice(now);
      for (const row of db.prepare("SELECT id FROM alerts WHERE state = 'armed' ORDER BY created_at").all()) {
        if ((nextCheck.get(row.id) || 0) > now) continue;
        try { await check(row.id, now); } catch (e) { log.error?.(`[ALERTS] ${row.id}: ${e.message}`); nextCheck.set(row.id, now + RETRY_MS); }
        await sleep(REQUEST_GAP_MS);
      }
    } finally {
      running = false;
    }
  }

  return {
    tick,
    check,
    deliver,
    checkSoon: (id) => nextCheck.delete(id),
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

export function alertsRouter(db, { verifyToken, engine, telegram, telegramApi }) {
  const r = express.Router();
  r.use(requireSession(db, verifyToken));
  const { publicTelegramConfig, saveTelegramConfig } = telegramApi;

  r.get('/meta', (req, res) => res.json({
    timeframes: Object.keys(ALERT_TIMEFRAMES).map((key) => ({ key, label: tfLabel(key) })),
    ops: OPS, indicators: INDICATOR_TYPES, underlyings: OPTION_UNDERLYINGS, giftNifty: GIFT_NIFTY,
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
