// Candle cache: every (instrument, interval, IST day) is fetched from Kite once
// and kept in SQLite. Today (and future days) are never marked complete, so
// they're refetched until the day is over.

import { addDays, toInputDate } from './strategy/session.js';

// Kite's maximum days per historical request, by interval.
const MAX_DAYS_PER_REQUEST = {
  minute: 60, '3minute': 100, '5minute': 100, '10minute': 100,
  '15minute': 200, '30minute': 200, '60minute': 400, day: 2000,
};

// Kite allows 3 historical requests/second; stay safely under it.
const REQUEST_GAP_MS = 400;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const IST_OFFSET_MS = 330 * 60000;
/** Today's date in IST as YYYY-MM-DD. */
export const todayIST = (now = Date.now()) => new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);

/** YYYY-MM-DD strings from `from` to `to` inclusive (calendar days). */
export function daysBetween(from, to) {
  const out = [];
  for (let d = new Date(`${from}T00:00:00`); toInputDate(d) <= to; d = addDays(d, 1)) out.push(toInputDate(d));
  return out;
}

/** Group sorted day strings into contiguous runs of at most `maxLen` days. */
export function toRanges(days, maxLen) {
  const ranges = [];
  for (const day of days) {
    const cur = ranges[ranges.length - 1];
    const next = cur && toInputDate(addDays(new Date(`${cur.to}T00:00:00`), 1));
    if (cur && next === day && daysBetween(cur.from, day).length <= maxLen) cur.to = day;
    else ranges.push({ from: day, to: day });
  }
  return ranges;
}

// Instruments whose candles are built from 1-minute data on the clock grid
// (09:00, 09:15, 09:30 for 15m), like TradingView. Kite starts GIFT NIFTY's
// candles at the session open, which moved to 05:10 on 30 Nov 2026 and shifted
// every 15m candle to 09:10, 09:25...; the strategy is defined on the clock grid.
export const CLOCK_GRID_TOKENS = new Set([291849]);
const MINUTES = { '3minute': 3, '5minute': 5, '10minute': 10, '15minute': 15, '30minute': 30, '60minute': 60 };

/** 1-minute candles → `minutes` candles on the IST clock grid. Volume adds up; OI is the last one. */
export function aggregateToGrid(rows, minutes) {
  const ms = minutes * 60000;
  const out = new Map();
  const sorted = (rows || [])
    .map((c) => ({ ...c, ts: new Date(c.date).getTime() }))
    .filter((c) => Number.isFinite(c.ts))
    .sort((a, b) => a.ts - b.ts);
  for (const c of sorted) {
    const bucket = Math.floor((c.ts + IST_OFFSET_MS) / ms) * ms - IST_OFFSET_MS;
    const b = out.get(bucket);
    if (!b) out.set(bucket, { date: new Date(bucket), open: +c.open, high: +c.high, low: +c.low, close: +c.close, volume: c.volume == null ? null : +c.volume, oi: c.oi == null ? null : +c.oi });
    else {
      b.high = Math.max(b.high, +c.high);
      b.low = Math.min(b.low, +c.low);
      b.close = +c.close;
      if (c.volume != null) b.volume = (b.volume ?? 0) + +c.volume;
      if (c.oi != null) b.oi = +c.oi;
    }
  }
  return [...out.values()];
}

/**
 * Make sure every day in [from, to] is cached, fetching only what's missing.
 * @param {object} db
 * @param {function} fetchHistorical (token, interval, fromStr, toStr) => Promise<Array<{date, open, high, low, close, volume, oi}>>
 * @returns {Promise<{fetchedDays:number, requests:number}>}
 */
export async function ensureCandles(db, fetchHistorical, { token, interval, from, to, onProgress, now = Date.now() }) {
  const today = todayIST(now);
  const wanted = daysBetween(from, to).filter((d) => d <= today);
  const have = new Set(
    db.prepare('SELECT day FROM candle_days WHERE instrument_token = ? AND interval = ? AND complete = 1 AND day BETWEEN ? AND ?')
      .all(token, interval, from, to).map((r) => r.day),
  );
  const missing = wanted.filter((d) => !have.has(d));
  if (!missing.length) return { fetchedDays: 0, requests: 0 };

  const fromMinutes = CLOCK_GRID_TOKENS.has(Number(token)) && MINUTES[interval];
  const ranges = toRanges(missing, MAX_DAYS_PER_REQUEST[fromMinutes ? 'minute' : interval] || 60);
  const fetchRange = async (f, t) => (fromMinutes
    ? aggregateToGrid(await fetchHistorical(token, 'minute', f, t), fromMinutes)
    : fetchHistorical(token, interval, f, t));
  const insertCandle = db.prepare(`INSERT INTO candles (instrument_token, interval, ts, open, high, low, close, volume, oi)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(instrument_token, interval, ts) DO UPDATE SET open = excluded.open, high = excluded.high,
      low = excluded.low, close = excluded.close, volume = excluded.volume, oi = excluded.oi`);
  const clearRange = db.prepare('DELETE FROM candles WHERE instrument_token = ? AND interval = ? AND ts BETWEEN ? AND ?');
  const markDay = db.prepare(`INSERT INTO candle_days (instrument_token, interval, day, complete, fetched_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(instrument_token, interval, day) DO UPDATE SET complete = excluded.complete, fetched_at = excluded.fetched_at`);

  let requests = 0;
  for (const [i, range] of ranges.entries()) {
    if (i > 0) await sleep(REQUEST_GAP_MS);
    onProgress?.({ step: i + 1, of: ranges.length, from: range.from, to: range.to });
    const rows = await fetchRange(`${range.from} 00:00:00`, `${range.to} 23:59:59`);
    requests += 1;
    db.exec('BEGIN');
    try {
      // A refetched day replaces what was saved: Kite can return the same day's candles on a
      // different time grid (e.g. 09:00, 09:15 one time, 09:10, 09:25 another), and mixing the
      // two would interleave two candle series.
      if (rows?.length) {
        clearRange.run(token, interval, Date.parse(`${range.from}T00:00:00+05:30`), Date.parse(`${range.to}T23:59:59.999+05:30`));
      }
      for (const c of rows || []) {
        const ts = new Date(c.date).getTime();
        if (!Number.isFinite(ts)) continue;
        insertCandle.run(token, interval, ts, +c.open, +c.high, +c.low, +c.close, c.volume == null ? null : +c.volume, c.oi == null ? null : +c.oi);
      }
      const fetchedAt = Date.now();
      for (const day of daysBetween(range.from, range.to)) markDay.run(token, interval, day, day < today ? 1 : 0, fetchedAt);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return { fetchedDays: missing.length, requests };
}

/** Cached candles for [from, to] (IST days), oldest first, as engine-ready objects. */
export function getCandles(db, { token, interval, from, to }) {
  const fromMs = Date.parse(`${from}T00:00:00+05:30`);
  const toMs = Date.parse(`${to}T23:59:59.999+05:30`);
  return db.prepare('SELECT ts, open, high, low, close, volume FROM candles WHERE instrument_token = ? AND interval = ? AND ts BETWEEN ? AND ? ORDER BY ts')
    .all(token, interval, fromMs, toMs)
    .map((r) => ({ time: r.ts, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume ?? 0 }));
}
