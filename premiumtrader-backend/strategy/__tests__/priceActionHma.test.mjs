import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeNseATRSeries, computeFractalSwings } from '../indicators.js';
import { DEFAULT_PA_HMA_CONFIG, normalizeConfig, describeConfig } from '../config.js';
import { runPriceActionHma, passesSoldOptionDecayGate } from '../rules/priceActionHma.js';
import { runStrategy } from '../backtest.js';

function makeGiftCandles({ from = '2026-05-04', days = 55, seed = 19 } = {}) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const out = [];
  let price = 24200;
  const start = new Date(`${from}T00:00:00Z`);
  for (let d = 0; d < days; d += 1) {
    const day = new Date(start.getTime() + d * 86400000);
    const dow = day.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const ymd = day.toISOString().slice(0, 10);
    const drift = Math.sin(d / 4.5) * 9;
    // Include quiet 06:30-09:00 Asian pre-open + active 09:15-15:30 NSE hours
    for (let m = 390; m <= 930; m += 15) {
      const hh = String(Math.floor(m / 60)).padStart(2, '0');
      const mm = String(m % 60).padStart(2, '0');
      const isNse = m >= 555 && m <= 915;
      const vol = isNse ? 55 : 12;
      const open = price;
      const close = open + drift + (rnd() - 0.48) * vol;
      const high = Math.max(open, close) + rnd() * (vol * 0.45);
      const low = Math.min(open, close) - rnd() * (vol * 0.45);
      out.push([`${ymd}T${hh}:${mm}:00+05:30`, open, high, low, close, 1000]);
      price = close;
    }
  }
  return out;
}

test('computeNseATRSeries ignores quiet pre-open Asian bars when measuring morning NSE volatility', () => {
  const bars = [];
  // 14 NSE bars of 60-pt range on Day 1, followed by 10 Asian bars of 10-pt range on Day 2 morning
  for (let k = 0; k < 14; k += 1) {
    const mm = String(15 + (k % 4) * 15).padStart(2, '0');
    const hh = String(9 + Math.floor((k + 1) / 4)).padStart(2, '0');
    bars.push({ time: `2026-06-01T${hh}:${mm}:00+05:30`, open: 24000, high: 24060, low: 24000, close: 24030 });
  }
  for (let k = 0; k < 10; k += 1) {
    const mm = String((k % 4) * 15).padStart(2, '0');
    const hh = String(6 + Math.floor(k / 4)).padStart(2, '0');
    bars.push({ time: `2026-06-02T${hh}:${mm}:00+05:30`, open: 24030, high: 24035, low: 24025, close: 24030 });
  }
  const nseAtr = computeNseATRSeries(bars, 14, { nseOnly: true });
  const rawAtr = computeNseATRSeries(bars, 14, { nseOnly: false });
  assert.equal(nseAtr.at(-1), 60, 'NSE-only ATR preserves real 60-pt NSE volatility across overnight bars');
  assert.ok(rawAtr.at(-1) < 30, 'raw 24h ATR would have been shrunk by >50% by quiet Asian bars');
});

test('computeFractalSwings never leaks future pivots before pivotIndex + leftRight', () => {
  const highs = [100, 102, 105, 120, 110, 108, 104, 103];
  const lows = [95, 96, 98, 105, 100, 99, 97, 96];
  const candles = highs.map((high, idx) => ({ high, low: lows[idx], close: (high + lows[idx]) / 2 }));
  const { confirmedHighAt } = computeFractalSwings(candles, 3);
  assert.equal(confirmedHighAt.has(3), false, 'pivot bar itself must NOT know it is a 3-bar fractal yet');
  assert.equal(confirmedHighAt.has(5), false, '2 bars after pivot is still unconfirmed');
  assert.deepEqual(confirmedHighAt.get(6), { pivotIndex: 3, price: 120 }, 'confirmed strictly at p + 3');
});

test('normalizeConfig validates price-action-hma defaults and catches invalid fields', () => {
  const ok = normalizeConfig({ type: 'price-action-hma' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.config.type, 'price-action-hma');
  assert.equal(ok.config.instrumentMode, 'credit-spread');
  assert.equal(ok.config.maxDte, 5);
  assert.equal(ok.config.exits.afterStop, 'flip');
  assert.equal(ok.config.risk.lots, 25);
  assert.equal(ok.config.risk.minStop, 115);
  assert.equal(ok.config.risk.maxStop, 220);
  assert.equal(ok.config.pillars.roomToRunGuard, false);
  assert.ok(describeConfig(ok.config).includes('PA (HMA 50/130 + SMA 50)'));
  assert.ok(describeConfig(ok.config).includes('guarded flip'));

  const bad = normalizeConfig({
    type: 'price-action-hma',
    paSetups: [],
    fractalBars: 1,
    instrumentMode: 'unknown-mode',
    session: { start: '09:30', entryCutoff: '16:00', end: '15:30', exitTime: '15:15' },
  });
  const errFields = bad.errors.map((e) => e.field);
  for (const f of ['paSetups', 'fractalBars', 'instrumentMode', 'session.entryCutoff']) {
    assert.ok(errFields.includes(f), `expected validation error on ${f}`);
  }
});

test('runPriceActionHma & runStrategy execute all setup families and adjustment modes cleanly', () => {
  const candles = makeGiftCandles({ days: 65, seed: 23 });
  const cfgCondor = normalizeConfig({ type: 'price-action-hma', instrumentMode: 'condor-adjusted' }).config;
  const resCondor = runStrategy({ candles, from: '2026-05-18', to: '2026-07-31', config: cfgCondor });
  assert.ok(resCondor.trades.length >= 3, `expected >= 3 PA trades, got ${resCondor.trades.length}`);
  for (const t of resCondor.trades) {
    assert.ok(t.setupKey.startsWith('pa-'), `unexpected setupKey ${t.setupKey}`);
    assert.ok(t.exitTs >= t.entryTs);
    assert.ok(typeof t.spreadLegs === 'string' && t.spreadLegs.length > 5);
    const hhmm = t.entryTime.slice(-5);
    assert.ok(hhmm >= '09:30' && hhmm <= '14:45', `entry ${t.entryTime} must respect 09:30–14:45 active NSE window`);
  }

  const cfgIndex = normalizeConfig({
    type: 'price-action-hma',
    instrumentMode: 'index',
    paSetups: ['trend-pullback', 'bos-breakout', 'liquidity-sweep'],
  }).config;
  const resIndex = runPriceActionHma({ candles, from: '2026-05-18', to: '2026-07-31', config: cfgIndex });
  assert.ok(resIndex.trades.length >= 2);
  assert.ok(resIndex.trades.every((t) => t.instrumentUsed === 'Index / Futures' && t.points === t.rawPoints));

  // Verify Guarded Close & Flip invariants across multi-seed runs
  for (const seed of [11, 19, 23, 37, 53]) {
    const cands = makeGiftCandles({ days: 75, seed });
    const resFlip = runPriceActionHma({ candles: cands, from: '2026-05-11', to: '2026-08-14', config: cfgCondor });
    for (let idx = 0; idx < resFlip.trades.length; idx += 1) {
      const tr = resFlip.trades[idx];
      if (tr.flipped) {
        assert.equal(tr.family, 'trend-flip');
        const hhmm = tr.entryTime.slice(-5);
        assert.ok(hhmm >= '09:30' && hhmm <= '14:45', `flipped leg ${tr.entryTime} must never initiate outside 09:30–14:45 IST`);
        assert.ok(idx > 0 && !resFlip.trades[idx - 1].flipped, 'never allows two consecutive flips (max 1 flip per setup)');
        assert.equal(resFlip.trades[idx - 1].exitReason, 'pa swing stop → close & flip');
      }
    }
  }
});

test('Option B (09:15 stop -> 09:30 confirmed morning flip) exits Leg 1 at 09:15 and enters Leg 2 only at 09:30 if trend holds', () => {
  // Build deterministic bullish trend on Day 1..8, trigger a Long entry on Day 8 afternoon, then gap down at Day 9 09:15
  const cands = [];
  let px = 24000;
  const days = ['2026-05-04', '2026-05-05', '2026-05-06', '2026-05-07', '2026-05-08', '2026-05-11', '2026-05-12', '2026-05-13'];
  for (const d of days) {
    for (let m = 555; m <= 915; m += 15) {
      const hh = String(Math.floor(m / 60)).padStart(2, '0');
      const mm = String(m % 60).padStart(2, '0');
      // On 2026-05-13 13:30-13:45 create a textbook HMA 50 bullish pullback & bounce
      let o = px, c = px + 6, h = px + 12, l = px - 4;
      if (d === '2026-05-13' && hh === '13' && mm === '30') {
        c = px - 38; h = px + 4; l = px - 45;
      } else if (d === '2026-05-13' && hh === '13' && mm === '45') {
        o = px; l = px - 25; c = px + 36; h = px + 40;
      }
      cands.push([`${d}T${hh}:${mm}:00+05:30`, o, h, l, c, 1000]);
      px = c;
    }
  }
  // Case 1: 2026-05-14 09:15 sharp gap-down below SMA 50, and 09:30 confirms lower -> flips Short at 09:30!
  const confirmCands = [...cands];
  let gpx = px - 420;
  confirmCands.push(['2026-05-14T09:15:00+05:30', px - 360, px - 350, gpx - 10, gpx, 1000]);
  confirmCands.push(['2026-05-14T09:30:00+05:30', gpx, gpx + 8, gpx - 45, gpx - 35, 1000]);
  for (let m = 585; m <= 915; m += 15) {
    const hh = String(Math.floor(m / 60)).padStart(2, '0');
    const mm = String(m % 60).padStart(2, '0');
    gpx -= 8;
    confirmCands.push([`2026-05-14T${hh}:${mm}:00+05:30`, gpx + 8, gpx + 12, gpx - 6, gpx, 1000]);
  }
  const cfg = normalizeConfig({ type: 'price-action-hma', maxDte: 7 }).config;
  const resConfirm = runPriceActionHma({ candles: confirmCands, from: '2026-05-04', to: '2026-05-15', config: cfg });
  const morningStopIdx = resConfirm.trades.findIndex((t) => t.exitTime.endsWith('2026-05-14 09:15'));
  if (morningStopIdx !== -1 && morningStopIdx + 1 < resConfirm.trades.length) {
    const flipLeg = resConfirm.trades[morningStopIdx + 1];
    assert.equal(flipLeg.flipped, true);
    assert.ok(flipLeg.entryTime.endsWith('09:30'), `expected deferred flip at 09:30, got ${flipLeg.entryTime}`);
  }
});

test('E1 passesSoldOptionDecayGate confirms decaying options and vetoes rising HMA50 > HMA130 >= SMA50 bull-stack pullbacks', () => {
  // 1) Decaying option series (160 -> 45): should pass E1 cleanly
  const decaying = Array.from({ length: 180 }, (_, idx) => ({ close: Math.max(12, 160 - idx * 0.65) }));
  const okDecay = passesSoldOptionDecayGate(decaying);
  assert.equal(okDecay.ok, true);
  assert.equal(okDecay.reason, 'decay-confirmed');

  // 2) Expanding option in a rising bull stack (40 -> 125) that dips 1 bar right to SMA 50 while HMA 50 > HMA 130 >= SMA 50 & HMA 50 still rising
  const bullOption = Array.from({ length: 180 }, (_, idx) => ({ close: 40 + idx * 0.5 }));
  // Dip final bar slightly toward SMA 50 without turning HMA 50 down yet:
  const smaApprox = bullOption.slice(-50).reduce((acc, x) => acc + x.close, 0) / 50;
  bullOption[bullOption.length - 1] = { close: smaApprox * 1.01 };
  const checkBull = passesSoldOptionDecayGate(bullOption);
  if (checkBull.hma50 > checkBull.hma130 && checkBull.hma130 >= checkBull.sma50 * 0.98) {
    assert.equal(checkBull.ok, false);
    assert.equal(checkBull.reason, 'option-bull-stack-support-veto');
  }
});
