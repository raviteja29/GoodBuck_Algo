/**
 * Definition A + option gate ("80-trade strategy"), for live alerts.
 *
 * A port of premiumtrader-backend/scripts/audit_naked_option_def_a.py, kept as pure
 * functions so it can be tested without Kite. Bars are { time (epoch ms, candle start),
 * open, high, low, close }, oldest first, completed candles only.
 *
 * Signal (GIFT NIFTY 15m):
 *   1. HMA 50 crosses HMA 130 → a new setup (long on a cross up, short on a cross down).
 *      Stop = the extreme of the previous stretch (lowest low while HMA 50 was below
 *      HMA 130 for a long; highest high for a short).
 *   2. The first candle whose range touches HMA 50 locks that HMA 50 value as the level.
 *   3. Signal = the first NSE-hours candle (09:15-15:15 start) that touches the level
 *      while HMA 130 is on the right side of SMA 50 (above for long, below for short).
 *      Skipped if GIFT broke the stop before it.
 * Trade: buy the ATM option of the nearest expiry 1-12 days out (CE long, PE short) at the
 *   close of the signal candle, only if its 15m lines pass the option gate:
 *     Pattern A: bought HMA 50 > HMA 130 > SMA 50
 *     Pattern B: bought HMA 50 > SMA 50 >= HMA 130 and opposite HMA 130 >= SMA 50 >= HMA 50
 *   (which also rules out "theta chop", both options with HMA 130 <= SMA 50).
 *   GIFT stop distance 100-350 points (below 100 counts as 100; above 350 skips).
 * Exit, first one hit on a completed 15m option candle:
 *   option stop -50% · opposite option trades above its previous-stretch high ·
 *   after +60% the option closes below its HMA 50 · GIFT HMA 50 crosses back over HMA 130 ·
 *   expiry day 15:15 candle.
 * One deliberate change from the script: the GIFT cross-back exit always applies. The script
 * dropped it when GIFT broke the original stop first (13 of 80 trades); always applying it
 * gave PF 2.35 vs 2.19 and drawdown ₹1.81L vs ₹1.98L at ₹50k risk, about the same net.
 */
import { computeHMASeries, computeSMASeries } from './indicators.js';

export const DEFA = Object.freeze({
  minStop: 100, maxStop: 350, minPremium: 15, maxDte: 12,
  optionStop: 0.5, trailArm: 1.6, lot: 65, riskBudget: 50000,
});

const IST_MS = 330 * 60000;
export const istDay = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);
export const istHM = (ms) => new Date(ms + IST_MS).toISOString().slice(11, 16);
const inNse = (ms) => { const hm = istHM(ms); return hm >= '09:15' && hm <= '15:15'; };
const touches = (b, v) => b.low <= v && v <= b.high;

/** Lines Definition A uses, on any 15m series. */
export function lines(bars) {
  return { h50: computeHMASeries(bars, 50), h130: computeHMASeries(bars, 130), s50: computeSMASeries(bars, 50) };
}

function prevStretchStop(bars, h50, h130, iCross, side) {
  // For a long, walk back over the stretch where HMA 50 was below HMA 130 (and vice versa).
  const oppUp = side !== 'long';
  let j = iCross - 1;
  const end = j;
  while (j >= 0 && h50[j] != null && h130[j] != null && (h50[j] > h130[j]) === oppUp) j -= 1;
  const start = j + 1;
  if (start > end) return null;
  let v = side === 'long' ? Infinity : -Infinity;
  for (let k = start; k <= end; k += 1) v = side === 'long' ? Math.min(v, bars[k].low) : Math.max(v, bars[k].high);
  return v;
}

/**
 * Every setup in the bars, with its signals.
 * @returns {{ setups: Array, L: {h50,h130,s50} }}
 */
export function findSetups(bars, L = lines(bars)) {
  const { h50, h130, s50 } = L;
  const setups = [];
  let s = null;
  for (let i = 1; i < bars.length; i += 1) {
    if (h50[i] == null || h130[i] == null || s50[i] == null || h50[i - 1] == null || h130[i - 1] == null) continue;
    const b = bars[i];
    const up = h50[i - 1] <= h130[i - 1] && h50[i] > h130[i];
    const down = h50[i - 1] >= h130[i - 1] && h50[i] < h130[i];
    if (s && ((s.side === 'long' && h50[i] < h130[i]) || (s.side === 'short' && h50[i] > h130[i]))) {
      s.endTs = b.time; setups.push(s); s = null;
    }
    if (up || down) {
      if (s) setups.push(s);
      const side = up ? 'long' : 'short';
      s = { side, iCross: i, crossTs: b.time, stop: prevStretchStop(bars, h50, h130, i, side), brokenBeforeSignal: false, level: null, pbTs: null, s50Ts: null, signals: [], endTs: null };
      continue;
    }
    if (!s) continue;
    if (s.stop != null && !s.signals.length && ((s.side === 'long' && b.low <= s.stop) || (s.side === 'short' && b.high >= s.stop))) s.brokenBeforeSignal = true;
    const h130ok = s.side === 'long' ? h130[i] > s50[i] : h130[i] < s50[i];
    if (h130ok && s.s50Ts == null) s.s50Ts = b.time;
    if (s.level == null && touches(b, h50[i])) {
      s.level = h50[i]; s.pbTs = b.time;
      if (h130ok && inNse(b.time)) s.signals.push({ i, ts: b.time, broken: s.brokenBeforeSignal });
    } else if (s.level != null && h130ok && inNse(b.time) && touches(b, s.level)) {
      s.signals.push({ i, ts: b.time, broken: s.brokenBeforeSignal });
    }
  }
  if (s) setups.push(s);
  return { setups, L };
}

/** The tradeable signal of a setup (its first signal, if the stop held until then), or null. */
export function signalOf(s) {
  const f = s.signals[0];
  if (!f || f.broken) return null;
  const subcase = s.s50Ts != null && s.pbTs < s.s50Ts && s.s50Ts <= f.ts ? 'A2' : f.ts === s.pbTs ? 'A1' : 'A1b';
  return { side: s.side, ts: f.ts, i: f.i, level: s.level, stopRaw: s.stop, crossTs: s.crossTs, subcase };
}

/** Signals of all setups, oldest first. */
export function findSignals(bars, L) {
  return findSetups(bars, L).setups.map(signalOf).filter(Boolean);
}

/** GIFT stop to use (100-point floor) and its distance, or null when > 350 / unusable. */
export function giftStop(sig) {
  if (sig.stopRaw == null) return null;
  let dist = sig.side === 'long' ? sig.level - sig.stopRaw : sig.stopRaw - sig.level;
  if (!(dist > 0) || dist > DEFA.maxStop) return null;
  let stop = sig.stopRaw;
  if (dist < DEFA.minStop) { dist = DEFA.minStop; stop = sig.side === 'long' ? sig.level - dist : sig.level + dist; }
  return { stop, dist };
}

/**
 * An option's 15m lines at the candle starting at `ts` (or the last one earlier that day),
 * plus the high of its previous stretch (the HMA 50/130 regime before the current one).
 */
export function optionState(bars, ts, L = lines(bars)) {
  let i = bars.findIndex((b) => b.time === ts);
  if (i < 0) {
    const day = istDay(ts);
    for (let k = bars.length - 1; k >= 0; k -= 1) if (bars[k].time <= ts && istDay(bars[k].time) === day) { i = k; break; }
  }
  if (i < 0) return null;
  const { h50, h130, s50 } = L;
  if (h50[i] == null || h130[i] == null || s50[i] == null) return null;
  const upNow = h50[i] > h130[i];
  let j = i - 1;
  while (j >= 0 && h50[j] != null && h130[j] != null && (h50[j] > h130[j]) === upNow) j -= 1;
  const end = j;
  while (j >= 0 && h50[j] != null && h130[j] != null && (h50[j] > h130[j]) !== upNow) j -= 1;
  let prevHi = null;
  for (let k = j + 1; k <= end; k += 1) prevHi = prevHi == null ? bars[k].high : Math.max(prevHi, bars[k].high);
  return { i, ts: bars[i].time, close: bars[i].close, h50: h50[i], h130: h130[i], s50: s50[i], prevHi };
}

export const isPatternA = (b) => b.h50 > b.h130 && b.h130 > b.s50;
export const isPatternB = (b, o) => b.h50 > b.s50 && b.s50 >= b.h130 && o.h130 >= o.s50 && o.s50 >= o.h50;
export const isThetaChop = (b, o) => b.h130 <= b.s50 && o.h130 <= o.s50;

/** Lots for a fixed rupee risk: budget ÷ (max(½ GIFT stop, ½ premium) × lot), at least 1. */
export function lotsFor(dist, premium, lot = DEFA.lot, budget = DEFA.riskBudget) {
  return Math.max(1, Math.floor(budget / (Math.max(0.5 * dist, 0.5 * premium) * lot)));
}

/** Nearest expiry 1-12 days after the signal day (the expiry day itself only if nothing else). */
export function pickExpiry(expiries, day) {
  const dte = (e) => Math.round((Date.parse(`${e}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86400000);
  const list = [...new Set(expiries)].sort();
  return list.find((e) => dte(e) >= 1 && dte(e) <= DEFA.maxDte) || list.find((e) => dte(e) === 0) || null;
}

/**
 * Decide on a signal once the options are known.
 * @param sig      from signalOf
 * @param spot     NIFTY 50 close of the signal candle
 * @param strike   the bought strike (ATM)
 * @param buy/opp  optionState() of the bought and the opposite option at the signal candle
 * @returns {{ ok: true, ... } | { ok: false, reason }}
 */
export function planTrade({ sig, spot, strike, buy, opp, lot = DEFA.lot, budget = DEFA.riskBudget }) {
  const gs = giftStop(sig);
  if (!gs) return { ok: false, reason: sig.stopRaw == null ? 'no previous stretch for the stop' : 'GIFT stop is more than 350 points away' };
  if (!buy || !opp) return { ok: false, reason: 'option lines not warmed up yet' };
  if (!(buy.close >= DEFA.minPremium)) return { ok: false, reason: `premium below ₹${DEFA.minPremium}` };
  const itm = sig.side === 'long' ? spot - strike : strike - spot;
  if (itm < -25) return { ok: false, reason: 'strike is out of the money' };
  const pattern = isPatternA(buy) ? 'A' : isPatternB(buy, opp) ? 'B' : null;
  if (!pattern) return { ok: false, reason: isThetaChop(buy, opp) ? 'theta chop: both options have HMA 130 ≤ SMA 50' : 'option lines fail Pattern A and B' };
  const entry = buy.close;
  const lots = lotsFor(gs.dist, entry, lot, budget);
  return {
    ok: true, pattern, entry, lots, qty: lots * lot, gift: { level: sig.level, stop: gs.stop, dist: gs.dist },
    optionStop: entry * (1 - DEFA.optionStop), trailFrom: entry * DEFA.trailArm, oppPrevHi: opp.prevHi,
  };
}

/** First GIFT candle after `afterTs` where HMA 50 is back on the wrong side of HMA 130. */
export function giftCrossBack(giftBars, L, side, afterTs) {
  for (let k = 0; k < giftBars.length; k += 1) {
    if (giftBars[k].time <= afterTs || L.h50[k] == null || L.h130[k] == null) continue;
    if ((side === 'long' && L.h50[k] < L.h130[k]) || (side === 'short' && L.h50[k] > L.h130[k])) return giftBars[k].time;
  }
  return null;
}

/**
 * Has an open position's exit been hit? Walks completed option candles after the entry candle.
 * @param pos { side, entryTs, entry, oppPrevHi, expiry 'YYYY-MM-DD' }
 * @param crossTs from giftCrossBack (or null)
 * @returns null (still open) | { reason, ts, price } | { reason: 'gift', ts, price: null, pending: true }
 */
export function findExit(pos, buyBars, buyL, oppBars, crossTs) {
  const oppAt = new Map(oppBars.map((b) => [b.time, b]));
  const sl = pos.entry * (1 - DEFA.optionStop);
  const lastBar = `${pos.expiry} 15:15`;
  let peak = pos.entry;
  for (let j = 0; j < buyBars.length; j += 1) {
    const b = buyBars[j];
    if (b.time <= pos.entryTs) continue;
    const at = `${istDay(b.time)} ${istHM(b.time)}`;
    if (at > lastBar) break;
    if (b.low <= sl) return { reason: 'stop', ts: b.time, price: b.open < sl ? b.open : sl };
    const o = oppAt.get(b.time);
    if (pos.oppPrevHi != null && o && o.high >= pos.oppPrevHi) return { reason: 'opposite', ts: b.time, price: b.close };
    peak = Math.max(peak, b.high);
    if (peak >= DEFA.trailArm * pos.entry && buyL.h50[j] != null && b.close < buyL.h50[j]) return { reason: 'trail', ts: b.time, price: b.close };
    if (crossTs != null && b.time >= crossTs) return { reason: 'gift', ts: b.time, price: b.close };
    if (at === lastBar) return { reason: 'expiry', ts: b.time, price: b.close };
  }
  if (crossTs != null) return { reason: 'gift', ts: crossTs, price: null, pending: true };
  return null;
}

export const EXIT_TEXT = {
  stop: 'Option stop hit (−50%)',
  opposite: 'Opposite option broke its previous high',
  trail: 'Up 60%+, then closed below its HMA 50',
  gift: 'GIFT HMA 50 crossed back over HMA 130',
  expiry: 'Expiry day: exit before the close',
};
