import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DEFA, lines, findSignals, giftStop, optionState, planTrade, findExit, giftCrossBack, pickExpiry, lotsFor,
  isPatternA, isPatternB, isThetaChop, istDay, istHM,
} from '../defA.js';

// Real candles around one of the 80 backtest trades (30 Oct 2026 14:15 long, NIFTY 3 Nov 23050 CE).
// In the backtest it entered at ₹118.40 and left on the +60% trail at ₹259.75 (+₹8,938 a lot after ₹250 costs).
const F = JSON.parse(fs.readFileSync(new URL('./fixtures/defA_2026-10-30.json', import.meta.url)));
const bars = (a) => a.map(([time, open, high, low, close]) => ({ time, open, high, low, close }));
const gift = bars(F.gift);
const ce = bars(F.ce);
const pe = bars(F.pe);
const at = (ms) => `${istDay(ms)} ${istHM(ms)}`;

test('Definition A: finds the 30 Oct 14:15 long with the backtest level and stop', () => {
  const sig = findSignals(gift).find((s) => istDay(s.ts) === '2026-10-30');
  assert.ok(sig);
  assert.equal(at(sig.ts), '2026-10-30 14:15');
  assert.equal(sig.side, 'long');
  assert.ok(Math.abs(sig.level - 23088.765) < 0.001);
  assert.equal(sig.stopRaw, 22940.5);
  assert.deepEqual(giftStop(sig), { stop: 22940.5, dist: sig.level - 22940.5 });
});

test('option gate, sizing and exit match the backtest trade', () => {
  const sig = findSignals(gift).find((s) => istDay(s.ts) === '2026-10-30');
  const spot = F.nifty.find((b) => b[0] === sig.ts)[4];
  assert.equal(Math.round(spot / 50) * 50, 23050);
  const buy = optionState(ce, sig.ts);
  const opp = optionState(pe, sig.ts);
  const plan = planTrade({ sig, spot, strike: 23050, buy, opp });
  assert.equal(plan.ok, true);
  assert.equal(plan.pattern, 'A');
  assert.equal(plan.entry, 118.4);
  assert.equal(plan.lots, 10); // ₹50,000 ÷ (max(½ × 148.3, ½ × 118.4) × 65)
  assert.ok(Math.abs(plan.optionStop - 59.2) < 1e-9);
  assert.equal(plan.oppPrevHi, 598.7);

  const GL = lines(gift);
  const ex = findExit({ side: 'long', entryTs: buy.ts, entry: plan.entry, oppPrevHi: plan.oppPrevHi, expiry: '2026-11-03' }, ce, lines(ce), pe, giftCrossBack(gift, GL, 'long', sig.ts));
  assert.equal(ex.reason, 'trail');
  assert.equal(ex.price, 259.75);
  assert.ok(Math.abs((ex.price - plan.entry) * 65 - 250 - 8937.75) < 1e-6);
});

test('GIFT stop: under 100 points counts as 100, over 350 is skipped', () => {
  assert.deepEqual(giftStop({ side: 'long', level: 1000, stopRaw: 950 }), { stop: 900, dist: 100 });
  assert.deepEqual(giftStop({ side: 'short', level: 1000, stopRaw: 1040 }), { stop: 1100, dist: 100 });
  assert.equal(giftStop({ side: 'long', level: 1000, stopRaw: 600 }), null);
  assert.equal(giftStop({ side: 'long', level: 1000, stopRaw: null }), null);
});

test('option patterns; theta chop never passes', () => {
  const s = (h50, h130, s50) => ({ h50, h130, s50, close: 100 });
  assert.ok(isPatternA(s(3, 2, 1)));
  assert.ok(!isPatternA(s(3, 1, 2)));
  assert.ok(isPatternB(s(3, 1, 2), s(1, 3, 2)));
  assert.ok(!isPatternB(s(3, 1, 2), s(2, 1, 3)));
  assert.ok(isThetaChop(s(3, 1, 2), s(3, 1, 2)));
  const sig = { side: 'long', level: 1000, stopRaw: 850 };
  const chop = planTrade({ sig, spot: 23000, strike: 23000, buy: s(3, 1, 2), opp: s(3, 1, 2) });
  assert.equal(chop.ok, false);
  assert.match(chop.reason, /theta chop/);
  assert.match(planTrade({ sig, spot: 23000, strike: 23000, buy: { ...s(3, 2, 1), close: 10 }, opp: s(1, 3, 2) }).reason, /premium/);
  assert.match(planTrade({ sig, spot: 23000, strike: 23050, buy: s(3, 2, 1), opp: s(1, 3, 2) }).reason, /out of the money/);
});

test('expiry: nearest 1-12 days out, the same day only if nothing else', () => {
  assert.equal(pickExpiry(['2026-11-10', '2026-11-03', '2026-10-30'], '2026-10-30'), '2026-11-03');
  assert.equal(pickExpiry(['2026-10-30'], '2026-10-30'), '2026-10-30');
  assert.equal(pickExpiry(['2026-12-30'], '2026-10-30'), null);
});

test('lots: fixed rupee risk, at least one', () => {
  assert.equal(lotsFor(200, 100), Math.floor(50000 / (100 * 65)));
  assert.equal(lotsFor(100, 300), Math.floor(50000 / (150 * 65)));
  assert.equal(lotsFor(350, 600, 65, 1000), 1);
  assert.equal(DEFA.lot, 65);
});

test('exit: option stop fills at the open on a gap; a GIFT cross-back at night waits for the open', () => {
  const T = (h, m, d = 2) => Date.UTC(2026, 10, d, h, m) - 330 * 60000;
  const b = (t, o, h, l, c) => ({ time: t, open: o, high: h, low: l, close: c });
  const pos = { side: 'long', entryTs: T(10, 0), entry: 100, oppPrevHi: 500, expiry: '2026-11-03' };
  const flat = { h50: [], h130: [], s50: [] };
  const gap = [b(T(10, 0), 100, 100, 100, 100), b(T(10, 15), 40, 45, 35, 42)];
  assert.deepEqual(findExit(pos, gap, flat, [], null), { reason: 'stop', ts: T(10, 15), price: 40 });
  const quiet = [b(T(10, 0), 100, 100, 100, 100), b(T(15, 15), 101, 102, 99, 101)];
  const night = T(21, 0);
  assert.deepEqual(findExit(pos, quiet, flat, [], night), { reason: 'gift', ts: night, price: null, pending: true });
  const nextDay = [...quiet, b(T(9, 15, 3), 95, 97, 94, 96)];
  assert.deepEqual(findExit(pos, nextDay, flat, [], night), { reason: 'gift', ts: T(9, 15, 3), price: 96 });
  assert.equal(findExit(pos, quiet, flat, [b(T(15, 15), 300, 520, 300, 510)], null).reason, 'opposite');
});
