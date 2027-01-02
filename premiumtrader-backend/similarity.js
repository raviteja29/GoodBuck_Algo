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
import { getCachedOptionStore } from './optionStore.js';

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
  optionRmseScale: 28,
  optionHmaScale: 12,
  // Exact same 3-line ribbon formula as GIFT NIFTY similarity (HMA 50, HMA 130, SMA 50 shapes + their 3 gaps)
  optionWeights: {
    shape: 0,
    size: 0,
    hma50: 1 / 9,
    hma130: 1 / 9,
    sma50: 1 / 9,
    gap50_130: 2 / 9,
    gap50_sma: 2 / 9,
    gap130_sma: 2 / 9,
  },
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
export function optionSimilarityStatus(db, cfg = SIMILARITY, { archiveDb = null } = {}) {
  const expSet = new Set();
  for (const d of [db, archiveDb].filter(Boolean)) {
    try {
      const rows = d.prepare(`SELECT DISTINCT oc.expiry AS expiry FROM option_contracts oc
        WHERE EXISTS (SELECT 1 FROM candle_days cd WHERE cd.instrument_token = oc.instrument_token AND cd.interval = '15minute')
           OR EXISTS (SELECT 1 FROM candles c WHERE c.instrument_token = oc.instrument_token AND c.interval = '15minute')`).all();
      for (const r of rows) if (r.expiry) expSet.add(String(r.expiry).slice(0, 10));
    } catch { /* optional table missing */ }
    try {
      const hasGc = d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gocharting_option_bars'").get();
      if (hasGc) {
        const store = getCachedOptionStore(db, { archiveDb });
        for (const exp of (store.weeklyExpiries || store.expiries)) expSet.add(exp);
        break;
      }
    } catch { /* ignore */ }
  }
  const weeks = expSet.size;
  return { status: weeks >= cfg.optionWeeksNeeded ? 'ready' : 'collecting', weeksSaved: weeks, weeksNeeded: cfg.optionWeeksNeeded };
}

const OPT_SLOTS_PER_DAY = 24; // map 13 NSE 30m slots (09:15..15:15) across 0..22 so MiniPath x-axis (n * 24) aligns seamlessly!
const addDaysYmd = (ymd, delta) => new Date(Date.parse(`${ymd}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);
const tsToIstStr = (ts) => new Date(ts + IST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
const round1 = (x) => Math.round(x * 10) / 10;

function loadIndexContext(db, archiveDb, endMs, nowMs, cfg) {
  const dbs = [db, archiveDb].filter(Boolean);
  const spotOpenByDay = new Map();
  const nseDaySet = new Set();

  // 1) Load NIFTY 50 Spot (256265) 15m morning opens + session closes + active NSE dates
  const spotCloseByDay = new Map();
  for (const d of dbs) {
    try {
      const rows = d.prepare(
        "SELECT ts, open, close FROM candles WHERE instrument_token = 256265 AND interval = '15minute' AND ts < ? ORDER BY ts",
      ).all(endMs);
      for (const r of rows) {
        const ts = Number(r.ts);
        if (ts + 15 * 60000 > nowMs) continue;
        const ist = tsToIstStr(ts);
        const day = ist.slice(0, 10);
        const hm = ist.slice(11, 16);
        if (!isWeekday(day) || hm < '09:15' || hm > '15:29') continue;
        nseDaySet.add(day);
        if (!spotOpenByDay.has(day)) spotOpenByDay.set(day, Number(r.open ?? r.close));
        spotCloseByDay.set(day, Number(r.close ?? r.open));
      }
    } catch { /* ignore */ }
  }

  // 2) Load GIFT NIFTY (291849) 15m bars (prefer primary db, fall back to archiveDb if primary has none)
  let giftBars = [];
  for (const d of dbs) {
    try {
      const rows = d.prepare(
        "SELECT ts, open, high, low, close FROM candles WHERE instrument_token = 291849 AND interval = '15minute' AND ts < ? ORDER BY ts",
      ).all(endMs);
      const filtered = rows
        .filter((r) => Number(r.ts) + 15 * 60000 <= nowMs)
        .map((r) => ({ ts: Number(r.ts), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close) }));
      if (filtered.length > giftBars.length) giftBars = filtered;
    } catch { /* ignore */ }
  }

  // Fill any missing morning spot open from GIFT 09:15..10:30 IST
  const hasSpot = nseDaySet.size > 0;
  for (const b of giftBars) {
    const ist = tsToIstStr(b.ts);
    const day = ist.slice(0, 10);
    const hm = ist.slice(11, 16);
    if (!isWeekday(day) || hm < '09:15' || hm > '15:15') continue;
    if (!hasSpot) nseDaySet.add(day);
    if (!spotOpenByDay.has(day)) spotOpenByDay.set(day, b.open);
    if (!spotCloseByDay.has(day)) spotCloseByDay.set(day, b.close);
  }

  // Build GIFT dayProfile lookup by YYYY-MM-DD for joint GIFT + Dual-Option scoring
  // (minHoursPerDay = 6 so NSE-session-only GIFT archive days 09:15..15:15 = 7 hourly slots also qualify)
  const giftDayMap = new Map();
  if (giftBars.length) {
    const { config } = normalizeConfig(DEFAULT_CROSS_CONFIG);
    const fast = computeHMASeries(giftBars, config.trend.fastPeriod);
    const slow = computeHMASeries(giftBars, config.trend.slowPeriod);
    const sma = computeSMASeries(giftBars, 50);
    const profs = dayProfiles(giftBars, fast, slow, sma, { ...cfg, minHoursPerDay: Math.min(6, cfg.minHoursPerDay) });
    profs.forEach((p, idx) => giftDayMap.set(p.day, { profile: p, idx, all: profs }));
  }

  return { spotOpenByDay, spotCloseByDay, nseDaySet, giftDayMap };
}

function cleanOptionSym(sym) {
  return String(sym || '').replace(/^(NSE:|NFO:)/, '');
}

/**
 * Convert an option contract (`getStrict15mContract`) over `sliceDays` (`[d_0..d_{m-1}]`)
 * into BOTH:
 *  - a strike-agnostic normalized stretch (`buckets`, % vs initial Option SMA 50) for scoring, and
 *  - a real-rupee (`₹`) visual series (`series`: `[k, close, hma50, hma130, sma50]`) so the UI lays
 *    HMA 50, HMA 130, and SMA 50 directly onto each option chart cleanly.
 */
function buildOptionStretch(contract, sliceDays) {
  if (!contract || !sliceDays.length) return null;
  const dayToIdx = new Map(sliceDays.map((d, i) => [d, i]));
  const rawSlots = [];
  let anchor = null;
  let startPrice = null;
  let endPrice = null;

  for (let i = 0; i < contract.ist.length; i += 1) {
    const ist = contract.ist[i];
    const day = ist.slice(0, 10);
    const dIdx = dayToIdx.get(day);
    if (dIdx === undefined) continue;
    const hm = ist.slice(11, 16);
    if (hm < '09:15' || hm > '15:15') continue;
    const mins = (Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5))) - (9 * 60 + 15);
    if (mins < 0 || mins > 360) continue;
    // 13 30m slots (0..12) mapped across 1..23 inside the 24-unit day column
    const slot30 = Math.min(12, Math.floor(mins / 30));
    const colSlot = Math.min(23, Math.round(1 + (slot30 * 22) / 12));
    const k = dIdx * OPT_SLOTS_PER_DAY + colSlot;
    const c = contract.c[i];
    const f = Number.isFinite(contract.h50[i]) ? contract.h50[i] : null;
    const s = Number.isFinite(contract.h130[i]) ? contract.h130[i] : null;
    const m = Number.isFinite(contract.s50[i]) ? contract.s50[i] : null;
    rawSlots[k] = { close: c, f, s, m };
    if (startPrice == null) startPrice = contract.o[i] || c;
    endPrice = c;
    if (anchor == null) {
      anchor = m != null && m > 2 ? m : Math.max(2, contract.o[i] || c);
    }
  }

  if (anchor == null || anchor <= 0) return null;
  const buckets = [];
  const series = [];
  let filled = 0;
  rawSlots.forEach((x, k) => {
    if (!x) return;
    filled += 1;
    const pct = (v) => (v == null ? null : ((v - anchor) / anchor) * 100);
    const gap = (a, b) => (a == null || b == null ? null : ((a - b) / anchor) * 100);
    buckets[k] = {
      pct: pct(x.close),
      f: pct(x.f),
      s: pct(x.s),
      m: pct(x.m),
      gap50_130: gap(x.f, x.s),
      gap50_sma: gap(x.f, x.m),
      gap130_sma: gap(x.s, x.m),
    };
    series.push([
      k,
      round1(x.close),
      x.f != null ? round1(Math.max(0, x.f)) : null,
      x.s != null ? round1(Math.max(0, x.s)) : null,
      x.m != null ? round1(Math.max(0, x.m)) : null,
    ]);
  });

  return {
    symbol: cleanOptionSym(contract.sym),
    anchor: round1(anchor),
    startPrice: startPrice != null ? round1(startPrice) : null,
    endPrice: endPrice != null ? round1(endPrice) : null,
    filled,
    buckets,
    series,
  };
}

function giftStretchForDays(giftDayMap, sliceDays, cfg) {
  if (!giftDayMap.size || !sliceDays.length) return null;
  const picked = sliceDays.map((d) => giftDayMap.get(d)?.profile).filter(Boolean);
  if (picked.length !== sliceDays.length) return null;
  return stretchOf(picked, 0, picked.length, cfg);
}

function pickDirectional50Otm(store, expiry, atm, type) {
  const candidates = type === 'CE'
    ? [atm + 50, atm, atm + 100, atm + 150]
    : [atm - 50, atm, atm - 100, atm - 150];
  for (const ks of candidates) {
    if (store.getContract(expiry, ks, type)) {
      const c = store.getStrict15mContract(expiry, ks, type);
      if (c) return { contract: c, strike: ks };
    }
  }
  const fallback = store.getStrict15mContract(expiry, type === 'CE' ? atm + 50 : atm - 50, type);
  let strike = type === 'CE' ? atm + 50 : atm - 50;
  if (fallback) {
    const m = String(fallback.sym).match(new RegExp(`(\\d{4,5})${type}$`));
    if (m) strike = Number(m[1]);
  }
  return { contract: fallback, strike };
}

function resolve50OtmPair(store, expiry, atm) {
  const cePick = pickDirectional50Otm(store, expiry, atm, 'CE');
  const pePick = pickDirectional50Otm(store, expiry, atm, 'PE');
  return {
    ce: cePick.contract,
    pe: pePick.contract,
    ceStrike: cePick.strike,
    peStrike: pePick.strike,
  };
}

function computeSpreadOutcome(store, expiry, atm, sliceDays) {
  const lastSliceDay = sliceDays.at(-1);
  const isRestOfWeek = lastSliceDay < expiry;
  const entryIst = isRestOfWeek ? `${lastSliceDay} 15:15` : `${sliceDays[0]} 09:30`;
  const exitIst = `${expiry} 15:15`;

  const sideOutcome = (type, shortOffset, longOffset) => {
    const dir = type === 'CE' ? 1 : -1;
    const sLeg = store.resolveLiquidLeg(expiry, atm + dir * shortOffset, type, entryIst);
    const lLeg = store.resolveLiquidLeg(expiry, atm + dir * longOffset, type, entryIst);
    if (!sLeg.contract || !sLeg.bar) return null;
    const sEnd = store.barAt(sLeg.contract, exitIst, true);
    if (!sEnd) return null;
    const lEntry = lLeg.bar ? lLeg.bar.c : 0;
    const lEnd = lLeg.contract ? (store.barAt(lLeg.contract, exitIst, true)?.c ?? 0) : 0;
    const credit = Math.max(1, sLeg.bar.c - lEntry);
    const exitVal = Math.max(0, sEnd.c - lEnd);
    const pts = round1(credit - exitVal);
    const decayPct = Math.min(100, Math.round((pts / credit) * 100));
    return {
      shortStrike: sLeg.strike,
      hedgeStrike: lLeg.strike,
      credit: round1(credit),
      exit: round1(exitVal),
      pts,
      decayPct,
    };
  };

  const bearCall = sideOutcome('CE', 50, 350);
  const bullPut = sideOutcome('PE', 50, 350);
  if (!bearCall && !bullPut) return null;

  const horizon = isRestOfWeek ? 'rest-of-week' : 'full-cycle';
  const horizonLabel = isRestOfWeek ? 'Next days → Expiry' : 'Cycle → Expiry';
  let favored = 'Neutral';
  if (bearCall && bullPut) {
    if (bearCall.pts > 0 && bullPut.pts > 0 && Math.abs(bearCall.pts - bullPut.pts) <= 8) favored = 'Both Decayed';
    else if (bullPut.pts >= bearCall.pts) favored = 'Bull Put (Sell PE)';
    else favored = 'Bear Call (Sell CE)';
  } else if (bullPut) {
    favored = bullPut.pts >= 0 ? 'Bull Put (Sell PE)' : 'Bearish Break';
  } else if (bearCall) {
    favored = bearCall.pts >= 0 ? 'Bear Call (Sell CE)' : 'Bullish Break';
  }

  const fmtSide = (lbl, s) => (s ? `${lbl} ${s.pts >= 0 ? '+' : ''}${s.pts} pts (${s.decayPct >= 0 ? '+' : ''}${s.decayPct}% decay)` : null);
  const parts = [fmtSide('Bull Put', bullPut), fmtSide('Bear Call', bearCall)].filter(Boolean);
  return {
    horizon,
    horizonLabel,
    favored,
    bearCall,
    bullPut,
    summary: `${horizonLabel}: ${parts.join(' · ')}`,
  };
}

let optCache = { key: null, value: null };

/**
 * Strike-agnostic Joint Dual-Option (`50-OTM CE` + `50-OTM PE`) + GIFT NIFTY similarity radar.
 * Compares the normalized `HMA 50 / HMA 130 / SMA 50` ribbon structure (% vs initial Option SMA 50)
 * of the active weekly expiry cycle against all prior weekly option cycles, independent of strike or rupee premium.
 */
export function similarOptionWeeks(db, { now = Date.now(), from = null, to = null, cfg = SIMILARITY, archiveDb = null } = {}) {
  const win = rangeWindow({ from, to, now, cfg });
  if (win.error) return { status: 'invalid', error: win.error, lastDay: win.lastDay, matches: [] };
  const st = optionSimilarityStatus(db, cfg, { archiveDb });
  const base = { ...st, from: win.from, to: win.to, lastDay: win.lastDay };
  if (st.status === 'collecting') return { ...base, matches: [] };

  const store = getCachedOptionStore(db, { archiveDb });
  const cacheKey = `${store.contractCount}:${st.weeksSaved}:${win.start}:${win.end}`;
  if (optCache.key === cacheKey) return optCache.value;

  const { spotOpenByDay, nseDaySet, giftDayMap } = loadIndexContext(db, archiveDb, win.end, now, cfg);

  // If neither NIFTY 50 nor GIFT candles exist (e.g. pure option synthetic test), collect NSE weekdays from contracts
  if (!nseDaySet.size) {
    for (const exp of store.expiries) {
      const strikes = store.strikesForExpiry(exp);
      if (!strikes.length) continue;
      const midStrike = strikes[Math.floor(strikes.length / 2)];
      const sample = store.getStrict15mContract(exp, midStrike, 'CE') || store.getStrict15mContract(exp, midStrike, 'PE');
      if (!sample) continue;
      for (const ist of sample.ist) {
        const day = ist.slice(0, 10);
        if (day <= win.to && isWeekday(day)) nseDaySet.add(day);
      }
    }
  }

  const allNseDays = [...nseDaySet].filter((d) => d <= win.to).sort();
  if (!allNseDays.length) {
    return { ...base, status: 'no-data', matches: [] };
  }

  // Group NSE trading days into true weekly expiry cycles
  const expList = store.weeklyExpiries?.length ? store.weeklyExpiries : store.expiries;
  const cycles = [];
  for (let i = 0; i < expList.length; i += 1) {
    const exp = expList[i];
    const prevExp = i > 0 ? expList[i - 1] : addDaysYmd(exp, -7);
    const floorDay = addDaysYmd(exp, -10);
    const days = allNseDays.filter((d) => d > prevExp && d <= exp && d >= floorDay);
    if (days.length) cycles.push({ idx: i, exp, prevExp, days });
  }

  const winDays = allNseDays.filter((d) => d >= win.from && d <= win.to);
  if (!winDays.length) {
    return { ...base, status: 'too-early', tradingDays: 0, matches: [] };
  }

  // Candidate cycles overlapping [win.from, win.to]
  const overlapping = cycles
    .map((c) => ({ cycle: c, sliceDays: c.days.filter((d) => d >= win.from && d <= win.to) }))
    .filter((x) => x.sliceDays.length > 0);
  if (!overlapping.length) {
    return { ...base, status: 'too-early', tradingDays: 0, matches: [] };
  }

  // Live window (ending on lastDay) prefers the newest ongoing weekly cycle once it has >= 1 complete NSE session;
  // historical custom windows prefer the cycle covering the most trading days in [from, to].
  let target = overlapping.at(-1);
  if (overlapping.length > 1 && win.to < win.lastDay) {
    target = overlapping.reduce((best, cur) => (cur.sliceDays.length >= best.sliceDays.length ? cur : best));
  }

  const resolveCycleStretch = (cycle, sliceDays) => {
    const d0 = sliceDays[0];
    let spot0 = spotOpenByDay.get(d0);
    if (!Number.isFinite(spot0)) {
      const strikes = store.strikesForExpiry(cycle.exp);
      spot0 = strikes.length ? strikes[Math.floor(strikes.length / 2)] : null;
    }
    if (!Number.isFinite(spot0)) return null;
    const atm = Math.round(spot0 / 50) * 50;
    const { ce, pe, ceStrike, peStrike } = resolve50OtmPair(store, cycle.exp, atm);
    const ceStretch = buildOptionStretch(ce, sliceDays);
    const peStretch = buildOptionStretch(pe, sliceDays);
    const minFilled = Math.max(6, sliceDays.length * 6);
    if (!ceStretch || !peStretch || ceStretch.filled < minFilled || peStretch.filled < minFilled) return null;
    const expEndIst = `${cycle.exp} 15:15`;
    const ceExpClose = ce ? store.barAt(ce, expEndIst, true)?.c : null;
    const peExpClose = pe ? store.barAt(pe, expEndIst, true)?.c : null;
    return {
      atm,
      spot0: round1(spot0),
      ceStrike,
      peStrike,
      ceExpClose: Number.isFinite(ceExpClose) ? round1(ceExpClose) : null,
      peExpClose: Number.isFinite(peExpClose) ? round1(peExpClose) : null,
      ce: ceStretch,
      pe: peStretch,
      gift: giftStretchForDays(giftDayMap, sliceDays, cfg),
    };
  };

  let curBuilt = resolveCycleStretch(target.cycle, target.sliceDays);
  // If the brand-new cycle on Wednesday didn't have enough option bars yet, fall back to the previous cycle in range
  if (!curBuilt && overlapping.length > 1) {
    target = overlapping[overlapping.length - 2];
    curBuilt = resolveCycleStretch(target.cycle, target.sliceDays);
  }
  if (!curBuilt) {
    return { ...base, status: 'too-early', tradingDays: target.sliceDays.length, matches: [] };
  }

  const m = target.sliceDays.length;
  const endsOnExpiry = target.sliceDays.at(-1) === target.cycle.exp;
  const startOffset = Math.max(0, target.cycle.days.indexOf(target.sliceDays[0]));
  const upToOpt = m * OPT_SLOTS_PER_DAY - 1;
  const upToGift = m * ((24 * 60) / cfg.bucketMin) - 1;

  const optCfg = {
    ...cfg,
    rmseScale: cfg.optionRmseScale ?? 28,
    hmaScale: cfg.optionHmaScale ?? 12,
    weights: cfg.optionWeights ?? SIMILARITY.optionWeights,
    minBuckets: Math.max(6, m * 6),
  };
  const optFallbackCfg = {
    ...optCfg,
    weights: { shape: 0.6, size: 0.4 },
  };
  const giftCfg = {
    ...cfg,
    minBuckets: Math.max(6, m * Math.min(6, cfg.minHoursPerDay)),
  };

  const runPass = (allowShapeFallback) => {
    const joint = [];
    const ceOnly = [];
    const peOnly = [];
    for (const c of cycles) {
      // Strictly completed before target stretch starts (zero overlap, zero lookahead)
      if (c.exp >= target.sliceDays[0]) continue;
      if (c.days.length < m) continue;
      let pastSlice;
      if (endsOnExpiry) {
        pastSlice = c.days.slice(c.days.length - m);
      } else if (startOffset + m <= c.days.length) {
        pastSlice = c.days.slice(startOffset, startOffset + m);
      } else {
        pastSlice = c.days.slice(0, m);
      }
      const pastBuilt = resolveCycleStretch(c, pastSlice);
      if (!pastBuilt) continue;

      const ceSc = scoreWeek(curBuilt.ce, pastBuilt.ce, upToOpt, optCfg)
        || (allowShapeFallback ? scoreWeek(curBuilt.ce, pastBuilt.ce, upToOpt, optFallbackCfg) : null);
      const peSc = scoreWeek(curBuilt.pe, pastBuilt.pe, upToOpt, optCfg)
        || (allowShapeFallback ? scoreWeek(curBuilt.pe, pastBuilt.pe, upToOpt, optFallbackCfg) : null);
      if (!ceSc && !peSc) continue;

      const giftSc = curBuilt.gift && pastBuilt.gift ? scoreWeek(curBuilt.gift, pastBuilt.gift, upToGift, giftCfg) : null;
      const entry = {
        cycle: c,
        sliceDays: pastSlice,
        built: pastBuilt,
        score: ceSc && peSc
          ? (giftSc
            ? Math.round(0.35 * ceSc.score + 0.35 * peSc.score + 0.30 * giftSc.score)
            : Math.round(0.50 * ceSc.score + 0.50 * peSc.score))
          : 0,
        ceRankScore: ceSc ? (giftSc ? Math.round(0.80 * ceSc.score + 0.20 * giftSc.score) : ceSc.score) : -1,
        peRankScore: peSc ? (giftSc ? Math.round(0.80 * peSc.score + 0.20 * giftSc.score) : peSc.score) : -1,
        ceScore: ceSc ? ceSc.score : null,
        peScore: peSc ? peSc.score : null,
        giftScore: giftSc ? giftSc.score : null,
        ceParts: ceSc ? ceSc.parts : null,
        peParts: peSc ? peSc.parts : null,
      };
      if (ceSc) ceOnly.push(entry);
      if (peSc) peOnly.push(entry);
      if (ceSc && peSc) joint.push(entry);
    }
    return { joint, ceOnly, peOnly };
  };

  // Prefer cycles where HMA 50 / HMA 130 / SMA 50 lines are actually warmed up (like GIFT similarity);
  // only fall back to price-shape scoring in tiny synthetic datasets without 50-bar warmup.
  let pass = runPass(false);
  if (pass.ceOnly.length < cfg.top || pass.peOnly.length < cfg.top) pass = runPass(true);
  const scored = pass.joint.length ? pass.joint : (pass.ceOnly.length ? pass.ceOnly : pass.peOnly);

  const buildSideMatch = (item, type) => {
    const isCe = type === 'CE';
    const weekStart = dayAt(item.sliceDays[0], cfg);
    const weekEnd = dayAt(item.sliceDays.at(-1), cfg) + DAY_MS - 1;
    const outcome = computeSpreadOutcome(store, item.cycle.exp, item.built.atm, item.sliceDays);
    const stObj = isCe ? item.built.ce : item.built.pe;
    const strike = isCe ? item.built.ceStrike : item.built.peStrike;
    const expClose = isCe ? item.built.ceExpClose : item.built.peExpClose;
    const sideSpread = isCe ? outcome?.bearCall : outcome?.bullPut;
    return {
      type,
      expiry: item.cycle.exp,
      weekStart,
      weekEnd,
      days: item.sliceDays,
      atm: item.built.atm,
      strike,
      symbol: stObj.symbol,
      startPrice: stObj.startPrice,
      endPrice: stObj.endPrice,
      expiryClose: expClose,
      anchorSma50: stObj.anchor,
      score: isCe ? item.ceRankScore : item.peRankScore,
      optionScore: isCe ? item.ceScore : item.peScore,
      giftScore: item.giftScore,
      parts: isCe ? item.ceParts : item.peParts,
      series: stObj.series,
      spreadName: isCe ? `Bear Call (Sell ${strike} CE / Buy ${strike + 300} CE)` : `Bull Put (Sell ${strike} PE / Buy ${strike - 300} PE)`,
      spreadOutcome: sideSpread || null,
      horizonLabel: outcome?.horizonLabel || 'Cycle → Expiry',
    };
  };

  const ceMatches = [...pass.ceOnly]
    .sort((a, b) => b.ceRankScore - a.ceRankScore)
    .slice(0, cfg.top)
    .map((item) => buildSideMatch(item, 'CE'));

  const peMatches = [...pass.peOnly]
    .sort((a, b) => b.peRankScore - a.peRankScore)
    .slice(0, cfg.top)
    .map((item) => buildSideMatch(item, 'PE'));

  scored.sort((a, b) => b.score - a.score);
  const topMatches = scored.slice(0, cfg.top).map((item) => {
    const weekStart = dayAt(item.sliceDays[0], cfg);
    const weekEnd = dayAt(item.sliceDays.at(-1), cfg) + DAY_MS - 1;
    const outcome = computeSpreadOutcome(store, item.cycle.exp, item.built.atm, item.sliceDays);
    return {
      expiry: item.cycle.exp,
      weekStart,
      weekEnd,
      days: item.sliceDays,
      atm: item.built.atm,
      ceStrike: item.built.ceStrike,
      peStrike: item.built.peStrike,
      ceAnchorSma50: item.built.ce.anchor,
      peAnchorSma50: item.built.pe.anchor,
      score: item.score,
      ceScore: item.ceScore,
      peScore: item.peScore,
      giftScore: item.giftScore,
      ceParts: item.ceParts,
      peParts: item.peParts,
      cePath: pathOf(item.built.ce),
      pePath: pathOf(item.built.pe),
      outcome,
    };
  });

  const value = {
    ...base,
    status: 'ok',
    expiry: target.cycle.exp,
    weekStart: dayAt(target.sliceDays[0], cfg),
    weekEnd: dayAt(target.sliceDays.at(-1), cfg) + DAY_MS - 1,
    tradingDays: m,
    days: target.sliceDays,
    lowConfidence: m < 2,
    cyclesCompared: Math.max(pass.ceOnly.length, pass.peOnly.length),
    currentMeta: {
      expiry: target.cycle.exp,
      atm: curBuilt.atm,
      ceStrike: curBuilt.ceStrike,
      peStrike: curBuilt.peStrike,
      ceSymbol: curBuilt.ce.symbol,
      peSymbol: curBuilt.pe.symbol,
      ceStartPrice: curBuilt.ce.startPrice,
      ceEndPrice: curBuilt.ce.endPrice,
      peStartPrice: curBuilt.pe.startPrice,
      peEndPrice: curBuilt.pe.endPrice,
      ceLabel: `NIFTY ${curBuilt.ceStrike} CE`,
      peLabel: `NIFTY ${curBuilt.peStrike} PE`,
      ceAnchorSma50: curBuilt.ce.anchor,
      peAnchorSma50: curBuilt.pe.anchor,
    },
    currentCe: pathOf(curBuilt.ce),
    currentPe: pathOf(curBuilt.pe),
    currentCeSeries: curBuilt.ce.series,
    currentPeSeries: curBuilt.pe.series,
    ceMatches,
    peMatches,
    matches: topMatches,
  };
  optCache = { key: cacheKey, value };
  return value;
}

const STAGE_WEIGHTS = [
  { wPrior: 1.00, wLive: 0.00 }, // Stage 0: Pre-week (100% prior week W-1)
  { wPrior: 0.35, wLive: 0.65 }, // Stage 1: Day 1 done
  { wPrior: 0.25, wLive: 0.75 }, // Stage 2: Day 2 done
  { wPrior: 0.15, wLive: 0.85 }, // Stage 3: Day 3 done
  { wPrior: 0.10, wLive: 0.90 }, // Stage 4+: Day 4 / Expiry
];

function weekdaysAfterUpTo(afterDay, upToDay) {
  const out = [];
  for (let t = Date.parse(`${afterDay}T00:00:00Z`) + DAY_MS, end = Date.parse(`${upToDay}T00:00:00Z`); t <= end; t += DAY_MS) {
    const dow = new Date(t).getUTCDay();
    if (dow >= 1 && dow <= 5) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

function medianOf(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : round1(0.5 * (s[mid - 1] + s[mid]));
}

function buildForwardCone({ curSeries, activeStage, fullDaysCount, survivors, type }) {
  const remDays = fullDaysCount - activeStage;
  if (remDays <= 0 || !survivors.length) return [];
  const lastPt = curSeries?.length ? curSeries.at(-1) : null;
  const anchorSlot = lastPt ? lastPt[0] : 0;
  const anchorRs = lastPt ? Math.max(2, lastPt[1]) : null;
  if (!Number.isFinite(anchorRs)) return [];

  // Sample 6 points per remaining day so the cone is smooth and lightweight
  const stepsPerDay = 6;
  const totalSteps = remDays * stepsPerDay;
  const paths = [];

  for (const sv of survivors) {
    const fullSeries = type === 'CE' ? sv.fullCeSeries : sv.fullPeSeries;
    const hTotalDays = sv.cycle.days.length;
    if (!fullSeries?.length || hTotalDays <= activeStage) continue;
    const splitSlot = activeStage * OPT_SLOTS_PER_DAY;
    // Find historical price at Stage boundary (end of Day activeStage, or first bar if Stage 0)
    let baseRs = null;
    if (activeStage === 0) {
      baseRs = fullSeries[0][1];
    } else {
      for (let i = fullSeries.length - 1; i >= 0; i -= 1) {
        if (fullSeries[i][0] < splitSlot) { baseRs = fullSeries[i][1]; break; }
      }
      if (baseRs == null) baseRs = fullSeries[0][1];
    }
    if (!Number.isFinite(baseRs) || baseRs < 1.5) continue;

    const remPts = fullSeries.filter((p) => p[0] >= splitSlot);
    if (remPts.length < 2) continue;
    const hRemSpan = Math.max(1, (hTotalDays * OPT_SLOTS_PER_DAY - 1) - splitSlot);
    const projected = [];
    for (let st = 1; st <= totalSteps; st += 1) {
      const frac = st / totalSteps;
      const targetHSlot = splitSlot + frac * hRemSpan;
      // Nearest point in remPts
      let best = remPts[0];
      for (const p of remPts) {
        if (Math.abs(p[0] - targetHSlot) <= Math.abs(best[0] - targetHSlot)) best = p;
      }
      const ratio = Math.min(3.2, Math.max(0.005, best[1] / baseRs));
      projected.push(round1(Math.max(0.1, anchorRs * ratio)));
    }
    paths.push(projected);
  }

  if (!paths.length) return [];
  const cone = [[anchorSlot, round1(anchorRs), round1(anchorRs), round1(anchorRs)]];
  const startPlotSlot = activeStage * OPT_SLOTS_PER_DAY;
  const plotSpan = fullDaysCount * OPT_SLOTS_PER_DAY - 1 - startPlotSlot;

  for (let st = 1; st <= totalSteps; st += 1) {
    const col = paths.map((p) => p[st - 1]).filter(Number.isFinite).sort((a, b) => a - b);
    if (!col.length) continue;
    const slot = Math.round((startPlotSlot + (st / totalSteps) * plotSpan) * 10) / 10;
    const med = medianOf(col);
    const lo = col[Math.floor((col.length - 1) * 0.2)];
    const hi = col[Math.ceil((col.length - 1) * 0.8)];
    cone.push([slot, round1(med), round1(lo), round1(hi)]);
  }
  return cone;
}

let funnelCache = { key: null, value: null };
const priorPoolCache = new Map();

/**
 * Progressive Expiry Analog Funnel & Forward Projection Cone:
 * Starts from the Prior Completed Expiry Week (`Stage 0`) and intersects / refines
 * surviving historical twins day-by-day (`Day 1 -> Day 2 -> Day 3 -> Expiry`) across
 * `50-OTM CE`, `50-OTM PE`, and `GIFT NIFTY` `HMA 50 / HMA 130 / SMA 50` ribbons.
 */
export function progressiveExpiryFunnel(db, { expiry = null, stage = null, now = Date.now(), cfg = SIMILARITY, archiveDb = null } = {}) {
  const st = optionSimilarityStatus(db, cfg, { archiveDb });
  if (st.status === 'collecting') return { ...st, matches: [] };

  const store = getCachedOptionStore(db, { archiveDb });
  const { spotOpenByDay, spotCloseByDay, nseDaySet, giftDayMap } = loadIndexContext(db, archiveDb, now + DAY_MS, now, cfg);

  if (!nseDaySet.size) {
    for (const exp of store.expiries) {
      const strikes = store.strikesForExpiry(exp);
      if (!strikes.length) continue;
      const midStrike = strikes[Math.floor(strikes.length / 2)];
      const sample = store.getStrict15mContract(exp, midStrike, 'CE') || store.getStrict15mContract(exp, midStrike, 'PE');
      if (!sample) continue;
      for (const ist of sample.ist) {
        const day = ist.slice(0, 10);
        if (isWeekday(day)) nseDaySet.add(day);
      }
    }
  }

  // An NSE session is complete once 15:30 IST on that weekday has passed
  const completeNseDays = [...nseDaySet]
    .filter((d) => Date.parse(`${d}T15:30:00+05:30`) <= now)
    .sort();
  if (!completeNseDays.length) return { ...st, status: 'no-data', matches: [] };
  const lastCompleteDay = completeNseDays.at(-1);

  const expList = store.weeklyExpiries?.length ? store.weeklyExpiries : store.expiries;
  const cycles = [];
  for (let i = 0; i < expList.length; i += 1) {
    const exp = expList[i];
    const prevExp = i > 0 ? expList[i - 1] : addDaysYmd(exp, -7);
    const floorDay = addDaysYmd(exp, -10);
    const days = completeNseDays.filter((d) => d > prevExp && d <= exp && d >= floorDay);
    // Include upcoming active expiry even if 0 days completed yet (for Stage 0 Pre-Week right after prior expiry!)
    const isNextUpcoming = days.length === 0 && prevExp <= lastCompleteDay && exp > lastCompleteDay && i > 0;
    if (days.length || isNextUpcoming) {
      cycles.push({ idx: cycles.length, exp, prevExp, days });
    }
  }
  if (cycles.length < 6) return { ...st, status: 'too-early', matches: [] };

  // Pick target expiry: explicit query -> active upcoming expiry (>= lastCompleteDay) -> latest cycle
  let targetIdx = expiry ? cycles.findIndex((c) => c.exp === expiry) : -1;
  if (targetIdx < 0) {
    targetIdx = cycles.findIndex((c) => c.exp >= lastCompleteDay);
    if (targetIdx < 0) targetIdx = cycles.length - 1;
  }
  if (targetIdx < 1) targetIdx = 1; // need a prior cycle for Stage 0

  const targetCycle = cycles[targetIdx];
  const priorCycle = cycles[targetIdx - 1];
  const completedCount = targetCycle.days.length;
  const activeStage = stage != null && Number.isFinite(Number(stage))
    ? Math.max(0, Math.min(completedCount, Math.trunc(Number(stage))))
    : completedCount;

  const cacheKey = `${store.contractCount}:${lastCompleteDay}:${targetCycle.exp}:${activeStage}`;
  if (funnelCache.key === cacheKey) return funnelCache.value;

  const upcomingDays = weekdaysAfterUpTo(
    activeStage > 0 ? targetCycle.days[activeStage - 1] : targetCycle.prevExp,
    targetCycle.exp,
  );
  const visibleCompletedDays = targetCycle.days.slice(0, activeStage);
  // Full cycle day list for X-axis: completed up to activeStage + remaining days to expiry
  const futureFromActive = targetCycle.days.slice(activeStage);
  const remainingCalendar = futureFromActive.length
    ? [...new Set([...futureFromActive, ...weekdaysAfterUpTo(targetCycle.days.at(-1), targetCycle.exp)])].sort()
    : upcomingDays;
  const fullDays = [...visibleCompletedDays, ...remainingCalendar];

  // Build clickable stage timeline (Stage 0 .. Expiry)
  const allKnownCycleDays = [...targetCycle.days, ...weekdaysAfterUpTo(targetCycle.days.at(-1) || targetCycle.prevExp, targetCycle.exp)];
  const stages = [
    {
      stage: 0,
      label: 'Stage 0 · Pre-Week',
      day: priorCycle.exp,
      unlocked: true,
      active: activeStage === 0,
      weightsLabel: '100% Prior Week',
    },
    ...allKnownCycleDays.map((d, idx) => {
      const sNum = idx + 1;
      const w = STAGE_WEIGHTS[Math.min(STAGE_WEIGHTS.length - 1, sNum)];
      const isExp = d === targetCycle.exp;
      return {
        stage: sNum,
        label: isExp ? `Expiry · ${d.slice(5)}` : `Day ${sNum} · ${d.slice(5)}`,
        day: d,
        unlocked: sNum <= completedCount,
        active: activeStage === sNum,
        isExpiry: isExp,
        weightsLabel: `${Math.round(w.wPrior * 100)}% Prior · ${Math.round(w.wLive * 100)}% Live`,
      };
    }),
  ];

  const resolveStretch = (cycle, sliceDays) => {
    if (!sliceDays.length) return null;
    const d0 = sliceDays[0];
    let spot0 = spotOpenByDay.get(d0);
    if (!Number.isFinite(spot0)) {
      const strikes = store.strikesForExpiry(cycle.exp);
      spot0 = strikes.length ? strikes[Math.floor(strikes.length / 2)] : null;
    }
    if (!Number.isFinite(spot0)) return null;
    const atm = Math.round(spot0 / 50) * 50;
    const { ce, pe, ceStrike, peStrike } = resolve50OtmPair(store, cycle.exp, atm);
    const ceStretch = buildOptionStretch(ce, sliceDays);
    const peStretch = buildOptionStretch(pe, sliceDays);
    const minFilled = Math.max(5, sliceDays.length * 5);
    if (!ceStretch || !peStretch || ceStretch.filled < minFilled || peStretch.filled < minFilled) return null;
    const expEndIst = `${cycle.exp} 15:15`;
    const ceExpClose = ce ? store.barAt(ce, expEndIst, true)?.c : null;
    const peExpClose = pe ? store.barAt(pe, expEndIst, true)?.c : null;
    return {
      atm,
      spot0: round1(spot0),
      ceContract: ce,
      peContract: pe,
      ceStrike,
      peStrike,
      ceExpClose: Number.isFinite(ceExpClose) ? round1(ceExpClose) : null,
      peExpClose: Number.isFinite(peExpClose) ? round1(peExpClose) : null,
      ce: ceStretch,
      pe: peStretch,
      gift: giftStretchForDays(giftDayMap, sliceDays, cfg),
    };
  };

  // 1) Build Prior Week (W-1) baseline stretch (last up to 4 trading days of priorCycle)
  const pLen = Math.min(4, priorCycle.days.length);
  const curPriorDays = priorCycle.days.slice(-pLen);
  const curPrior = resolveStretch(priorCycle, curPriorDays);
  if (!curPrior) return { ...st, status: 'too-early', expiry: targetCycle.exp, matches: [] };

  // 2) Build Live Current Week stretch (Days 1..activeStage) if activeStage >= 1
  const curLive = activeStage >= 1 ? resolveStretch(targetCycle, visibleCompletedDays) : null;
  if (activeStage >= 1 && !curLive) {
    return { ...st, status: 'too-early', expiry: targetCycle.exp, matches: [] };
  }

  // Current week metadata (even at Stage 0, resolve targetCycle's 50-OTM strikes from prior week's closing spot!)
  const stage0Spot = spotCloseByDay.get(priorCycle.days.at(-1)) ?? curPrior.spot0;
  const stage0Atm = Math.round(stage0Spot / 50) * 50;
  const stage0Pair = activeStage === 0 ? resolve50OtmPair(store, targetCycle.exp, stage0Atm) : null;
  const stage0CeBar = stage0Pair?.ce ? store.barAt(stage0Pair.ce, `${priorCycle.days.at(-1)} 15:15`, true) : null;
  const stage0PeBar = stage0Pair?.pe ? store.barAt(stage0Pair.pe, `${priorCycle.days.at(-1)} 15:15`, true) : null;

  const activeAtm = curLive ? curLive.atm : stage0Atm;
  const activeCeStrike = curLive ? curLive.ceStrike : (stage0Pair?.ceStrike ?? stage0Atm + 50);
  const activePeStrike = curLive ? curLive.peStrike : (stage0Pair?.peStrike ?? stage0Atm - 50);
  const activeCeSym = curLive ? curLive.ce.symbol : cleanOptionSym(stage0Pair?.ce?.sym || `NIFTY_${targetCycle.exp}_${activeCeStrike}CE`);
  const activePeSym = curLive ? curLive.pe.symbol : cleanOptionSym(stage0Pair?.pe?.sym || `NIFTY_${targetCycle.exp}_${activePeStrike}PE`);

  const priorOptCfg = {
    ...cfg,
    rmseScale: cfg.optionRmseScale ?? 28,
    hmaScale: cfg.optionHmaScale ?? 12,
    weights: cfg.optionWeights ?? SIMILARITY.optionWeights,
    minBuckets: Math.max(6, pLen * 5),
  };
  const priorFallbackCfg = { ...priorOptCfg, weights: { shape: 0.6, size: 0.4 } };
  const priorGiftCfg = { ...cfg, minBuckets: Math.max(6, pLen * Math.min(6, cfg.minHoursPerDay)) };
  const upToPriorOpt = pLen * OPT_SLOTS_PER_DAY - 1;
  const upToPriorGift = pLen * ((24 * 60) / cfg.bucketMin) - 1;

  // Score (or reuse cached) strictly-earlier historical cycle pairs (hPrev = cycles[j-1], hCur = cycles[j])
  const poolKey = `${store.contractCount}:${targetCycle.exp}:${pLen}`;
  let candidates = priorPoolCache.get(poolKey);
  if (!candidates) {
    candidates = [];
    for (let j = 1; j < targetIdx; j += 1) {
      const hCur = cycles[j];
      const hPrev = cycles[j - 1];
      // Strict zero-lookahead: historical expiry must be strictly before priorCycle began
      if (hCur.exp >= priorCycle.days[0]) continue;
      if (hPrev.days.length < pLen || hCur.days.length < 3) continue;

      const hPriorDays = hPrev.days.slice(-pLen);
      const hPrior = resolveStretch(hPrev, hPriorDays);
      if (!hPrior) continue;

      const pCe = scoreWeek(curPrior.ce, hPrior.ce, upToPriorOpt, priorOptCfg)
        || scoreWeek(curPrior.ce, hPrior.ce, upToPriorOpt, priorFallbackCfg);
      const pPe = scoreWeek(curPrior.pe, hPrior.pe, upToPriorOpt, priorOptCfg)
        || scoreWeek(curPrior.pe, hPrior.pe, upToPriorOpt, priorFallbackCfg);
      if (!pCe && !pPe) continue;
      const pGift = curPrior.gift && hPrior.gift ? scoreWeek(curPrior.gift, hPrior.gift, upToPriorGift, priorGiftCfg) : null;
      const pOptAvg = pCe && pPe ? 0.5 * (pCe.score + pPe.score) : (pCe?.score ?? pPe?.score ?? 0);
      const priorScore = Math.round(pGift ? 0.40 * pGift.score + 0.60 * pOptAvg : pOptAvg);

      candidates.push({ j, cycle: hCur, prevCycle: hPrev, priorScore });
    }
    candidates.sort((a, b) => b.priorScore - a.priorScore);
    const pSize = Math.min(25, Math.max(8, Math.round(candidates.length * 0.35)));
    candidates.forEach((c, idx) => {
      c.stage0Rank = idx + 1;
      c.inStage0Pool = idx < pSize;
    });
    if (priorPoolCache.size >= 16) priorPoolCache.delete(priorPoolCache.keys().next().value);
    priorPoolCache.set(poolKey, candidates);
  }
  const usableCandidates = candidates.filter((c) => c.cycle.days.length >= Math.max(3, activeStage));
  if (!usableCandidates.length) return { ...st, status: 'too-early', expiry: targetCycle.exp, matches: [] };
  const poolSize = Math.min(25, Math.max(8, Math.round(candidates.length * 0.35)));

  // Helper to evaluate candidates at any stage `s` (0 .. activeStage)
  const evaluateAtStage = (s) => {
    const w = STAGE_WEIGHTS[Math.min(STAGE_WEIGHTS.length - 1, s)];
    if (s === 0) {
      return usableCandidates.map((c) => {
        const fullBuilt = resolveStretch(c.cycle, c.cycle.days);
        if (!fullBuilt) return null;
        return {
          ...c,
          built: fullBuilt,
          sliceDays: c.cycle.days,
          fullCeSeries: fullBuilt.ce.series,
          fullPeSeries: fullBuilt.pe.series,
          liveCeScore: null,
          livePeScore: null,
          liveGiftScore: null,
          liveJointScore: null,
          ceParts: null,
          peParts: null,
          isIntersection: c.inStage0Pool,
          funnelScore: c.priorScore,
          ceFunnelScore: c.priorScore,
          peFunnelScore: c.priorScore,
          effectiveRankScore: c.priorScore + (c.inStage0Pool ? 5 : 0),
        };
      }).filter(Boolean).sort((a, b) => b.effectiveRankScore - a.effectiveRankScore);
    }

    const sDays = targetCycle.days.slice(0, s);
    const sCur = s === activeStage ? curLive : resolveStretch(targetCycle, sDays);
    if (!sCur) return [];
    const sEndsOnExp = sDays.at(-1) === targetCycle.exp;
    const sOptCfg = {
      ...cfg,
      rmseScale: cfg.optionRmseScale ?? 28,
      hmaScale: cfg.optionHmaScale ?? 12,
      weights: cfg.optionWeights ?? SIMILARITY.optionWeights,
      minBuckets: Math.max(5, s * 5),
    };
    const sFallbackCfg = { ...sOptCfg, weights: { shape: 0.6, size: 0.4 } };
    const sGiftCfg = { ...cfg, minBuckets: Math.max(5, s * Math.min(6, cfg.minHoursPerDay)) };
    const upToSOpt = s * OPT_SLOTS_PER_DAY - 1;
    const upToSGift = s * ((24 * 60) / cfg.bucketMin) - 1;

    const evalPass = (allowFallback) => {
      const list = [];
      for (const c of usableCandidates) {
        if (c.cycle.days.length < s) continue;
        const hSlice = sEndsOnExp ? c.cycle.days.slice(-s) : c.cycle.days.slice(0, s);
        const hBuilt = resolveStretch(c.cycle, hSlice);
        if (!hBuilt) continue;
        const ceSc = scoreWeek(sCur.ce, hBuilt.ce, upToSOpt, sOptCfg)
          || (allowFallback ? scoreWeek(sCur.ce, hBuilt.ce, upToSOpt, sFallbackCfg) : null);
        const peSc = scoreWeek(sCur.pe, hBuilt.pe, upToSOpt, sOptCfg)
          || (allowFallback ? scoreWeek(sCur.pe, hBuilt.pe, upToSOpt, sFallbackCfg) : null);
        if (!ceSc || !peSc) continue;
        const giftSc = sCur.gift && hBuilt.gift ? scoreWeek(sCur.gift, hBuilt.gift, upToSGift, sGiftCfg) : null;
        const liveJoint = giftSc
          ? Math.round(0.38 * ceSc.score + 0.38 * peSc.score + 0.24 * giftSc.score)
          : Math.round(0.50 * ceSc.score + 0.50 * peSc.score);
        const ceLiveMix = giftSc ? 0.80 * ceSc.score + 0.20 * giftSc.score : ceSc.score;
        const peLiveMix = giftSc ? 0.80 * peSc.score + 0.20 * giftSc.score : peSc.score;

        const funnelScore = Math.round(w.wPrior * c.priorScore + w.wLive * liveJoint);
        const ceFunnelScore = Math.round(w.wPrior * c.priorScore + w.wLive * ceLiveMix);
        const peFunnelScore = Math.round(w.wPrior * c.priorScore + w.wLive * peLiveMix);
        const isIntersection = c.inStage0Pool && liveJoint >= 40;

        const fullCe = s === activeStage ? buildOptionStretch(hBuilt.ceContract, c.cycle.days) : null;
        const fullPe = s === activeStage ? buildOptionStretch(hBuilt.peContract, c.cycle.days) : null;

        list.push({
          ...c,
          built: hBuilt,
          sliceDays: hSlice,
          fullCeSeries: fullCe?.series || hBuilt.ce.series,
          fullPeSeries: fullPe?.series || hBuilt.pe.series,
          liveCeScore: ceSc.score,
          livePeScore: peSc.score,
          liveGiftScore: giftSc ? giftSc.score : null,
          liveJointScore: liveJoint,
          ceParts: ceSc.parts,
          peParts: peSc.parts,
          isIntersection,
          funnelScore,
          ceFunnelScore,
          peFunnelScore,
          // Intersection bonus (+6) keeps genuine PriorWk ∩ LiveWk survivors ahead unless a non-pool twin fits >6 pts better
          effectiveRankScore: funnelScore + (isIntersection ? 6 : 0),
        });
      }
      return list;
    };

    let out = evalPass(false);
    if (out.length < 5) out = evalPass(true);
    return out.sort((a, b) => b.effectiveRankScore - a.effectiveRankScore);
  };

  const rankedNow = evaluateAtStage(activeStage);
  if (!rankedNow.length) return { ...st, status: 'too-early', expiry: targetCycle.exp, matches: [] };

  // Track which top-5 twins from previous stage survived vs dropped out on this stage!
  const prevTopMap = new Map();
  if (activeStage >= 1) {
    const prevRanked = evaluateAtStage(activeStage - 1).slice(0, 5);
    prevRanked.forEach((p, i) => prevTopMap.set(p.cycle.exp, { rank: i + 1, score: p.funnelScore }));
  }

  const top5Joint = rankedNow.slice(0, 5);
  const top5Set = new Set(top5Joint.map((x) => x.cycle.exp));
  const nowByExp = new Map(rankedNow.map((x) => [x.cycle.exp, x]));

  const droppedTwins = [];
  for (const [pExp, pInfo] of prevTopMap.entries()) {
    if (!top5Set.has(pExp)) {
      const curState = nowByExp.get(pExp);
      droppedTwins.push({
        expiry: pExp,
        prevStage: activeStage - 1,
        prevRank: pInfo.rank,
        prevScore: pInfo.score,
        liveScoreNow: curState?.liveJointScore ?? null,
        reason: curState
          ? `Diverged on Day ${activeStage} (live fit ${curState.liveJointScore}/100)`
          : `Fell out on Day ${activeStage}`,
      });
    }
  }

  // Compute spread outcomes from activeStage -> Expiry across Top 5 survivors
  const enrichOutcome = (item) => {
    const hDays = item.cycle.days;
    const outcomeSlice = activeStage === 0
      ? [hDays[0]] // Stage 0 measures full upcoming week: Day 1 09:30 -> Expiry 15:15
      : item.sliceDays;
    // Note: when activeStage === 0, force full-cycle Day 1 09:30 -> Expiry 15:15
    const outcome = activeStage === 0
      ? computeSpreadOutcome(store, item.cycle.exp, item.built.atm, hDays)
      : computeSpreadOutcome(store, item.cycle.exp, item.built.atm, outcomeSlice);
    const stageCloseDay = activeStage === 0 ? item.prevCycle.days.at(-1) : item.sliceDays.at(-1);
    const spotStart = spotCloseByDay.get(stageCloseDay) ?? item.built.spot0;
    const spotEnd = spotCloseByDay.get(item.cycle.exp) ?? spotStart;
    const spotMove = Number.isFinite(spotStart) && Number.isFinite(spotEnd) ? Math.round(spotEnd - spotStart) : null;
    return { outcome, spotMove };
  };

  const survivorStats = top5Joint.map((item) => ({ item, ...enrichOutcome(item) }));
  const totalSurvivors = survivorStats.length;

  let bcWins = 0, bcTot = 0, bcSum = 0;
  let bpWins = 0, bpTot = 0, bpSum = 0;
  const spotMoves = [];
  for (const s of survivorStats) {
    const bc = s.outcome?.bearCall;
    const bp = s.outcome?.bullPut;
    if (bc) { bcTot += 1; bcSum += bc.pts; if (bc.pts > 0) bcWins += 1; }
    if (bp) { bpTot += 1; bpSum += bp.pts; if (bp.pts > 0) bpWins += 1; }
    if (s.spotMove != null) spotMoves.push(s.spotMove);
  }
  const bcAvg = bcTot ? round1(bcSum / bcTot) : 0;
  const bpAvg = bpTot ? round1(bpSum / bpTot) : 0;
  const bcRate = bcTot ? Math.round((bcWins / bcTot) * 100) : 0;
  const bpRate = bpTot ? Math.round((bpWins / bpTot) * 100) : 0;

  // Build plain-English Trader Verdict
  let favoredSide = 'neutral';
  let headline = 'Mixed / Split Twins — Wait for Next Day Confirmation';
  let conviction = 'neutral';
  if (bcRate >= 75 && bpRate >= 75) {
    favoredSide = 'both';
    conviction = 'high';
    headline = `Range / Decay Pin · Both 50-OTM Spreads Won (${bcWins}/${bcTot} Bear Call & ${bpWins}/${bpTot} Bull Put)`;
  } else if (bcRate >= bpRate && bcWins >= 3 && bcTot >= 4) {
    favoredSide = 'CE';
    conviction = bcRate >= 75 ? 'high' : 'moderate';
    headline = `${conviction === 'high' ? 'High-Conviction' : 'Moderate Tilt'}: Bear Call Spread (Sell ${activeCeStrike} CE / Buy ${activeCeStrike + 300} CE)`;
  } else if (bpRate > bcRate && bpWins >= 3 && bpTot >= 4) {
    favoredSide = 'PE';
    conviction = bpRate >= 75 ? 'high' : 'moderate';
    headline = `${conviction === 'high' ? 'High-Conviction' : 'Moderate Tilt'}: Bull Put Spread (Sell ${activePeStrike} PE / Buy ${activePeStrike - 300} PE)`;
  }

  // Live option SMA 50 health / divergence check
  const curCeSeries = curLive
    ? curLive.ce.series
    : (stage0CeBar ? [[2, round1(stage0CeBar.c), stage0CeBar.h50 != null ? round1(Math.max(0, stage0CeBar.h50)) : null, stage0CeBar.h130 != null ? round1(Math.max(0, stage0CeBar.h130)) : null, stage0CeBar.s50 != null ? round1(Math.max(0, stage0CeBar.s50)) : null]] : []);
  const curPeSeries = curLive
    ? curLive.pe.series
    : (stage0PeBar ? [[2, round1(stage0PeBar.c), stage0PeBar.h50 != null ? round1(Math.max(0, stage0PeBar.h50)) : null, stage0PeBar.h130 != null ? round1(Math.max(0, stage0PeBar.h130)) : null, stage0PeBar.s50 != null ? round1(Math.max(0, stage0PeBar.s50)) : null]] : []);

  let liveAlignment = 'Stage 0 Pre-Week Watchlist: wait for Day 1 (09:30+) to confirm which 50-OTM option rejects below Option SMA 50.';
  if (curLive) {
    const lastCe = curCeSeries.at(-1);
    const lastPe = curPeSeries.at(-1);
    if (favoredSide === 'CE' && lastCe && lastCe[4] != null) {
      liveAlignment = lastCe[1] <= lastCe[4] * 1.03
        ? `Confirmed: ${activeCeStrike} CE (₹${lastCe[1]}) is decaying below Option SMA 50 (₹${lastCe[4]}) — aligned with Bear Call.`
        : `Caution / Divergence: ${activeCeStrike} CE (₹${lastCe[1]}) is currently above Option SMA 50 (₹${lastCe[4]}) — wait for SMA 50 rejection.`;
    } else if (favoredSide === 'PE' && lastPe && lastPe[4] != null) {
      liveAlignment = lastPe[1] <= lastPe[4] * 1.03
        ? `Confirmed: ${activePeStrike} PE (₹${lastPe[1]}) is decaying below Option SMA 50 (₹${lastPe[4]}) — aligned with Bull Put.`
        : `Caution / Divergence: ${activePeStrike} PE (₹${lastPe[1]}) is currently above Option SMA 50 (₹${lastPe[4]}) — wait for SMA 50 rejection.`;
    } else if (favoredSide === 'both') {
      liveAlignment = 'Both 50-OTM sides decayed across surviving twins; sell whichever side prints the cleaner GIFT + Option SMA 50 rejection.';
    } else {
      liveAlignment = 'Surviving twins are split on expiry direction; rely strictly on E1 + Master HLM-D option SMA 50 triggers.';
    }
  }

  // Forward projection cones (Today -> Expiry 15:15) in real Rupees (₹)
  const ceCone = buildForwardCone({
    curSeries: curCeSeries,
    activeStage,
    fullDaysCount: fullDays.length,
    survivors: top5Joint,
    type: 'CE',
  });
  const peCone = buildForwardCone({
    curSeries: curPeSeries,
    activeStage,
    fullDaysCount: fullDays.length,
    survivors: top5Joint,
    type: 'PE',
  });

  const formatSurvivor = (item, type) => {
    const isCe = type === 'CE';
    const { outcome, spotMove } = enrichOutcome(item);
    const stObj = isCe ? item.built.ce : item.built.pe;
    const strike = isCe ? item.built.ceStrike : item.built.peStrike;
    const expClose = isCe ? item.built.ceExpClose : item.built.peExpClose;
    const sideSpread = isCe ? outcome?.bearCall : outcome?.bullPut;
    const stayedFromPrev = prevTopMap.has(item.cycle.exp);
    const badge = activeStage === 0
      ? `Stage 0 Watchlist #${item.stage0Rank}`
      : item.isIntersection
        ? (stayedFromPrev ? `Survived Stage 0 → Day ${activeStage}` : `Prior Pool #${item.stage0Rank} ∩ Day ${activeStage}`)
        : 'Newly Converged (Mid-Week Shift)';

    return {
      type,
      expiry: item.cycle.exp,
      priorExpiry: item.prevCycle.exp,
      weekStart: dayAt(item.sliceDays[0], cfg),
      weekEnd: dayAt(item.sliceDays.at(-1), cfg) + DAY_MS - 1,
      days: item.sliceDays,
      fullDays: item.cycle.days,
      atm: item.built.atm,
      strike,
      symbol: stObj.symbol,
      startPrice: stObj.startPrice,
      endPrice: stObj.endPrice,
      expiryClose: expClose,
      score: isCe ? item.ceFunnelScore : item.peFunnelScore,
      funnelJointScore: item.funnelScore,
      priorScore: item.priorScore,
      liveOptionScore: isCe ? item.liveCeScore : item.livePeScore,
      liveGiftScore: item.liveGiftScore,
      isIntersection: item.isIntersection,
      stayedFromPrev,
      badge,
      parts: isCe ? item.ceParts : item.peParts,
      series: stObj.series,
      fullSeries: isCe ? item.fullCeSeries : item.fullPeSeries,
      spotMove,
      spreadName: isCe ? `Bear Call (Sell ${strike} CE / Buy ${strike + 300} CE)` : `Bull Put (Sell ${strike} PE / Buy ${strike - 300} PE)`,
      spreadOutcome: sideSpread || null,
      horizonLabel: activeStage === 0 ? 'Full Week → Expiry' : (activeStage < fullDays.length ? 'Remaining Days → Expiry' : 'Cycle → Expiry'),
    };
  };

  const ceSurvivors = [...rankedNow]
    .sort((a, b) => (b.ceFunnelScore + (b.isIntersection ? 6 : 0)) - (a.ceFunnelScore + (a.isIntersection ? 6 : 0)))
    .slice(0, 3)
    .map((item) => formatSurvivor(item, 'CE'));

  const peSurvivors = [...rankedNow]
    .sort((a, b) => (b.peFunnelScore + (b.isIntersection ? 6 : 0)) - (a.peFunnelScore + (a.isIntersection ? 6 : 0)))
    .slice(0, 3)
    .map((item) => formatSurvivor(item, 'PE'));

  const intersectionCount = top5Joint.filter((x) => x.isIntersection).length;
  const availableExpiries = cycles
    .slice(1)
    .slice(-52)
    .reverse()
    .map((c) => ({
      expiry: c.exp,
      completedDays: c.days.length,
      isUpcoming: c.exp >= lastCompleteDay,
    }));

  const value = {
    status: 'ok',
    expiry: targetCycle.exp,
    priorExpiry: priorCycle.exp,
    priorDays: curPriorDays,
    activeStage,
    completedCount,
    stages,
    completedDays: visibleCompletedDays,
    remainingDays: remainingCalendar,
    fullDays,
    poolSize,
    totalHistoricalCycles: candidates.length,
    intersectionSurvivorsInTop5: intersectionCount,
    droppedTwins: droppedTwins.slice(0, 3),
    availableExpiries,
    currentMeta: {
      expiry: targetCycle.exp,
      atm: activeAtm,
      ceStrike: activeCeStrike,
      peStrike: activePeStrike,
      ceSymbol: activeCeSym,
      peSymbol: activePeSym,
      ceStartPrice: curLive ? curLive.ce.startPrice : (stage0CeBar ? round1(stage0CeBar.c) : null),
      ceEndPrice: curLive ? curLive.ce.endPrice : (stage0CeBar ? round1(stage0CeBar.c) : null),
      peStartPrice: curLive ? curLive.pe.startPrice : (stage0PeBar ? round1(stage0PeBar.c) : null),
      peEndPrice: curLive ? curLive.pe.endPrice : (stage0PeBar ? round1(stage0PeBar.c) : null),
    },
    currentCeSeries: curCeSeries,
    currentPeSeries: curPeSeries,
    ceCone,
    peCone,
    verdict: {
      favoredSide,
      conviction,
      headline,
      liveAlignment,
      totalSurvivors,
      bearCall: {
        wins: bcWins,
        total: bcTot,
        winPct: bcRate,
        avgPts: bcAvg,
        avgRupees25Lots: Math.round(bcAvg * 1625),
      },
      bullPut: {
        wins: bpWins,
        total: bpTot,
        winPct: bpRate,
        avgPts: bpAvg,
        avgRupees25Lots: Math.round(bpAvg * 1625),
      },
      spotMoveToExpiry: spotMoves.length
        ? {
          median: medianOf(spotMoves),
          min: Math.min(...spotMoves),
          max: Math.max(...spotMoves),
        }
        : null,
    },
    ceSurvivors,
    peSurvivors,
  };
  funnelCache = { key: cacheKey, value };
  return value;
}
