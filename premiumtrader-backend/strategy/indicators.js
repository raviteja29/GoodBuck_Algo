/**
 * Indicators shared by the backtester and the live alert runner.
 *
 * These are a behaviour-preserving extraction of the implementations that
 * lived in src/components/GiftNiftyBacktest.jsx. Numerically identical
 * output is enforced by strategy/__tests__/equivalence.test.js - if you
 * change the maths here, that test must be updated deliberately, because
 * backtest results and live signals both depend on it.
 */

/** Weighted moving average ending at endIndex. Returns null before warmup. */
export function computeWMA(values, period, endIndex) {
  if (endIndex + 1 < period) return null;
  const weightSum = (period * (period + 1)) / 2;
  let weightedSum = 0;
  let weight = 1;
  for (let index = endIndex - period + 1; index <= endIndex; index += 1) {
    weightedSum += values[index] * weight;
    weight += 1;
  }
  return weightedSum / weightSum;
}

/**
 * Hull Moving Average over candle CLOSE prices.
 *
 * Note the two conventions inherited from the original: it uses close
 * (not typical price), and Math.floor for the sqrt length. Both are kept
 * deliberately so historical backtest numbers stay comparable.
 *
 * The original rebuilt a filtered copy of the diff series on every bar,
 * which made it O(n^2) and dominated long backtests. This version is
 * O(n * period) and allocation-free in the tail, while producing the
 * same values - see the equivalence test.
 */
export function computeHMASeries(candles, period) {
  const closes = candles.map((candle) => candle.close);
  const half = Math.floor(period / 2);
  const sqrtPeriod = Math.max(1, Math.floor(Math.sqrt(period)));

  const diffSeries = new Array(closes.length);
  // Compacted diff values, in order, with their source index. The original
  // filtered nulls out of the diff series before the final WMA, so the
  // smoothing runs over the compacted sequence - replicated here.
  const validDiffs = [];
  const validCountAt = new Array(closes.length);

  for (let index = 0; index < closes.length; index += 1) {
    const full = computeWMA(closes, period, index);
    const halfValue = computeWMA(closes, half, index);
    const diff = full == null || halfValue == null ? null : 2 * halfValue - full;
    diffSeries[index] = diff;
    if (diff != null) validDiffs.push(diff);
    validCountAt[index] = validDiffs.length;
  }

  const out = new Array(closes.length);
  for (let index = 0; index < closes.length; index += 1) {
    if (diffSeries[index] == null || index + 1 < period + sqrtPeriod - 1) {
      out[index] = null;
      continue;
    }
    out[index] = computeWMA(validDiffs, sqrtPeriod, validCountAt[index] - 1);
  }
  return out;
}

/** Bars of history required before computeHMASeries yields a value. */
export function hmaWarmup(period) {
  return period + Math.max(1, Math.floor(Math.sqrt(period))) - 1;
}

/**
 * Simple Moving Average of CLOSE prices; null until `period` bars exist.
 *
 * Each value is summed over its own window (not a running sum) so the result
 * at a bar depends only on the last `period` closes - identical no matter how
 * much earlier history was loaded, which keeps backtest and live in step.
 */
export function computeSMASeries(candles, period) {
  const closes = candles.map((candle) => candle.close);
  const out = new Array(closes.length);
  for (let index = 0; index < closes.length; index += 1) {
    if (index + 1 < period) { out[index] = null; continue; }
    let sum = 0;
    for (let k = index - period + 1; k <= index; k += 1) sum += closes[k];
    out[index] = sum / period;
  }
  return out;
}

export const INDICATOR_TYPES = ['hma', 'sma'];

/** Series for a trend line of the given type. */
export function computeTrendSeries(candles, type, period) {
  return type === 'sma' ? computeSMASeries(candles, period) : computeHMASeries(candles, period);
}

/** Bars of history required before a trend line of this type yields a value. */
export function trendWarmup(type, period) {
  return type === 'sma' ? period : hmaWarmup(period);
}

/** HMA value at bar i alone (same maths as computeHMASeries); null before warm-up. */
function hmaAt(closes, period, i) {
  if (i + 1 < hmaWarmup(period)) return null;
  const half = Math.floor(period / 2);
  const sq = Math.max(1, Math.floor(Math.sqrt(period)));
  const diffs = [];
  for (let j = i - sq + 1; j <= i; j += 1) diffs.push(2 * computeWMA(closes, half, j) - computeWMA(closes, period, j));
  return computeWMA(diffs, sq, sq - 1);
}

function smaAt(closes, period, i) {
  if (i + 1 < period) return null;
  let sum = 0;
  for (let k = i - period + 1; k <= i; k += 1) sum += closes[k];
  return sum / period;
}

/**
 * The LIVE value of a trend line during bar i - what a chart shows while the bar
 * is still forming, with the current price standing in for bar i's close.
 *
 * Every supported line (HMA, SMA) is a weighted sum of closes, so its value is
 * linear in the current price: line(p) = a + b*p. Returns { a, b } (null before
 * warm-up). `closes` is borrowed and restored.
 */
export function liveLineAt(closes, type, period, i) {
  const at = (p) => {
    const saved = closes[i];
    closes[i] = p;
    try { return type === 'sma' ? smaAt(closes, period, i) : hmaAt(closes, period, i); } finally { closes[i] = saved; }
  };
  const a = at(0);
  const b = a == null ? null : at(1) - a;
  return a == null ? null : { a, b };
}

/** Price p at which price and the live line meet: p = a + b*p. */
export const liveMeetingPrice = ({ a, b }) => a / (1 - b);

export const getTrend = (currentValue, previousValue) => {
  if (!Number.isFinite(currentValue) || !Number.isFinite(previousValue)) return 'missing';
  return currentValue > previousValue ? 'increasing' : 'decreasing';
};

export const getZone = (value, levels) => {
  if (!Number.isFinite(value)) return 'missing';
  if (value < levels.low) return 'below-low';
  if (value < levels.mid) return 'low-mid';
  if (value <= levels.high) return 'mid-high';
  return 'above-high';
};

/** Trend + zone of an HMA series at one index, or null before warmup. */
export function getHmaState(series, index, levels) {
  const current = series[index];
  const previous = series[index - 1];
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return null;
  return {
    value: current,
    previousValue: previous,
    zone: getZone(current, levels),
    trend: getTrend(current, previous),
  };
}

const IST_OFFSET_MS = 330 * 60000;
const DAY_MS = 86400000;
const istMinuteOfDay = (tsMs) => Math.floor((((tsMs + IST_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS / 60000);

/**
 * Average True Range computed strictly over NSE-session bars (09:15–15:15 IST start)
 * when `nseOnly` is true, so quiet 06:30–09:00 Asian pre-open GIFT NIFTY candles
 * never shrink morning volatility thresholds by 3x. Falls back to all bars if a
 * series has no bars inside 09:15–15:15.
 *
 * Each candle must have { high, low, close } and either numeric `ts` (epoch ms) or `time`.
 */
export function computeNseATRSeries(candles, period = 14, { nseOnly = true } = {}) {
  const out = new Array(candles.length).fill(null);
  if (!candles.length || period < 1) return out;
  const toMs = (c) => (Number.isFinite(c.ts) ? c.ts : typeof c.time === 'number' ? c.time : Date.parse(c.time));
  const inNseWindow = (c) => {
    if (!nseOnly) return true;
    const ms = toMs(c);
    if (!Number.isFinite(ms)) return true;
    const m = istMinuteOfDay(ms);
    return m >= 9 * 60 + 15 && m <= 15 * 60 + 15;
  };
  const anyNse = nseOnly && candles.some(inNseWindow);
  const trs = [];
  let prevClose = null;
  let windowSum = 0;
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    if (!anyNse || inNseWindow(c)) {
      const hl = c.high - c.low;
      const tr = prevClose == null ? hl : Math.max(hl, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
      trs.push(tr);
      windowSum += tr;
      if (trs.length > period) windowSum -= trs[trs.length - period - 1];
      prevClose = c.close;
    }
    if (trs.length >= period) out[i] = windowSum / period;
  }
  return out;
}

/**
 * Zero-lookahead fractal swing highs and swing lows.
 *
 * A pivot at bar `p` (strictly higher than `leftRight` bars to the left and >= `leftRight`
 * bars to the right for a high; mirror for a low) is ONLY recorded as confirmed at bar
 * `p + leftRight`, so neither backtests nor live runners can ever peek into the future.
 *
 * Returns `{ confirmedHighAt, confirmedLowAt }`, each a Map<confirmIndex, { pivotIndex, price }>.
 */
export function computeFractalSwings(candles, leftRight = 3) {
  const confirmedHighAt = new Map();
  const confirmedLowAt = new Map();
  const lr = Math.max(1, Math.floor(leftRight));
  for (let p = lr; p + lr < candles.length; p += 1) {
    const hp = candles[p].high;
    const lp = candles[p].low;
    let isHi = Number.isFinite(hp);
    let isLo = Number.isFinite(lp);
    for (let k = 1; k <= lr && (isHi || isLo); k += 1) {
      if (isHi && !(hp > candles[p - k].high && hp >= candles[p + k].high)) isHi = false;
      if (isLo && !(lp < candles[p - k].low && lp <= candles[p + k].low)) isLo = false;
    }
    if (isHi) confirmedHighAt.set(p + lr, { pivotIndex: p, price: hp });
    if (isLo) confirmedLowAt.set(p + lr, { pivotIndex: p, price: lp });
  }
  return { confirmedHighAt, confirmedLowAt };
}

