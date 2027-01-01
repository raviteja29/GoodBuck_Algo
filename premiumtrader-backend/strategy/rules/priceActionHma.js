/**
 * Standalone Balanced Price-Action + (HMA 50 / HMA 130 / SMA 50) Strategy Engine.
 *
 * Unlike Cross Pullback / Definition A (which wait for rare HMA 50 x 130 crossover
 * events), Price Action continuously generates setups during active NSE trading hours
 * (default 09:30–14:45 IST), using (HMA 50, HMA 130, SMA 50) as the Trend Compass,
 * Dynamic Value Ribbon, and Dead-Chop Squeeze Detector:
 *
 *  1. Trend Value Pullbacks ('trend-pullback'):
 *     Shallow pullback to the HMA 50 momentum rail OR deeper pullback into the
 *     HMA 130 / SMA 50 fair-value pocket, triggered on a closed 15m Level-2
 *     wick-rejection or 2-bar pause-and-reclaim candle (counter-marubozu knives vetoed).
 *  2. Compression BOS Breakouts ('bos-breakout'):
 *     6-bar tight compression breaking cleanly through a confirmed 3-bar fractal
 *     Swing High/Low or prior NSE-session PDH/PDL with MA slope confirmation.
 *  3. Wyckoff Horizontal Liquidity Sweeps ('liquidity-sweep'):
 *     Price holds near/above a horizontal pool (PDL/PDH, Weekly H/M/L, or Fractal
 *     Swing), pokes past it to sweep resting stops, and closes back inside structure
 *     aligned with HMA 50.
 *  4. Optional Dual-Theta-Chop Iron Condor ('chop-condor'):
 *     When all 3 MAs compress tightly (< 0.35 x NSE_ATR14) with flat slope and no
 *     directional trade is open, deploys a hedged 300w Iron Condor harvesting two-sided
 *     time decay with a strict Price-Action breakout stop.
 *
 * Supports Index points, 300w Hedged Credit Spreads, Favorable Iron Condor Booster
 * adjustments, Defensive Iron Fly conversions, and Regime/DTE-Adaptive Hedged spreads.
 */

import { computeTrendSeries, computeNseATRSeries, computeFractalSwings } from '../indicators.js';
import { normalizeCandle, parseCandleTime, formatCandleTimestamp } from '../session.js';
import { expiryDates } from '../../expiries.js';

const IST_MS = 330 * 60000;
const DAY_MS = 86400000;
const isoDate = (d) => d.toISOString().slice(0, 10);
const istDate = (ms) => isoDate(new Date(ms + IST_MS));
const istStamp = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 16).replace('T', ' ');
const istToMs = (ist) => Date.parse(`${ist.slice(0, 10)}T${ist.slice(11, 16)}:00+05:30`);
const istMinutes = (ms) => Math.floor((((ms + IST_MS) % DAY_MS) + DAY_MS) % DAY_MS / 60000);
const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const round2 = (v) => Math.round(v * 100) / 100;

export const PA_SETUP_CATALOGUE = Object.freeze([
  { key: 'trend-pullback', name: 'Trend Value Pullback (HMA 50 & HMA130/SMA50 Pocket)', side: 'both' },
  { key: 'bos-breakout', name: 'Compression Swing / PDH-PDL BOS Breakout', side: 'both' },
  { key: 'liquidity-sweep', name: 'Wyckoff Horizontal Liquidity Sweep & Reclaim', side: 'both' },
  { key: 'dual-opt-sma50', name: 'Dual-ATM Option SMA 50 Resistance/Support Mirror', side: 'both' },
  { key: 'opt-long-sl-break', name: 'Sold-Option Long Stretch-Low SL Breakdown (Dual Mirror)', side: 'both' },
  { key: 'chop-condor', name: 'Dual-Theta-Chop Hedged Iron Condor', side: 'neutral' },
]);

export const PA_INSTRUMENT_MODES = Object.freeze([
  'index',
  'credit-spread',
  'condor-adjusted',
  'ironfly-defend',
  'adaptive-hedged',
]);

/**
 * Compute Previous Expiry-Week Fibonacci Box (100% High, 50% Mid, 0% Low) on the Sold Option Contract.
 * Mirrors GIFT NIFTY's expiry-cycle Fib:
 *  - For Tuesday expiry, lays Fib on previous completed Wednesday -> Tuesday option bars.
 *  - For Thursday expiry, lays Fib on previous completed Friday -> Thursday option bars.
 *
 * @param {Array<{time?:string|number, ts?:number, high:number, low:number, close:number}>} optionBars
 * @param {string} [expiryDate]  optional YYYY-MM-DD expiry of the contract
 * @param {number} [atIndex]     bar index being evaluated (ensures zero lookahead)
 * @returns {{ high:number, mid:number, low:number, barsCount:number, fromExpiry:string, toExpiry:string } | null}
 */
export function computeSoldOptionPrevWeekFib(optionBars, expiryDate = null, atIndex = optionBars?.length - 1) {
  if (!Array.isArray(optionBars) || optionBars.length < 5 || atIndex < 0) return null;
  const maxIdx = Math.min(atIndex, optionBars.length - 1);
  const barTs = (b) => {
    if (Number.isFinite(b?.ts)) return b.ts;
    if (b?.time != null) {
      const d = parseCandleTime(b.time);
      return d && Number.isFinite(d.getTime()) ? d.getTime() : NaN;
    }
    return NaN;
  };
  const lastTs = barTs(optionBars[maxIdx]);
  if (!Number.isFinite(lastTs)) return null;
  const firstTs = barTs(optionBars[0]);
  if (!Number.isFinite(firstTs)) return null;

  const evalDay = istDate(lastTs);
  const startLookup = isoDate(new Date(firstTs - 21 * DAY_MS));
  const endLookup = expiryDate || isoDate(new Date(lastTs + 14 * DAY_MS));
  const expiries = expiryDates(startLookup, endLookup);
  const refDay = expiryDate || expiries.find((e) => e >= evalDay) || evalDay;
  const prevExps = expiries.filter((e) => e < refDay);
  if (prevExps.length < 2) return null;

  const fromExpiry = prevExps.at(-2);
  const toExpiry = prevExps.at(-1);
  let high = -Infinity;
  let low = Infinity;
  let barsCount = 0;

  for (let k = 0; k <= maxIdx; k += 1) {
    const b = optionBars[k];
    const ts = barTs(b);
    if (!Number.isFinite(ts)) continue;
    const d = istDate(ts);
    if (d > fromExpiry && d <= toExpiry) {
      const bh = Number(b.high ?? b.close);
      const bl = Number(b.low ?? b.close);
      if (Number.isFinite(bh) && Number.isFinite(bl)) {
        high = Math.max(high, bh);
        low = Math.min(low, bl);
        barsCount += 1;
      }
    }
  }
  if (barsCount < 5 || !Number.isFinite(high) || !Number.isFinite(low)) return null;
  return {
    high: round2(high),
    mid: round2((high + low) / 2),
    low: round2(low),
    barsCount,
    fromExpiry,
    toExpiry,
  };
}

/**
 * E1 + Master HLM-D Sold-Option Entry Gate (15m Sold Option Chart: HMA 50 + HMA 130 + SMA 50 + PrevWk Fib):
 *  1) Sold strike close must sit <= 1.03 x Option SMA 50 (2-day theta ceiling).
 *  2) E1 3-Line Bull-Stack Veto: Never sell an option whose 3 lines are stacked in an active
 *     rising uptrend (HMA 50 > HMA 130 >= 0.98 x SMA 50 with HMA 50 rising).
 *  3) Master HLM-D 100% High Veto: When prior-expiry-week Fib exists, never sell an option
 *     trading above last week's High (Close > PrevWk High).
 *
 * @param {Array<{close:number, high?:number, low?:number, time?:string|number, ts?:number}>} optionBars
 * @param {number} [atIndex]                  bar index to evaluate (defaults to last bar)
 * @param {{ expiryDate?: string, prevWeekFib?: {high:number,mid:number,low:number}|null }} [opts]
 * @returns {{ ok:boolean, close:number|null, hma50:number|null, hma130:number|null, sma50:number|null, prevWeekFib:object|null, reason:string }}
 */
export function passesSoldOptionDecayGate(optionBars, atIndex = optionBars?.length - 1, opts = {}) {
  if (!Array.isArray(optionBars) || !optionBars.length || atIndex < 0 || atIndex >= optionBars.length) {
    return { ok: false, close: null, hma50: null, hma130: null, sma50: null, prevWeekFib: null, reason: 'no-option-bars' };
  }
  const h50 = computeTrendSeries(optionBars, 'hma', 50);
  const h130 = computeTrendSeries(optionBars, 'hma', 130);
  const s50 = computeTrendSeries(optionBars, 'sma', 50);
  const c = Number(optionBars[atIndex]?.close);
  const sma = s50[atIndex];
  const fast = h50[atIndex];
  const slow = h130[atIndex];
  const fib = opts?.prevWeekFib !== undefined
    ? opts.prevWeekFib
    : computeSoldOptionPrevWeekFib(optionBars, opts?.expiryDate || null, atIndex);

  if (!Number.isFinite(c) || !Number.isFinite(sma)) {
    return { ok: false, close: Number.isFinite(c) ? c : null, hma50: fast ?? null, hma130: slow ?? null, sma50: sma ?? null, prevWeekFib: fib, reason: 'insufficient-sma50-history' };
  }
  if (c > sma * 1.03) {
    return { ok: false, close: c, hma50: fast ?? null, hma130: slow ?? null, sma50: sma, prevWeekFib: fib, reason: 'above-option-sma50' };
  }
  if (Number.isFinite(fast) && Number.isFinite(slow)) {
    const prevFast = atIndex >= 1 ? h50[atIndex - 1] : null;
    const h50Rising = Number.isFinite(prevFast) && fast > prevFast;
    const bullStack = fast > slow && slow >= sma * 0.98 && h50Rising;
    if (bullStack) {
      return { ok: false, close: c, hma50: fast, hma130: slow, sma50: sma, prevWeekFib: fib, reason: 'option-bull-stack-support-veto' };
    }
  }
  if (fib && Number.isFinite(fib.high) && c > fib.high) {
    return { ok: false, close: c, hma50: fast ?? null, hma130: slow ?? null, sma50: sma, prevWeekFib: fib, reason: 'above-prev-week-option-high' };
  }
  return { ok: true, close: c, hma50: fast ?? null, hma130: slow ?? null, sma50: sma, prevWeekFib: fib, reason: 'decay-confirmed' };
}

/**
 * Master HLM-D In-Trade Sold-Option Fib Lifecycle Guard
 * (0% Low Support Defense + 50% Mid F5 Failure Exit + 2-Step Vacuum-Spike Snapback Take-Profit):
 *  - Rule A (0% Low Unbroken-Support Cut): If >= 16 bars (4 hrs) pass and the sold option has still
 *    never closed below PrevWk Low (proving Low held as buyer support), exit/flip early at -0.45R
 *    when GIFT crosses against GIFT HMA 50 and Sold Close > 1.03 x Option SMA 50.
 *  - Rule B (50% Mid F5 2-Bar Failure Exit): If an option that had decayed < 0.95 x PrevWk Mid
 *    reverses and prints 2 consecutive 15m closes > PrevWk Mid with Option HMA 50 rising while GIFT
 *    crosses against GIFT HMA 50 (>= 0.45R adverse), exit/flip immediately before a full -1.05R squeeze.
 *  - Rule C (2-Step Vacuum-Spike Snapback Take-Profit): When a prior open bar printed a sudden no-PA
 *    vacuum spike (Option HMA 50 < PrevWk Low while Option High >= 0.98 x PrevWk Mid), do NOT panic-buy
 *    on Bar 1; exit cleanly into profit as soon as the rubber-band snapback pulls spreadDebit <= 0.72 x spreadCredit.
 */
export function evaluateSoldOptionHlmLifecycle({
  optionBars,
  entryIndex,
  atIndex = optionBars?.length - 1,
  expiryDate = null,
  prevWeekFib = undefined,
  giftAgainstHma50 = false,
  spreadCredit = 0,
  spreadDebit = 0,
}) {
  if (!Array.isArray(optionBars) || !optionBars.length || entryIndex < 0 || atIndex <= entryIndex || atIndex >= optionBars.length) {
    return { earlyStop: false, takeProfit: false, reason: 'hold', prevWeekFib: null };
  }
  const fib = prevWeekFib !== undefined
    ? prevWeekFib
    : computeSoldOptionPrevWeekFib(optionBars, expiryDate, entryIndex);
  if (!fib || !(spreadCredit > 0)) {
    return { earlyStop: false, takeProfit: false, reason: 'hold', prevWeekFib: fib };
  }

  const h50 = computeTrendSeries(optionBars, 'hma', 50);

  // Rule C: 2-Step Post-Spike Rubber-Band Snapback Take-Profit (prior bar had HMA 50 < Low & High >= 0.98 * Mid)
  let sawPriorVacuumSpike = false;
  for (let j = entryIndex + 1; j < atIndex; j += 1) {
    const hj = h50[j];
    const barHi = Number(optionBars[j]?.high ?? optionBars[j]?.close);
    if (Number.isFinite(hj) && hj < fib.low && Number.isFinite(barHi) && barHi >= fib.mid * 0.98) {
      sawPriorVacuumSpike = true;
      break;
    }
  }
  if (sawPriorVacuumSpike && spreadDebit <= 0.72 * spreadCredit) {
    return { earlyStop: true, takeProfit: true, reason: 'hlm-post-spike-snapback-tp', prevWeekFib: fib };
  }

  if (!giftAgainstHma50 || (spreadDebit - spreadCredit) < 0.45 * spreadCredit) {
    return { earlyStop: false, takeProfit: false, reason: 'hold', prevWeekFib: fib };
  }

  const s50 = computeTrendSeries(optionBars, 'sma', 50);
  const curClose = Number(optionBars[atIndex]?.close);
  const prevClose = atIndex >= 1 ? Number(optionBars[atIndex - 1]?.close) : NaN;
  const curSma = s50[atIndex];
  const curH50 = h50[atIndex];
  const prevH50 = atIndex >= 1 ? h50[atIndex - 1] : null;
  const barsHeld = atIndex - entryIndex;

  let minClose = Infinity;
  for (let k = entryIndex; k <= atIndex; k += 1) {
    const ck = Number(optionBars[k]?.close);
    if (Number.isFinite(ck)) minClose = Math.min(minClose, ck);
  }

  if (barsHeld >= 16 && minClose >= fib.low && Number.isFinite(curSma) && curClose > curSma * 1.03) {
    return { earlyStop: true, takeProfit: false, reason: 'hlm-unbroken-low-support-cut', prevWeekFib: fib };
  }
  const h50Rising = Number.isFinite(curH50) && Number.isFinite(prevH50) && curH50 > prevH50;
  if (minClose < fib.mid * 0.95 && Number.isFinite(prevClose) && prevClose > fib.mid && curClose > fib.mid && h50Rising) {
    return { earlyStop: true, takeProfit: false, reason: 'hlm-2bar-mid-failure-cut', prevWeekFib: fib };
  }
  return { earlyStop: false, takeProfit: false, reason: 'hold', prevWeekFib: fib };
}

/**
 * Dual-ATM Option SMA 50 Resistance / Support Mirror ('dual-opt-sma50'):
 *  1) Sold ATM/50-OTM Option (Bottom-Left): stacked in a bearish decay downtrend
 *     (HMA 50 < HMA 130 <= 1.04 x SMA 50), closed < 0.94 x SMA 50 two/three bars prior,
 *     spiked up into the SMA 50 resistance zone (0.93..1.12 x SMA 50), and printed a red
 *     rejection candle back below SMA 50 (close < open and close <= 1.01 x SMA 50).
 *  2) Opposite ATM Option (Bottom-Right): simultaneously in a bullish structure
 *     (HMA 50 > 0.98 x SMA 50 or HMA 50 > HMA 130) holding >= 0.96 x SMA 50 support.
 */
export function matchesDualOptionSma50Mirror({
  soldOptionBars,
  oppositeOptionBars,
  soldIndex = soldOptionBars?.length - 1,
  oppositeIndex = oppositeOptionBars?.length - 1,
}) {
  if (
    !Array.isArray(soldOptionBars) || !Array.isArray(oppositeOptionBars)
    || soldIndex < 3 || soldIndex >= soldOptionBars.length
    || oppositeIndex < 3 || oppositeIndex >= oppositeOptionBars.length
  ) {
    return { ok: false, reason: 'insufficient-option-bars' };
  }

  const sh50Arr = computeTrendSeries(soldOptionBars, 'hma', 50);
  const sh130Arr = computeTrendSeries(soldOptionBars, 'hma', 130);
  const ss50Arr = computeTrendSeries(soldOptionBars, 'sma', 50);
  const bh50Arr = computeTrendSeries(oppositeOptionBars, 'hma', 50);
  const bh130Arr = computeTrendSeries(oppositeOptionBars, 'hma', 130);
  const bs50Arr = computeTrendSeries(oppositeOptionBars, 'sma', 50);

  const sh50 = sh50Arr[soldIndex];
  const sh130 = sh130Arr[soldIndex];
  const ss50 = ss50Arr[soldIndex];
  const bh50 = bh50Arr[oppositeIndex];
  const bh130 = bh130Arr[oppositeIndex];
  const bs50 = bs50Arr[oppositeIndex];

  if (![sh50, sh130, ss50, bh50, bh130, bs50].every(Number.isFinite) || ss50 < 25) {
    return { ok: false, reason: 'insufficient-ma-warmup' };
  }

  const sb = soldOptionBars[soldIndex];
  const sbPrev1 = soldOptionBars[soldIndex - 1];
  const sbPrev2 = soldOptionBars[soldIndex - 2];
  const sbPrev3 = soldOptionBars[soldIndex - 3];
  const ob = oppositeOptionBars[oppositeIndex];

  const sellDown = sh50 < sh130 && sh130 <= ss50 * 1.04;
  const wasBelow = Math.min(Number(sbPrev2.close), Number(sbPrev3.close)) < ss50 * 0.94;
  const spikeHi = Math.max(Number(sb.high ?? sb.close), Number(sbPrev1.high ?? sbPrev1.close));
  const touchedBlueSma = spikeHi >= ss50 * 0.93 && spikeHi <= ss50 * 1.12;
  const redReject = Number(sb.close) < Number(sb.open) && Number(sb.close) <= ss50 * 1.01;
  if (!(sellDown && wasBelow && touchedBlueSma && redReject)) {
    return { ok: false, reason: 'sold-sma50-rejection-not-met' };
  }

  const oppUp = bh50 > bs50 * 0.98 || bh50 > bh130;
  const oppHeldSup = Number(ob.close) >= bs50 * 0.96;
  if (!(oppUp && oppHeldSup)) {
    return { ok: false, reason: 'opposite-sma50-support-not-met' };
  }

  return {
    ok: true,
    reason: 'dual-sma50-mirror-confirmed',
    soldSma50: round2(ss50),
    oppositeSma50: round2(bs50),
  };
}

/**
 * Family 5 (Option A Lock — V3): Sold-Option Long Stretch-Low SL Breakdown ('opt-long-sl-break'):
 *  1) Sold 50-OTM Option formed a true non-exhausted Long Support setup earlier on its 15m chart:
 *     - Option HMA 50 crossed above Option HMA 130 (anchoring Long SL = lowest low of the previous stretch).
 *     - Option price separated cleanly above HMA 50 (> 1.03 x HMA 50), then pulled back to touch rising
 *       HMA 50 (low <= 1.015 x HMA 50 && low <= prev.low && close >= HMA 50) above 1.06 x Long SL.
 *  2) On `soldIndex`, Sold Option breaks & closes right below that Long Stretch-Low SL
 *     (close < Long SL && prev.close >= Long SL, close >= 22).
 *  3) Confirmed by GIFT NIFTY aligned with GIFT HMA 50 AND Opposite ATM Option holding >= 0.96 x Option SMA 50.
 */
export function matchesSoldOptionLongStretchSlBreak({
  soldOptionBars,
  oppositeOptionBars,
  soldIndex = soldOptionBars?.length - 1,
  oppositeIndex = oppositeOptionBars?.length - 1,
  giftAlignedWithHma50 = true,
}) {
  if (
    !Array.isArray(soldOptionBars) || !Array.isArray(oppositeOptionBars)
    || soldIndex < 5 || soldIndex >= soldOptionBars.length
    || oppositeIndex < 2 || oppositeIndex >= oppositeOptionBars.length
  ) {
    return { ok: false, reason: 'insufficient-option-bars' };
  }
  if (!giftAlignedWithHma50) {
    return { ok: false, reason: 'gift-not-aligned-with-hma50' };
  }

  const sh50 = computeTrendSeries(soldOptionBars, 'hma', 50);
  const sh130 = computeTrendSeries(soldOptionBars, 'hma', 130);
  const bs50 = computeTrendSeries(oppositeOptionBars, 'sma', 50);

  let lastCross = 0;
  let pending = null;
  let activeSup = null;
  let justBrokeOnTarget = false;

  for (let i = 1; i <= soldIndex; i += 1) {
    const ci = Number(soldOptionBars[i]?.close);
    const prevCi = Number(soldOptionBars[i - 1]?.close);
    const li = Number(soldOptionBars[i]?.low ?? ci);
    const prevLi = Number(soldOptionBars[i - 1]?.low ?? prevCi);

    let brokeThisBar = false;
    if (activeSup && !activeSup.broken) {
      if (Number.isFinite(ci) && Number.isFinite(prevCi) && ci < activeSup.sl && prevCi >= activeSup.sl) {
        activeSup = { ...activeSup, broken: true, breakIndex: i };
        brokeThisBar = true;
      }
    }
    if (i === soldIndex) {
      justBrokeOnTarget = brokeThisBar;
    }

    if ([sh50[i], sh50[i - 1], sh130[i], sh130[i - 1]].every(Number.isFinite)) {
      if (pending && !pending.dead && pending.touch == null) {
        if (li <= pending.sl) {
          pending.dead = true;
          pending = null;
        } else {
          const lv = sh50[i];
          if (prevCi > sh50[i - 1] * 1.03) pending.separated = true;
          const sloping = i >= 2 && Number.isFinite(sh50[i - 2]) && sh50[i - 1] > sh50[i - 2];
          if (sloping && pending.separated) {
            if (li <= lv * 1.015 && li <= prevLi && ci >= lv && lv > pending.sl * 1.06) {
              activeSup = { level: round2(lv), sl: round2(pending.sl), broken: false, touchIndex: i };
              pending = null;
            }
          }
        }
      }

      const bearCross = sh50[i - 1] >= sh130[i - 1] && sh50[i] < sh130[i];
      const bullCross = !bearCross && sh50[i - 1] <= sh130[i - 1] && sh50[i] > sh130[i];
      if (bearCross || bullCross) {
        if (bullCross) {
          const wStart = Math.max(lastCross, 0);
          let minLo = Infinity;
          for (let k = wStart; k <= i; k += 1) {
            const lk = Number(soldOptionBars[k]?.low ?? soldOptionBars[k]?.close);
            if (Number.isFinite(lk)) minLo = Math.min(minLo, lk);
          }
          if (Number.isFinite(minLo)) {
            pending = { crossIndex: i, sl: minLo, touch: null, dead: false, separated: false };
          }
        } else {
          pending = null;
        }
        lastCross = i;
      }
    }
  }

  const soldClose = Number(soldOptionBars[soldIndex]?.close);
  if (!justBrokeOnTarget || !activeSup || !Number.isFinite(soldClose) || soldClose < 22) {
    return { ok: false, reason: 'long-stretch-sl-break-not-triggered' };
  }

  const oppClose = Number(oppositeOptionBars[oppositeIndex]?.close);
  const oppSma = bs50[oppositeIndex];
  if (!Number.isFinite(oppClose) || !Number.isFinite(oppSma) || oppClose < oppSma * 0.96) {
    return { ok: false, reason: 'opposite-sma50-support-not-met' };
  }

  return {
    ok: true,
    reason: 'sold-long-stretch-sl-break-confirmed',
    supportLevel: activeSup.level,
    stretchSl: activeSup.sl,
    oppositeSma50: round2(oppSma),
  };
}

/** Build zero-lookahead GIFT NSE-session PDH/PDL and Weekly Expiry H/M/L maps. */
function buildHorizontalContext(bars) {
  if (!bars.length) return { pdhPdlForDay: () => null, weeklyForDay: () => null };
  const firstDay = istDate(bars[0].ts);
  const lastDay = isoDate(new Date(bars.at(-1).ts + 21 * DAY_MS));
  const expiries = expiryDates(firstDay, lastDay);

  const nseDayHL = new Map();
  const allDayHL = new Map();
  for (const b of bars) {
    const d = istDate(b.ts);
    const mins = istMinutes(b.ts);
    const curAll = allDayHL.get(d);
    if (!curAll) allDayHL.set(d, { high: b.high, low: b.low });
    else { curAll.high = Math.max(curAll.high, b.high); curAll.low = Math.min(curAll.low, b.low); }

    if (mins >= 9 * 60 + 15 && mins <= 15 * 60 + 15) {
      const curNse = nseDayHL.get(d);
      if (!curNse) nseDayHL.set(d, { high: b.high, low: b.low });
      else { curNse.high = Math.max(curNse.high, b.high); curNse.low = Math.min(curNse.low, b.low); }
    }
  }

  const nseDays = [...nseDayHL.keys()].sort();
  const pdhPdlMap = new Map();
  for (let k = 1; k < nseDays.length; k += 1) {
    pdhPdlMap.set(nseDays[k], nseDayHL.get(nseDays[k - 1]));
  }

  const allDays = [...allDayHL.keys()].sort();
  const wkCache = new Map();
  const weeklyForDay = (day) => {
    if (wkCache.has(day)) return wkCache.get(day);
    // Use last completed weekly expiry strictly before `day` for Weekly H/M/L,
    // and nearest expiry >= `day` (or next week if DTE === 0) for option DTE & settlement.
    const prevExps = expiries.filter((e) => e < day);
    const nextExp = expiries.find((e) => e > day) || expiries.find((e) => e === day) || null;
    const dte = nextExp ? Math.max(0, Math.round((Date.parse(`${nextExp}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS)) : 4;
    const expEndTs = nextExp ? Date.parse(`${nextExp}T15:15:00+05:30`) : null;
    let H = null, M = null, L = null;
    if (prevExps.length >= 2) {
      const fromE = prevExps.at(-2);
      const toE = prevExps.at(-1);
      const span = allDays.filter((k) => k > fromE && k <= toE);
      if (span.length) {
        H = Math.max(...span.map((k) => allDayHL.get(k).high));
        L = Math.min(...span.map((k) => allDayHL.get(k).low));
        M = (H + L) / 2;
      }
    }
    const wk = { H, M, L, expiry: nextExp, dte, expEndTs };
    wkCache.set(day, wk);
    return wk;
  };

  return {
    pdhPdlForDay: (day) => pdhPdlMap.get(day) || null,
    weeklyForDay,
  };
}

/**
 * Parametric time-decay & intrinsic option spread valuation when bar-by-bar option candles
 * are not injected (used by index-candle backtests & live chart runner; audit_price_action_hma.py
 * evaluates 100% real GoCharting 15m option candles directly).
 */
function estimateSpreadPayoff({
  mode, side, entryPrice, exitPrice, risk, dteAtEntry, elapsedDays,
  spreadWidth = 300, baseCredit = 85, adjusted = false, adjKind = null, flipped = false, exitReason = '',
}) {
  const shortOffset = 50;
  const atm = Math.round(entryPrice / 50) * 50;
  const isNeutral = side === 'neutral';

  if (isNeutral) {
    const putShort = atm - shortOffset;
    const putLong = atm - (shortOffset + spreadWidth);
    const callShort = atm + shortOffset;
    const callLong = atm + (shortOffset + spreadWidth);
    const totalCred = round2(baseCredit * 1.45);
    const putIntr = Math.min(spreadWidth, Math.max(0, putShort - exitPrice));
    const callIntr = Math.min(spreadWidth, Math.max(0, exitPrice - callShort));
    const decayFrac = exitReason === 'expiry exit' ? 1 : Math.min(0.85, Math.max(0.2, elapsedDays / Math.max(1, dteAtEntry)));
    let pts;
    if (exitReason === 'breakout stop') {
      pts = -round2(Math.min(totalCred * 0.65, Math.max(totalCred * 0.42, (putIntr + callIntr) * 0.55)));
    } else {
      const remExtrinsic = totalCred * (1 - decayFrac) * 0.45;
      pts = round2(totalCred - Math.min(spreadWidth, putIntr + callIntr + remExtrinsic));
    }
    return {
      instrumentUsed: '300w Hedged Iron Condor',
      spread: 'Iron Condor',
      shortStrike: putShort,
      longStrike: callLong,
      optionType: 'PE+CE',
      spreadLegs: `Sell ${putShort} PE / Buy ${putLong} PE + Sell ${callShort} CE / Buy ${callLong} CE`,
      spreadCredit: totalCred,
      spreadPoints: pts,
    };
  }

  const isLong = side === 'long';
  const useDebit = mode === 'adaptive-hedged' && dteAtEntry >= 4 && risk <= 165;
  if (useDebit) {
    const debWidth = 200;
    const buyK = atm;
    const sellK = isLong ? atm + debWidth : atm - debWidth;
    const optTp = isLong ? 'CE' : 'PE';
    const debitPaid = round2(Math.min(90, debWidth * 0.38));
    const move = isLong ? exitPrice - entryPrice : entryPrice - exitPrice;
    const captured = move >= 0
      ? Math.min(debWidth - debitPaid, move * 0.46)
      : Math.max(-debitPaid * 0.48, move * 0.36);
    return {
      instrumentUsed: '200w Hedged Debit Spread',
      spread: isLong ? 'Bull call debit spread' : 'Bear put debit spread',
      shortStrike: sellK,
      longStrike: buyK,
      optionType: optTp,
      spreadLegs: `Buy ${buyK} ${optTp} / Sell ${sellK} ${optTp}`,
      spreadCredit: -debitPaid,
      spreadPoints: round2(captured),
    };
  }

  const shortStrike = isLong ? atm - shortOffset : atm + shortOffset;
  const longStrike = isLong ? shortStrike - spreadWidth : shortStrike + spreadWidth;
  const optTp = isLong ? 'PE' : 'CE';
  const oppTp = isLong ? 'CE' : 'PE';
  const dteScale = dteAtEntry <= 2 ? 0.72 : dteAtEntry <= 4 ? 0.92 : 1.05;
  const initCred = round2(baseCredit * dteScale);
  const adjCred = adjusted ? round2(initCred * (adjKind === 'iron-fly' ? 0.95 : 0.48)) : 0;
  const totCred = round2(initCred + adjCred);

  const favMove = isLong ? exitPrice - entryPrice : entryPrice - exitPrice;
  let pts;
  if (exitReason === 'stop' || exitReason === 'pa swing stop' || exitReason === 'pa swing stop → close & flip' || exitReason === 'flip v-whipsaw guard') {
    // Closed-bar PA swing stop cuts credit spread loss near ~0.65x-0.78x of collected credit (flipped leg uses tighter 0.68x leash)
    const lossMult = flipped ? 0.68 : (adjusted && adjKind === 'iron-fly' ? 0.62 : 0.78);
    pts = -round2(Math.min(spreadWidth - totCred, initCred * lossMult));
  } else if (exitReason === 'target' || exitReason === 'credit decay target' || exitReason === 'expiry exit') {
    const intr1 = isLong
      ? Math.min(spreadWidth, Math.max(0, shortStrike - exitPrice))
      : Math.min(spreadWidth, Math.max(0, exitPrice - shortStrike));
    const keepFrac = exitReason === 'expiry exit' ? 0.95 : 0.72;
    pts = round2(Math.max(-initCred, totCred * keepFrac - intr1 * 0.65));
  } else {
    const deltaPts = favMove >= 0
      ? Math.min(totCred * 0.80, favMove * 0.34 + totCred * 0.25 * Math.min(1, elapsedDays / Math.max(1, dteAtEntry)))
      : Math.max(-initCred * 0.95, favMove * 0.38);
    pts = round2(deltaPts);
  }

  let legsDesc = `Sell ${shortStrike} ${optTp} / Buy ${longStrike} ${optTp}`;
  let instLabel = `${spreadWidth}w Hedged Credit Spread`;
  if (adjusted && adjKind === 'condor-boost') {
    const liveAtm = Math.round(exitPrice / 50) * 50;
    const oppShort = isLong ? Math.max(atm + 100, liveAtm + shortOffset) : Math.min(atm - 100, liveAtm - shortOffset);
    const oppLong = isLong ? oppShort + spreadWidth : oppShort - spreadWidth;
    legsDesc += ` + Live OTM Condor Sell ${oppShort} ${oppTp} / Buy ${oppLong} ${oppTp}`;
    instLabel = `${spreadWidth}w Spread → Live OTM Iron Condor`;
  } else if (adjusted && adjKind === 'iron-fly') {
    const flyShort = atm;
    const flyLong = isLong ? atm + spreadWidth : atm - spreadWidth;
    legsDesc += ` + Iron Fly Defend Sell ${flyShort} ${oppTp} / Buy ${flyLong} ${oppTp}`;
    instLabel = `${spreadWidth}w Spread → Iron Fly`;
  }

  return {
    instrumentUsed: instLabel,
    spread: isLong ? 'Bull put credit spread' : 'Bear call credit spread',
    shortStrike,
    longStrike,
    optionType: optTp,
    spreadLegs: legsDesc,
    spreadCredit: totCred,
    spreadPoints: pts,
  };
}

/**
 * Real 15m Option-Bar Execution Engine (matches audit_price_action_hma.py 1:1 when optionStore has 15m option bars).
 */
function runPriceActionHmaRealOptions({
  bars, h50, h130, s50, atr14, confirmedHighAt, confirmedLowAt, pdhPdlForDay, weeklyForDay,
  from, to, config, executionCandles, optionStore,
}) {
  const enabledSetups = new Set(config.paSetups || ['trend-pullback', 'bos-breakout', 'liquidity-sweep', 'dual-opt-sma50', 'opt-long-sl-break']);
  const pillars = {
    chopFilter: config.pillars?.chopFilter !== false,
    knifeVeto: config.pillars?.knifeVeto !== false,
    roomToRunGuard: Boolean(config.pillars?.roomToRunGuard),
    climaxCap: config.pillars?.climaxCap !== false,
  };
  const allowLong = config.trade?.long !== false;
  const allowShort = config.trade?.short !== false;
  const minStop = Math.max(30, config.risk?.minStop ?? 115);
  const maxStop = config.risk?.maxStop > 0 ? config.risk.maxStop : 220;
  const targetR = Number.isFinite(config.exits?.targetR) ? config.exits.targetR : 2.2;
  const closeAndFlip = config.exits?.afterStop === 'flip';
  const maxDte = config.maxDte ?? 5;
  const spreadWidth = config.spread?.width || 300;
  const startMin = toMinutes(config.session?.start || '09:30');
  const entryCutoffMin = Math.min(toMinutes(config.session?.end || '15:30') - 15, toMinutes(config.session?.entryCutoff || '14:45'));
  const fromMs = Date.parse(`${from}T00:00:00+05:30`);
  const toMs = Date.parse(`${to}T23:59:59.999+05:30`);

  // Build zero-lookahead NIFTY 50 Spot lookup (returns null on NSE holidays when executionCandles are supplied!)
  const spotByIst = new Map();
  const spotListByDay = new Map();
  const hasSpotFeed = Array.isArray(executionCandles) && executionCandles.length > 0;
  if (hasSpotFeed) {
    const eBars = executionCandles
      .map(normalizeCandle)
      .filter((c) => Number.isFinite(c.close))
      .map((c) => ({ ...c, ts: parseCandleTime(c.time).getTime() }))
      .sort((a, b) => a.ts - b.ts);
    for (const eb of eBars) {
      const ist = istStamp(eb.ts);
      const d = ist.slice(0, 10);
      spotByIst.set(ist, eb.close);
      if (!spotListByDay.has(d)) spotListByDay.set(d, []);
      spotListByDay.get(d).push([ist, eb.close]);
    }
  }
  const spotAt = (ist, giftFallback) => {
    if (!hasSpotFeed) return giftFallback;
    if (spotByIst.has(ist)) return spotByIst.get(ist);
    const arr = spotListByDay.get(ist.slice(0, 10));
    if (!arr) return null;
    let last = null;
    for (const [t, px] of arr) {
      if (t <= ist) last = px;
      else break;
    }
    return last;
  };

  // Precompute candidate events across Families 1–5
  const events = [];
  let lastHi = null;
  let lastLo = null;
  let brokenHiIdx = -1;
  let brokenLoIdx = -1;
  let curDay = '';
  const sweptToday = new Set();

  for (let i = 0; i < bars.length; i += 1) {
    if (confirmedHighAt.has(i)) lastHi = confirmedHighAt.get(i);
    if (confirmedLowAt.has(i)) lastLo = confirmedLowAt.get(i);
    const b = bars[i];
    const ist = istStamp(b.ts);
    const day = ist.slice(0, 10);
    const mins = istMinutes(b.ts);
    if (day !== curDay) {
      curDay = day;
      sweptToday.clear();
    }
    if (i < 8 || mins < startMin || mins > entryCutoffMin) continue;
    if (![h50[i], h130[i], s50[i], h50[i - 1], h130[i - 1], atr14[i]].every(Number.isFinite)) continue;
    const spNow0 = spotAt(ist, b.close);
    if (spNow0 == null) continue;
    const ne = optionStore.nearestExpiry(day, 1, 9);
    if (!ne) continue;
    const { expiry, dte } = ne;
    if (dte > maxDte) continue;

    const atr = atr14[i] || 55;
    const rng = Math.max(0.05, b.high - b.low);
    const posUp = (b.close - b.low) / rng;
    const posDn = (b.high - b.close) / rng;
    const h50Up = h50[i] > h50[i - 1];
    const h50Dn = h50[i] < h50[i - 1];
    const h130Up = h130[i] >= h130[i - 1];
    const h130Dn = h130[i] <= h130[i - 1];
    const bullTide = b.close > s50[i] && h50[i] > s50[i] && (h50[i] > h130[i] || (h50Up && h130Up));
    const bearTide = b.close < s50[i] && h50[i] < s50[i] && (h50[i] < h130[i] || (h50Dn && h130Dn));
    const maSpread = Math.max(h50[i], h130[i], s50[i]) - Math.min(h50[i], h130[i], s50[i]);
    const tangledChop = pillars.chopFilter && maSpread < 0.25 * atr;

    const wk = weeklyForDay(day);
    const pdhl = pdhPdlForDay(day);

    let bullRunBars = 0, bearRunBars = 0, hi5 = -Infinity, lo5 = Infinity;
    for (let k = Math.max(0, i - 5); k < i; k += 1) {
      hi5 = Math.max(hi5, bars[k].high);
      lo5 = Math.min(lo5, bars[k].low);
      if (k >= i - 4) {
        if (bars[k].close > bars[k].open) bullRunBars += 1;
        if (bars[k].close < bars[k].open) bearRunBars += 1;
      }
    }
    const bullExhausted = pillars.climaxCap && bullRunBars >= 4 && (b.close - lo5) > 2.2 * atr;
    const bearExhausted = pillars.climaxCap && bearRunBars >= 4 && (hi5 - b.close) > 2.2 * atr;

    let candidate = null;
    if (enabledSetups.has('liquidity-sweep')) {
      const bullPools = [];
      const bearPools = [];
      if (pdhl) { bullPools.push(['PDL', pdhl.low]); bearPools.push(['PDH', pdhl.high]); }
      if (wk.H != null) { bullPools.push(['Weekly Low', wk.L]); bearPools.push(['Weekly High', wk.H]); }
      if (lastLo && i - lastLo.pivotIndex <= 80) bullPools.push(['Swing Low', lastLo.price]);
      if (lastHi && i - lastHi.pivotIndex <= 80) bearPools.push(['Swing High', lastHi.price]);

      if (allowLong && bullTide && !bullExhausted) {
        for (const [pname, plvl] of bullPools) {
          const key = `L:${pname}:${Math.round(plvl)}`;
          if (sweptToday.has(key)) continue;
          let aboveCnt = 0, minClose4 = Infinity;
          for (let k = i - 4; k < i; k += 1) {
            if (bars[k].close >= plvl - 0.10 * atr) aboveCnt += 1;
            minClose4 = Math.min(minClose4, bars[k].close);
          }
          const wasAbove = aboveCnt >= 3 && minClose4 >= plvl - 0.35 * atr;
          const notExt = (b.close - h50[i]) <= 0.85 * atr && (b.close - s50[i]) <= 1.85 * atr;
          const min2 = Math.min(b.low, bars[i - 1].low);
          if (wasAbove && notExt && min2 < plvl - 2 && (plvl - min2) <= 0.50 * atr && b.close > plvl + 2 && posUp >= 0.55 && b.close >= h50[i] - 0.15 * atr) {
            sweptToday.add(key);
            candidate = { side: 'long', family: 'liquidity-sweep', setupName: `Long · Sweep & Reclaim ${pname}`, rawStop: min2 - 0.20 * atr, refLevel: plvl };
            break;
          }
        }
      }
      if (!candidate && allowShort && bearTide && !bearExhausted) {
        for (const [pname, plvl] of bearPools) {
          const key = `S:${pname}:${Math.round(plvl)}`;
          if (sweptToday.has(key)) continue;
          let belowCnt = 0, maxClose4 = -Infinity;
          for (let k = i - 4; k < i; k += 1) {
            if (bars[k].close <= plvl + 0.10 * atr) belowCnt += 1;
            maxClose4 = Math.max(maxClose4, bars[k].close);
          }
          const wasBelow = belowCnt >= 3 && maxClose4 <= plvl + 0.35 * atr;
          const notExt = (h50[i] - b.close) <= 0.85 * atr && (s50[i] - b.close) <= 1.85 * atr;
          const max2 = Math.max(b.high, bars[i - 1].high);
          if (wasBelow && notExt && max2 > plvl + 2 && (max2 - plvl) <= 0.50 * atr && b.close < plvl - 2 && posDn >= 0.55 && b.close <= h50[i] + 0.15 * atr) {
            sweptToday.add(key);
            candidate = { side: 'short', family: 'liquidity-sweep', setupName: `Short · Sweep & Reject ${pname}`, rawStop: max2 + 0.20 * atr, refLevel: plvl };
            break;
          }
        }
      }
    }

    if (!candidate && enabledSetups.has('trend-pullback') && !tangledChop) {
      const stretchOk = !pillars.climaxCap || Math.abs(b.close - s50[i]) <= 2.5 * atr;
      if (allowLong && bullTide && stretchOk && b.close > b.open && posUp >= 0.55) {
        const pbLow2 = Math.min(b.low, bars[i - 1].low);
        const floorOk = pbLow2 >= Math.min(h130[i], s50[i]) - 0.5 * atr;
        let wasTrending = false;
        for (let k = Math.max(0, i - 6); k < i - 1; k += 1) {
          if (Number.isFinite(h50[k]) && bars[k].close > h50[k]) wasTrending = true;
        }
        if (wasTrending && pbLow2 <= h50[i] + 0.15 * atr && floorOk && b.close > h50[i] && b.close > bars[i - 1].close && (b.close - h50[i]) <= 0.8 * atr) {
          const localLo = Math.min(bars[i - 3].low, bars[i - 2].low, bars[i - 1].low, b.low);
          candidate = { side: 'long', family: 'trend-pullback', setupName: 'Long · HMA50 Value Reclaim', rawStop: localLo - 0.20 * atr, refLevel: h50[i] };
        }
      }
      if (!candidate && allowShort && bearTide && stretchOk && b.close < b.open && posDn >= 0.55) {
        const pbHi2 = Math.max(b.high, bars[i - 1].high);
        const ceilOk = pbHi2 <= Math.max(h130[i], s50[i]) + 0.5 * atr;
        let wasTrending = false;
        for (let k = Math.max(0, i - 6); k < i - 1; k += 1) {
          if (Number.isFinite(h50[k]) && bars[k].close < h50[k]) wasTrending = true;
        }
        if (wasTrending && pbHi2 >= h50[i] - 0.15 * atr && ceilOk && b.close < h50[i] && b.close < bars[i - 1].close && (h50[i] - b.close) <= 0.8 * atr) {
          const localHi = Math.max(bars[i - 3].high, bars[i - 2].high, bars[i - 1].high, b.high);
          candidate = { side: 'short', family: 'trend-pullback', setupName: 'Short · HMA50 Value Reject', rawStop: localHi + 0.20 * atr, refLevel: h50[i] };
        }
      }
    }

    if (!candidate && enabledSetups.has('bos-breakout')) {
      let cHi = -Infinity, cLo = Infinity;
      for (let k = i - 6; k < i; k += 1) {
        cHi = Math.max(cHi, bars[k].high);
        cLo = Math.min(cLo, bars[k].low);
      }
      if (cHi - cLo <= 1.50 * atr) {
        if (allowLong && bullTide && h50Up && !bullExhausted) {
          const levels = [];
          if (lastHi && lastHi.pivotIndex !== brokenHiIdx) levels.push(['Swing BOS', lastHi.pivotIndex, lastHi.price]);
          if (pdhl) levels.push(['PDH BOS', -1, pdhl.high]);
          for (const [bname, bidx, blvl] of levels) {
            const stretchOk = !pillars.climaxCap || (b.close - s50[i]) <= 2.0 * atr;
            if (bars[i - 1].close <= blvl && b.close > blvl + 3 && b.close > b.open && posUp >= 0.55 && stretchOk) {
              if (bidx !== -1) brokenHiIdx = bidx;
              candidate = { side: 'long', family: 'bos-breakout', setupName: `Long · ${bname} Breakout`, rawStop: Math.min(b.low, bars[i - 1].low, h50[i]) - 0.20 * atr, refLevel: blvl };
              break;
            }
          }
        }
        if (!candidate && allowShort && bearTide && h50Dn && !bearExhausted) {
          const levels = [];
          if (lastLo && lastLo.pivotIndex !== brokenLoIdx) levels.push(['Swing BOS', lastLo.pivotIndex, lastLo.price]);
          if (pdhl) levels.push(['PDL BOS', -1, pdhl.low]);
          for (const [bname, bidx, blvl] of levels) {
            const stretchOk = !pillars.climaxCap || (s50[i] - b.close) <= 2.0 * atr;
            if (bars[i - 1].close >= blvl && b.close < blvl - 3 && b.close < b.open && posDn >= 0.55 && stretchOk) {
              if (bidx !== -1) brokenLoIdx = bidx;
              candidate = { side: 'short', family: 'bos-breakout', setupName: `Short · ${bname} Breakdown`, rawStop: Math.max(b.high, bars[i - 1].high, h50[i]) + 0.20 * atr, refLevel: blvl };
              break;
            }
          }
        }
      }
    }

    if (candidate) {
      const isLong = candidate.side === 'long';
      const rawRisk = isLong ? b.close - candidate.rawStop : candidate.rawStop - b.close;
      if (rawRisk >= 35 && rawRisk <= maxStop) {
        const effRisk = Math.max(minStop, rawRisk);
        const stopPx = isLong ? b.close - effRisk : b.close + effRisk;
        let wallBlocked = false;
        if (pillars.roomToRunGuard && wk.H != null) {
          if (isLong && b.close < wk.H && (wk.H - b.close) < 0.50 * effRisk) wallBlocked = true;
          if (!isLong && b.close > wk.L && (b.close - wk.L) < 0.50 * effRisk) wallBlocked = true;
        }
        if (!wallBlocked) {
          events.push({
            i, ist, ts: b.ts, side: candidate.side, family: candidate.family, setupName: candidate.setupName,
            giftEntry: b.close, stopPx, risk: effRisk, refLevel: candidate.refLevel,
            spot: spNow0, expiry, dte,
          });
        }
      }
    }
  }

  // Family 4: Dual-ATM Option SMA 50 Mirror ('dual-opt-sma50')
  if (enabledSetups.has('dual-opt-sma50')) {
    let lastDualI = -99;
    for (let i = 135; i < bars.length; i += 1) {
      if (i - lastDualI < 4) continue;
      const b = bars[i];
      const mins = istMinutes(b.ts);
      if (mins < startMin || mins > entryCutoffMin) continue;
      const atr = atr14[i];
      if (!atr || atr <= 0 || (b.high - b.low) > 2.2 * atr) continue;
      const ist = istStamp(b.ts);
      const ne = optionStore.nearestExpiry(ist.slice(0, 10), 1, maxDte);
      if (!ne) continue;
      const sp = spotAt(ist, b.close);
      if (sp == null) continue;
      const atm = Math.round(sp / 50) * 50;
      const ceC = optionStore.getStrict15mContract(ne.expiry, atm, 'CE');
      const peC = optionStore.getStrict15mContract(ne.expiry, atm, 'PE');
      if (!ceC || !peC) continue;
      const ci = ceC.idx.get(ist);
      const pi = peC.idx.get(ist);
      if (ci === undefined || pi === undefined || ci < 3 || pi < 3) continue;
      for (const [side, sellC, si, buyC, bi] of [['short', ceC, ci, peC, pi], ['long', peC, pi, ceC, ci]]) {
        if ((side === 'long' && !allowLong) || (side === 'short' && !allowShort)) continue;
        const sh50v = sellC.h50[si], sh130v = sellC.h130[si], ss50v = sellC.s50[si];
        const bh50v = buyC.h50[bi], bh130v = buyC.h130[bi], bs50v = buyC.s50[bi];
        if (![sh50v, sh130v, ss50v, bh50v, bh130v, bs50v].every(Number.isFinite) || ss50v < 25) continue;
        const sellDown = sh50v < sh130v && sh130v <= ss50v * 1.04;
        const wasBelow = Math.min(sellC.c[si - 2], sellC.c[si - 3]) < ss50v * 0.94;
        const spikeHi = Math.max(sellC.h[si], sellC.h[si - 1]);
        const touchedSma = spikeHi >= ss50v * 0.93 && spikeHi <= ss50v * 1.12;
        const redReject = sellC.c[si] < sellC.o[si] && sellC.c[si] <= ss50v * 1.01;
        if (!(sellDown && wasBelow && touchedSma && redReject)) continue;
        const oppUp = bh50v > bs50v * 0.98 || bh50v > bh130v;
        const oppHeld = buyC.c[bi] >= bs50v * 0.96;
        if (!(oppUp && oppHeld)) continue;
        lastDualI = i;
        const effRisk = Math.max(minStop, Math.min(210, round2(1.5 * atr)));
        const stopPx = side === 'long' ? b.close - effRisk : b.close + effRisk;
        events.push({
          i, ist, ts: b.ts, side, family: 'dual-opt-sma50', setupName: `${side === 'long' ? 'Long' : 'Short'} · Dual ATM SMA50 Res/Sup Mirror`,
          giftEntry: b.close, stopPx, risk: effRisk, refLevel: s50[i] ?? b.close,
          spot: sp, expiry: ne.expiry, dte: ne.dte,
        });
        break;
      }
    }
  }

  // Family 5 (V3): Sold-Option Long Stretch-Low SL Breakdown ('opt-long-sl-break')
  if (enabledSetups.has('opt-long-sl-break')) {
    const srCache = new Map();
    const getTrueLongSr = (c) => {
      if (!c) return null;
      if (srCache.has(c.sym)) return srCache.get(c.sym);
      const out = new Array(c.c.length).fill(null);
      let lastCross = 0, pending = null, activeSup = null;
      for (let k = 1; k < c.c.length; k += 1) {
        let justBroke = false;
        if (activeSup && !activeSup.broken && c.c[k] < activeSup.sl && c.c[k - 1] >= activeSup.sl) {
          activeSup = { ...activeSup, broken: true, breakIdx: k };
          justBroke = true;
        }
        if ([c.h50[k], c.h50[k - 1], c.h130[k], c.h130[k - 1]].every(Number.isFinite)) {
          if (pending && !pending.dead && pending.touch == null) {
            if (c.l[k] <= pending.sl) { pending.dead = true; pending = null; }
            else {
              const lv = c.h50[k];
              if (c.c[k - 1] > c.h50[k - 1] * 1.03) pending.sep = true;
              const sloping = k >= 2 && Number.isFinite(c.h50[k - 2]) && c.h50[k - 1] > c.h50[k - 2];
              if (sloping && pending.sep && c.l[k] <= lv * 1.015 && c.l[k] <= c.l[k - 1] && c.c[k] >= lv && lv > pending.sl * 1.06) {
                activeSup = { lvl: round2(lv), sl: pending.sl, broken: false, touchIdx: k };
                pending = null;
              }
            }
          }
          const bearC = c.h50[k - 1] >= c.h130[k - 1] && c.h50[k] < c.h130[k];
          const bullC = !bearC && c.h50[k - 1] <= c.h130[k - 1] && c.h50[k] > c.h130[k];
          if (bearC || bullC) {
            if (bullC) {
              const wSt = Math.max(lastCross, 0);
              let minLo = Infinity;
              for (let m = wSt; m <= k; m += 1) minLo = Math.min(minLo, c.l[m]);
              pending = { crossIdx: k, sl: round2(minLo), touch: null, dead: false, sep: false };
            } else pending = null;
            lastCross = k;
          }
        }
        out[k] = { activeSup, justBroke };
      }
      srCache.set(c.sym, out);
      return out;
    };

    let lastV3I = -99;
    for (let i = 135; i < bars.length; i += 1) {
      if (i - lastV3I < 4) continue;
      const b = bars[i];
      const mins = istMinutes(b.ts);
      if (mins < startMin || mins > entryCutoffMin) continue;
      const atr = atr14[i];
      if (!atr || atr <= 0 || !Number.isFinite(h50[i]) || (b.high - b.low) > 2.2 * atr) continue;
      const ist = istStamp(b.ts);
      const ne = optionStore.nearestExpiry(ist.slice(0, 10), 1, maxDte);
      if (!ne) continue;
      const sp = spotAt(ist, b.close);
      if (sp == null) continue;
      const atm = Math.round(sp / 50) * 50;
      const effRisk = Math.max(minStop, Math.min(210, round2(1.5 * atr)));
      for (const [side, soldK, soldTp, oppK, oppTp, giftOk] of [
        ['long', atm - 50, 'PE', atm, 'CE', b.close > h50[i]],
        ['short', atm + 50, 'CE', atm, 'PE', b.close < h50[i]],
      ]) {
        if (!giftOk || (side === 'long' && !allowLong) || (side === 'short' && !allowShort)) continue;
        const sc = optionStore.getStrict15mContract(ne.expiry, soldK, soldTp);
        const oc = optionStore.getStrict15mContract(ne.expiry, oppK, oppTp);
        if (!sc || !oc || !sc.idx.has(ist) || !oc.idx.has(ist)) continue;
        const si = sc.idx.get(ist), oi = oc.idx.get(ist);
        const stArr = getTrueLongSr(sc);
        if (!stArr || si < 3 || !stArr[si]?.justBroke || sc.c[si] < 22) continue;
        if (!Number.isFinite(oc.s50[oi]) || oc.c[oi] < oc.s50[oi] * 0.96) continue;
        lastV3I = i;
        const stopPx = side === 'long' ? b.close - effRisk : b.close + effRisk;
        events.push({
          i, ist, ts: b.ts, side, family: 'opt-long-sl-break', setupName: `${side === 'long' ? 'Long' : 'Short'} · Sold Broke Long Stretch SL`,
          giftEntry: b.close, stopPx, risk: effRisk, refLevel: h50[i],
          spot: sp, expiry: ne.expiry, dte: ne.dte,
        });
        break;
      }
    }
  }

  events.sort((a, b) => (a.i - b.i) || ((a.family === 'trend-pullback' ? 0 : 1) - (b.family === 'trend-pullback' ? 0 : 1)));

  const trades = [];
  const setups = [];
  let seq = 0;
  let freeIst = '';

  const pushRealTrade = ({
    setupId, side, family, setupName, entryIst, exitIst, spotIn, spotOut, giftIn, giftOut,
    stopPx, tgtPx, refLevel, shortStrike, longStrike, otp, soldSym, hedgeSym,
    totCred, exitDeb, reason, flipped, expiry, dte,
  }) => {
    const entryTs = istToMs(entryIst);
    const exitTs = istToMs(exitIst);
    const pts = round2(totCred - exitDeb);
    const rawPts = round2(side === 'short' ? spotIn - spotOut : spotOut - spotIn);
    trades.push({
      setupKey: `pa-${family}`,
      setupName,
      family,
      side,
      paDirection: side,
      setupId,
      entryTs,
      exitTs,
      entryTime: formatCandleTimestamp(entryTs),
      exitTime: formatCandleTimestamp(exitTs),
      entryPrice: round2(spotIn),
      exitPrice: round2(spotOut),
      giftEntryPrice: round2(giftIn),
      giftExitPrice: round2(giftOut),
      touchPoint: round2(refLevel),
      touchTs: entryTs,
      touchMarket: round2(spotIn),
      stop: round2(stopPx),
      target: Number.isFinite(tgtPx) ? round2(tgtPx) : null,
      exitReason: reason,
      points: pts,
      rawPoints: rawPts,
      spreadPoints: pts,
      sizeMult: 1,
      instrumentUsed: `${spreadWidth}w Hedged Credit Spread`,
      result: pts > 0 ? 'win' : pts < 0 ? 'loss' : 'flat',
      spread: side === 'long' ? 'Bull put credit spread' : 'Bear call credit spread',
      shortStrike,
      longStrike,
      optionType: otp,
      soldSymbol: soldSym,
      hedgeSymbol: hedgeSym,
      spreadLegs: `Sell ${shortStrike} ${otp} / Buy ${longStrike} ${otp}`,
      spreadWidth,
      spreadCredit: round2(totCred),
      exitDebit: round2(exitDeb),
      adjusted: false,
      adjustmentKind: null,
      flipped: !!flipped,
      expiryDate: expiry,
      dte,
      realOptionBars: true,
      executionSymbol: 'NIFTY 50',
      legs: [],
    });
  };

  for (const ev of events) {
    if (ev.ist <= freeIst || ev.dte > maxDte) continue;
    const exp = ev.expiry;
    let side = ev.side;
    let otp = side === 'long' ? 'PE' : 'CE';
    const atm0 = Math.round(ev.spot / 50) * 50;
    let sK0 = side === 'long' ? atm0 - 50 : atm0 + 50;
    let lK0 = side === 'long' ? sK0 - spreadWidth : sK0 + spreadWidth;
    const rS = optionStore.resolveLiquidLeg(exp, sK0, otp, ev.ist);
    const rL = optionStore.resolveLiquidLeg(exp, lK0, otp, ev.ist);
    if (!rS.bar || !rL.bar) continue;
    if (!((side === 'long' && rL.strike < rS.strike) || (side === 'short' && rL.strike > rS.strike))) continue;
    let fibS = optionStore.prevWeekFib(rS.contract, exp);
    if (!optionStore.passesE1DecayGate(rS.bar, fibS)) continue;
    let initCred = rS.bar.c - rL.bar.c;
    if (initCred < 24) continue;

    let sc = rS.contract, lc = rL.contract, sK = rS.strike, lK = rL.strike;
    let curEntryIst = ev.ist;
    let curSpotEntry = ev.spot;
    let curDte = ev.dte;
    let curFam = ev.family, curName = ev.setupName;
    let entryG = ev.giftEntry, stopG = ev.stopPx, riskG = ev.risk;
    let tgtG = side === 'long' ? entryG + targetR * riskG : entryG - targetR * riskG;
    let totCred = initCred;
    let flipped = false;
    let slMult = 1.05;
    let soldMinC = rS.bar.c;
    let barsInLeg = 0;
    let sawVacSpike = false;
    let pending0930 = null;
    let setupId = ++seq;
    setups.push({
      id: setupId, side, family: curFam, setupName: curName,
      barTs: ev.ts, entry: round2(curSpotEntry), stop: round2(stopG), target: round2(tgtG), refLevel: round2(ev.refLevel),
    });

    let exitIst = curEntryIst, exitRsn = 'expiry exit', exitDeb = totCred;
    for (let k = ev.i + 1; k < bars.length; k += 1) {
      const bk = bars[k];
      const tIst = istStamp(bk.ts);
      const dK = tIst.slice(0, 10);
      const hmNow = tIst.slice(11, 16);
      if (dK > exp) break;
      if (hmNow < '09:15' || hmNow > '15:29') continue;

      if (pending0930) {
        const pmf = pending0930;
        pending0930 = null;
        if (dK === pmf.day && hmNow === '09:30' && dK < exp && [h50[k], h50[k - 1], s50[k], atr14[k]].every(Number.isFinite)) {
          const newSide = pmf.newSide;
          const sideOk = newSide === 'long' ? allowLong : allowShort;
          const holds = newSide === 'short'
            ? (h50[k] < h50[k - 1] && bk.close < h50[k] && bk.close < s50[k] && bk.close <= pmf.stop0915Close + 0.25 * atr14[k])
            : (h50[k] > h50[k - 1] && bk.close > h50[k] && bk.close > s50[k] && bk.close >= pmf.stop0915Close - 0.25 * atr14[k]);
          if (sideOk && holds && (bk.high - bk.low) <= 2.2 * atr14[k]) {
            const spNow = spotAt(tIst, bk.close);
            const atmNow = Math.round(spNow / 50) * 50;
            const newOtp = newSide === 'short' ? 'CE' : 'PE';
            const ns0 = newSide === 'long' ? atmNow - 50 : atmNow + 50;
            const nl0 = newSide === 'long' ? ns0 - spreadWidth : ns0 + spreadWidth;
            const nrS = optionStore.resolveLiquidLeg(exp, ns0, newOtp, tIst);
            const nrL = optionStore.resolveLiquidLeg(exp, nl0, newOtp, tIst);
            const nFib = optionStore.prevWeekFib(nrS.contract, exp);
            if (nrS.bar && nrL.bar && ((newSide === 'long' && nrL.strike < nrS.strike) || (newSide === 'short' && nrL.strike > nrS.strike)) && optionStore.passesE1DecayGate(nrS.bar, nFib)) {
              const nc = nrS.bar.c - nrL.bar.c;
              if (nc >= 35 && nc >= 0.40 * Math.abs(pmf.lossPts)) {
                if (trades[pmf.leg1Idx]) trades[pmf.leg1Idx].exitReason = `${pmf.baseRsn} → close & flip`;
                side = newSide; otp = newOtp;
                sc = nrS.contract; lc = nrL.contract; sK = nrS.strike; lK = nrL.strike; fibS = nFib;
                initCred = totCred = nc;
                curEntryIst = tIst; curSpotEntry = spNow;
                curDte = Math.max(1, Math.round((Date.parse(`${exp}T00:00:00Z`) - Date.parse(`${dK}T00:00:00Z`)) / DAY_MS));
                curFam = 'trend-flip'; curName = `${side === 'long' ? 'Long' : 'Short'} · 09:30 Confirmed Morning Flip`;
                entryG = bk.close; riskG = Math.max(minStop, Math.min(maxStop, round2(1.5 * atr14[k])));
                stopG = side === 'long' ? entryG - riskG : entryG + riskG;
                tgtG = side === 'long' ? entryG + targetR * riskG : entryG - targetR * riskG;
                flipped = true; slMult = 0.70; soldMinC = nrS.bar.c; barsInLeg = 0; sawVacSpike = false;
                setupId = ++seq;
                setups.push({ id: setupId, side, family: curFam, setupName: curName, barTs: bk.ts, entry: round2(curSpotEntry), stop: round2(stopG), target: round2(tgtG), refLevel: round2(h50[k]) });
                continue;
              }
            }
          }
        }
        freeIst = tIst;
        exitIst = null;
        break;
      }

      const sb = optionStore.barAt(sc, tIst);
      const lb = optionStore.barAt(lc, tIst);
      if (!sb || !lb) {
        if (dK === exp && hmNow >= '15:15') {
          const spEnd = spotAt(tIst, bk.close);
          const intrS = Math.max(0, otp === 'PE' ? sK - spEnd : spEnd - sK);
          const intrL = Math.max(0, otp === 'PE' ? lK - spEnd : spEnd - lK);
          exitDeb = Math.max(0, intrS - intrL);
          exitIst = tIst; exitRsn = 'expiry exit';
          break;
        }
        continue;
      }

      const totDeb = Math.max(0.05, sb.c - lb.c);
      barsInLeg += 1;
      soldMinC = Math.min(soldMinC, sb.c);

      if (dK === exp && hmNow >= '15:15') { exitDeb = totDeb; exitIst = tIst; exitRsn = 'expiry exit'; break; }
      if (sawVacSpike && totDeb <= 0.72 * totCred) {
        exitDeb = totDeb; exitIst = tIst; exitRsn = 'hlm-post-spike-snapback-tp'; break;
      }
      if (fibS && Number.isFinite(sb.h50) && sb.h50 < fibS.low && sb.h >= fibS.mid * 0.98) {
        sawVacSpike = true;
      }
      if (totDeb <= 0.08 * totCred) { exitDeb = totDeb; exitIst = tIst; exitRsn = '92% credit decay'; break; }
      if (((side === 'long' && bk.high >= tgtG) || (side === 'short' && bk.low <= tgtG)) && totDeb <= 0.35 * totCred) {
        exitDeb = totDeb; exitIst = tIst; exitRsn = '2.2R target decay'; break;
      }

      let effStop = stopG;
      if ([h50[k], h130[k], s50[k], atr14[k]].every(Number.isFinite)) {
        if (side === 'long' && h50[k] > s50[k] && h130[k] >= s50[k]) effStop = Math.min(stopG, s50[k] - 0.95 * atr14[k]);
        else if (side === 'short' && h50[k] < s50[k] && h130[k] <= s50[k]) effStop = Math.max(stopG, s50[k] + 0.95 * atr14[k]);
      }

      const optBroke = !Number.isFinite(sb.s50) || sb.c > sb.s50 * 1.05;
      const vHit = flipped && Number.isFinite(h50[k]) && optBroke && (
        (side === 'long' && (entryG - bk.close) > 65 && bk.close < h50[k])
        || (side === 'short' && (bk.close - entryG) > 65 && bk.close > h50[k])
      );
      const paHit = ((side === 'long' && bk.close < effStop) || (side === 'short' && bk.close > effStop)) && optBroke;
      const brkHit = (totDeb - totCred) >= slMult * totCred;

      let hlmRsn = null;
      if (fibS && Number.isFinite(h50[k])) {
        const gAgainst = side === 'long' ? bk.close < h50[k] : bk.close > h50[k];
        if (gAgainst && (totDeb - totCred) >= 0.45 * totCred) {
          if (barsInLeg >= 16 && soldMinC >= fibS.low && Number.isFinite(sb.s50) && sb.c > sb.s50 * 1.03) {
            hlmRsn = 'hlm-unbroken-low-support-cut';
          } else {
            const h50Rising = Number.isFinite(sb.h50) && Number.isFinite(sb.h50Prev) && sb.h50 > sb.h50Prev;
            if (soldMinC < fibS.mid * 0.95 && Number.isFinite(sb.prevC) && sb.prevC > fibS.mid && sb.c > fibS.mid && h50Rising) {
              hlmRsn = 'hlm-2bar-mid-failure-cut';
            }
          }
        }
      }

      if (vHit || paHit || brkHit || hlmRsn) {
        const baseRsn = hlmRsn || (vHit ? 'flip v-whipsaw guard' : (brkHit ? '1.05R broker sl' : 'pa+optsma stop'));
        const lossPts = totCred - totDeb;
        const spOut = spotAt(tIst, bk.close);

        if (closeAndFlip && !flipped && !vHit && hmNow === '09:15' && dK < exp) {
          pushRealTrade({
            setupId, side, family: curFam, setupName: curName, entryIst: curEntryIst, exitIst: tIst,
            spotIn: curSpotEntry, spotOut: spOut, giftIn: entryG, giftOut: bk.close,
            stopPx: stopG, tgtPx: tgtG, refLevel: ev.refLevel, shortStrike: sK, longStrike: lK, otp,
            soldSym: sc?.sym || '', hedgeSym: lc?.sym || '', totCred, exitDeb: totDeb, reason: baseRsn,
            flipped: false, expiry: exp, dte: curDte,
          });
          pending0930 = { day: dK, newSide: side === 'long' ? 'short' : 'long', stop0915Close: bk.close, lossPts, baseRsn, leg1Idx: trades.length - 1 };
          continue;
        }

        const newSide = side === 'long' ? 'short' : 'long';
        const sideOk = newSide === 'long' ? allowLong : allowShort;
        const canTry = closeAndFlip && !flipped && !vHit && sideOk && dK < exp && hmNow >= '09:30' && hmNow <= '14:45' && (totDeb - totCred) <= 1.35 * totCred;
        if (canTry && [h50[k], h50[k - 1], s50[k], atr14[k]].every(Number.isFinite)) {
          const okTr = newSide === 'short'
            ? (h50[k] < h50[k - 1] && bk.close < h50[k] && bk.close < s50[k])
            : (h50[k] > h50[k - 1] && bk.close > h50[k] && bk.close > s50[k]);
          if (okTr && (bk.high - bk.low) <= 2.2 * atr14[k]) {
            const atmNow = Math.round(spOut / 50) * 50;
            const newOtp = newSide === 'short' ? 'CE' : 'PE';
            const ns0 = newSide === 'long' ? atmNow - 50 : atmNow + 50;
            const nl0 = newSide === 'long' ? ns0 - spreadWidth : ns0 + spreadWidth;
            const nrS = optionStore.resolveLiquidLeg(exp, ns0, newOtp, tIst);
            const nrL = optionStore.resolveLiquidLeg(exp, nl0, newOtp, tIst);
            const nFib = optionStore.prevWeekFib(nrS.contract, exp);
            if (nrS.bar && nrL.bar && ((newSide === 'long' && nrL.strike < nrS.strike) || (newSide === 'short' && nrL.strike > nrS.strike)) && optionStore.passesE1DecayGate(nrS.bar, nFib)) {
              const nc = nrS.bar.c - nrL.bar.c;
              if (nc >= 35 && nc >= 0.40 * Math.abs(lossPts)) {
                pushRealTrade({
                  setupId, side, family: curFam, setupName: curName, entryIst: curEntryIst, exitIst: tIst,
                  spotIn: curSpotEntry, spotOut: spOut, giftIn: entryG, giftOut: bk.close,
                  stopPx: stopG, tgtPx: tgtG, refLevel: ev.refLevel, shortStrike: sK, longStrike: lK, otp,
                  soldSym: sc?.sym || '', hedgeSym: lc?.sym || '', totCred, exitDeb: totDeb, reason: `${baseRsn} → close & flip`,
                  flipped: false, expiry: exp, dte: curDte,
                });
                side = newSide; otp = newOtp;
                sc = nrS.contract; lc = nrL.contract; sK = nrS.strike; lK = nrL.strike; fibS = nFib;
                initCred = totCred = nc;
                curEntryIst = tIst; curSpotEntry = spOut;
                curDte = Math.max(1, Math.round((Date.parse(`${exp}T00:00:00Z`) - Date.parse(`${dK}T00:00:00Z`)) / DAY_MS));
                curFam = 'trend-flip'; curName = `${side === 'long' ? 'Long' : 'Short'} · Guarded Trend-Reversal Flip`;
                entryG = bk.close; riskG = Math.max(minStop, Math.min(maxStop, round2(1.5 * atr14[k])));
                stopG = side === 'long' ? entryG - riskG : entryG + riskG;
                tgtG = side === 'long' ? entryG + targetR * riskG : entryG - targetR * riskG;
                flipped = true; slMult = 0.70; soldMinC = nrS.bar.c; barsInLeg = 0; sawVacSpike = false;
                setupId = ++seq;
                setups.push({ id: setupId, side, family: curFam, setupName: curName, barTs: bk.ts, entry: round2(curSpotEntry), stop: round2(stopG), target: round2(tgtG), refLevel: round2(h50[k]) });
                continue;
              }
            }
          }
        }

        exitDeb = totDeb; exitIst = tIst; exitRsn = baseRsn;
        break;
      }
    }

    if (exitIst != null) {
      const exMs = istToMs(exitIst);
      const gOut = bars.find((x) => x.ts >= exMs)?.close ?? entryG;
      pushRealTrade({
        setupId, side, family: curFam, setupName: curName, entryIst: curEntryIst, exitIst,
        spotIn: curSpotEntry, spotOut: spotAt(exitIst, gOut), giftIn: entryG, giftOut: gOut,
        stopPx: stopG, tgtPx: tgtG, refLevel: ev.refLevel, shortStrike: sK, longStrike: lK, otp,
        soldSym: sc?.sym || '', hedgeSym: lc?.sym || '', totCred, exitDeb, reason: exitRsn,
        flipped, expiry: exp, dte: curDte,
      });
      freeIst = exitIst;
    }
  }

  return {
    trades: trades.filter((t) => t.entryTs >= fromMs && t.entryTs <= toMs),
    setups: setups.filter((s) => s.barTs >= fromMs && s.barTs <= toMs),
    series: { fast: h50, slow: h130, sma: s50, atr: atr14 },
    bars,
  };
}

/**
 * Run the standalone Balanced Price-Action + (HMA 50 / HMA 130 / SMA 50) engine.
 *
 * @param {object} opts
 * @param {Array}  opts.candles           raw candles in any order
 * @param {string} opts.from              YYYY-MM-DD (IST)
 * @param {string} opts.to                YYYY-MM-DD (IST)
 * @param {object} opts.config            normalized 'price-action-hma' config
 * @param {Array}  [opts.executionCandles] optional NIFTY 50 Spot 15m candles
 * @param {object} [opts.optionStore]      optional createOptionStore(db) for 100% real 15m option-bar execution
 * @returns {{trades:Array, setups:Array, series:{fast:Array, slow:Array, sma:Array, atr:Array}, bars:Array}}
 */
export function runPriceActionHma({ candles, from, to, config, executionCandles = null, optionStore = null }) {
  const bars = candles
    .map(normalizeCandle)
    .filter((c) => Number.isFinite(c.close))
    .map((c) => ({ ...c, ts: parseCandleTime(c.time).getTime() }))
    .sort((a, b) => a.ts - b.ts);

  const fastType = config.trend?.fastType || 'hma';
  const fastPeriod = config.trend?.fastPeriod || 50;
  const slowType = config.trend?.slowType || 'hma';
  const slowPeriod = config.trend?.slowPeriod || 130;
  const smaType = config.overlay?.type || 'sma';
  const smaPeriod = config.overlay?.period || 50;

  const h50 = computeTrendSeries(bars, fastType, fastPeriod);
  const h130 = computeTrendSeries(bars, slowType, slowPeriod);
  const s50 = computeTrendSeries(bars, smaType, smaPeriod);
  const atr14 = computeNseATRSeries(bars, 14, { nseOnly: true });
  const { confirmedHighAt, confirmedLowAt } = computeFractalSwings(bars, config.fractalBars || 3);
  const { pdhPdlForDay, weeklyForDay } = buildHorizontalContext(bars);

  if (
    optionStore
    && typeof optionStore.hasOptionHistory === 'function'
    && optionStore.hasOptionHistory()
    && (config.instrumentMode || 'credit-spread') !== 'index'
  ) {
    return runPriceActionHmaRealOptions({
      bars, h50, h130, s50, atr14, confirmedHighAt, confirmedLowAt, pdhPdlForDay, weeklyForDay,
      from, to, config, executionCandles, optionStore,
    });
  }

  const enabledSetups = new Set(config.paSetups || ['trend-pullback', 'bos-breakout', 'liquidity-sweep', 'dual-opt-sma50', 'opt-long-sl-break']);
  const pillars = {
    chopFilter: config.pillars?.chopFilter !== false,
    knifeVeto: config.pillars?.knifeVeto !== false,
    roomToRunGuard: Boolean(config.pillars?.roomToRunGuard),
    climaxCap: config.pillars?.climaxCap !== false,
  };
  const allowLong = config.trade?.long !== false;
  const allowShort = config.trade?.short !== false;
  const minStop = Math.max(30, config.risk?.minStop ?? 115);
  const maxStop = config.risk?.maxStop > 0 ? config.risk.maxStop : 220;
  const targetR = Number.isFinite(config.exits?.targetR) ? config.exits.targetR : 2.2;
  const trailHma = config.exits?.trailAtTarget !== false;
  const closeAndFlip = config.exits?.afterStop === 'flip';
  const holding = config.holding || 'expiry';
  const maxDte = config.maxDte ?? 5;
  const instrumentMode = config.instrumentMode || 'credit-spread';
  const spreadWidth = config.spread?.width || 300;
  const spreadCredit = config.spread?.credit ?? 85;

  const startMin = toMinutes(config.session?.start || '09:30');
  const entryCutoffMin = Math.min(toMinutes(config.session?.end || '15:30') - 15, toMinutes(config.session?.entryCutoff || '14:45'));
  const endMin = toMinutes(config.session?.end || '15:30');
  const exitMin = toMinutes(config.session?.exitTime || '15:15');
  const fromMs = Date.parse(`${from}T00:00:00+05:30`);
  const toMs = Date.parse(`${to}T23:59:59.999+05:30`);

  let lastHi = null; // { pivotIndex, price }
  let lastLo = null;
  let brokenHiIdx = -1;
  let brokenLoIdx = -1;
  let curDay = '';
  const sweptToday = new Set();
  const chopCheckedDay = new Set();

  let pos = null;
  let pendingMorningFlip = null;
  let cooldownUntilIdx = 0;
  let seq = 0;
  const trades = [];
  const setups = [];

  const closePos = (exitPrice, i, reason) => {
    const b = bars[i];
    const isNeutral = pos.side === 'neutral';
    const rawPoints = isNeutral
      ? round2(Math.max(-pos.risk, pos.risk - Math.abs(exitPrice - pos.entry)))
      : round2(pos.side === 'short' ? pos.entry - exitPrice : exitPrice - pos.entry);

    const elapsedDays = Math.max(0.1, (b.ts - pos.entryTs) / DAY_MS);
    const sp = estimateSpreadPayoff({
      mode: instrumentMode,
      side: pos.side,
      entryPrice: pos.entry,
      exitPrice,
      risk: pos.risk,
      dteAtEntry: pos.dte,
      elapsedDays,
      spreadWidth,
      baseCredit: spreadCredit,
      adjusted: pos.adjusted,
      adjKind: pos.adjKind,
      flipped: !!pos.flipped,
      exitReason: reason,
    });
    const useIndex = instrumentMode === 'index' && !isNeutral;
    const points = useIndex ? rawPoints : sp.spreadPoints;

    trades.push({
      setupKey: `pa-${pos.family}`,
      setupName: pos.setupName,
      family: pos.family,
      side: isNeutral ? 'short' : pos.side, // preserve 'long'|'short' schema for backtest_trades table
      paDirection: pos.side,
      setupId: pos.setupId,
      entryTs: pos.entryTs,
      exitTs: b.ts,
      entryTime: formatCandleTimestamp(pos.entryTs),
      exitTime: formatCandleTimestamp(b.ts),
      entryPrice: round2(pos.entry),
      exitPrice: round2(exitPrice),
      touchPoint: round2(pos.refLevel ?? pos.entry),
      touchTs: pos.entryTs,
      touchMarket: round2(pos.entry),
      stop: round2(pos.stop),
      target: Number.isFinite(pos.target) ? round2(pos.target) : null,
      exitReason: reason,
      points,
      rawPoints,
      spreadPoints: sp.spreadPoints,
      sizeMult: 1,
      instrumentUsed: useIndex ? 'Index / Futures' : sp.instrumentUsed,
      result: points > 0 ? 'win' : points < 0 ? 'loss' : 'flat',
      spread: sp.spread,
      shortStrike: sp.shortStrike,
      longStrike: sp.longStrike,
      optionType: sp.optionType,
      spreadLegs: sp.spreadLegs,
      spreadWidth,
      spreadCredit: sp.spreadCredit,
      adjusted: pos.adjusted,
      adjustmentKind: pos.adjKind,
      flipped: !!pos.flipped,
      expiryDate: pos.expiry,
      dte: pos.dte,
      legs: [],
    });
    pos = null;
  };

  for (let i = 0; i < bars.length; i += 1) {
    if (confirmedHighAt.has(i)) lastHi = confirmedHighAt.get(i);
    if (confirmedLowAt.has(i)) lastLo = confirmedLowAt.get(i);

    const b = bars[i];
    const day = istDate(b.ts);
    const mins = istMinutes(b.ts);
    if (day !== curDay) {
      curDay = day;
      sweptToday.clear();
      pendingMorningFlip = null;
    }

    const inTradingHours = mins >= 9 * 60 + 15 && mins < endMin;
    const inEntryWindow = mins >= startMin && mins <= entryCutoffMin;

    // 0. Option B (09:15 Stop -> 09:30 Confirmed Morning Flip):
    // If Leg 1 stopped out on the 09:15 opening bar, wait 15 minutes for opening bid-ask spreads
    // to normalize and evaluate flip confirmation strictly on the 09:30 candle.
    if (!pos && pendingMorningFlip) {
      const pmf = pendingMorningFlip;
      pendingMorningFlip = null;
      if (day === pmf.day && mins === 9 * 60 + 30) {
        const barAtr = atr14[i] || 75;
        const barRng = b.high - b.low;
        const hasMa = i >= 1 && [h50[i], h50[i - 1], s50[i]].every(Number.isFinite);
        const holdsBreak = pmf.newSide === 'short'
          ? (h50[i] < h50[i - 1] && b.close < h50[i] && b.close < s50[i] && b.close <= pmf.stop0915Close + 0.25 * barAtr)
          : (h50[i] > h50[i - 1] && b.close > h50[i] && b.close > s50[i] && b.close >= pmf.stop0915Close - 0.25 * barAtr);
        if (hasMa && holdsBreak && barRng <= 2.2 * barAtr) {
          if (trades[pmf.leg1TradeIndex]) {
            trades[pmf.leg1TradeIndex].exitReason = 'pa swing stop → close & flip';
          }
          const flipRisk = Math.min(maxStop, Math.max(minStop, round2(1.5 * barAtr)));
          const flipStop = pmf.newSide === 'long' ? b.close - flipRisk : b.close + flipRisk;
          const flipTarget = pmf.newSide === 'long' ? b.close + targetR * flipRisk : b.close - targetR * flipRisk;
          const flipSetupId = ++seq;
          const flipLabel = `${pmf.newSide === 'long' ? 'Long' : 'Short'} · 09:30 Confirmed Morning Flip`;
          setups.push({
            id: flipSetupId, side: pmf.newSide, family: 'trend-flip', setupName: flipLabel,
            barTs: b.ts, entry: round2(b.close), stop: round2(flipStop), target: round2(flipTarget), refLevel: round2(h50[i]),
          });
          pos = {
            setupId: flipSetupId, side: pmf.newSide, family: 'trend-flip', setupName: flipLabel,
            entry: b.close, entryTs: b.ts, entryIndex: i, stop: flipStop, risk: flipRisk, target: flipTarget,
            refLevel: h50[i], peakFav: 0, adjusted: false, adjKind: null, flipped: true,
            expiry: pmf.expiry, dte: Math.max(1, pmf.remDte), expEndTs: pmf.expEndTs,
          };
        } else {
          cooldownUntilIdx = i + 1;
        }
      }
    }

    // 1. Manage open position during NSE trading hours
    if (pos) {
      if (holding === 'intraday' && mins >= exitMin && inTradingHours) {
        closePos(b.close, i, 'intraday exit');
        cooldownUntilIdx = i + 1;
      } else if (holding === 'expiry' && pos.expEndTs != null && b.ts >= pos.expEndTs) {
        closePos(b.close, i, 'expiry exit');
        cooldownUntilIdx = i + 1;
      } else if (inTradingHours && i > pos.entryIndex) {
        if (pos.side === 'neutral') {
          if (b.close > pos.upBreak || b.close < pos.dnBreak) {
            closePos(b.close, i, 'breakout stop');
            cooldownUntilIdx = i + 2;
          } else if (b.ts - pos.entryTs >= 1.8 * DAY_MS && Math.abs(b.close - pos.entry) <= 0.45 * pos.risk) {
            closePos(b.close, i, 'credit decay target');
            cooldownUntilIdx = i + 1;
          }
        } else {
          const isLong = pos.side === 'long';
          const favBar = isLong ? b.high - pos.entry : pos.entry - b.low;
          const favClose = isLong ? b.close - pos.entry : pos.entry - b.close;
          const advClose = -favClose;
          pos.peakFav = Math.max(pos.peakFav, favBar);

          // Check dynamic Condor / Iron Fly adjustment triggers
          if (!pos.adjusted && instrumentMode === 'condor-adjusted' && favClose >= 0.85 * pos.risk && day < (pos.expiry || '9999')) {
            pos.adjusted = true;
            pos.adjKind = 'condor-boost';
          } else if (!pos.adjusted && instrumentMode === 'ironfly-defend' && advClose >= 0.55 * pos.risk && advClose < 0.98 * pos.risk) {
            pos.adjusted = true;
            pos.adjKind = 'iron-fly';
            pos.stop = isLong ? pos.stop - 0.30 * pos.risk : pos.stop + 0.30 * pos.risk;
          }

          // Flipped-leg V-whipsaw snapback guard (tighter leash against ping-pong fakeouts)
          const vWhipsawHit = pos.flipped && instrumentMode !== 'index'
            && Number.isFinite(h50[i]) && advClose >= 65
            && (isLong ? b.close < h50[i] : b.close > h50[i]);

          // SMA 50 dynamic support/resistance cushion: while HMA 50 & HMA 130 remain stacked on
          // the trend side of SMA 50, never stop out right ON SMA 50 — require a close >= 0.95 x ATR beyond SMA 50
          let effStop = pos.stop;
          if (instrumentMode !== 'index' && [h50[i], h130[i], s50[i], atr14[i]].every(Number.isFinite)) {
            if (isLong && h50[i] > s50[i] && h130[i] >= s50[i]) {
              effStop = Math.min(pos.stop, s50[i] - 0.95 * atr14[i]);
            } else if (!isLong && h50[i] < s50[i] && h130[i] <= s50[i]) {
              effStop = Math.max(pos.stop, s50[i] + 0.95 * atr14[i]);
            }
          }

          // Closed-bar PA structural stop on credit/adjusted spreads; intrabar stop on pure index mode
          const stopHit = vWhipsawHit || (instrumentMode === 'index'
            ? (isLong ? b.low <= pos.stop : b.high >= pos.stop)
            : (isLong ? b.close < effStop : b.close > effStop));

          if (stopHit) {
            const fill = instrumentMode === 'index'
              ? (isLong ? Math.min(b.open, pos.stop) : Math.max(b.open, pos.stop))
              : b.close;

            // 5-Guard Institutional Close & Flip on Confirmed Trend Reversal:
            //  1) Active mid-session hours only (09:30-14:45 IST, DTE >= 1 before expiry day) — never flip at 09:15 or 15:15 close!
            //  2) Max 1 flip per setup (!pos.flipped) & target side enabled
            //  3) True trend alignment: HMA 50 sloping in new direction + close beyond both HMA 50 & SMA 50
            //  4) Climax & overnight gap blowout veto: bar range <= 2.2 x ATR and adverse move <= 1.55 x risk
            const newSide = isLong ? 'short' : 'long';
            const sideAllowed = newSide === 'long' ? allowLong : allowShort;
            const barAtr = atr14[i] || 75;
            const barRng = b.high - b.low;
            const hasMa = i >= 1 && [h50[i], h50[i - 1], s50[i]].every(Number.isFinite);
            const trendAligned = hasMa && (newSide === 'short'
              ? (h50[i] < h50[i - 1] && b.close < h50[i] && b.close < s50[i])
              : (h50[i] > h50[i - 1] && b.close > h50[i] && b.close > s50[i]));
            const notExhausted = barRng <= 2.2 * barAtr && advClose <= 1.55 * pos.risk;
            const remDte = pos.expiry
              ? Math.max(0, Math.round((Date.parse(`${pos.expiry}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS))
              : 2;
            const canDeferMorningFlip = closeAndFlip && !pos.flipped && !vWhipsawHit && sideAllowed
              && mins === 9 * 60 + 15 && day < (pos.expiry || '9999') && remDte >= 1;
            const canFlip = closeAndFlip && !pos.flipped && !vWhipsawHit && sideAllowed && inEntryWindow
              && day < (pos.expiry || '9999') && remDte >= 1 && trendAligned && notExhausted;

            if (canDeferMorningFlip) {
              const prevExp = pos.expiry;
              const prevExpEnd = pos.expEndTs;
              closePos(fill, i, 'pa swing stop');
              pendingMorningFlip = {
                day,
                newSide,
                stop0915Close: b.close,
                expiry: prevExp,
                expEndTs: prevExpEnd,
                remDte,
                leg1TradeIndex: trades.length - 1,
              };
            } else if (canFlip) {
              const prevExp = pos.expiry;
              const prevExpEnd = pos.expEndTs;
              closePos(fill, i, 'pa swing stop → close & flip');
              const flipRisk = Math.min(maxStop, Math.max(minStop, round2(1.5 * barAtr)));
              const flipStop = newSide === 'long' ? b.close - flipRisk : b.close + flipRisk;
              const flipTarget = newSide === 'long' ? b.close + targetR * flipRisk : b.close - targetR * flipRisk;
              const flipSetupId = ++seq;
              const flipLabel = `${newSide === 'long' ? 'Long' : 'Short'} · Guarded Trend-Reversal Flip`;
              setups.push({
                id: flipSetupId, side: newSide, family: 'trend-flip', setupName: flipLabel,
                barTs: b.ts, entry: round2(b.close), stop: round2(flipStop), target: round2(flipTarget), refLevel: round2(h50[i]),
              });
              pos = {
                setupId: flipSetupId, side: newSide, family: 'trend-flip', setupName: flipLabel,
                entry: b.close, entryTs: b.ts, entryIndex: i, stop: flipStop, risk: flipRisk, target: flipTarget,
                refLevel: h50[i], peakFav: 0, adjusted: false, adjKind: null, flipped: true,
                expiry: prevExp, dte: Math.max(1, remDte), expEndTs: prevExpEnd,
              };
            } else {
              closePos(fill, i, vWhipsawHit ? 'flip v-whipsaw guard' : 'pa swing stop');
              cooldownUntilIdx = i + 2;
            }
          } else if (Number.isFinite(pos.target) && (isLong ? b.high >= pos.target : b.low <= pos.target)) {
            const fill = isLong ? Math.max(b.open, pos.target) : Math.min(b.open, pos.target);
            closePos(fill, i, 'target');
            cooldownUntilIdx = i + 1;
          } else if (trailHma && instrumentMode === 'index' && pos.peakFav >= 1.25 * pos.risk && Number.isFinite(h50[i]) && (isLong ? b.close < h50[i] : b.close > h50[i])) {
            closePos(b.close, i, 'hma50 trail');
            cooldownUntilIdx = i + 1;
          } else if (instrumentMode === 'index' && i >= 1 && [h50[i], h130[i], h50[i - 1], h130[i - 1]].every(Number.isFinite)) {
            const bearFlip = h50[i - 1] >= h130[i - 1] && h50[i] < h130[i];
            const bullFlip = h50[i - 1] <= h130[i - 1] && h50[i] > h130[i];
            if ((isLong && bearFlip) || (!isLong && bullFlip)) {
              closePos(b.close, i, 'hma regime flip');
              cooldownUntilIdx = i + 1;
            }
          }
        }
      }
    }

    if (pos || i < cooldownUntilIdx || !inEntryWindow || i < 8) continue;
    if (![h50[i], h130[i], s50[i], h50[i - 1], h130[i - 1], atr14[i]].every(Number.isFinite)) continue;

    const atr = atr14[i] || 55;
    const rng = Math.max(0.05, b.high - b.low);
    const posUp = (b.close - b.low) / rng;
    const posDn = (b.high - b.close) / rng;

    const h50Up = h50[i] > h50[i - 1];
    const h50Dn = h50[i] < h50[i - 1];
    const h130Up = h130[i] >= h130[i - 1];
    const h130Dn = h130[i] <= h130[i - 1];

    // C3 Simplified Zerodha-Practical Trend Compass:
    // Bullish: Close & HMA 50 above SMA 50, with HMA 50 > HMA 130 (or both rising)
    // Bearish: Close & HMA 50 below SMA 50, with HMA 50 < HMA 130 (or both falling)
    const bullTide = b.close > s50[i] && h50[i] > s50[i] && (h50[i] > h130[i] || (h50Up && h130Up));
    const bearTide = b.close < s50[i] && h50[i] < s50[i] && (h50[i] < h130[i] || (h50Dn && h130Dn));

    const maSpread = Math.max(h50[i], h130[i], s50[i]) - Math.min(h50[i], h130[i], s50[i]);
    const h50Prev3 = Number.isFinite(h50[i - 3]) ? h50[i - 3] : h50[i];
    const tangledChop = pillars.chopFilter && maSpread < 0.25 * atr;

    const wk = weeklyForDay(day);
    if (instrumentMode !== 'index' && wk.dte != null && wk.dte > maxDte) continue;
    const pdhl = pdhPdlForDay(day);
    let candidate = null;

    // Anti-exhaustion waterfall guard: never initiate sweeps or BOS breakouts at the tail end
    // of 4+ consecutive directional candles that already traveled > 2.2 x ATR without pausing
    let bullRunBars = 0, bearRunBars = 0, hi5 = -Infinity, lo5 = Infinity;
    for (let k = Math.max(0, i - 5); k < i; k += 1) {
      hi5 = Math.max(hi5, bars[k].high);
      lo5 = Math.min(lo5, bars[k].low);
      if (k >= i - 4) {
        if (bars[k].close > bars[k].open) bullRunBars += 1;
        if (bars[k].close < bars[k].open) bearRunBars += 1;
      }
    }
    const bullExhausted = pillars.climaxCap && bullRunBars >= 4 && (b.close - lo5) > 2.2 * atr;
    const bearExhausted = pillars.climaxCap && bearRunBars >= 4 && (hi5 - b.close) > 2.2 * atr;

    // --- Family 3: Wyckoff Horizontal Liquidity Sweep & Reclaim (PDH/PDL, Prior Week H/L, Fractal Swing H/L; tight <= 0.50 ATR poke) ---
    if (enabledSetups.has('liquidity-sweep')) {
      const bullPools = [];
      const bearPools = [];
      if (pdhl) {
        bullPools.push(['PDL', pdhl.low]);
        bearPools.push(['PDH', pdhl.high]);
      }
      if (wk.H != null) {
        bullPools.push(['Weekly Low', wk.L]);
        bearPools.push(['Weekly High', wk.H]);
      }
      if (lastLo && i - lastLo.pivotIndex <= 80) bullPools.push(['Swing Low', lastLo.price]);
      if (lastHi && i - lastHi.pivotIndex <= 80) bearPools.push(['Swing High', lastHi.price]);

      if (allowLong && bullTide && !bullExhausted) {
        for (const [pname, plvl] of bullPools) {
          const key = `L:${pname}:${Math.round(plvl)}`;
          if (sweptToday.has(key)) continue;
          let aboveCnt = 0, minClose4 = Infinity;
          for (let k = i - 4; k < i; k += 1) {
            if (bars[k].close >= plvl - 0.10 * atr) aboveCnt += 1;
            minClose4 = Math.min(minClose4, bars[k].close);
          }
          const wasAbove = aboveCnt >= 3 && minClose4 >= plvl - 0.35 * atr;
          const notExtended = (b.close - h50[i]) <= 0.85 * atr && (b.close - s50[i]) <= 1.85 * atr;
          const min2 = Math.min(b.low, bars[i - 1].low);
          if (wasAbove && notExtended && min2 < plvl - 2 && (plvl - min2) <= 0.50 * atr && b.close > plvl + 2 && posUp >= 0.55 && b.close >= h50[i] - 0.15 * atr) {
            sweptToday.add(key);
            candidate = { side: 'long', family: 'liquidity-sweep', setupName: `Long · Sweep & Reclaim ${pname}`, rawStop: min2 - 0.20 * atr, refLevel: plvl };
            break;
          }
        }
      }
      if (!candidate && allowShort && bearTide && !bearExhausted) {
        for (const [pname, plvl] of bearPools) {
          const key = `S:${pname}:${Math.round(plvl)}`;
          if (sweptToday.has(key)) continue;
          let belowCnt = 0, maxClose4 = -Infinity;
          for (let k = i - 4; k < i; k += 1) {
            if (bars[k].close <= plvl + 0.10 * atr) belowCnt += 1;
            maxClose4 = Math.max(maxClose4, bars[k].close);
          }
          const wasBelow = belowCnt >= 3 && maxClose4 <= plvl + 0.35 * atr;
          const notExtended = (h50[i] - b.close) <= 0.85 * atr && (s50[i] - b.close) <= 1.85 * atr;
          const max2 = Math.max(b.high, bars[i - 1].high);
          if (wasBelow && notExtended && max2 > plvl + 2 && (max2 - plvl) <= 0.50 * atr && b.close < plvl - 2 && posDn >= 0.55 && b.close <= h50[i] + 0.15 * atr) {
            sweptToday.add(key);
            candidate = { side: 'short', family: 'liquidity-sweep', setupName: `Short · Sweep & Reject ${pname}`, rawStop: max2 + 0.20 * atr, refLevel: plvl };
            break;
          }
        }
      }
    }

    // --- Family 1: Simplified HMA 50 Value Pullback Reclaim / Reject (+0.15 x ATR near-touch zone, >= 55% close) ---
    if (!candidate && enabledSetups.has('trend-pullback') && !tangledChop) {
      const stretchOk = !pillars.climaxCap || Math.abs(b.close - s50[i]) <= 2.5 * atr;
      if (allowLong && bullTide && stretchOk && b.close > b.open && posUp >= 0.55) {
        const pbLow2 = Math.min(b.low, bars[i - 1].low);
        const floorOk = pbLow2 >= Math.min(h130[i], s50[i]) - 0.5 * atr;
        let wasTrending = false;
        for (let k = Math.max(0, i - 6); k < i - 1; k += 1) {
          if (Number.isFinite(h50[k]) && bars[k].close > h50[k]) wasTrending = true;
        }
        if (wasTrending && pbLow2 <= h50[i] + 0.15 * atr && floorOk && b.close > h50[i] && b.close > bars[i - 1].close && (b.close - h50[i]) <= 0.8 * atr) {
          const localLo = Math.min(bars[i - 3].low, bars[i - 2].low, bars[i - 1].low, b.low);
          candidate = { side: 'long', family: 'trend-pullback', setupName: 'Long · HMA50 Value Reclaim', rawStop: localLo - 0.20 * atr, refLevel: h50[i] };
        }
      }

      if (!candidate && allowShort && bearTide && stretchOk && b.close < b.open && posDn >= 0.55) {
        const pbHi2 = Math.max(b.high, bars[i - 1].high);
        const ceilOk = pbHi2 <= Math.max(h130[i], s50[i]) + 0.5 * atr;
        let wasTrending = false;
        for (let k = Math.max(0, i - 6); k < i - 1; k += 1) {
          if (Number.isFinite(h50[k]) && bars[k].close < h50[k]) wasTrending = true;
        }
        if (wasTrending && pbHi2 >= h50[i] - 0.15 * atr && ceilOk && b.close < h50[i] && b.close < bars[i - 1].close && (h50[i] - b.close) <= 0.8 * atr) {
          const localHi = Math.max(bars[i - 3].high, bars[i - 2].high, bars[i - 1].high, b.high);
          candidate = { side: 'short', family: 'trend-pullback', setupName: 'Short · HMA50 Value Reject', rawStop: localHi + 0.20 * atr, refLevel: h50[i] };
        }
      }
    }

    // --- Family 2: Tight 6-Bar Box (<= 1.5 x ATR) Swing / PDH-PDL BOS Breakout (>= 55% close) ---
    if (!candidate && enabledSetups.has('bos-breakout')) {
      let cHi = -Infinity, cLo = Infinity;
      for (let k = i - 6; k < i; k += 1) {
        cHi = Math.max(cHi, bars[k].high);
        cLo = Math.min(cLo, bars[k].low);
      }
      if (cHi - cLo <= 1.50 * atr) {
        if (allowLong && bullTide && h50Up && !bullExhausted) {
          const levels = [];
          if (lastHi && lastHi.pivotIndex !== brokenHiIdx) levels.push(['Swing BOS', lastHi.pivotIndex, lastHi.price]);
          if (pdhl) levels.push(['PDH BOS', -1, pdhl.high]);
          for (const [bname, bidx, blvl] of levels) {
            const stretchOk = !pillars.climaxCap || (b.close - s50[i]) <= 2.0 * atr;
            if (bars[i - 1].close <= blvl && b.close > blvl + 3 && b.close > b.open && posUp >= 0.55 && stretchOk) {
              if (bidx !== -1) brokenHiIdx = bidx;
              candidate = { side: 'long', family: 'bos-breakout', setupName: `Long · ${bname} Breakout`, rawStop: Math.min(b.low, bars[i - 1].low, h50[i]) - 0.20 * atr, refLevel: blvl };
              break;
            }
          }
        }
        if (!candidate && allowShort && bearTide && h50Dn && !bearExhausted) {
          const levels = [];
          if (lastLo && lastLo.pivotIndex !== brokenLoIdx) levels.push(['Swing BOS', lastLo.pivotIndex, lastLo.price]);
          if (pdhl) levels.push(['PDL BOS', -1, pdhl.low]);
          for (const [bname, bidx, blvl] of levels) {
            const stretchOk = !pillars.climaxCap || (s50[i] - b.close) <= 2.0 * atr;
            if (bars[i - 1].close >= blvl && b.close < blvl - 3 && b.close < b.open && posDn >= 0.55 && stretchOk) {
              if (bidx !== -1) brokenLoIdx = bidx;
              candidate = { side: 'short', family: 'bos-breakout', setupName: `Short · ${bname} Breakdown`, rawStop: Math.max(b.high, bars[i - 1].high, h50[i]) + 0.20 * atr, refLevel: blvl };
              break;
            }
          }
        }
      }
    }

    // Validate directional candidate against local stop bounds (100..220 pts) & C3 0.5R Room-to-Run guard
    if (candidate) {
      const isLong = candidate.side === 'long';
      const rawRisk = isLong ? b.close - candidate.rawStop : candidate.rawStop - b.close;
      if (rawRisk >= 35 && rawRisk <= maxStop) {
        const effRisk = Math.max(minStop, rawRisk);
        const stopPx = isLong ? b.close - effRisk : b.close + effRisk;
        let wallBlocked = false;
        if (pillars.roomToRunGuard && wk.H != null) {
          if (isLong && b.close < wk.H && (wk.H - b.close) < 0.50 * effRisk) wallBlocked = true;
          if (!isLong && b.close > wk.L && (b.close - wk.L) < 0.50 * effRisk) wallBlocked = true;
        }
        if (!wallBlocked) {
          const setupId = ++seq;
          const targetPx = isLong ? b.close + targetR * effRisk : b.close - targetR * effRisk;
          setups.push({
            id: setupId, side: candidate.side, family: candidate.family, setupName: candidate.setupName,
            barTs: b.ts, entry: round2(b.close), stop: round2(stopPx), target: round2(targetPx), refLevel: round2(candidate.refLevel),
          });
          pos = {
            setupId, side: candidate.side, family: candidate.family, setupName: candidate.setupName,
            entry: b.close, entryTs: b.ts, entryIndex: i, stop: stopPx, risk: effRisk, target: targetPx,
            refLevel: candidate.refLevel, peakFav: 0, adjusted: false, adjKind: null,
            expiry: wk.expiry, dte: Math.max(1, wk.dte || 4), expEndTs: wk.expEndTs,
          };
          continue;
        }
      }
    }

    // --- Family 4: Dual-Theta-Chop Hedged Iron Condor (when MAs tightly compressed & flat) ---
    if (enabledSetups.has('chop-condor') && instrumentMode !== 'index'
      && mins >= 10 * 60 + 15 && mins <= 11 * 60 + 30
      && !chopCheckedDay.has(day) && maSpread < 0.30 * atr && Math.abs(h50[i] - h50Prev3) < 0.20 * atr
      && wk.dte >= 2 && wk.dte <= 6) {
      chopCheckedDay.add(day);
      const setupId = ++seq;
      const boxHalf = Math.max(145, 2.2 * atr);
      setups.push({
        id: setupId, side: 'neutral', family: 'chop-condor', setupName: 'Neutral · Dual-Theta-Chop Iron Condor',
        barTs: b.ts, entry: round2(b.close), stop: round2(b.close + boxHalf), target: round2(b.close), refLevel: round2(s50[i]),
      });
      pos = {
        setupId, side: 'neutral', family: 'chop-condor', setupName: 'Neutral · Dual-Theta-Chop Iron Condor',
        entry: b.close, entryTs: b.ts, entryIndex: i, stop: b.close + boxHalf, risk: boxHalf, target: null,
        upBreak: b.close + boxHalf, dnBreak: b.close - boxHalf, refLevel: s50[i], peakFav: 0,
        adjusted: false, adjKind: null, expiry: wk.expiry, dte: wk.dte, expEndTs: wk.expEndTs,
      };
    }
  }

  if (pos && bars.length) {
    closePos(bars.at(-1).close, bars.length - 1, 'end of test');
  }

  return {
    trades: trades.filter((t) => t.entryTs >= fromMs && t.entryTs <= toMs),
    setups: setups.filter((s) => s.barTs >= fromMs && s.barTs <= toMs),
    series: { fast: h50, slow: h130, sma: s50, atr: atr14 },
    bars,
  };
}
