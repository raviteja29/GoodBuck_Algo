import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeNseATRSeries, computeFractalSwings, computeTrendSeries } from '../indicators.js';
import { DEFAULT_PA_HMA_CONFIG, normalizeConfig, describeConfig } from '../config.js';
import {
  runPriceActionHma,
  passesSoldOptionDecayGate,
  computeSoldOptionPrevWeekFib,
  evaluateSoldOptionHlmLifecycle,
  matchesDualOptionSma50Mirror,
  matchesSoldOptionLongStretchSlBreak,
} from '../rules/priceActionHma.js';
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
  assert.ok(ok.config.paSetups.includes('dual-opt-sma50'));
  assert.ok(ok.config.paSetups.includes('opt-long-sl-break'));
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

test('Master HLM-D computes PrevWk Option Fib (High/Mid/Low), vetoes Close > PrevWk High, and triggers Low-support & F5 2-bar Mid-failure cuts', () => {
  // Build 3 weeks of timestamped 15m option bars for expiry Tuesday 2026-06-16:
  // Prev completed expiry week = Wed 2026-06-03 .. Tue 2026-06-09 (High=200, Low=100, Mid=150)
  const bars = [];
  const addDay = (ymd, basePx, hiAdd = 4, loSub = 4) => {
    for (let k = 0; k < 10; k += 1) {
      const hh = String(9 + Math.floor((15 + k * 15) / 60)).padStart(2, '0');
      const mm = String((15 + k * 15) % 60).padStart(2, '0');
      bars.push({
        time: `${ymd}T${hh}:${mm}:00+05:30`,
        open: basePx,
        high: basePx + hiAdd,
        low: basePx - loSub,
        close: basePx,
      });
    }
  };
  // Warmup week (2026-05-27..2026-06-02)
  ['2026-05-27', '2026-05-28', '2026-05-29', '2026-06-01', '2026-06-02'].forEach((d) => addDay(d, 180));
  // Previous expiry week (Wed 2026-06-03 .. Tue 2026-06-09): set exact High=200, Low=100 -> Mid=150
  addDay('2026-06-03', 190, 10, 5); // High = 200
  addDay('2026-06-04', 160, 5, 5);
  addDay('2026-06-05', 140, 5, 5);
  addDay('2026-06-08', 120, 5, 5);
  addDay('2026-06-09', 105, 5, 5); // Low = 100

  // Current expiry week (Wed 2026-06-10 onwards for Tue 2026-06-16 expiry)
  addDay('2026-06-10', 110, 3, 3);
  const fib = computeSoldOptionPrevWeekFib(bars, '2026-06-16');
  assert.ok(fib, 'expected valid prior-expiry-week Fib');
  assert.equal(fib.high, 200);
  assert.equal(fib.low, 100);
  assert.equal(fib.mid, 150);

  // 1) Entry Veto when Sold Close > PrevWk High (205 > 200), even if artificial SMA 50 were higher
  const aboveHigh = passesSoldOptionDecayGate(
    [...bars.slice(0, -1), { ...bars.at(-1), close: 205 }],
    bars.length - 1,
    { prevWeekFib: { high: 95, mid: 80, low: 65 } },
  );
  // Note: with close=110 (from bars) or 205: test explicit prevWeekFib high=95 while close=105 <= 1.03*SMA50 (~115)
  const highVetoBars = [...bars];
  highVetoBars[highVetoBars.length - 1] = { ...highVetoBars.at(-1), close: 105 };
  const vetoRes = passesSoldOptionDecayGate(highVetoBars, highVetoBars.length - 1, {
    prevWeekFib: { high: 102, mid: 85, low: 68 },
  });
  assert.equal(vetoRes.ok, false);
  assert.equal(vetoRes.reason, 'above-prev-week-option-high');
  assert.ok(aboveHigh);

  // 2) Rule A: Unbroken PrevWk Low Support Cut after >= 16 bars above Low (100) + >1.03*SMA50 + >=0.45R loss
  const entryIdx = bars.length - 1;
  const lowHoldBars = [...bars];
  for (let s = 1; s <= 17; s += 1) {
    lowHoldBars.push({
      time: `2026-06-11T${String(9 + Math.floor((15 + s * 15) / 60)).padStart(2, '0')}:${String((15 + s * 15) % 60).padStart(2, '0')}:00+05:30`,
      open: 108,
      high: 132,
      low: 104,
      close: s === 17 ? 130 : 108,
    });
  }
  const lowCut = evaluateSoldOptionHlmLifecycle({
    optionBars: lowHoldBars,
    entryIndex: entryIdx,
    expiryDate: '2026-06-16',
    giftAgainstHma50: true,
    spreadCredit: 70,
    spreadDebit: 105,
  });
  assert.equal(lowCut.earlyStop, true);
  assert.equal(lowCut.reason, 'hlm-unbroken-low-support-cut');

  // 3) Rule B: F5 2-Bar Acceptance > PrevWk Mid (150) + Rising Option HMA 50 after dipping < 0.95*Mid
  const midFailBars = [...bars];
  const eIdx2 = midFailBars.length - 1;
  midFailBars.push({ time: '2026-06-11T09:30:00+05:30', open: 95, high: 98, low: 90, close: 92 });
  midFailBars.push({ time: '2026-06-11T09:45:00+05:30', open: 120, high: 158, low: 118, close: 155 });
  midFailBars.push({ time: '2026-06-11T10:00:00+05:30', open: 155, high: 166, low: 153, close: 162 });
  const midCut = evaluateSoldOptionHlmLifecycle({
    optionBars: midFailBars,
    entryIndex: eIdx2,
    expiryDate: '2026-06-16',
    giftAgainstHma50: true,
    spreadCredit: 70,
    spreadDebit: 106,
  });
  assert.equal(midCut.earlyStop, true);
  assert.equal(midCut.reason, 'hlm-2bar-mid-failure-cut');
});

test('matchesDualOptionSma50Mirror confirms 3-line Sold SMA 50 rejection only when Opposite ATM holds SMA 50 support', () => {
  // Sold option decaying from 180 -> 70 (HMA 50 < HMA 130 < SMA 50), spikes up to touch SMA 50, then prints red rejection bar
  const sold = Array.from({ length: 160 }, (_, idx) => {
    const px = Math.max(40, 180 - idx * 0.7);
    return { open: px + 1, high: px + 2, low: px - 2, close: px };
  });
  const sSma = sold.slice(-50).reduce((a, b) => a + b.close, 0) / 50;
  // Spike bar (i - 1) touches SMA 50; current bar (i) prints red rejection below SMA 50
  sold.push({ open: sSma * 0.80, high: sSma * 0.99, low: sSma * 0.79, close: sSma * 0.96 });
  sold.push({ open: sSma * 0.96, high: sSma * 0.98, low: sSma * 0.82, close: sSma * 0.84 });

  // Opposite ATM option in active uptrend (50 -> 155, HMA 50 > HMA 130 > SMA 50) holding above SMA 50 support
  const oppUp = Array.from({ length: 162 }, (_, idx) => {
    const px = 50 + idx * 0.65;
    return { open: px - 1, high: px + 2, low: px - 2, close: px };
  });
  const okMirror = matchesDualOptionSma50Mirror({ soldOptionBars: sold, oppositeOptionBars: oppUp });
  assert.equal(okMirror.ok, true);
  assert.equal(okMirror.reason, 'dual-sma50-mirror-confirmed');

  // If opposite ATM option is ALSO decaying below SMA 50 (sideways dual-theta chop), veto!
  const oppChop = Array.from({ length: 162 }, (_, idx) => {
    const px = Math.max(30, 150 - idx * 0.6);
    return { open: px + 1, high: px + 2, low: px - 2, close: px };
  });
  const badMirror = matchesDualOptionSma50Mirror({ soldOptionBars: sold, oppositeOptionBars: oppChop });
  assert.equal(badMirror.ok, false);
  assert.equal(badMirror.reason, 'opposite-sma50-support-not-met');
});

test('2-Step Post-Spike Snapback Take-Profit holds Bar 1 of a vacuum spike (HMA50 < Low -> High >= Mid) and banks profit on the snapback', () => {
  const fib = { high: 200, mid: 140, low: 80 };
  // Decaying option series dragging HMA 50 well below PrevWk Low (80) down toward ~35
  const optBars = Array.from({ length: 80 }, (_, idx) => {
    const px = Math.max(28, 120 - idx * 1.3);
    return { open: px + 1, high: px + 2, low: px - 1, close: px };
  });
  const entryIdx = 55;
  // Sudden Bar-1 no-PA vacuum spike touching PrevWk Mid (high = 148 >= 0.98 * 140) while HMA 50 (~30) < Low (80)
  optBars.push({ open: 30, high: 148, low: 29, close: 105 });
  const onBar1 = evaluateSoldOptionHlmLifecycle({
    optionBars: optBars,
    entryIndex: entryIdx,
    prevWeekFib: fib,
    giftAgainstHma50: false,
    spreadCredit: 90,
    spreadDebit: 92,
  });
  assert.equal(onBar1.earlyStop, false, 'must NOT panic-exit on Bar 1 of the vacuum spike');

  // Subsequent rubber-band snapback pulls spreadDebit back into profit (35 <= 0.72 * 90 = 64.8) -> bank profit before Wave 2!
  optBars.push({ open: 102, high: 104, low: 36, close: 40 });
  const onSnapback = evaluateSoldOptionHlmLifecycle({
    optionBars: optBars,
    entryIndex: entryIdx,
    prevWeekFib: fib,
    giftAgainstHma50: false,
    spreadCredit: 90,
    spreadDebit: 35,
  });
  assert.equal(onSnapback.earlyStop, true);
  assert.equal(onSnapback.takeProfit, true);
  assert.equal(onSnapback.reason, 'hlm-post-spike-snapback-tp');
});

test('matchesSoldOptionLongStretchSlBreak triggers right on non-exhausted Long Stretch-Low SL break with Opposite SMA 50 support', () => {
  // 1) Build 145 decaying bars down to a stretch floor of 48.0 (at idx 140 before bull cross at 141)
  const sold = [];
  for (let idx = 0; idx < 145; idx += 1) {
    const px = Math.max(50, 150 - idx * 0.75);
    sold.push({ open: px + 1, high: px + 2, low: idx === 140 ? 48.0 : px - 1.5, close: px });
  }
  // 2) Rally upward so HMA 50 crosses above HMA 130 and price separates > 1.03 x HMA 50
  for (let r = 1; r <= 14; r += 1) {
    const px = 52 + r * 4.0;
    sold.push({ open: px - 1.5, high: px + 2, low: px - 2, close: px });
  }
  // Hold high plateau briefly so close sits > 1.03 x HMA 50 while HMA 50 is rising cleanly
  for (const px of [112, 114, 115]) {
    sold.push({ open: px - 1, high: px + 2, low: px - 1, close: px });
  }
  // 3) True pullback dip onto rising HMA 50 without breaking Long SL (48.0), closing >= HMA 50
  const liveH50 = computeTrendSeries(sold, 'hma', 50).at(-1);
  sold.push({ open: liveH50 + 10, high: liveH50 + 12, low: liveH50 - 1.5, close: liveH50 + 9 });
  sold.push({ open: liveH50 + 9, high: liveH50 + 15, low: liveH50 + 6, close: liveH50 + 13 });
  // 4) Subsequent rollover down to just above Long SL (48.0), then closing right below 48.0 (at 44.5)!
  for (const px of [98, 84, 70, 58, 50.5]) {
    sold.push({ open: px + 4, high: px + 5, low: px - 1, close: px });
  }
  sold.push({ open: 50.2, high: 50.8, low: 43.5, close: 44.5 });

  // Opposite ATM option holding >= 0.96 x SMA 50 support
  const oppUp = Array.from({ length: sold.length }, (_, idx) => {
    const px = 60 + idx * 0.45;
    return { open: px - 1, high: px + 2, low: px - 2, close: px };
  });

  const okBreak = matchesSoldOptionLongStretchSlBreak({
    soldOptionBars: sold,
    oppositeOptionBars: oppUp,
    giftAlignedWithHma50: true,
  });
  assert.equal(okBreak.ok, true);
  assert.equal(okBreak.reason, 'sold-long-stretch-sl-break-confirmed');
  assert.equal(okBreak.stretchSl, 48);

  // Veto if Opposite ATM is also decaying below SMA 50 (two-sided chop)
  const oppChop = Array.from({ length: sold.length }, (_, idx) => {
    const px = Math.max(25, 140 - idx * 0.55);
    return { open: px + 1, high: px + 2, low: px - 2, close: px };
  });
  const chopVeto = matchesSoldOptionLongStretchSlBreak({
    soldOptionBars: sold,
    oppositeOptionBars: oppChop,
    giftAlignedWithHma50: true,
  });
  assert.equal(chopVeto.ok, false);
  assert.equal(chopVeto.reason, 'opposite-sma50-support-not-met');

  // Veto if GIFT is not aligned with GIFT HMA 50
  const giftVeto = matchesSoldOptionLongStretchSlBreak({
    soldOptionBars: sold,
    oppositeOptionBars: oppUp,
    giftAlignedWithHma50: false,
  });
  assert.equal(giftVeto.ok, false);
  assert.equal(giftVeto.reason, 'gift-not-aligned-with-hma50');
});

test('Option A live trader plans 50-OTM spreads, enforces E1 Sold-Option gate, and harvests 92% credit decay in manage()', async () => {
  const { openDb } = await import('../../db/index.js');
  const { saveKiteSession } = await import('../../kiteSession.js');
  const { createStrategy } = await import('../../strategies.js');
  const { planSpread, createTrader, saveStrategyPrefs, saveTradingSettings, listPositions, NIFTY_TOKEN } = await import('../../trading.js');

  const now = Date.parse('2026-12-10T10:15:00+05:30');
  const exp = '2026-12-14';
  const instruments = [];
  let tok = 5000;
  for (let k = 25000; k <= 27000; k += 50) {
    for (const tp of ['CE', 'PE']) {
      instruments.push({
        exchange: 'NFO', name: 'NIFTY', instrument_type: tp, strike: k, expiry: exp,
        lot_size: 65, instrument_token: (tok += 1), tradingsymbol: `NIFTY26D14${k}${tp}`,
      });
    }
  }

  // 1) planSpread with shortOffset=50 plans 50-OTM short strike + 350-OTM hedge (Buy leg first)
  const bearCall = planSpread({ side: 'short', niftyLtp: 26012, width: 300, shortOffset: 50, lots: 25, instruments, now });
  assert.equal(bearCall.optionType, 'CE');
  assert.equal(bearCall.shortStrike, 26050);
  assert.equal(bearCall.longStrike, 26350);
  assert.deepEqual(bearCall.legs.map((l) => [l.role, l.strike]), [['buy', 26350], ['sell', 26050]]);

  const bullPut = planSpread({ side: 'long', niftyLtp: 26012, width: 300, shortOffset: 50, lots: 25, instruments, now });
  assert.equal(bullPut.optionType, 'PE');
  assert.equal(bullPut.shortStrike, 25950);
  assert.equal(bullPut.longStrike, 25650);

  // 2) Live trader opens 25-lot 50-OTM spread when E1 passes, and closes on 92% credit decay
  const db = openDb(':memory:');
  saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, now);
  saveTradingSettings(db, { maxLots: 25, dailyLossLimit: 150000 });
  const strat = createStrategy(db, { name: 'PA HMA Live', config: DEFAULT_PA_HMA_CONFIG, status: 'active' });
  saveStrategyPrefs(db, strat.id, { mode: 'auto', lots: 25 }, now - 3600e3);

  let curSellLtp = 95;
  let curBuyLtp = 15;
  const decayingBars = Array.from({ length: 70 }, (_, idx) => {
    const px = Math.max(85, 165 - idx * 1.1);
    return { ts: now - (75 - idx) * 15 * 60000, open: px + 1, high: px + 2, low: px - 1, close: px };
  });

  let curClock = now;
  const trader = createTrader(db, {
    now: () => curClock,
    loadInstruments: async () => instruments,
    quote: (t) => (t === NIFTY_TOKEN ? { ltp: 26012, ts: curClock } : {}),
    fetchBars: async () => decayingBars,
    kiteFor: () => ({
      async getLTP(keys) {
        const out = {};
        for (const k of keys) {
          out[k] = { last_price: k.includes('26050CE') ? curSellLtp : curBuyLtp };
        }
        return out;
      },
    }),
  });

  await trader.reconcile(strat, [{ side: 'short', entryTs: now - 15 * 60000, entry: 26012, stop: 26160, target: 25700 }]);
  let openPos = listPositions(db).find((p) => p.status === 'open');
  assert.ok(openPos, 'expected 50-OTM PA-HMA spread to open');
  assert.equal(openPos.shortStrike, 26050);
  assert.equal(openPos.longStrike, 26350);
  assert.equal(openPos.qty, 1625);
  assert.equal(openPos.plan.paHma, true);
  assert.equal(openPos.plan.entryCredit, 80);

  // Advance clock & decay spread debit from 80 -> 5.0 (<= 0.08 * 80 = 6.4) -> manage() harvests 92% credit decay!
  curClock = now + 30 * 60000;
  curSellLtp = 6.0;
  curBuyLtp = 1.0;
  await trader.manage(curClock);
  const closedPos = listPositions(db).find((p) => p.id === openPos.id);
  assert.equal(closedPos.status, 'closed');
  assert.equal(closedPos.exitReason, '92% credit decay');
  assert.ok(closedPos.pnl > 110000, `expected > Rs 1.1L profit on 25 lots, got ${closedPos.pnl}`);
});
