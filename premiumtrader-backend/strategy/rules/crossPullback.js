/**
 * "Cross Pullback" strategy engine - bar-driven, shared by backtest and (Phase 3) live.
 *
 * SHORT (LONG is the mirror image):
 *  1. Setup: at a bar close the fast line (e.g. HMA 50), sloping down, crosses
 *     below the slow line (e.g. HMA 130). Any cross replaces the previous setup.
 *  2. Stop: highest high of the previous stretch - every bar since the
 *     previous (opposite) cross, i.e. the whole time the fast line was above
 *     the slow one, whether or not the lines were rising.
 *  3. First touch: when price rises to the fast line, go short at that price.
 *     The line is its LIVE value - what the chart shows while the candle is
 *     still forming (the current price standing in for the close). HMA/SMA are
 *     linear in the current price, line(p) = a + b*p, so the exact meeting
 *     price p = a / (1 - b) is known from the OHLC bar. That price is the
 *     "touch point". If the fast line turns back up first, keep waiting; no
 *     touch = no trade.
 *  4. Target: touch point - targetR x (stop - touch point).
 *  5. Re-entry: while flat after a target / intraday exit, short again whenever
 *     price touches the same touch point - until the stop is breached or the
 *     next cross.
 *  6. Signal replacement & reversal: an armed setup (e.g. short at 25500) stays
 *     live across an opposite cross until either its own stop is breached OR the
 *     opposite cross gets its first touch (e.g. long at 25100 is signaled), which
 *     cancels the old level. An open trade is closed when the opposite setup's
 *     entry fires.
 *  7. Intraday mode: flat at session.exitTime; no entries until session.start.
 *  8. Red-candle stop (exits.afterStop = 'red-candle'; default 'exit' = exit at
 *     the stop). When price breaches the stop the trade is NOT exited:
 *      - the setup ends (no more re-entries at the touch point);
 *      - the first red candle (close < open) from the breach candle on - at any
 *        hour - fixes an exit level at its high; if price later passes that
 *        high, exit exactly there (at the open if it gapped past, or at the
 *        session open if it passed during the night);
 *      - otherwise the trade runs to its 2R target; an opposite cross does not
 *        reverse it once the stop has been breached.
 *     Long is the mirror: first green candle, exit below its low.
 *
 * CHART HOURS vs TRADING HOURS. GIFT NIFTY trades ~06:30-02:45 IST, and the
 * strategy reads that whole chart: crosses, the stop, the first touch (the
 * touch point) and stop breaches all happen on every bar. Trades, however, are
 * only placed and exited during trading hours [session.start, session.end):
 *  - a first touch outside trading hours still fixes the touch point; the first
 *    trade is then taken in trading hours when price returns to that point;
 *  - a stop breach at any hour ends the setup (no more re-entries);
 *  - an open trade can only be exited in trading hours: at the first bar of the
 *    session it exits at the open if price is already past its stop or target.
 *
 * Intrabar order on historical candles is unknown, so the backtest is
 * deliberately conservative:
 *  - a stop that is reachable in the same bar as a target is taken first;
 *  - a bar that triggers an entry and also reaches the stop is a stop-out;
 *  - a target is never counted in the entry bar;
 *  - after an exit, the next entry waits for the following bar.
 * Entries fill only AT the touch point (a bar must trade that price; no fill at
 * the open on a gap). Exits past a stop/target on a gap fill at the open.
 */

import { computeTrendSeries, liveLineAt, liveMeetingPrice } from '../indicators.js';
import { normalizeCandle, parseCandleTime, formatCandleTimestamp } from '../session.js';
import { expiryDates } from '../../expiries.js';
import { sideConfig } from '../config.js';

const IST_MS = 330 * 60000;
const DAY_MS = 86400000;
const isoDate = (d) => d.toISOString().slice(0, 10);
const istDate = (ms) => isoDate(new Date(ms + IST_MS));
const sessDay = (ms) => isoDate(new Date(ms + IST_MS - 6 * 3600000));
const istMinutes = (ms) => Math.floor((((ms + IST_MS) % DAY_MS) + DAY_MS) % DAY_MS / 60000);
const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const timeframeMinutes = (tf) => (tf === 'minute' ? 1 : Number(String(tf || '15minute').replace('minute', '')) || 15);
const round2 = (v) => Math.round(v * 100) / 100;

/** Precompute expiry dates and per-day GIFT NIFTY high/low for weekly Fib & expiry carry. */
function buildWeeklyContext(bars) {
  if (!bars.length) return () => null;
  const expiries = expiryDates(sessDay(bars[0].ts), isoDate(new Date(bars.at(-1).ts + 14 * DAY_MS)));
  const giftDay = new Map();
  for (const b of bars) {
    const k = sessDay(b.ts);
    const cur = giftDay.get(k);
    if (!cur) giftDay.set(k, { high: b.high, low: b.low });
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); }
  }
  const cache = new Map();
  return (ts) => {
    const day = istDate(ts);
    if (cache.has(day)) return cache.get(day);
    // Levels = the last COMPLETED expiry week (on expiry day itself that is the week
    // before, not the one ending today); a trade entered on expiry day runs to the next expiry.
    const cur = expiries.findIndex((e) => e >= day);
    let wk = null;
    if (cur >= 2) {
      const baseFrom = expiries[cur - 2];
      const baseTo = expiries[cur - 1];
      const keys = [...giftDay.keys()].filter((k) => k > baseFrom && k <= baseTo);
      if (keys.length) {
        const H = Math.max(...keys.map((k) => giftDay.get(k).high));
        const L = Math.min(...keys.map((k) => giftDay.get(k).low));
        const expiry = expiries[cur] > day ? expiries[cur] : expiries[cur + 1];
        wk = expiry ? { H, M: (H + L) / 2, L, box: H - L, expiry, expEndTs: Date.parse(`${expiry}T15:30:00+05:30`) } : null;
      }
    }
    cache.set(day, wk);
    return wk;
  };
}

/** Resolve weekly Fibonacci H/M/L target and filter rules for one entry, or null if skipped. */
function weeklyFibTarget(side, entry, stop, wk) {
  if (!wk || wk.box <= 0) return null;
  const { H, M, L, box } = wk;
  if (entry > H || entry < L) return null;
  let target;
  if (side === 'short') {
    if (entry < M) return null;
    target = stop >= H ? M : L;
    if (target >= entry) return null;
  } else {
    if (entry < M) {
      if (stop > L) return null;
      target = M;
    } else {
      target = L + 1.68 * box;
    }
    if (target <= entry) return null;
  }
  return target;
}

export const CROSS_SETUP_NAMES = {
  'short-first': 'Short · first touch',
  'short-reentry': 'Short · re-entry',
  'short-flip': 'Short · SL flip',
  'long-first': 'Long · first touch',
  'long-reentry': 'Long · re-entry',
  'long-flip': 'Long · SL flip',
};

/** Highest high (short) / lowest low (long) of the previous stretch: bars from..to. */
function swingStop(side, bars, from, to) {
  const short = side === 'short';
  let best = null;
  for (let j = Math.max(from, 0); j <= to; j++) {
    const v = short ? bars[j].high : bars[j].low;
    best = best == null ? v : short ? Math.max(best, v) : Math.min(best, v);
  }
  return best;
}

/**
 * @param {object} opts
 * @param {Array}  opts.candles  raw candles, any time order
 * @param {string} opts.from     YYYY-MM-DD (IST) - only trades entered from here are reported
 * @param {string} opts.to       YYYY-MM-DD (IST)
 * @param {object} opts.config   normalized hma-cross-pullback config
 * @param {object} [opts.series]  { fast, slow, liveFast? } precomputed lines (tests); computed from config otherwise.
 *                                liveFast(i) -> {a, b}; without it an injected series uses a flat line at fast[i-1].
 * @param {boolean} [opts.trackAll] tracking only: every setup lives until the next cross and records its
 *                                first touch with its stop, even if price passed the stop first (no filtering).
 * @returns {{trades:Array, setups:Array, series:{fast:Array, slow:Array}, bars:Array}}
 */
export function runCrossPullback({ candles, from, to, config, series = null, trackAll = false }) {
  const bars = candles
    .map(normalizeCandle)
    .filter((c) => Number.isFinite(c.close))
    .map((c) => ({ ...c, ts: parseCandleTime(c.time).getTime() }))
    .sort((a, b) => a.ts - b.ts);

  // Each side has its own settings (sideConfig): lines, target, after-stop mode, re-entry and
  // min/max stop. Without config.short both sides share one set, so they share the same lines.
  const closes = bars.map((b) => b.close);
  const seriesCache = new Map();
  const lineSeries = (type, period) => {
    const k = `${type}:${period}`;
    if (!seriesCache.has(k)) seriesCache.set(k, computeTrendSeries(bars, type, period));
    return seriesCache.get(k);
  };
  const flatLine = (arr) => (i) => (Number.isFinite(arr[i - 1]) ? { a: arr[i - 1], b: 0 } : null);
  const S = {};
  for (const side of ['long', 'short']) {
    const sc = sideConfig(config, side);
    const { fastType = 'hma', fastPeriod, slowType = 'hma', slowPeriod } = sc.trend;
    // Injected lines (tests) apply to both sides unless shorts have their own (series.short).
    const inj = side === 'short' && series?.short ? series.short : series;
    const fast = inj?.fast ?? lineSeries(fastType, fastPeriod);
    const slow = inj?.slow ?? lineSeries(slowType, slowPeriod);
    S[side] = {
      ...sc,
      fast,
      slow,
      liveFast: inj?.liveFast ?? (inj ? flatLine(fast) : (i) => liveLineAt(closes, fastType, fastPeriod, i)),
      liveSlow: inj ? flatLine(slow) : (i) => liveLineAt(closes, slowType, slowPeriod, i),
      R: sc.exits.targetR,
      weeklyFib: sc.exits.targetMode === 'weekly-fib',
      redCandleStop: sc.exits.afterStop === 'red-candle',
      flipOnStop: sc.exits.afterStop === 'flip',
      // 'reverse-touch': no reversal while a trade is open; once its stop is hit, the opposite
      // setup is traded at its HMA 50 touch level (a touch made before the stop counts as the level).
      reverseOnTouch: sc.exits.afterStop === 'reverse-touch',
      trailAtTarget: !!sc.exits.trailAtTarget,
    };
  }
  const intraday = config.holding === 'intraday';
  const expiryHold = config.holding === 'expiry';
  const sizingMode = config.risk?.sizingMode || 'flat';
  const instrumentMode = config.instrumentMode || 'index';
  const spreadWidth = config.spread?.width || 300;
  const spreadCredit = config.spread?.credit ?? 95;
  const needOverlay = S.long.skipBetweenLines || S.short.skipBetweenLines || sizingMode === 'two-tier' || instrumentMode === 'regime-switched';
  const overlayType = config.overlay?.type || 'sma';
  const overlayPeriod = config.overlay?.period || 50;
  const liveOverlay = needOverlay
    ? (i) => liveLineAt(closes, overlayType, overlayPeriod, i)
    : null;
  const isOverlayBetweenLines = (side, i, price) => {
    const f = S[side].liveFast(i);
    const sl = S[side].liveSlow(i);
    const ov = liveOverlay?.(i);
    if (!f || !sl || !ov) return false;
    const fVal = round2(f.a + f.b * price);
    const sVal = round2(sl.a + sl.b * price);
    const mVal = round2(ov.a + ov.b * price);
    return mVal >= Math.min(fVal, sVal) && mVal <= Math.max(fVal, sVal);
  };
  // 'both': one short and one long can be open together, each with its own stop and target
  // (an opposite entry does not close the open trade). 'single': one trade; an opposite entry reverses it.
  const both = config.positions === 'both';
  const barMs = timeframeMinutes(config.timeframe) * 60000;
  const weekForBar = (S.long.weeklyFib || S.short.weeklyFib || expiryHold) ? buildWeeklyContext(bars) : () => null;
  const startMin = toMinutes(config.session.start);
  const exitMin = toMinutes(config.session.exitTime);
  const fromMs = Date.parse(`${from}T00:00:00+05:30`);
  const toMs = Date.parse(`${to}T23:59:59.999+05:30`);

  let pending = null; // latest cross waiting for its first touch
  let armed = null;   // { id, side, phase: 'armed', stop, touch, touchTs, touchMarket, target, dead, crossTs }
  let pos = null;   // { side, kind, entry, entryTs, entryIndex, stop, target, touch, setupId }
  const open = { short: null, long: null }; // 'both' mode: the open trade per side (pos is swapped in while handled)
  let lastCross = -1;
  let seq = 0;
  const trades = [];
  const setups = [];

  const close = (price, i, reason) => {
    const b = bars[i];
    const rawPoints = pos.side === 'short' ? pos.entry - price : price - pos.entry;
    const shortStrike = Math.round(pos.entry / 50) * 50;
    const optionType = pos.side === 'short' ? 'CE' : 'PE';
    const longStrike = pos.side === 'short' ? shortStrike + spreadWidth : shortStrike - spreadWidth;
    const spreadLegs = `Sell ${shortStrike} ${optionType} / Buy ${longStrike} ${optionType}`;
    const intrinsic = pos.side === 'short'
      ? Math.min(spreadWidth, Math.max(0, price - shortStrike))
      : Math.min(spreadWidth, Math.max(0, shortStrike - price));
    const spreadPoints = round2(spreadCredit - intrinsic);
    const stopDist = Math.abs(pos.entry - pos.stop);
    const isChop = stopDist > 250 || (pos.side === 'short' && pos.betweenLines);
    const useSpread = instrumentMode === 'credit-spread' || (instrumentMode === 'regime-switched' && isChop);
    const instrumentUsed = useSpread ? 'Credit Spread' : 'Index / Futures';
    const basePoints = useSpread ? spreadPoints : rawPoints;
    const sizeMult = sizingMode === 'two-tier'
      ? (isChop ? 0.5 : (stopDist >= 200 && stopDist <= 250) ? 1.5 : 1)
      : 1;
    const points = round2(basePoints * sizeMult);
    trades.push({
      setupKey: `${pos.side}-${pos.kind}`,
      setupName: CROSS_SETUP_NAMES[`${pos.side}-${pos.kind}`],
      side: pos.side,
      setupId: pos.setupId,
      entryTs: pos.entryTs,
      exitTs: b.ts,
      entryTime: formatCandleTimestamp(pos.entryTs),
      exitTime: formatCandleTimestamp(b.ts),
      entryPrice: round2(pos.entry),
      exitPrice: round2(price),
      touchPoint: round2(pos.touch),
      touchTs: pos.touchTs,
      touchMarket: round2(pos.touchMarket),
      stop: round2(pos.stop),
      target: round2(pos.target),
      exitReason: reason,
      ...(pos.breachTs != null ? { breachTs: pos.breachTs, redCandleLevel: pos.confirm != null ? round2(pos.confirm) : null } : {}),
      points,
      rawPoints: round2(rawPoints),
      spreadPoints,
      sizeMult,
      instrumentUsed,
      result: points > 0 ? 'win' : points < 0 ? 'loss' : 'flat',
      // Credit-spread legs: sell nearest 50 strike, buy wing at +/- spreadWidth.
      spread: pos.side === 'short' ? 'Bear call spread' : 'Bull put spread',
      shortStrike,
      longStrike,
      optionType,
      spreadLegs,
      spreadWidth,
      spreadCredit,
      legs: [],
    });
    pos = null;
  };

  const endMin = toMinutes(config.session.end || '15:30');
  const touched = (side, b, price) => (side === 'short' ? b.high >= price : b.low <= price);
  // Entries fill only AT the touch point: the bar must actually trade that price.
  // A bar that gaps past it and never comes back does not fill (no fill at the open).
  const tradesAt = (b, price) => b.low <= price && b.high >= price;
  const beyond = (side, price, stop) => (side === 'short' ? price >= stop : price <= stop);
  // Close an open trade at its breached stop and, in 'flip' mode, stop-and-reverse once
  // (the stopped side's after-stop mode and target R decide the flip).
  const exitAtStop = (i, exitPrice) => {
    const b = bars[i];
    const { side, entry, entryIndex, setupId, touch, touchTs, touchMarket, isFlip, trailed } = pos;
    close(exitPrice, i, trailed ? 'breakeven' : 'stop');
    if (armed && armed.id === setupId) armed.dead = true;
    const { flipOnStop, R } = S[side];
    const flipSide = side === 'short' ? 'long' : 'short';
    if (!flipOnStop || isFlip || trailed || !S[flipSide].enabled) return; // a side that is off takes no trades, flips included
    const flipRisk = flipSide === 'long' ? exitPrice - entry : entry - exitPrice;
    if (flipRisk <= 0) return;
    pos = {
      side: flipSide,
      kind: 'flip',
      isFlip: true,
      entry: exitPrice,
      entryTs: b.ts,
      entryIndex: i,
      stop: entry,
      target: flipSide === 'long' ? exitPrice + R * flipRisk : exitPrice - R * flipRisk,
      expEndTs: weekForBar(b.ts)?.expEndTs ?? null, // expiry mode: the flip closes at expiry too
      touch,
      touchTs,
      touchMarket,
      betweenLines: needOverlay ? isOverlayBetweenLines(flipSide, i, exitPrice) : false,
      setupId,
    };
    if (i > entryIndex && touched(flipSide, b, entry)) close(entry, i, 'stop');
  };
  // Red-candle mode: after a stop breach, look for the first candle against the trade.
  const track = (i) => {
    if (!pos || !S[pos.side].redCandleStop) return;
    const b = bars[i];
    const short = pos.side === 'short';
    if (!pos.breached && touched(pos.side, b, pos.stop)) {
      pos.breached = true;
      pos.breachTs = b.ts;
      if (armed && armed.id === pos.setupId) armed.dead = true; // no more re-entries
    }
    if (pos.breached && pos.confirm == null && (short ? b.close < b.open : b.close > b.open)) {
      pos.confirm = short ? b.high : b.low;
      pos.confirmIdx = i;
    }
  };

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const mins = istMinutes(b.ts);
    const tradingHours = mins >= startMin && mins < endMin;
    const entryWindow = tradingHours && (!intraday || mins < exitMin);

    // 1. Manage the open trade(s) - only possible during trading hours.
    const manage = () => {
      let exitedThisBar = false;
      if (pos && S[pos.side].redCandleStop) {
        const short = pos.side === 'short';
        const confirmHit = pos.confirm != null && i > pos.confirmIdx && touched(pos.side, b, pos.confirm);
        if (tradingHours) {
          if (intraday && mins >= exitMin) {
            close(b.open, i, 'intraday exit');
          } else if (expiryHold && pos.expEndTs != null && b.ts >= pos.expEndTs) {
            close(b.open, i, 'expiry exit');
          } else if (pos.confirmTriggered) {
            close(b.open, i, 'red candle'); // passed the level outside trading hours
          } else if (confirmHit) {
            close(beyond(pos.side, b.open, pos.confirm) ? b.open : pos.confirm, i, 'red candle');
          } else if (i > pos.entryIndex && (pos.breached || !touched(pos.side, b, pos.stop)) && Number.isFinite(pos.target) && (short ? b.low <= pos.target : b.high >= pos.target)) {
            // (a bar that both breaches the stop and reaches the target is not counted as a target)
            const gap = short ? b.open <= pos.target : b.open >= pos.target;
            close(gap ? b.open : pos.target, i, 'target');
          } else if (expiryHold && pos.expEndTs != null && b.ts + barMs >= pos.expEndTs) {
            close(b.close, i, 'expiry exit');
          }
          if (!pos) exitedThisBar = true;
        } else if (intraday) {
          close(b.open, i, 'intraday exit');
          exitedThisBar = true;
        } else if (expiryHold && pos.expEndTs != null && b.ts >= pos.expEndTs) {
          close(b.open, i, 'expiry exit');
          exitedThisBar = true;
        } else if (confirmHit) {
          pos.confirmTriggered = true;
        }
        track(i);
      } else if (pos && tradingHours) {
        const short = pos.side === 'short';
        if (intraday && mins >= exitMin) {
          close(b.open, i, 'intraday exit');
          exitedThisBar = true;
        } else if (expiryHold && pos.expEndTs != null && b.ts >= pos.expEndTs) {
          close(b.open, i, 'expiry exit');
          exitedThisBar = true;
        } else if (touched(pos.side, b, pos.stop)) {
          exitAtStop(i, beyond(pos.side, b.open, pos.stop) ? b.open : pos.stop);
          exitedThisBar = true;
        } else if (i > pos.entryIndex && Number.isFinite(pos.target) && (short ? b.low <= pos.target : b.high >= pos.target)) {
          if (S[pos.side].trailAtTarget) {
            pos.stop = pos.entry;
            pos.trailed = true;
            pos.target = null;
            if (expiryHold && pos.expEndTs != null && b.ts + barMs >= pos.expEndTs) {
              close(b.close, i, 'expiry exit');
              exitedThisBar = true;
            }
          } else {
            const gap = short ? b.open <= pos.target : b.open >= pos.target;
            close(gap ? b.open : pos.target, i, 'target');
            exitedThisBar = true;
          }
        } else if (expiryHold && pos.expEndTs != null && b.ts + barMs >= pos.expEndTs) {
          close(b.close, i, 'expiry exit');
          exitedThisBar = true;
        }
      } else if (pos && intraday) {
        // Intraday trades never stay open outside trading hours (safety net; normally closed at exitMin).
        close(b.open, i, 'intraday exit');
        exitedThisBar = true;
      } else if (pos && expiryHold && pos.expEndTs != null && b.ts >= pos.expEndTs) {
        close(b.open, i, 'expiry exit');
        exitedThisBar = true;
      }
      return exitedThisBar;
    };
    // 'both': each side's trade is handled on its own; a flip lands on the other side if it is free.
    const stash = (side) => {
      const p = pos;
      pos = null;
      if (p && p.side === side) open[side] = p;
      else if (p && !open[p.side]) open[p.side] = p;
    };
    const exited = { short: false, long: false };
    let exitedThisBar = false;
    if (!both) exitedThisBar = manage();
    else {
      for (const side of ['short', 'long']) {
        if (!open[side] || open[side].entryIndex === i) continue;
        pos = open[side];
        open[side] = null;
        exited[side] = manage();
        stash(side);
      }
    }

    // 2. Pending cross & live armed setup, on the full chart.
    // A breached trade in red-candle mode is not reversed by the opposite setup.
    const canTrade = (s) => {
      if (!entryWindow) return false;
      if (both) return !exited[s.side] && !open[s.side];
      return !exitedThisBar && (!pos || (pos.side !== s.side && !S[pos.side].reverseOnTouch && !(S[pos.side].redCandleStop && pos.breached)));
    };
    const enter = (s, fill, kind) => {
      const { minStop, maxStop, skipBetweenLines, weeklyFib, redCandleStop } = S[s.side];
      if ((minStop > 0 && Math.abs(fill - s.stop) < minStop) || (maxStop > 0 && Math.abs(fill - s.stop) > maxStop)) {
        s.dead = true;
        return;
      }
      if (skipBetweenLines && isOverlayBetweenLines(s.side, i, fill)) {
        s.dead = true;
        return;
      }
      const wk = weekForBar(b.ts);
      let target = s.target;
      if (weeklyFib) {
        target = weeklyFibTarget(s.side, fill, s.stop, wk);
        if (target == null) {
          s.dead = true;
          return;
        }
        s.target = target;
      }
      if (pos) close(fill, i, 'reversal');
      pos = {
        side: s.side,
        kind,
        entry: fill,
        entryTs: b.ts,
        entryIndex: i,
        stop: s.stop,
        target,
        expEndTs: wk?.expEndTs ?? null,
        touch: s.touch,
        touchTs: s.touchTs,
        touchMarket: s.touchMarket,
        betweenLines: needOverlay ? isOverlayBetweenLines(s.side, i, fill) : false,
        setupId: s.id,
      };
      // Conservative: if this bar also reached the stop, assume it came after the entry.
      if (redCandleStop) track(i);
      else if (touched(s.side, b, s.stop)) exitAtStop(i, s.stop);
      if (both) stash(s.side);
    };

    let justArmed = false;
    if (pending && !pending.dead) {
      const { side } = pending;
      // The first touch only counts while the fast line slopes the setup's way,
      // judged on completed candles: down for a short (its value at the last
      // close below the close before), up for a long.
      const { fast, liveFast, R } = S[side];
      const sloping = i >= 2 && Number.isFinite(fast[i - 1]) && Number.isFinite(fast[i - 2])
        && (side === 'short' ? fast[i - 1] < fast[i - 2] : fast[i - 1] > fast[i - 2]);
      const live = sloping ? liveFast(i) : null;
      const meet = live && liveMeetingPrice(live);
      // Opened already at/past the line (a gap): the touch is at the open, and the
      // touch point is the line's live value at that moment. Otherwise price met
      // the line at `meet` if the bar reached it.
      const gapped = live && (side === 'short' ? b.open >= meet : b.open <= meet);
      if (live && (gapped || touched(side, b, meet))) {
        const line = gapped ? live.a + live.b * b.open : meet;
        if (!trackAll && beyond(side, line, pending.stop)) {
          pending.dead = true; // line already beyond the stop: the setup is broken
        } else {
          pending.touch = line;
          pending.touchTs = b.ts;
          pending.touchMarket = gapped ? b.open : meet; // the price at the moment of the touch
          pending.target = side === 'short' ? line - R * (pending.stop - line) : line + R * (line - pending.stop);
          pending.phase = 'armed';
          // First touch signals this side and supersedes any earlier armed opposite level.
          armed = pending;
          pending = null;
          justArmed = true;
          if (canTrade(armed) && tradesAt(b, line)) enter(armed, line, 'first');
          else armed.firstPending = true; // touched outside trading hours, or gapped past: trade it AT the touch point later
        }
      }
      // A stop breach before the first touch kills the pending cross.
      if (!trackAll && pending && !pending.dead && touched(pending.side, b, pending.stop)) pending.dead = true;
    }

    if (!justArmed && armed && !armed.dead && canTrade(armed) && (armed.firstPending || S[armed.side].reentry) && tradesAt(b, armed.touch)) {
      const kind = armed.firstPending ? 'first' : 'reentry';
      armed.firstPending = false;
      enter(armed, armed.touch, kind);
    }

    // A stop breach on the chart - at any hour - ends the armed setup.
    if (!trackAll && armed && !armed.dead && touched(armed.side, b, armed.stop)) armed.dead = true;

    // 3. Bar close: detect a cross and start a new pending setup (previous armed stays live until touched or stopped).
    // Shorts start on the short side's lines crossing down, longs on the long side's lines crossing up.
    const crossed = (side) => {
      const { fast, slow, enabled } = S[side];
      if (!enabled || i < 1 || ![fast[i], fast[i - 1], slow[i], slow[i - 1]].every(Number.isFinite)) return false;
      return side === 'short'
        ? fast[i - 1] >= slow[i - 1] && fast[i] < slow[i]
        : fast[i - 1] <= slow[i - 1] && fast[i] > slow[i];
    };
    {
      const bear = crossed('short');
      const bull = !bear && crossed('long');
      if (bear || bull) {
        // Every cross starts a setup; the slope rule applies at the first touch.
        const side = bear ? 'short' : 'long';
        const { fast } = S[side];
        const sloped = bear ? fast[i] < fast[i - 1] : fast[i] > fast[i - 1];
        const windowStart = Math.max(lastCross, 0); // whole stretch from the previous cross candle (or the start of data)
        pending = { id: ++seq, side, phase: 'first', stop: swingStop(side, bars, windowStart, i), touch: null, touchTs: null, touchMarket: null, target: null, dead: false, firstPending: false, crossTs: b.ts, slopedAtCross: sloped };
        setups.push(pending);
        lastCross = i;
      }
    }
  }

  // Settle anything still open at the last bar.
  if (pos && bars.length) close(bars[bars.length - 1].close, bars.length - 1, 'end of test');
  for (const side of ['short', 'long']) {
    if (open[side] && bars.length) { pos = open[side]; open[side] = null; close(bars[bars.length - 1].close, bars.length - 1, 'end of test'); }
  }

  return {
    trades: trades.filter((t) => t.entryTs >= fromMs && t.entryTs <= toMs),
    setups: setups.filter((s) => s.crossTs >= fromMs && s.crossTs <= toMs).map((s) => ({ ...s, stop: round2(s.stop) })),
    series: { fast: S.long.fast, slow: S.long.slow, ...(config.short ? { shortFast: S.short.fast, shortSlow: S.short.slow } : {}) },
    bars,
  };
}
