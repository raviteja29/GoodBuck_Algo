// Phase-1 package: Strategy #4 + Idea B, as backtested in
// scripts/audit_strategy4_idea_bc.py (stage p3, without the OppSBTW / OppSL reversal trades).
//
// Per GIFT signal, per unit:
//   3 lots credit spread: sell 50 out of the money, buy 300 further out
//        short → sell CE round((NIFTY+50)/50)*50, buy CE +300
//        long  → sell PE round((NIFTY−50)/50)*50, buy PE −300
//   1 lot  Opp buy, only when the expiry is ≥ 4 days away:
//        short → buy PE sell+50 · long → buy CE sell−50 (the strike 100 in the money)
//   Skip the signal when Opp premium ÷ sell premium ≥ 2.2 (skew), or when it entered on the 09:15 bar.
//
// Opp leg (15m option candles, 09:15–15:15 bars; HMA 50, HMA 130, SMA 50 on the option's own chart):
//   while the GIFT trade is open: stop at −35% of its entry (resting / on the tick)
//   GIFT trade ends at its target and the Opp close > SMA 50 and HMA 50 > HMA 130 → keep it as a runner,
//   exit on a close below max(HMA 50, 0.85 × price at the target), at the latest on expiry day.
//   Otherwise it closes with the spread.
// Idea B pyramid (+1 lot of the Opp contract, once): after the Opp has closed ≥ 1.25 × its entry,
//   on a 09:30–15:00 bar with the expiry ≥ 2 days away, close ≤ 400, close > 1.05 × entry,
//   close > SMA 50, HMA 50 > HMA 130 and 0.97–1.06 × HMA 50.
//   Exit: 0.72 × its price (resting / on the tick), a close ≤ min(SMA 50, HMA 130), or with the Opp leg.
// A new GIFT signal while a runner or pyramid is still open is not taken (as in the backtest).
// Indicators need 140 bars (HMA 130, ~6 sessions); until then the runner and the pyramid are skipped.

import { computeHMASeries, computeSMASeries } from './strategy/indicators.js';

export const PHASE1 = Object.freeze({
  spreadLots: 3,
  oppLots: 1,
  width: 300,
  otm: 50,
  oppOffset: 50,
  oppMinDte: 4,
  skewMax: 2.2,
  oppStop: 0.65,
  runnerFloor: 0.85,
  pyramid: Object.freeze({ rally: 1.25, lo: 0.97, hi: 1.06, cap: 400, minGain: 1.05, minDte: 2, floor: 0.72, from: '09:30', to: '15:00' }),
  barFirst: '09:15',
  barLast: '15:15',
  expiryExit: '15:20', // runner / pyramid still open on expiry day: closed at this time
});

const IST_MS = 330 * 60000;
const BAR_MS = 15 * 60000;
const DAY_MS = 86400000;
export const istOf = (ts) => new Date(ts + IST_MS).toISOString().slice(0, 16).replace('T', ' ');
const dayOf = (ts) => istOf(ts).slice(0, 10);
const isoDay = (v) => (v instanceof Date ? dayOf(v.getTime()) : String(v).slice(0, 10));
export const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const r2 = (v) => Math.round(v * 100) / 100;

/** Bar label (start time, ms) of the last 15m bar that has closed by `now`, given a settle delay. */
export const lastClosedBar = (now, settleMs = 30000) => Math.floor((now - settleMs) / BAR_MS) * BAR_MS - BAR_MS;

/** The entry was on the 09:15 bar (backtest: those signals are skipped). */
export const isOpeningBar = (entryTs) => istOf(Math.floor(entryTs / BAR_MS) * BAR_MS).slice(11) === PHASE1.barFirst;

/**
 * Strikes and contracts for one signal.
 * @returns {{ side, optionType, shortStrike, longStrike, oppStrike, oppType, expiry, dte, withOpp,
 *             sell, hedge, opp, niftyLtp }}  sell/hedge/opp = { token, symbol, lotSize, strike, optionType }
 */
export function planPackage({ side, niftyLtp, instruments, now = Date.now() }) {
  if (!Number.isFinite(niftyLtp)) throw new Error('No NIFTY 50 price yet');
  const short = side === 'short';
  const optionType = short ? 'CE' : 'PE';
  const oppType = short ? 'PE' : 'CE';
  const sellK = Math.round((niftyLtp + (short ? PHASE1.otm : -PHASE1.otm)) / 50) * 50;
  const hedgeK = short ? sellK + PHASE1.width : sellK - PHASE1.width;
  const oppK = short ? sellK + PHASE1.oppOffset : sellK - PHASE1.oppOffset;
  const today = dayOf(now);
  const nifty = (instruments || []).filter((i) => i.exchange === 'NFO' && i.name === 'NIFTY');
  const expiry = [...new Set(nifty.map((i) => isoDay(i.expiry)))].filter((e) => e > today).sort()[0];
  if (!expiry) throw new Error('No NIFTY option expiry found');
  const find = (strike, type) => {
    const i = nifty.find((o) => isoDay(o.expiry) === expiry && o.instrument_type === type && Number(o.strike) === strike);
    if (!i) throw new Error(`NIFTY ${expiry} ${strike} ${type} not found`);
    return { token: Number(i.instrument_token), symbol: i.tradingsymbol, lotSize: Number(i.lot_size) || 1, strike, optionType: type };
  };
  const dte = daysBetween(today, expiry);
  return {
    side, optionType, oppType, shortStrike: sellK, longStrike: hedgeK, oppStrike: oppK, expiry, dte,
    withOpp: dte >= PHASE1.oppMinDte, niftyLtp,
    sell: find(sellK, optionType), hedge: find(hedgeK, optionType), opp: find(oppK, oppType),
  };
}

/** The legs to place for `units` (hedge buy first, then the sell, then the Opp buy). */
export function packageLegs(plan, units = 1) {
  const lot = plan.sell.lotSize;
  const leg = (c, role, group, lots) => ({ role, group, strike: c.strike, optionType: c.optionType, symbol: c.symbol, token: c.token, lots: lots * units, qty: lots * units * lot, label: `${group === 'opp' ? 'Opp' : role === 'buy' ? 'Buy' : 'Sell'} ${c.strike} ${c.optionType}` });
  const legs = [leg(plan.hedge, 'buy', 'hedge', PHASE1.spreadLots), leg(plan.sell, 'sell', 'spread', PHASE1.spreadLots)];
  if (plan.withOpp) legs.push(leg(plan.opp, 'buy', 'opp', PHASE1.oppLots));
  return legs;
}

export const packageLots = (plan, units = 1) => units * (PHASE1.spreadLots + (plan.withOpp ? PHASE1.oppLots : 0));
export const skewOf = (oppPrice, sellPrice) => (sellPrice > 0 ? oppPrice / sellPrice : Infinity);
export const packageText = (p) => `${PHASE1.spreadLots}× Sell ${p.shortStrike} ${p.optionType} / Buy ${p.longStrike} ${p.optionType}${p.withOpp ? ` + Opp ${p.oppStrike} ${p.oppType}` : ' (no Opp: expiry < 4 days)'}`;

/**
 * 15m option candles (Kite historical: { date, open, high, low, close }) → bars with indicators.
 * Bars after 15:15 are dropped (as in the backtest); weekend bars stay in the history but are not tradable.
 */
export function optionBars(candles) {
  const rows = (candles || []).map((c) => {
    const ts = c.date instanceof Date ? c.date.getTime() : Number.isFinite(c.ts) ? c.ts : Date.parse(c.date);
    return { ts, ist: istOf(ts), open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close) };
  }).filter((b) => Number.isFinite(b.ts) && Number.isFinite(b.close) && b.ist.slice(11) <= PHASE1.barLast).sort((a, b) => a.ts - b.ts);
  const h50 = computeHMASeries(rows, 50);
  const h130 = computeHMASeries(rows, 130);
  const s50 = computeSMASeries(rows, 50);
  return rows.map((b, i) => {
    const wd = new Date(`${b.ist.slice(0, 10)}T00:00:00Z`).getUTCDay();
    return { ...b, h50: h50[i], h130: h130[i], s50: s50[i], trad: wd >= 1 && wd <= 5 && b.ist.slice(11) >= PHASE1.barFirst };
  });
}

/** Fresh Opp / pyramid state, kept in position.plan.p1. */
export const newState = ({ oppEntry, entryTs, expiry, units }) => ({
  phase: 'core', oppEntry, peak: oppEntry, rallied: false, floor: null, pyramid: null, pyramidDone: false,
  lastBarTs: Math.floor(entryTs / BAR_MS) * BAR_MS, expiry, units,
});

const ready = (b) => b && b.h50 != null && b.h130 != null && b.s50 != null;

/**
 * The runner decision when the GIFT trade ends: keep the Opp leg only on a target exit
 * with the option above SMA 50 and HMA 50 > HMA 130 on the last closed bar.
 * @returns {{ keep: boolean, floor?: number, why: string }}
 */
export function runnerDecision(state, { exitReason, price, lastBar }) {
  if (exitReason !== 'target') return { keep: false, why: `GIFT exit was ${exitReason || 'not the target'}` };
  if (!ready(lastBar)) return { keep: false, why: 'option indicators not ready (needs 140 bars)' };
  const c = Number.isFinite(price) ? price : lastBar.close;
  if (!(c > lastBar.s50 && lastBar.h50 > lastBar.h130)) return { keep: false, why: 'option below SMA 50 or HMA 50 ≤ HMA 130' };
  return { keep: true, floor: r2(c * PHASE1.runnerFloor), why: 'option trending up at the target' };
}

/**
 * One closed 15m bar of the Opp contract → what to do. Pure: returns { state, actions }.
 * actions: { type: 'closeOpp' | 'addPyramid' | 'closePyramid', reason }
 * @param ctx { oppOpen, pyramidOpen }
 */
export function onBar(state, bar, { oppOpen, pyramidOpen }) {
  const s = { ...state, lastBarTs: Math.max(state.lastBarTs, bar.ts) };
  const actions = [];
  if (!bar.trad || bar.ist.slice(0, 10) > s.expiry) return { state: s, actions };
  const c = bar.close;
  const P = PHASE1.pyramid;
  let oppClosing = false;

  if (oppOpen) {
    if (s.phase === 'core' && c <= s.oppEntry * PHASE1.oppStop) {
      actions.push({ type: 'closeOpp', reason: 'Opp −35% stop (15m close)' }); oppClosing = true;
    } else if (s.phase === 'runner' && c < Math.max(bar.h50 ?? 0, s.floor ?? 0)) {
      actions.push({ type: 'closeOpp', reason: 'Runner below max(HMA 50, 0.85 × target price)' }); oppClosing = true;
    }
  }

  if (pyramidOpen && s.pyramid) {
    const mins = [bar.s50, bar.h130].filter((v) => v != null);
    if (oppClosing) actions.push({ type: 'closePyramid', reason: 'with the Opp leg' });
    else if (c <= s.pyramid.price * P.floor) actions.push({ type: 'closePyramid', reason: 'Pyramid 0.72× floor (15m close)' });
    else if (mins.length && c <= Math.min(...mins)) actions.push({ type: 'closePyramid', reason: 'Pyramid close ≤ min(SMA 50, HMA 130)' });
  }

  if (oppOpen && !oppClosing && !s.pyramidDone && !s.pyramid) {
    s.peak = Math.max(s.peak, c);
    if (s.peak >= s.oppEntry * P.rally) s.rallied = true;
    const t = bar.ist.slice(11);
    if (s.rallied && t >= P.from && t <= P.to && ready(bar) && daysBetween(bar.ist.slice(0, 10), s.expiry) >= P.minDte
      && c <= P.cap && c > bar.s50 && bar.h50 > bar.h130 && c >= P.lo * bar.h50 && c <= P.hi * bar.h50 && c > s.oppEntry * P.minGain) {
      actions.push({ type: 'addPyramid', reason: 'Idea B: pullback to HMA 50 after a 25% rally' });
    }
  }
  return { state: s, actions };
}

/** Fixed-price stops on a tick (resting-stop equivalent). */
export function onTick(state, ltp, { oppOpen, pyramidOpen }) {
  const out = [];
  if (oppOpen && state.phase === 'core' && ltp <= state.oppEntry * PHASE1.oppStop) out.push({ type: 'closeOpp', reason: 'Opp −35% stop' });
  if (pyramidOpen && state.pyramid && ltp <= state.pyramid.price * PHASE1.pyramid.floor) out.push({ type: 'closePyramid', reason: 'Pyramid 0.72× stop' });
  return out;
}

/** On expiry day at 15:20 IST: anything still open closes. */
export const expiryExitDue = (state, now) => istOf(now).slice(0, 10) >= state.expiry && istOf(now).slice(11) >= PHASE1.expiryExit;
