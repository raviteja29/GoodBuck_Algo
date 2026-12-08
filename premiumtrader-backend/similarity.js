// "Similar weeks": a chosen range of complete days of GIFT NIFTY (up to 14
// calendar days; by default the last 7) compared with every earlier run of the
// same number of consecutive TRADING days, starting on any weekday. Wed 18 –
// Tue 24 Nov is 5 trading days (the weekend has no candles), so it's compared
// with every 5 trading days in a row: Fri–Thu, Mon–Fri, Thu–Wed, ...
//
// A day runs 06:00 → 06:00 IST, so it includes that day's GIFT NIFTY night
// session, and a day counts as complete from 06:00 the next morning.
// Stretches line up trading day by trading day and hour by hour within the day.
// A trading day is a full weekday session; a run that crosses a holiday is
// skipped, so 5 trading days always means 5 weekdays in a row.
//
// Each stretch becomes hourly paths of % moves from its first price (so the
// index level doesn't matter): price, HMA 50, HMA 130 and SMA 50, plus the gaps
// between those lines (as % of price), which say how they sit against each other.
// Match score (0–100), weights in SIMILARITY.weights — only the three lines:
//   gaps HMA 50–130, HMA 50–SMA 50, HMA 130–SMA 50: 22.2% each (how close they are)
//   + HMA 50, HMA 130, SMA 50: 11.1% each (half shape, half closeness of the path).
//   Price shape and move size are reported but not scored.

import { ensureCandles, getCandles, todayIST } from './candles.js';
import { getMeta, setMeta } from './db/index.js';
import { addDays, toInputDate } from './strategy/session.js';
import { computeHMASeries, computeSMASeries } from './strategy/indicators.js';
import { DEFAULT_CROSS_CONFIG, normalizeConfig } from './strategy/config.js';

export const SIMILARITY = {
  historyYears: 3,
  bucketMin: 60,
  minHoursPerDay: 8,  // a stretch needs this many hours of candles per day of the range
  maxDays: 14,
  lowConfidenceDays: 3,
  dayStartMin: 6 * 60, // a day runs 06:00 → 06:00 IST (night session included)
  top: 3,
  rmseScale: 0.75,    // % — typical size difference that halves-ish the size score
  hmaScale: 0.25,     // % — same for the gaps between the lines
  // Score weights (sum 1): price, the shapes of the three lines, and the gaps between them.
  // Only the three lines: their spacing (2/3, equally) and their shapes (1/3, equally). Price isn't scored.
  weights: { shape: 0, size: 0, hma50: 1 / 9, hma130: 1 / 9, sma50: 1 / 9, gap50_130: 2 / 9, gap50_sma: 2 / 9, gap130_sma: 2 / 9 },
  optionWeeksNeeded: 8,
};

const IST_OFFSET_MS = 330 * 60000;
const WEEK_MS = 7 * 86400000;
const GIFT = DEFAULT_CROSS_CONFIG.instrument;
// Index histories downloaded once a day (15m, up to 3 years). Each has its own
// "checked today" key so a new index is fetched on the next run even if the others are done.
export const HISTORY_INDICES = [
  { name: 'GIFT NIFTY', token: GIFT.token, key: 'gift_history_checked_day' },
  { name: 'NIFTY 50', token: 256265, key: 'nifty50_history_checked_day' },
];

const DAY_MS = 86400000;
const dayAt = (day, cfg = SIMILARITY) => Date.parse(`${day}T00:00:00+05:30`) + cfg.dayStartMin * 60000;
const dayOf = (ms, cfg = SIMILARITY) => new Date(ms + IST_OFFSET_MS - cfg.dayStartMin * 60000).toISOString().slice(0, 10);

/** The last 7 complete days: 06:00 IST seven days before the latest 06:00, to that 06:00. */
export function lastWeekWindow(now, cfg = SIMILARITY) {
  const ist = now + IST_OFFSET_MS - cfg.dayStartMin * 60000;
  const end = Math.floor(ist / DAY_MS) * DAY_MS + cfg.dayStartMin * 60000 - IST_OFFSET_MS;
  return { start: end - WEEK_MS, end };
}

/** From / To days (YYYY-MM-DD) → { start, end } in ms, or { error }. Defaults to the last 7 complete days. */
export function rangeWindow({ from, to, now = Date.now(), cfg = SIMILARITY } = {}) {
  const last = lastWeekWindow(now, cfg);
  const lastDay = dayOf(last.end - 1, cfg);
  if (!from && !to) return { ...last, from: dayOf(last.start, cfg), to: lastDay, lastDay };
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(from || '') || !re.test(to || '')) return { error: 'From and To must be dates (YYYY-MM-DD)', lastDay };
  const start = dayAt(from, cfg), end = dayAt(to, cfg) + DAY_MS;
  const days = Math.round((end - start) / DAY_MS);
  if (days < 1) return { error: 'To must be on or after From', lastDay };
  if (days > cfg.maxDays) return { error: `Pick at most ${cfg.maxDays} days`, lastDay };
  if (end > last.end) return { error: `Only complete days can be matched; the latest is ${lastDay}`, lastDay };
  return { start, end, from, to, lastDay };
}

/**
 * Download up to 3 years of 15m candles for each index in HISTORY_INDICES (once a day
 * per index; only missing days are fetched). One index failing doesn't stop the others.
 * @returns {Promise<Array<{name, requests, error?}>>}
 */
export async function ensureIndexHistory(db, fetchHistorical, { now = Date.now(), cfg = SIMILARITY, indices = HISTORY_INDICES } = {}) {
  const today = todayIST(now);
  const from = toInputDate(addDays(new Date(`${today}T00:00:00`), -Math.round(cfg.historyYears * 365)));
  const out = [];
  for (const ix of indices) {
    if (getMeta(db, ix.key) === today) { out.push({ name: ix.name, requests: 0 }); continue; }
    try {
      const r = await ensureCandles(db, fetchHistorical, { token: ix.token, interval: DEFAULT_CROSS_CONFIG.timeframe, from, to: today, now });
      setMeta(db, ix.key, today);
      out.push({ name: ix.name, requests: r.requests });
    } catch (e) {
      out.push({ name: ix.name, requests: 0, error: e.message });
    }
  }
  return out;
}

/**
 * Trading days (06:00 → 06:00 IST days that have candles), oldest first, each
 * with its first price and hourly slots { close, gap } (last value in each hour).
 */
export function dayProfiles(bars, hmaFast, hmaSlow, sma = [], cfg = SIMILARITY) {
  const days = [];
  let cur = null;
  bars.forEach((b, i) => {
    const day = dayOf(b.ts, cfg);
    if (!cur || cur.day !== day) { cur = { day, start: dayAt(day, cfg), open: b.open, slots: [] }; days.push(cur); }
    const h = Math.floor((b.ts - cur.start) / (cfg.bucketMin * 60000));
    const v = (x) => (Number.isFinite(x) ? x : null);
    cur.slots[h] = { close: b.close, f: v(hmaFast[i]), s: v(hmaSlow[i]), m: v(sma[i]) };
  });
  // Trading days are full weekday sessions: weekend / special sessions (e.g. a
  // Sunday Muhurat hour) and stray candles don't count as a day.
  return days.filter((d) => isWeekday(d.day) && d.slots.filter(Boolean).length >= cfg.minHoursPerDay);
}

const isWeekday = (day) => { const w = new Date(`${day}T00:00:00Z`).getUTCDay(); return w >= 1 && w <= 5; };

/** Weekdays from `a` to `b` inclusive (YYYY-MM-DD). */
export function weekdaysBetween(a, b) {
  let n = 0;
  for (let t = Date.parse(`${a}T00:00:00Z`), end = Date.parse(`${b}T00:00:00Z`); t <= end; t += DAY_MS) {
    const w = new Date(t).getUTCDay();
    if (w >= 1 && w <= 5) n += 1;
  }
  return n;
}

/** `n` trading days from index `j` as one path: buckets[dayIndex * 24 + hour] = { pct, f, s, m, gaps } (% from the first price). */
export function stretchOf(days, j, n, cfg = SIMILARITY) {
  const perDay = (24 * 60) / cfg.bucketMin;
  const open = days[j].open;
  const buckets = [];
  for (let d = 0; d < n; d++) {
    days[j + d].slots.forEach((x, h) => {
      if (!x) return;
      const pct = (v) => (v == null ? null : ((v - open) / open) * 100);
      const gap = (a, b) => (a == null || b == null ? null : ((a - b) / x.close) * 100);
      buckets[d * perDay + h] = {
        pct: pct(x.close), f: pct(x.f), s: pct(x.s), m: pct(x.m),
        gap50_130: gap(x.f, x.s), gap50_sma: gap(x.f, x.m), gap130_sma: gap(x.s, x.m),
      };
    });
  }
  const last = days[j + n - 1];
  return { index: j, start: days[j].start, end: last.start + DAY_MS - 1, days: days.slice(j, j + n).map((x) => x.day), buckets };
}

function pearson(x, y) {
  const n = x.length;
  const mx = x.reduce((s, v) => s + v, 0) / n, my = y.reduce((s, v) => s + v, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = x[i] - mx, dy = y[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}

/** Score one past stretch against the chosen one over the hours both have. */
export function scoreWeek(cur, past, upTo, cfg = SIMILARITY) {
  const pairs = (key) => {
    const a = [], b = [];
    for (let k = 0; k <= upTo; k++) {
      const x = cur.buckets[k]?.[key], y = past.buckets[k]?.[key];
      if (x != null && y != null) { a.push(x); b.push(y); }
    }
    return [a, b];
  };
  const rmseOf = (a, b) => Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]) ** 2, 0) / a.length);
  const madOf = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;
  const enough = (a) => a.length >= (cfg.minBuckets ?? 6);

  const [a, b] = pairs('pct');
  if (!enough(a)) return null;
  const corr = pearson(a, b);
  const rmse = rmseOf(a, b);
  const parts = { shape: Math.max(0, corr), size: Math.exp(-rmse / cfg.rmseScale) };
  // Each line: half how alike its shape is, half how close its path is.
  for (const [name, key] of [['hma50', 'f'], ['hma130', 's'], ['sma50', 'm']]) {
    const [x, y] = pairs(key);
    parts[name] = enough(x) ? 0.5 * Math.max(0, pearson(x, y)) + 0.5 * Math.exp(-rmseOf(x, y) / cfg.rmseScale) : null;
  }
  // Gaps between the lines: how close they are.
  for (const key of ['gap50_130', 'gap50_sma', 'gap130_sma']) {
    const [x, y] = pairs(key);
    parts[key] = enough(x) ? Math.exp(-madOf(x, y) / cfg.hmaScale) : null;
  }
  // Weighted over the parts that exist (a line still warming up has none).
  const w = cfg.weights || SIMILARITY.weights;
  let sum = 0, wsum = 0;
  for (const [k, wt] of Object.entries(w)) if (parts[k] != null) { sum += wt * parts[k]; wsum += wt; }
  if (!wsum) return null; // no line data yet (indicators still warming up)
  const pctOf = (v) => (v == null ? null : Math.round(v * 100));
  return {
    score: Math.round((100 * sum) / wsum),
    parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, pctOf(v)])),
    corr: Math.round(corr * 100) / 100, rmse: Math.round(rmse * 100) / 100,
    hours: a.length,
  };
}

let cache = { key: null, value: null };
const pathOf = (w) => w.buckets.map((x, k) => (x ? [k, Math.round(x.pct * 1000) / 1000] : null)).filter(Boolean);

/**
 * The chosen days (default: the last 7 complete days) vs every earlier run of
 * the same number of consecutive trading days, on any weekday; best `top`
 * matches that don't overlap each other.
 */
export function similarWeeks(db, { now = Date.now(), from = null, to = null, cfg = SIMILARITY } = {}) {
  const win = rangeWindow({ from, to, now, cfg });
  if (win.error) return { status: 'invalid', error: win.error, lastDay: win.lastDay, matches: [] };
  const { start, end } = win;
  const base = { weekStart: start, weekEnd: end - 1, from: win.from, to: win.to, lastDay: win.lastDay };
  const today = todayIST(now);
  const histFrom = toInputDate(addDays(new Date(`${today}T00:00:00`), -Math.round(cfg.historyYears * 365)));
  const bars = getCandles(db, { token: GIFT.token, interval: DEFAULT_CROSS_CONFIG.timeframe, from: histFrom, to: today })
    .filter((c) => c.time + 15 * 60000 <= now && c.time < end)
    .map((c) => ({ ts: c.time, open: c.open, high: c.high, low: c.low, close: c.close }));
  if (!bars.length) return { status: 'no-data', ...base, matches: [] };
  const cacheKey = `${bars.length}:${bars.at(-1).ts}:${start}:${end}`;
  if (cache.key === cacheKey) return cache.value;

  // HMAs use everything up to the range's end; nothing after it is matched.
  const { config } = normalizeConfig(DEFAULT_CROSS_CONFIG);
  const fast = computeHMASeries(bars, config.trend.fastPeriod);
  const slow = computeHMASeries(bars, config.trend.slowPeriod);
  const sma = computeSMASeries(bars, 50);
  const days = dayProfiles(bars, fast, slow, sma, cfg);
  const first = days.findIndex((d) => d.start >= start);
  const n = first < 0 ? 0 : days.length - first; // trading days in the range (bars stop at its end)
  const perDay = (24 * 60) / cfg.bucketMin;
  const minBuckets = Math.max(6, n * cfg.minHoursPerDay);
  const c = { ...cfg, minBuckets };
  let value;
  if (!n) {
    value = { status: 'too-early', ...base, tradingDays: 0, hoursSoFar: 0, hoursNeeded: minBuckets, matches: [], weeksCompared: 0 };
  } else {
    const cur = stretchOf(days, first, n, cfg);
    const filled = cur.buckets.filter(Boolean).length;
    const info = { ...base, tradingDays: n, days: cur.days, lowConfidence: n < cfg.lowConfidenceDays };
    if (filled < minBuckets) {
      value = { status: 'too-early', ...info, hoursSoFar: filled, hoursNeeded: minBuckets, matches: [], weeksCompared: 0 };
    } else {
      const upTo = n * perDay - 1;
      const scored = [];
      // Every earlier run of n trading days that ends before the range starts.
      for (let j = 0; j + n <= first; j++) {
        // Consecutive weekdays only: a run that skips a holiday would span an extra day.
        if (weekdaysBetween(days[j].day, days[j + n - 1].day) !== n) continue;
        const w = stretchOf(days, j, n, cfg);
        if (w.buckets.filter(Boolean).length < minBuckets) continue;
        const sc = scoreWeek(cur, w, upTo, c);
        if (sc) scored.push({ w, s: sc });
      }
      scored.sort((x, y) => y.s.score - x.s.score);
      // Neighbouring runs share most of their days; keep the best of each overlap.
      const picked = [];
      for (const m of scored) {
        if (picked.length >= cfg.top) break;
        if (picked.every((p) => Math.abs(p.w.index - m.w.index) >= n)) picked.push(m);
      }
      value = {
        status: 'ok', ...info, hours: filled, weeksCompared: scored.length, historyFrom: bars[0].ts,
        current: pathOf(cur),
        matches: picked.map(({ w, s }) => ({ weekStart: w.start, weekEnd: w.end, days: w.days, ...s, path: pathOf(w) })),
      };
    }
  }
  cache = { key: cacheKey, value };
  return value;
}

/** Options similarity needs several weeks of saved option history first. */
export function optionSimilarityStatus(db, cfg = SIMILARITY) {
  const weeks = db.prepare(`SELECT COUNT(DISTINCT oc.expiry) AS n FROM option_contracts oc
    WHERE EXISTS (SELECT 1 FROM candle_days d WHERE d.instrument_token = oc.instrument_token AND d.interval = '15minute')`).get().n;
  return { status: weeks >= cfg.optionWeeksNeeded ? 'ready' : 'collecting', weeksSaved: weeks, weeksNeeded: cfg.optionWeeksNeeded };
}
