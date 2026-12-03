import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../index.js';
import { computeNextDay, nextDayResult, resetNextDayCache } from '../../nextDay.js';

const IST = (y, m, d, hh, mm) => Date.UTC(y, m - 1, d, hh, mm) - 330 * 60000;

// Weekdays Mar–Oct 2026, 15m GIFT-like bars 06:30–23:45 IST, a wavy price.
function synthBars() {
  const bars = [];
  let k = 0;
  for (let t = Date.UTC(2026, 2, 2); t <= Date.UTC(2026, 9, 30); t += 86400000) {
    const wd = new Date(t).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const d = new Date(t);
    for (let m = 6 * 60 + 30; m < 24 * 60; m += 15, k++) {
      const p = 24000 + 300 * Math.sin(k / 90) + 120 * Math.sin(k / 23) + 40 * Math.sin(k / 7);
      bars.push({ ts: IST(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), Math.floor(m / 60), m % 60), open: p - 3, high: p + 12, low: p - 12, close: p + 3 });
    }
  }
  return bars;
}

test('walk-forward predictions, level tables and the latest prediction', () => {
  const bars = synthBars();
  const r = computeNextDay({ bars, now: bars.at(-1).ts + 86400000 });
  assert.equal(r.status, 'ok');
  assert.ok(r.backtest.predictions > 50);
  const all = r.backtest.next.find((x) => x.label === 'All days');
  assert.equal(all.n, r.backtest.predictions);
  const ups = r.backtest.next.find((x) => x.label === 'Up (all)'), downs = r.backtest.next.find((x) => x.label === 'Down (all)');
  assert.equal(ups.n + downs.n, all.n);
  assert.equal(ups.dirRight + downs.dirRight, r.backtest.dirRight);
  assert.ok(r.backtest.expiry.find((x) => x.label === 'All days').n > 0);
  // Tomorrow's prediction: 3 matches, each from before the fixed week, positions within ±1.
  const L = r.latest;
  assert.ok(L && L.prediction.matches.length === 3);
  for (const m of L.prediction.matches) {
    assert.ok(m.next.day < L.week.from);
    assert.ok(Math.abs(m.position - L.position) <= 1);
  }
  assert.ok(['up', 'down'].includes(L.prediction.dir));
  assert.ok(L.week.levels.High >= L.week.levels.Mid && L.week.levels.Mid >= L.week.levels.Low);
});

test('first touches 09:15–15:00 trade to the stop or the 15:30 close', () => {
  const bars = synthBars();
  const day = '2026-10-20';
  const at = (h, m) => Date.parse(`${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+05:30`);
  const bar = (ts) => bars.find((b) => b.ts === ts);
  const touchBar = bar(at(10, 0));
  const setups = [
    { side: 'long', touch: touchBar.low + 1, touchTs: at(10, 0), stop: touchBar.low - 1000 },  // never stopped → 15:30 close
    { side: 'short', touch: touchBar.close, touchTs: at(10, 0), stop: touchBar.high + 1 },     // stopped... maybe
    { side: 'long', touch: 1, touchTs: at(16, 0), stop: 0 },                                  // after 15:00: ignored
  ];
  const r = computeNextDay({ bars, setups, now: bars.at(-1).ts + 86400000 });
  const all = r.backtest.touches.find((x) => x.label === 'All first touches');
  assert.equal(all.n, 2); // the 16:00 touch is ignored
  const close1530 = bar(at(15, 15)).close;
  const longAll = r.backtest.touches.find((x) => x.label === 'Long at rising HMA 50 · all');
  assert.equal(longAll.n, 1);
  assert.equal(longAll.avgPts, Math.round((close1530 - setups[0].touch) * 100) / 100);
});

test('the route answers "computing" first, then the cached result', async () => {
  resetNextDayCache();
  const db = openDb(':memory:');
  let calls = 0;
  const run = () => { calls += 1; return Promise.resolve({ status: 'ok', marker: 42 }); };
  const first = nextDayResult(db, { run });
  assert.equal(first.status, 'computing');
  await new Promise((r) => setImmediate(r));
  const second = nextDayResult(db, { run });
  assert.equal(second.marker, 42);
  assert.equal(calls, 1);
  resetNextDayCache();
  assert.equal(nextDayResult(db, { run }).marker, 42); // reloaded from the saved copy, no recompute
  assert.equal(calls, 1);
});
