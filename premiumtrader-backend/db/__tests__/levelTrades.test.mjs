import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeHMASeries } from '../../strategy/indicators.js';
import { simulateLevelTrades, tradeStats, lotOn } from '../../levelTrades.js';

const IST = 330 * 60000;
const istMin = (ts) => { const d = new Date(ts + IST); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const istDate = (ts) => new Date(ts + IST).toISOString().slice(0, 10);

// Weekdays Mar–Jun 2026, 15m bars 06:30–23:45 IST, a wavy price; every day predicted with alternating direction.
function setup() {
  const bars = [];
  let k = 0;
  for (let t = Date.UTC(2026, 2, 2); t <= Date.UTC(2026, 5, 30); t += 86400000) {
    const wd = new Date(t).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    for (let m = 6 * 60 + 30; m < 24 * 60; m += 15, k++) {
      const p = 24000 + 300 * Math.sin(k / 90) + 120 * Math.sin(k / 23) + 40 * Math.sin(k / 7);
      bars.push({ ts: t + m * 60000 - IST, open: p - 3, high: p + 12, low: p - 12, close: p + 3 });
    }
  }
  const days = new Map();
  const dates = [...new Set(bars.map((b) => istDate(b.ts)))];
  dates.forEach((d, i) => {
    const expiry = dates[Math.min(dates.length - 1, i + (4 - (i % 5)))];
    days.set(d, { dir: i % 3 ? 'down' : 'up', agree: 2 + (i % 2), of: 3, levels: { High: 24300, Mid: 24000, Low: 23700 }, expiry });
  });
  return { bars, days, fast: computeHMASeries(bars, 50), slow: computeHMASeries(bars, 130) };
}

test('trend trades: in-session entries matching the prediction, one at a time, risk capped', () => {
  const { bars, days, fast, slow } = setup();
  for (const exit of ['mid', 'far', 'split', 'day', 'expiry']) {
    const trades = simulateLevelTrades({ bars, fast, slow, days, exit });
    assert.ok(trades.length > 5, `${exit}: some trades`);
    const sorted = [...trades].sort((a, b) => a.entryTs - b.entryTs);
    sorted.forEach((t, i) => {
      const m = istMin(t.entryTs), me = istMin(t.exitTs);
      assert.ok(m >= 555 && m < 930 && me >= 555 && me < 930, 'entry and exit in 09:15–15:30');
      assert.ok(t.risk > 0 && t.risk <= 200);
      assert.equal(t.side === 'short' ? 'down' : 'up', days.get(t.day).dir);
      if (i) assert.ok(t.entryTs > sorted[i - 1].exitTs, 'one trade at a time');
      // A loss beyond the risk only comes from a gap past the SL, filled at a later day's 09:15 open.
      if (t.pts < -t.risk - 0.01) assert.ok(t.carried && me === 555, 'loss beyond risk = gap at 09:15');
      if (exit === 'day') assert.equal(t.exitDay, t.day);
      assert.ok(t.exitDay <= days.get(t.day).expiry, 'closed by expiry');
      if (exit === 'mid') assert.ok(t.side === 'short' ? t.entry > 24000 : t.entry < 24000, 'Mid beyond the entry');
    });
  }
  const any = simulateLevelTrades({ bars, fast, slow, days, exit: 'day', filter: 'none' });
  assert.ok(any.length >= simulateLevelTrades({ bars, fast, slow, days, exit: 'day' }).length);
});

test('stats: totals, drawdown in points and rupees, streaks', () => {
  const mk = (i, pts, lot = 65) => ({ day: `2026-01-0${i}`, exitDay: `2026-01-0${i}`, exitTs: i, pts, risk: 50, rs: pts * lot, reason: pts < 0 ? 'SL' : 'Mid', carried: false });
  const s = tradeStats('x', [mk(1, 100), mk(2, -50), mk(3, -30), mk(4, 40), mk(5, -70)]);
  assert.equal(s.n, 5);
  assert.equal(s.totalPts, -10);
  assert.equal(s.maxDdPts, 110); // peak +100 → low −10
  assert.equal(s.maxDdRs, 110 * 65);
  assert.equal(s.worstStreak, 2);
  assert.equal(s.sl, 3);
  assert.equal(s.avgR, -0.04);
  assert.equal(s.worstPts, -70);
  assert.equal(lotOn('2024-05-01'), 25);
  assert.equal(lotOn('2025-06-01'), 75);
  assert.equal(lotOn('2026-02-01'), 65);
});
