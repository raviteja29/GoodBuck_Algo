// "Predict next day": similar week × rolling similar day on GIFT NIFTY, plus a
// 3-year walk-forward backtest. Analysis only — nothing here places or changes trades.
//
// Fixed week  = the last completed NIFTY expiry week (day after one expiry → the next expiry).
// Rolling day = the latest complete trading day (06:00 → 06:00 IST), 0…4 days after that week.
// Every earlier run of the same number of trading days is scored against the week (the
// Similar weeks score: the three lines' gaps and shapes, price not scored); the day at the
// same position after it (±1 day) is scored against the rolling day. Combined = week × day.
// The top 3 non-overlapping matches vote on what the NEXT trading session does.
//
// Outcomes use the NSE session: direction = 09:15 open → 15:30 close. Levels = the week's High / Mid / Low
// over all GIFT hours (each match uses its own week's levels).
// Backtest windows: next day (09:15–15:30) and until expiry (to the expiry's 15:30 close).
// Cross Pullback first touches made 09:15–15:00 are traded to the stop or the 15:30 close.
// Prediction-filtered HMA 50/130 trend trades with week-level exits: levelTrades.js.

import { Worker } from 'node:worker_threads';
import { SIMILARITY, dayProfiles, stretchOf, scoreWeek, weekdaysBetween } from './similarity.js';
import { computeHMASeries, computeSMASeries } from './strategy/indicators.js';
import { DEFAULT_CROSS_CONFIG, normalizeConfig } from './strategy/config.js';
import { runCrossPullback } from './strategy/rules/crossPullback.js';
import { getCandles, todayIST } from './candles.js';
import { getMeta, setMeta } from './db/index.js';
import { addDays, toInputDate } from './strategy/session.js';
import { expiryDates } from './expiries.js';
import { levelTradeTables } from './levelTrades.js';

export const NEXT_DAY = {
  top: 3,
  minHistoryDays: 60, // trading days of history before the first fixed week
  minRuns: 30,        // earlier runs needed to compare against
  sessionStartMin: 9 * 60 + 15,
  sessionEndMin: 15 * 60 + 30,
  touchEndMin: 15 * 60, // first touches up to 15:00 count as trades
};

const IST = 330 * 60000;
const DAY = 86400000;
const LEVELS = ['High', 'Mid', 'Low'];
const iso = (d) => d.toISOString().slice(0, 10);
const istMin = (ts) => { const d = new Date(ts + IST); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const istDate = (ts) => iso(new Date(ts + IST));
const zoneOf = (close, L) => (close > L.High ? 'above High' : close >= L.Mid ? 'Mid–High' : close >= L.Low ? 'Low–Mid' : 'below Low');
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const r2 = (v) => Math.round(v * 100) / 100;

/**
 * bars: complete GIFT NIFTY 15m candles { ts, open, high, low, close }, oldest first.
 * setups: Cross Pullback setups ({ side, touch, touchTs, stop }) over the same bars.
 */
export function computeNextDay({ bars, setups = [], now = Date.now(), cfg = SIMILARITY, opts = NEXT_DAY }) {
  if (bars.length < 1000) return { status: 'no-data' };
  const lastTs = bars.at(-1).ts;
  const sessDay = (ts) => iso(new Date(ts + IST - cfg.dayStartMin * 60000));
  const fast = computeHMASeries(bars, 50), slow = computeHMASeries(bars, 130), sma = computeSMASeries(bars, 50);
  const days = dayProfiles(bars, fast, slow, sma, cfg).filter((d) => d.start + DAY <= Math.min(now, lastTs + 15 * 60000));

  // All-hours OHLC per GIFT day (for levels) and the NSE session per calendar date.
  const gift = new Map(), sess = new Map();
  const add = (map, k, b) => {
    const o = map.get(k);
    if (!o) map.set(k, { open: b.open, high: b.high, low: b.low, close: b.close, lastTs: b.ts });
    else { o.high = Math.max(o.high, b.high); o.low = Math.min(o.low, b.low); o.close = b.close; o.lastTs = b.ts; }
  };
  const barIndex = new Map();
  bars.forEach((b, i) => {
    barIndex.set(b.ts, i);
    add(gift, sessDay(b.ts), b);
    const m = istMin(b.ts);
    if (m >= opts.sessionStartMin && m < opts.sessionEndMin) add(sess, istDate(b.ts), b);
  });
  const sessOf = (i) => sess.get(days[i]?.day);
  const levelsOf = (keys) => {
    const os = keys.map((k) => gift.get(k)).filter(Boolean);
    const high = Math.max(...os.map((o) => o.high)), low = Math.min(...os.map((o) => o.low));
    return { High: high, Mid: (high + low) / 2, Low: low };
  };

  /** Session of day i+1 against levels L, from day i's 15:30 close. */
  function nextSession(i, L) {
    const p = sessOf(i), n = sessOf(i + 1);
    if (!p || !n) return null;
    const prev = p.close;
    return {
      // Direction = 09:15 open → 15:30 close (the overnight move before 09:15 is not tradable).
      day: days[i + 1].day, open: n.open, chg: n.close - n.open, chgPct: ((n.close - n.open) / n.open) * 100, prevChg: n.close - prev,
      upMove: n.high - n.open, downMove: n.open - n.low,
      rangePct: ((n.high - n.low) / prev) * 100, upPct: ((n.high - prev) / prev) * 100, downPct: ((prev - n.low) / prev) * 100,
      touched: Object.fromEntries(LEVELS.map((k) => [k, Math.min(n.low, prev) <= L[k] && Math.max(n.high, prev) >= L[k]])),
      close: n.close, zone: zoneOf(n.close, L),
    };
  }

  /** From day `t`'s 09:15 to the expiry's 15:30 close: touches and the expiry close. */
  function untilExpiry(t, expiry, L) {
    const from = Date.parse(`${days[t].day}T09:15:00+05:30`), to = Date.parse(`${expiry}T15:30:00+05:30`);
    if (to > lastTs + 15 * 60000) return null;
    let i = barIndex.get(from) ?? bars.findIndex((b) => b.ts >= from);
    if (i < 0) return null;
    const touched = { High: false, Mid: false, Low: false };
    let prevClose = bars[i - 1]?.close ?? bars[i].open, close = null;
    for (; i < bars.length && bars[i].ts < to; i++) {
      const b = bars[i];
      for (const k of LEVELS) if (Math.min(b.low, prevClose) <= L[k] && Math.max(b.high, prevClose) >= L[k]) touched[k] = true;
      prevClose = b.close; close = b.close;
    }
    return close == null ? null : { open: bars[barIndex.get(from) ?? bars.findIndex((b) => b.ts >= from)].open, touched, close, zone: zoneOf(close, L) };
  }

  const stretches = new Map();
  const stretch = (j, n) => { const k = `${j}:${n}`; if (!stretches.has(k)) stretches.set(k, stretchOf(days, j, n, cfg)); return stretches.get(k); };
  const dayCfg = { ...cfg, minBuckets: cfg.minHoursPerDay };

  // Complete expiry weeks as trading-day index ranges.
  const expiries = expiryDates(days[0].day, iso(new Date(lastTs + 10 * DAY)));
  const weeks = [];
  for (let k = 1; k < expiries.length; k++) {
    const idxs = [];
    days.forEach((d, i) => { if (d.day > expiries[k - 1] && d.day <= expiries[k]) idxs.push(i); });
    if (idxs.length < 2 || days[idxs.at(-1)].day !== expiries[k]) continue;
    const keys = [...gift.keys()].filter((d) => d > expiries[k - 1] && d <= expiries[k]);
    weeks.push({ from: days[idxs[0]].day, expiry: expiries[k], first: idxs[0], last: idxs.at(-1), n: idxs.length, levels: levelsOf(keys), nextExpiry: expiries[k + 1] || null });
  }

  function weekScores(w) {
    const cur = stretch(w.first, w.n);
    const c = { ...cfg, minBuckets: w.n * cfg.minHoursPerDay };
    const out = [];
    for (let j = 0; j + w.n - 1 < w.first; j++) {
      const e = j + w.n - 1;
      if (weekdaysBetween(days[j].day, days[e].day) !== w.n) continue;
      const s = scoreWeek(cur, stretch(j, w.n), w.n * 24 - 1, c);
      if (s) out.push({ j, e, score: s.score });
    }
    return out;
  }

  function predict(w, ws, d, k) {
    const curDay = stretch(d, 1);
    const cands = [];
    for (const { j, e, score } of ws) {
      let best = null;
      for (const o of [k - 1, k, k + 1]) {
        const c = e + o;
        if (o < 0 || c + 1 >= w.first || !sessOf(c) || !sessOf(c + 1)) continue; // its next session is known before the fixed week
        const s = scoreWeek(curDay, stretch(c, 1), 23, dayCfg);
        if (s && (!best || s.score > best.score)) best = { c, o, score: s.score };
      }
      if (best) cands.push({ j, e, wScore: score, c: best.c, o: best.o, dScore: best.score, combined: (score * best.score) / 100 });
    }
    cands.sort((a, b) => b.combined - a.combined);
    const top = [];
    for (const m of cands) {
      if (top.length >= opts.top) break;
      if (top.every((t) => Math.abs(t.j - m.j) >= w.n)) top.push(m);
    }
    if (!top.length) return null;
    for (const m of top) m.next = nextSession(m.c, levelsOf(days.slice(m.j, m.e + 1).map((x) => x.day)));
    const ups = top.filter((m) => m.next.chg > 0).length;
    const zones = {};
    for (const m of top) zones[m.next.zone] = (zones[m.next.zone] || 0) + 1;
    const z = Object.entries(zones).sort((a, b) => b[1] - a[1])[0];
    return {
      top, dir: ups * 2 > top.length ? 'up' : 'down', agree: Math.max(ups, top.length - ups), of: top.length,
      rangePct: med(top.map((m) => m.next.rangePct)), upPct: med(top.map((m) => m.next.upPct)), downPct: med(top.map((m) => m.next.downPct)),
      touch: Object.fromEntries(LEVELS.map((L) => [L, top.filter((m) => m.next.touched[L]).length])),
      zone: z[1] > 1 ? z[0] : top[0].next.zone,
    };
  }

  // Walk-forward: each fixed week only looks at runs (and their next sessions) before it.
  const rows = [];
  let latest = null;
  const latestWeek = weeks.at(-1);
  for (const w of weeks) {
    if (w.first < opts.minHistoryDays) continue;
    const ws = weekScores(w);
    if (ws.length < opts.minRuns) continue;
    for (let k = 0; ; k++) {
      const d = w.last + k, t = d + 1;
      if (d >= days.length) break;
      if (t >= days.length) { // tomorrow: not happened yet
        if (w === latestWeek && sessOf(d)) latest = { w, k, from: days[d].day, p: predict(w, ws, d, k) };
        break;
      }
      if (w.nextExpiry && days[t].day > w.nextExpiry) break; // the next week takes over
      if (!sessOf(d) || !sessOf(t)) continue;
      const p = predict(w, ws, d, k);
      if (!p) continue;
      const next = nextSession(d, w.levels);
      const exp = w.nextExpiry ? untilExpiry(t, w.nextExpiry, w.levels) : null;
      rows.push({ w, k, from: days[d].day, day: days[t].day, rollClose: sessOf(d).close, p, next, exp });
    }
  }

  // ---- aggregates ----
  const groups = [['up', 3], ['up', 2], ['down', 3], ['down', 2]];
  const sideOk = (dir, close, ref) => (dir === 'up' ? close > ref : close < ref);
  function levelTable(win) {
    const rowsW = rows.filter((r) => (win === 'next' ? r.next : r.exp));
    const line = (label, list, dir) => {
      const o = (r) => (win === 'next' ? r.next : r.exp);
      const cnt = (f) => list.filter(f).length;
      return {
        label, dir, n: list.length,
        dirRight: dir ? cnt((r) => sideOk(dir, o(r).close, o(r).open)) : null,
        up: cnt((r) => o(r).close > o(r).open),
        highTouch: cnt((r) => o(r).touched.High), highBreak: cnt((r) => o(r).close > r.w.levels.High),
        midSide: cnt((r) => sideOk(dir || 'up', o(r).close, r.w.levels.Mid)),
        lowTouch: cnt((r) => o(r).touched.Low), lowBreak: cnt((r) => o(r).close < r.w.levels.Low),
      };
    };
    return [
      ...groups.map(([dir, a]) => line(`${dir === 'up' ? 'Up' : 'Down'} (${a}/3)`, rowsW.filter((r) => r.p.dir === dir && r.p.agree === a && r.p.of === 3), dir)),
      line('Up (all)', rowsW.filter((r) => r.p.dir === 'up'), 'up'),
      line('Down (all)', rowsW.filter((r) => r.p.dir === 'down'), 'down'),
      line('All days', rowsW, null),
    ];
  }

  // Cross Pullback first touches 09:15–15:00, traded to the stop or the 15:30 close.
  const predByDay = new Map(rows.map((r) => [r.day, r.p]));
  const trades = [];
  for (const s of setups) {
    if (!Number.isFinite(s.touch) || !s.touchTs || !Number.isFinite(s.stop)) continue;
    const m = istMin(s.touchTs), wd = new Date(s.touchTs + IST).getUTCDay();
    if (wd === 0 || wd === 6 || m < opts.sessionStartMin || m > opts.touchEndMin) continue;
    const short = s.side === 'short';
    if (short ? s.touch >= s.stop : s.touch <= s.stop) continue; // stop already passed: no valid trade
    const i0 = barIndex.get(s.touchTs);
    if (i0 == null) continue;
    const day = istDate(s.touchTs);
    const end = Date.parse(`${day}T15:30:00+05:30`);
    if (end > lastTs + 15 * 60000) continue; // day not finished
    let exit = null, sl = false, mfe = 0, mae = 0;
    for (let i = i0; i < bars.length && bars[i].ts < end; i++) {
      const b = bars[i];
      const hitStop = short ? b.high >= s.stop : b.low <= s.stop; // touch bar included: conservative
      mfe = Math.max(mfe, short ? s.touch - b.low : b.high - s.touch);
      mae = Math.max(mae, short ? b.high - s.touch : s.touch - b.low);
      if (hitStop) { exit = i > i0 && (short ? b.open >= s.stop : b.open <= s.stop) ? b.open : s.stop; sl = true; break; }
      exit = b.close;
    }
    if (exit == null) continue;
    const pts = short ? s.touch - exit : exit - s.touch;
    const p = predByDay.get(day);
    const want = short ? 'down' : 'up';
    trades.push({ day, side: s.side, entry: r2(s.touch), stop: r2(s.stop), exit: r2(exit), pts: r2(pts), sl, mfe: r2(mfe), mae: r2(Math.min(mae, Math.abs(s.stop - s.touch))), agree: p ? p.dir === want : null });
  }
  const tradeLine = (label, list) => ({
    label, n: list.length, wins: list.filter((t) => t.pts > 0).length, sl: list.filter((t) => t.sl).length,
    avgPts: list.length ? r2(list.reduce((x, t) => x + t.pts, 0) / list.length) : null,
    medMfe: list.length ? r2(med(list.map((t) => t.mfe))) : null, medMae: list.length ? r2(med(list.map((t) => t.mae))) : null,
  });
  const touchTable = [];
  const judged = trades.filter((t) => t.agree !== null); // days with a walk-forward prediction
  for (const side of ['short', 'long']) {
    const s = judged.filter((t) => t.side === side);
    const name = side === 'short' ? 'Short at falling HMA 50' : 'Long at rising HMA 50';
    touchTable.push(tradeLine(`${name} · agrees (${side === 'short' ? 'Down' : 'Up'})`, s.filter((t) => t.agree === true)));
    touchTable.push(tradeLine(`${name} · disagrees (${side === 'short' ? 'Up' : 'Down'})`, s.filter((t) => t.agree === false)));
    touchTable.push(tradeLine(`${name} · all`, s));
  }
  touchTable.push(tradeLine('All first touches', judged));

  // Prediction + HMA 50/130 trend trades with week-level exits (see levelTrades.js).
  // A trade entered on expiry day runs to the next expiry.
  const runsTo = (day, exp) => (day < exp ? exp : expiries.find((x) => x > day) || null);
  const predDays = new Map(rows.filter((r) => r.w.nextExpiry).map((r) => [r.day, { dir: r.p.dir, agree: r.p.agree, of: r.p.of, levels: r.w.levels, expiry: runsTo(r.day, r.w.nextExpiry) }]));
  const level = levelTradeTables({ bars, fast, slow, days: predDays });

  const outMatch = (m) => ({
    weekFrom: days[m.j].day, weekTo: days[m.e].day, weekScore: m.wScore, day: days[m.c].day, position: m.o, dayScore: m.dScore,
    combined: Math.round(m.combined), next: { day: m.next.day, chgPct: r2(m.next.chgPct), rangePct: r2(m.next.rangePct), touched: m.next.touched, zone: m.next.zone },
  });
  const outPred = (p, close) => p && ({
    dir: p.dir, agree: p.agree, of: p.of, touch: p.touch, zone: p.zone,
    range: Math.round((p.rangePct / 100) * close), upTo: Math.round(close * (1 + p.upPct / 100)), downTo: Math.round(close * (1 - p.downPct / 100)),
    matches: p.top.map(outMatch),
  });
  const outWeek = (w) => ({ from: w.from, expiry: w.expiry, nextExpiry: w.nextExpiry, levels: { High: r2(w.levels.High), Mid: r2(w.levels.Mid), Low: r2(w.levels.Low) } });
  const thisWeek = latestWeek ? rows.filter((r) => r.w === latestWeek).map((r) => ({
    from: r.from, day: r.day, prediction: outPred(r.p, r.rollClose),
    actual: { chg: r2(r.next.chg), close: r2(r.next.close), touched: r.next.touched, zone: r.next.zone },
  })) : [];
  const nextTradingDay = (day) => { let d = addDays(new Date(`${day}T00:00:00`), 1); while ([0, 6].includes(d.getDay())) d = addDays(d, 1); return toInputDate(d); };

  return {
    status: 'ok',
    computedAt: now,
    history: { from: days[0]?.day, to: days.at(-1)?.day, tradingDays: days.length },
    latest: latest && latest.p ? {
      week: outWeek(latest.w), rollingDay: latest.from, position: latest.k, predicting: nextTradingDay(latest.from),
      close: r2(sessOf(days.length - 1)?.close ?? 0), prediction: outPred(latest.p, sessOf(days.length - 1).close),
    } : null,
    thisWeek,
    backtest: {
      predictions: rows.length,
      firstDay: rows[0]?.day ?? null, lastDay: rows.at(-1)?.day ?? null,
      dirRight: rows.filter((r) => sideOk(r.p.dir, r.next.close, r.next.open)).length,
      upDays: rows.filter((r) => r.next.close > r.next.open).length,
      next: levelTable('next'), expiry: levelTable('expiry'),
      touches: touchTable,
      levelTrades: level.tables,
    },
    // Every prediction-filtered trade per exit option, newest first (served only when asked for: ?trades=1).
    levelTradeList: level.lists,
    // Every walk-forward prediction, newest first (served only when asked for: ?rows=1).
    rows: rows.slice().reverse().map((r) => {
      const t = (x) => LEVELS.filter((k) => x.touched[k]).map((k) => k[0]).join('');
      return {
        day: r.day, rolling: r.from, week: [r.w.from, r.w.expiry], pos: r.k,
        levels: [r2(r.w.levels.High), r2(r.w.levels.Mid), r2(r.w.levels.Low)],
        dir: r.p.dir, agree: r.p.agree, of: r.p.of, predTouch: t({ touched: Object.fromEntries(LEVELS.map((k) => [k, r.p.touch[k] >= 2])) }), predZone: r.p.zone,
        rollClose: r2(r.rollClose), open: r2(r.next.open), chg: r2(r.next.chg), prevChg: r2(r.next.prevChg),
        best: r2(r.p.dir === 'up' ? r.next.upMove : r.next.downMove), range: r2((r.next.rangePct / 100) * r.rollClose), touched: t(r.next), zone: r.next.zone,
        right: sideOk(r.p.dir, r.next.close, r.next.open),
        expiry: r.exp ? { day: r.w.nextExpiry, chg: r2(r.exp.close - r.exp.open), touched: t(r.exp), zone: r.exp.zone, right: sideOk(r.p.dir, r.exp.close, r.exp.open) } : null,
        matches: r.p.top.map((m) => ({ week: [days[m.j].day, days[m.e].day], wScore: m.wScore, day: days[m.c].day, pos: m.o, dScore: m.dScore, combined: Math.round(m.combined), next: m.next.day, chgPct: r2(m.next.chgPct) })),
      };
    }),
  };
}

/** Load 3 years of GIFT candles + Cross Pullback setups from the DB and compute. */
export function buildNextDay(db, { now = Date.now(), cfg = SIMILARITY } = {}) {
  const today = todayIST(now);
  const from = toInputDate(addDays(new Date(`${today}T00:00:00`), -Math.round(cfg.historyYears * 365)));
  const candles = getCandles(db, { token: DEFAULT_CROSS_CONFIG.instrument.token, interval: DEFAULT_CROSS_CONFIG.timeframe, from, to: today })
    .filter((c) => c.time + 15 * 60000 <= now);
  if (candles.length < 1000) return { status: 'no-data', computedAt: now };
  const { config } = normalizeConfig(DEFAULT_CROSS_CONFIG);
  const r = runCrossPullback({ candles, from, to: today, config, trackAll: true });
  const bars = candles.map((c) => ({ ts: c.time, open: c.open, high: c.high, low: c.low, close: c.close }));
  return computeNextDay({ bars, setups: r.setups, now, cfg });
}

// ---- cache + background worker (the 3-year walk-forward takes a while; never block requests) ----
const CACHE_KEY = 'next_day_cache_v5';
const state = { key: null, value: null, running: false, error: null };

const cacheKeyFor = (db, now) => {
  const last = db.prepare('SELECT MAX(ts) AS t FROM candles WHERE instrument_token = ? AND interval = ?').get(DEFAULT_CROSS_CONFIG.instrument.token, DEFAULT_CROSS_CONFIG.timeframe)?.t;
  const day = (ms) => iso(new Date(ms + IST - SIMILARITY.dayStartMin * 60000));
  return `${day(now)}:${last ? day(last) : 'none'}`;
};

/**
 * The cached result for today, or { status: 'computing', previous } while a worker
 * recomputes it. `run(now)` → Promise<result> (defaults to a worker thread on dbPath).
 */
export function nextDayResult(db, { now = Date.now(), dbPath, run } = {}) {
  if (!state.value) {
    try { const saved = JSON.parse(getMeta(db, CACHE_KEY) || 'null'); if (saved) { state.key = saved.key; state.value = saved.value; } } catch { /* ignore */ }
  }
  const key = cacheKeyFor(db, now);
  if (state.key === key && state.value) return state.value;
  if (!state.running) {
    state.running = true;
    state.error = null;
    const job = run ? run(now) : runInWorker(dbPath, now);
    job.then((value) => {
      state.key = key; state.value = value;
      try { setMeta(db, CACHE_KEY, JSON.stringify({ key, value })); } catch { /* cache only */ }
    }).catch((e) => { state.error = e.message; console.error('[NEXT-DAY]', e.message); })
      .finally(() => { state.running = false; });
  }
  return { status: state.error ? 'error' : 'computing', error: state.error, previous: state.value };
}

function runInWorker(dbPath, now) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./nextDayWorker.js', import.meta.url), { workerData: { dbPath, now } });
    w.once('message', (m) => (m?.error ? reject(new Error(m.error)) : resolve(m)));
    w.once('error', reject);
    w.once('exit', (code) => { if (code !== 0) reject(new Error(`worker stopped (${code})`)); });
  });
}

/** Tests: forget the in-memory cache. */
export function resetNextDayCache() { state.key = null; state.value = null; state.running = false; state.error = null; }
