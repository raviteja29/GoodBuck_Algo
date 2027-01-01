// Phase 3: the live signal engine.
//
// Every strategy switched On runs on the server through the SAME Cross Pullback
// code as the backtest (strategy/rules/crossPullback.js), so a live signal is
// exactly what the backtest would have recorded.
//
//  1. Live bars: at each candle close the official Kite candle is fetched and
//     saved (the same `candles` table backtests read). Ticks from the live price
//     feed build the forming candle in between.
//  2. Run: on every new closed candle each strategy is re-run over recent saved
//     history. New crosses, entries and exits since the last run become signals.
//  3. Touch alerts: after each run the engine knows the prices that matter in the
//     forming candle (the first-touch / re-entry price, the open trade's stop and
//     target). The first tick that reaches one sends an alert at once.
//  4. Confirmed alerts: the next candle close says what the strategy actually did.
//  5. Every alert is saved in `signals`.
//
// The engine keeps no trade state of its own: it rebuilds everything from saved
// candles on each run, so a restart or a deploy loses nothing.

import { runCrossPullback } from './strategy/rules/crossPullback.js';
import { runPriceActionHma } from './strategy/rules/priceActionHma.js';
import { createOptionStore } from './optionStore.js';
import { liveLineAt, liveMeetingPrice } from './strategy/indicators.js';
import { sideConfig } from './strategy/config.js';
import express from 'express';
import { listStrategies, requireSession } from './strategies.js';
import { ensureCandles, getCandles, todayIST } from './candles.js';
import { warmupDays } from './backtests.js';
import { loadKiteSession } from './kiteSession.js';
import { getMeta, setMeta } from './db/index.js';
import { notifyChannels } from './alerts.js';
import { escapeHtml } from './telegram.js';

const IST_MS = 330 * 60000;
const DAY_MS = 86400000;
const TICK_MS = 5000;            // scheduler beat
const GRACE_MS = 5000;           // let Kite settle a candle before asking for it
const RETRY_LIVE_MS = 20000;     // market is live but the candle isn't there yet
const RETRY_QUIET_MS = 5 * 60000; // no ticks: market closed / holiday
const NO_LOGIN_MS = 60000;
const NOTIFY_WINDOW_MS = 30 * 60000; // older events (catch-up after downtime) are saved but not sent
const EXTRA_DAYS = 45;           // history before the warmup, so the previous cross (the stop) is known
const BASELINE_KEY = 'live_baseline';
export const LIVE_TYPES = ['hma-cross-pullback', 'price-action-hma'];
export const GIFT_TOKEN = 291849;
const QUOTE_BAR_MS = 15 * 60000;

const tfMinutes = (tf) => (tf === 'minute' ? 1 : Number(String(tf).replace('minute', '')) || 15);
const istMinutes = (ms) => Math.floor((((ms + IST_MS) % DAY_MS) + DAY_MS) % DAY_MS / 60000);
const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const dayAdd = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
export const num = (v) => (Number.isFinite(v) ? v.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '-');
const hhmm = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
const hhmmss = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(ms));
const SIDE = { short: 'Short', long: 'Long' };
const LINE = { hma: 'HMA', sma: 'SMA' };

/** Candles the engine may use: only closed ones (Kite also returns the forming candle). */
export const closedOnly = (candles, barMs, now) => candles.filter((c) => c.time + barMs <= now);

/** In trading hours [start, end) on the IST clock. */
export const inHours = (config, ts) => {
  const m = istMinutes(ts);
  return m >= toMinutes(config.session.start) && m < toMinutes(config.session.end || '15:30');
};

/**
 * Run one strategy over closed candles and describe where it stands now.
 * @returns {{ events:Array, state:object, watch:Array, lastBarTs:number }}
 */
export function evaluate({ candles, config, from, to, executionCandles = null, optionStore = null }) {
  const barMs = tfMinutes(config.timeframe) * 60000;
  if (config.type === 'price-action-hma') {
    const { trades, bars } = runPriceActionHma({ candles, from, to, config, executionCandles, optionStore });
    const lastBar = bars.at(-1);
    if (!lastBar) return { events: [], state: { phase: 'no-data' }, watch: [], lastBarTs: null };
    const events = [];
    for (const t of trades) {
      events.push({ key: `entry:${t.side}:${t.entryTs}`, kind: 'entry', side: t.side, barTs: t.entryTs, trade: t });
      if (t.exitReason !== 'end of test') {
        events.push({ key: `exit:${t.side}:${t.entryTs}`, kind: 'exit', side: t.side, barTs: t.exitTs, trade: t });
      }
    }
    const open = trades.filter((t) => t.exitReason === 'end of test');
    const watch = [];
    for (const t of open) {
      const against = t.side === 'short' ? 'up' : 'down';
      const towards = t.side === 'short' ? 'down' : 'up';
      if (Number.isFinite(t.stop)) watch.push({ kind: 'stop', side: t.side, price: t.stop, dir: against, entryTs: t.entryTs });
      if (Number.isFinite(t.target)) watch.push({ kind: 'target', side: t.side, price: t.target, dir: towards, entryTs: t.entryTs });
    }
    return {
      events,
      state: {
        phase: open.length ? 'in-trade' : 'scanning-pa',
        lastClose: lastBar.close,
        open: open.map((t) => ({ side: t.side, entryTs: t.entryTs, entry: t.entryPrice, stop: t.stop, target: Number.isFinite(t.target) ? t.target : null, points: t.points, setupName: t.setupName, spreadLegs: t.spreadLegs, flipped: !!t.flipped })),
        pending: null,
        armed: null,
      },
      watch,
      lastBarTs: lastBar.ts,
      formingTs: lastBar.ts + barMs,
    };
  }
  const { trades, setups, series, bars } = runCrossPullback({ candles, from, to, config });
  const lastBar = bars.at(-1);
  if (!lastBar) return { events: [], state: { phase: 'no-data' }, watch: [], lastBarTs: null };

  // --- events, each with a stable key so a re-run never repeats one ---
  const events = [];
  for (const s of setups) {
    events.push({ key: `cross:${s.side}:${s.crossTs}`, kind: 'cross', side: s.side, barTs: s.crossTs, stop: r2(s.stop) });
  }
  for (const t of trades) {
    events.push({ key: `entry:${t.side}:${t.entryTs}`, kind: 'entry', side: t.side, barTs: t.entryTs, trade: t });
    if (t.exitReason !== 'end of test') events.push({ key: `exit:${t.side}:${t.entryTs}`, kind: 'exit', side: t.side, barTs: t.exitTs, trade: t });
  }

  // --- where it stands ---
  const open = trades.filter((t) => t.exitReason === 'end of test');
  const live = setups.filter((s) => !s.dead);
  const pending = [...live].reverse().find((s) => s.phase === 'first') || null;
  const armed = [...live].reverse().find((s) => s.phase === 'armed') || null;

  // --- prices to watch in the forming candle ---
  const formingTs = lastBar.ts + barMs;
  const watch = [];
  const closes = bars.map((b) => b.close);
  if (pending) {
    // The first touch counts only while the fast line slopes the setup's way (judged on closed candles).
    const sc = sideConfig(config, pending.side);
    const fast = pending.side === 'short' && series.shortFast ? series.shortFast : series.fast;
    const n = bars.length;
    const sloping = n >= 2 && Number.isFinite(fast[n - 1]) && Number.isFinite(fast[n - 2])
      && (pending.side === 'short' ? fast[n - 1] < fast[n - 2] : fast[n - 1] > fast[n - 2]);
    const line = sloping ? liveLineAt([...closes, closes.at(-1)], sc.trend.fastType || 'hma', sc.trend.fastPeriod, n) : null;
    const meet = line ? liveMeetingPrice(line) : null;
    const valid = Number.isFinite(meet) && (pending.side === 'short' ? meet < pending.stop : meet > pending.stop);
    if (valid) {
      watch.push({ kind: 'first-touch', side: pending.side, price: r2(meet), dir: pending.side === 'short' ? 'up' : 'down', stop: r2(pending.stop), setupTs: pending.crossTs, line: `${LINE[sc.trend.fastType || 'hma']} ${sc.trend.fastPeriod}` });
    }
  }
  const openSides = new Set(open.map((t) => t.side));
  if (armed && !openSides.has(armed.side) && (armed.firstPending || sideConfig(config, armed.side).reentry)) {
    watch.push({ kind: armed.firstPending ? 'first-entry' : 're-entry', side: armed.side, price: r2(armed.touch), dir: armed.side === 'short' ? 'up' : 'down', stop: r2(armed.stop), setupTs: armed.crossTs });
  }
  for (const t of open) {
    const against = t.side === 'short' ? 'up' : 'down';
    const towards = t.side === 'short' ? 'down' : 'up';
    if (Number.isFinite(t.stop)) watch.push({ kind: 'stop', side: t.side, price: t.stop, dir: against, entryTs: t.entryTs });
    if (Number.isFinite(t.redCandleLevel)) watch.push({ kind: 'red-candle', side: t.side, price: t.redCandleLevel, dir: against, entryTs: t.entryTs });
    if (Number.isFinite(t.target)) watch.push({ kind: 'target', side: t.side, price: t.target, dir: towards, entryTs: t.entryTs });
  }

  let phase = 'waiting-cross';
  if (open.length) phase = 'in-trade';
  else if (armed) phase = 'armed';
  else if (pending) phase = 'waiting-touch';
  const state = {
    phase,
    lastClose: lastBar.close,
    open: open.map((t) => ({ side: t.side, entryTs: t.entryTs, entry: t.entryPrice, stop: t.stop, target: Number.isFinite(t.target) ? t.target : null, points: t.rawPoints, setupName: t.setupName })),
    pending: pending && { side: pending.side, crossTs: pending.crossTs, stop: r2(pending.stop) },
    armed: armed && { side: armed.side, crossTs: armed.crossTs, touch: r2(armed.touch), stop: r2(armed.stop), target: r2(armed.target), firstPending: !!armed.firstPending },
  };
  return { events, state, watch, lastBarTs: lastBar.ts, formingTs };
}

// ---------- messages ----------

const head = (s, text) => `<b>${escapeHtml(s.name)}</b> · ${text}`;
const instrumentName = (config) => (config.instrument?.symbol === 'GIFTNIFTY' ? 'GIFT NIFTY' : config.instrument?.symbol || 'Price');

export function eventMessage(strategy, ev, { barMs }) {
  const c = strategy.config;
  const sym = instrumentName(c);
  const sc = sideConfig(c, ev.side);
  const fast = `${LINE[sc.trend.fastType || 'hma']} ${sc.trend.fastPeriod}`;
  const slow = `${LINE[sc.trend.slowType || 'hma']} ${sc.trend.slowPeriod}`;
  const closeAt = hhmm(ev.barTs + barMs);
  if (ev.kind === 'cross') {
    const text = `New ${ev.side} setup: ${fast} crossed ${ev.side === 'short' ? 'below' : 'above'} ${slow} (candle closed ${closeAt} IST). Stop ${num(ev.stop)}. Waiting for price to touch ${fast}.`;
    return { title: `${strategy.name}: new ${ev.side} setup`, text, html: head(strategy, `🔔 New <b>${ev.side}</b> setup\n${escapeHtml(fast)} crossed ${ev.side === 'short' ? 'below' : 'above'} ${escapeHtml(slow)} · candle closed ${closeAt} IST\nStop ${num(ev.stop)} · waiting for price to touch ${escapeHtml(fast)}`) };
  }
  const t = ev.trade;
  if (ev.kind === 'entry') {
    const tgt = Number.isFinite(t.target) ? ` · Target ${num(t.target)}` : '';
    const legs = t.spreadLegs && c.instrumentMode !== 'index' ? ` · ${t.spreadLegs}` : '';
    const text = `${SIDE[t.side]} entered at ${num(t.entryPrice)} (${t.setupName}) · SL ${num(t.stop)}${tgt}${legs}. Confirmed at candle close ${closeAt} IST.`;
    return { title: `${strategy.name}: ${t.side} entered`, text, html: head(strategy, `✅ <b>${SIDE[t.side]} entered</b> · ${escapeHtml(sym)} ${num(t.entryPrice)}\n${escapeHtml(t.setupName)} · SL ${num(t.stop)}${tgt}${legs ? `\n<b>${escapeHtml(t.spreadLegs)}</b>` : ''}\nConfirmed at candle close ${closeAt} IST`) };
  }
  const pts = t.rawPoints;
  const sign = pts > 0 ? '+' : '';
  const text = `${SIDE[t.side]} closed at ${num(t.exitPrice)} (${t.exitReason}) · ${sign}${num(pts)} pts. Entered ${num(t.entryPrice)}.`;
  return { title: `${strategy.name}: ${t.side} closed (${t.exitReason})`, text, html: head(strategy, `${pts >= 0 ? '🟢' : '🔴'} <b>${SIDE[t.side]} closed</b> · ${escapeHtml(t.exitReason)}\nExit ${num(t.exitPrice)} · entry ${num(t.entryPrice)} · <b>${sign}${num(pts)} pts</b>\nCandle ${hhmm(ev.barTs)}–${closeAt} IST`) };
}

const WATCH_TEXT = {
  'first-touch': 'touched the first-touch level',
  'first-entry': 'is back at the touch level',
  're-entry': 'is back at the touch level (re-entry)',
  stop: 'reached the stop',
  'red-candle': 'passed the red-candle exit level',
  target: 'reached the target',
};

export function touchMessage(strategy, w, ltp, ts) {
  const sym = instrumentName(strategy.config);
  const hours = inHours(strategy.config, ts);
  let after;
  if (w.kind === 'first-touch' || w.kind === 'first-entry' || w.kind === 're-entry') {
    after = hours
      ? `${SIDE[w.side]} entry expected at ${num(w.price)} · SL ${num(w.stop)}. Confirming at candle close.`
      : `Outside trading hours (${strategy.config.session.start}–${strategy.config.session.end}): the level is kept and the trade is taken when price returns in trading hours.`;
  } else {
    const flip = w.kind === 'stop' && sideConfig(strategy.config, w.side).exits?.afterStop === 'flip';
    after = !hours ? 'Outside trading hours: the trade is handled at the next session open.'
      : flip ? `Flip to ${w.side === 'short' ? 'long' : 'short'} expected at ${num(w.price)}. Confirming at candle close.`
        : 'Confirming at candle close.';
  }
  const what = `${sym} ${WATCH_TEXT[w.kind]} ${num(w.price)}`;
  const text = `${what} (${SIDE[w.side]}). LTP ${num(ltp)} at ${hhmmss(ts)} IST. ${after}`;
  return { title: `${strategy.name}: ${w.kind === 'stop' ? 'stop' : w.kind === 'target' ? 'target' : 'touch'} ${num(w.price)}`, text, html: head(strategy, `⚡ <b>${escapeHtml(what)}</b> (${w.side})\nLTP ${num(ltp)} · ${hhmmss(ts)} IST\n${escapeHtml(after)}`) };
}

// ---------- signals table ----------

export function saveSignal(db, s) {
  const r = db.prepare(`INSERT OR IGNORE INTO signals (id, strategy_id, stage, side, instrument_token, price, stop, target, level, payload, ts, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(s.id, s.strategyId, s.stage, s.side ?? null, s.token ?? null, s.price ?? null, s.stop ?? null, s.target ?? null, s.level ?? null, JSON.stringify(s.payload ?? {}), s.ts, s.createdAt ?? Date.now());
  return r.changes > 0;
}

export function listSignals(db, { from = 0, to = Date.now() + DAY_MS, strategyId = null, limit = 200 } = {}) {
  const rows = strategyId
    ? db.prepare('SELECT * FROM signals WHERE strategy_id = ? AND ts BETWEEN ? AND ? ORDER BY ts DESC, created_at DESC LIMIT ?').all(strategyId, from, to, limit)
    : db.prepare('SELECT * FROM signals WHERE ts BETWEEN ? AND ? ORDER BY ts DESC, created_at DESC LIMIT ?').all(from, to, limit);
  return rows.map((r) => ({ id: r.id, strategyId: r.strategy_id, stage: r.stage, side: r.side, token: r.instrument_token, price: r.price, stop: r.stop, target: r.target, kind: r.level, ts: r.ts, createdAt: r.created_at, ...JSON.parse(r.payload || '{}') }));
}

// ---------- engine ----------

/**
 * @param {object} db
 * @param {object} deps
 *   kiteFor(accessToken) -> KiteConnect      fetchHistorical is built from it
 *   feed                                       shared live price feed (priceFeed.js)
 *   telegram, push                             delivery (alerts use the same)
 *   fetchHistoricalFor(session) (tests)        overrides kiteFor
 */
export function createLiveEngine(db, { kiteFor = null, fetchHistoricalFor = null, feed = null, telegram = null, push = null, trader = null, log = console, now: clock = () => Date.now() } = {}) {
  // Live quotes for the Live screen's chart: GIFT NIFTY always (while logged in), plus every strategy's instrument.
  const quotes = new Map();   // token -> { ltp, ts, bars: [{ ts, open, high, low, close }] } (15m candles from ticks, last few)
  const sources = new Map();  // `${token}:${tf}` -> { token, tf, barMs, nextFetchAt, lastTickAt, forming, lastBarTs, ltp }
  const runs = new Map();     // strategy id -> { strategy, state, watch, lastBarTs, formingTs, error, ranAt }
  const firing = new Set();
  let timer = null;
  let busy = false;
  let lastActiveIds = '';

  const fetcher = (session) => {
    if (fetchHistoricalFor) return fetchHistoricalFor(session);
    const kc = kiteFor(session.access_token);
    return (token, interval, f, t) => kc.getHistoricalData(token, interval, f, t, false, true);
  };
  const notify = (m, tag) => notifyChannels({ telegram, push }, m.html, { title: m.title, body: m.text, tag, url: '/#live' });

  const baselines = () => getMeta(db, BASELINE_KEY) || {};
  /** Events at or before the baseline candle are history, not news. Reset when the strategy is switched on or edited. */
  function baselineFor(s, lastBarTs) {
    const all = baselines();
    const b = all[s.id];
    if (b && b.updatedAt === s.updatedAt) return b.ts;
    all[s.id] = { ts: lastBarTs, updatedAt: s.updatedAt };
    setMeta(db, BASELINE_KEY, all);
    return lastBarTs;
  }

  const activeStrategies = () => listStrategies(db).filter((s) => s.status === 'active');

  function sourceFor(config) {
    const key = `${config.instrument.token}:${config.timeframe}`;
    if (!sources.has(key)) sources.set(key, { key, token: config.instrument.token, tf: config.timeframe, barMs: tfMinutes(config.timeframe) * 60000, nextFetchAt: 0, lastTickAt: 0, forming: null, lastBarTs: null, ltp: null });
    return sources.get(key);
  }

  async function runSource(src, strategies, session, now) {
    const today = todayIST(now);
    const maxWarm = Math.max(0, ...strategies.map((s) => warmupDays(s.config)));
    const loadFrom = dayAdd(today, -(maxWarm + EXTRA_DAYS));
    await ensureCandles(db, fetcher(session), { token: src.token, interval: src.tf, from: dayAdd(today, -7), to: today, now });
    const candles = closedOnly(getCandles(db, { token: src.token, interval: src.tf, from: loadFrom, to: today }), src.barMs, now);
    const hasPa = strategies.some((s) => s.config.type === 'price-action-hma');
    let executionCandles = null;
    let optionStore = null;
    if (hasPa) {
      try {
        await ensureCandles(db, fetcher(session), { token: 256265, interval: src.tf, from: dayAdd(today, -7), to: today, now });
        executionCandles = closedOnly(getCandles(db, { token: 256265, interval: src.tf, from: loadFrom, to: today }), src.barMs, now);
      } catch { /* fallback to signal candles if NIFTY 50 fetch fails */ }
      optionStore = createOptionStore(db);
    }
    const latest = candles.at(-1)?.time ?? null;
    const isNew = latest != null && latest !== src.lastBarTs;
    for (const s of strategies) {
      const prev = runs.get(s.id);
      if (!isNew && prev && prev.strategy.updatedAt === s.updatedAt && !prev.error) continue;
      try {
        const r = evaluate({
          candles,
          config: s.config,
          from: loadFrom,
          to: today,
          executionCandles: s.config.type === 'price-action-hma' ? executionCandles : null,
          optionStore: s.config.type === 'price-action-hma' ? optionStore : null,
        });
        const base = baselineFor(s, r.lastBarTs);
        const fresh = r.events.filter((e) => e.barTs > base).sort((a, b) => a.barTs - b.barTs || (a.kind === 'exit' ? -1 : 1));
        for (const ev of fresh) {
          const stage = ev.kind === 'exit' ? 'exit' : 'confirmed';
          const t = ev.trade;
          const m = eventMessage(s, ev, { barMs: src.barMs });
          const saved = saveSignal(db, {
            id: `${s.id}:${ev.key}`, strategyId: s.id, stage, side: ev.side, token: src.token,
            price: ev.kind === 'cross' ? null : ev.kind === 'exit' ? t.exitPrice : t.entryPrice,
            stop: ev.kind === 'cross' ? ev.stop : t.stop, target: t && Number.isFinite(t.target) ? t.target : null,
            level: ev.kind, ts: ev.barTs + src.barMs, createdAt: now,
            payload: { text: m.text, strategyName: s.name, ...(t ? { setupName: t.setupName, exitReason: ev.kind === 'exit' ? t.exitReason : undefined, points: ev.kind === 'exit' ? t.rawPoints : undefined, entryTs: t.entryTs } : {}) },
          });
          if (saved && ev.barTs + src.barMs >= now - NOTIFY_WINDOW_MS && s.config.alerts?.confirmed !== false) {
            const res = await notify(m, `live-${s.id}`);
            if (res.error) log.warn?.(`[LIVE] ${s.name}: ${res.error}`);
          }
        }
        runs.set(s.id, { strategy: s, state: r.state, watch: r.watch, lastBarTs: r.lastBarTs, formingTs: r.formingTs, error: null, ranAt: now, candles, from: loadFrom, src });
        // Trading: hold exactly the strategy's open trades as of this close (same as the backtest).
        if (trader?.wanted(s.id)) {
          const lastExit = fresh.filter((e) => e.kind === 'exit').at(-1);
          trader.reconcile(s, r.state.open, { reason: 'close', exitReason: lastExit?.trade?.exitReason });
        }
        // The candle closed a few seconds before this run: a level already passed in that time still alerts.
        const f = src.forming;
        if (f && f.ts === r.formingTs) {
          for (const w of r.watch) {
            if (w.dir === 'up' ? f.high >= w.price : f.low <= w.price) touch(s, w, src.ltp, now, f.ts, src.token);
          }
        }
      } catch (e) {
        log.warn?.(`[LIVE] ${s.name}: ${e.message}`);
        runs.set(s.id, { strategy: s, state: prev?.state || null, watch: [], lastBarTs: prev?.lastBarTs ?? null, error: e.message, ranAt: now });
      }
    }
    src.lastBarTs = latest;
    return isNew;
  }

  async function tick(now = clock()) {
    if (busy) return;
    busy = true;
    try {
      const all = activeStrategies();
      const supported = all.filter((s) => LIVE_TYPES.includes(s.config.type));
      for (const s of all) {
        if (!LIVE_TYPES.includes(s.config.type)) runs.set(s.id, { strategy: s, state: null, watch: [], error: 'Live runs support Cross Pullback strategies only', ranAt: now });
      }
      // Forget strategies that were switched off.
      const ids = new Set(all.map((s) => s.id));
      for (const id of [...runs.keys()]) if (!ids.has(id)) runs.delete(id);
      const idKey = supported.map((s) => `${s.id}@${s.updatedAt}`).sort().join(',');
      const changed = idKey !== lastActiveIds;
      lastActiveIds = idKey;

      // GIFT NIFTY 15m is kept fresh even with every strategy off: the Live screen's chart reads it.
      const bySource = new Map([[sourceFor({ instrument: { token: GIFT_TOKEN }, timeframe: '15minute' }).key, []]]);
      for (const s of supported) {
        const src = sourceFor(s.config);
        if (!bySource.has(src.key)) bySource.set(src.key, []);
        bySource.get(src.key).push(s);
      }
      for (const key of [...sources.keys()]) if (!bySource.has(key)) sources.delete(key);

      const session = loadKiteSession(db, now);
      if (feed) feed.sync(session?.access_token || null, [...new Set([GIFT_TOKEN, ...[...bySource.keys()].map((k) => sources.get(k).token), ...(trader ? trader.feedTokens() : [])])], 'live');
      if (!session) {
        for (const s of supported) {
          const prev = runs.get(s.id);
          runs.set(s.id, { ...(prev || { strategy: s, state: null, watch: [] }), strategy: s, watch: [], error: 'Waiting for Kite login' });
        }
        return;
      }

      for (const [key, strategies] of bySource) {
        const src = sources.get(key);
        const stale = strategies.some((s) => runs.get(s.id)?.strategy?.updatedAt !== s.updatedAt || runs.get(s.id)?.error);
        if (!changed && !stale && now < src.nextFetchAt) continue;
        try {
          const isNew = await runSource(src, strategies, session, now);
          if (isNew || src.lastBarTs == null) {
            src.nextFetchAt = (src.lastBarTs ?? now) + 2 * src.barMs + GRACE_MS;
            if (src.nextFetchAt <= now) src.nextFetchAt = now + (now - src.lastTickAt < 2 * 60000 ? RETRY_LIVE_MS : RETRY_QUIET_MS);
          } else {
            // The candle isn't there yet: retry soon while prices are moving, slowly when the market is shut.
            src.nextFetchAt = now + (now - src.lastTickAt < 2 * 60000 ? RETRY_LIVE_MS : RETRY_QUIET_MS);
          }
        } catch (e) {
          log.warn?.(`[LIVE] candles ${key}: ${e.message}`);
          for (const s of strategies) {
            const prev = runs.get(s.id);
            runs.set(s.id, { ...(prev || { state: null, watch: [] }), strategy: s, error: `Candles: ${e.message}`, ranAt: now });
          }
          src.nextFetchAt = now + 60000;
        }
      }
    } finally {
      busy = false;
    }
  }

  /** A live tick: update the forming candle and send touch alerts. */
  function onPrice(token, ltp, now = clock()) {
    const q = quotes.get(token) || { ltp: null, ts: null, bars: [] };
    q.ltp = ltp; q.ts = now;
    const qTs = Math.floor((now + IST_MS) / QUOTE_BAR_MS) * QUOTE_BAR_MS - IST_MS;
    const cur = q.bars.at(-1);
    if (!cur || cur.ts !== qTs) { q.bars.push({ ts: qTs, open: ltp, high: ltp, low: ltp, close: ltp }); if (q.bars.length > 4) q.bars.shift(); }
    else { cur.high = Math.max(cur.high, ltp); cur.low = Math.min(cur.low, ltp); cur.close = ltp; }
    quotes.set(token, q);
    for (const src of sources.values()) {
      if (src.token !== token) continue;
      const prevLtp = src.ltp;
      src.ltp = ltp;
      src.lastTickAt = now;
      const barTs = Math.floor((now + IST_MS) / src.barMs) * src.barMs - IST_MS; // IST clock grid, like the saved candles
      if (!src.forming || src.forming.ts !== barTs) src.forming = { ts: barTs, open: ltp, high: ltp, low: ltp, close: ltp };
      else { src.forming.high = Math.max(src.forming.high, ltp); src.forming.low = Math.min(src.forming.low, ltp); src.forming.close = ltp; }
      if (prevLtp == null) continue; // first tick: just a baseline
      for (const run of runs.values()) {
        const s = run.strategy;
        if (!s || run.error || s.config.instrument?.token !== token || s.config.timeframe !== src.tf) continue;
        // Watch levels belong to the candle right after the last closed one.
        if (run.formingTs !== barTs) continue;
        for (const w of run.watch) {
          const hit = w.dir === 'up' ? prevLtp < w.price && ltp >= w.price : prevLtp > w.price && ltp <= w.price;
          // Opening already past the level counts too (gap at the first tick of the candle).
          const gap = src.forming.open === ltp && (w.dir === 'up' ? ltp >= w.price : ltp <= w.price) && src.forming.high === src.forming.low;
          if (hit || gap) touch(s, w, ltp, now, barTs, token);
        }
      }
    }
  }

  /**
   * What the strategy holds if the forming candle closed right now at `ltp`:
   * the same engine run on the closed candles plus the forming one so far.
   */
  function simulateNow(run, ltp, now) {
    const f = run.src?.forming;
    const live = f && f.ts === run.formingTs ? f : { open: ltp, high: ltp, low: ltp };
    const bar = { time: run.formingTs, open: live.open, high: Math.max(live.high, ltp), low: Math.min(live.low, ltp), close: ltp, volume: 0 };
    const r = evaluate({ candles: [...run.candles, bar], config: run.strategy.config, from: run.from, to: todayIST(now) });
    return r;
  }

  function touch(s, w, ltp, now, barTs, token) {
    // Trading acts on the tick (as the backtest assumes: entries fill at the touch price).
    const run = runs.get(s.id);
    if (trader?.wanted(s.id) && run?.candles) {
      try {
        const sim = simulateNow(run, ltp, now);
        const exited = sim.events.filter((e) => e.kind === 'exit' && e.barTs === run.formingTs).at(-1);
        trader.reconcile(s, sim.state.open, { reason: 'touch', exitReason: exited?.trade?.exitReason });
      } catch (e) { log.warn?.(`[LIVE] ${s.name}: ${e.message}`); }
    }
    const id = `${s.id}:touch:${w.kind}:${w.side}:${barTs}`;
    if (firing.has(id)) return;
    firing.add(id);
    fireTouch(s, w, ltp, now, id, token).catch((e) => log.warn?.(`[LIVE] ${e.message}`)).finally(() => firing.delete(id));
  }

  async function fireTouch(s, w, ltp, now, id, token) {
    const m = touchMessage(s, w, ltp, now);
    const saved = saveSignal(db, { id, strategyId: s.id, stage: 'touch', side: w.side, token, price: ltp, stop: w.stop ?? null, target: null, level: w.kind, ts: now, createdAt: now, payload: { text: m.text, strategyName: s.name, levelPrice: w.price } });
    if (!saved || s.config.alerts?.touch === false) return;
    const res = await notify(m, `live-${s.id}-touch`);
    if (res.error) log.warn?.(`[LIVE] ${s.name}: ${res.error}`);
  }

  function status(now = clock()) {
    const st = feed ? feed.status() : { connected: false, error: 'Live prices are not available on this server' };
    return {
      loggedIn: !!loadKiteSession(db, now),
      feed: st,
      sources: [...sources.values()].map((s) => ({ token: s.token, timeframe: s.tf, ltp: s.ltp, lastTickAt: s.lastTickAt || null, forming: s.forming, lastBarTs: s.lastBarTs, nextFetchAt: s.nextFetchAt })),
      strategies: [...runs.values()].map((r) => ({
        id: r.strategy.id, name: r.strategy.name, summary: r.strategy.summary, timeframe: r.strategy.config.timeframe, instrument: r.strategy.config.instrument,
        state: r.state, watch: r.watch, lastBarTs: r.lastBarTs ?? null, error: r.error, ranAt: r.ranAt ?? null,
      })),
    };
  }

  /** Last price and the 15m candles built from ticks (the newest is still forming). */
  function quote(token) {
    const q = quotes.get(Number(token));
    return q ? { token: Number(token), ltp: q.ltp, ts: q.ts, bars: q.bars.map((b) => ({ ...b })) } : { token: Number(token), ltp: null, ts: null, bars: [] };
  }

  return {
    tick,
    quote,
    onPrice,
    status,
    start() {
      if (timer) return;
      timer = setInterval(() => tick().catch((e) => log.warn?.(`[LIVE] ${e.message}`)), TICK_MS);
      timer.unref?.();
      tick().catch((e) => log.warn?.(`[LIVE] ${e.message}`));
    },
    stop() { clearInterval(timer); timer = null; },
  };
}

// ---------- /api/live ----------

export function liveRouter(db, { verifyToken, engine }) {
  const r = express.Router();
  r.use(requireSession(db, verifyToken));

  // Every strategy (to switch on/off from the Live screen) + what the running ones are doing.
  r.get('/status', (req, res) => {
    const st = engine.status();
    const running = new Map(st.strategies.map((s) => [s.id, s]));
    const strategies = listStrategies(db).map((s) => ({
      id: s.id, name: s.name, status: s.status, summary: s.summary, type: s.config.type,
      supported: LIVE_TYPES.includes(s.config.type), live: running.get(s.id) || null,
    }));
    res.json({ loggedIn: st.loggedIn, feed: st.feed, sources: st.sources, strategies });
  });

  r.get('/signals', (req, res) => {
    const from = Number(req.query.from) || Date.now() - 7 * DAY_MS;
    const to = Number(req.query.to) || Date.now() + DAY_MS;
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    const strategyId = typeof req.query.strategyId === 'string' ? req.query.strategyId : null;
    res.json({ signals: listSignals(db, { from, to, limit, strategyId }) });
  });

  r.get('/quote', (req, res) => {
    const token = Number(req.query.token) || GIFT_TOKEN;
    res.json(engine.quote(token));
  });

  return r;
}
