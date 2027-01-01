/**
 * Strategy config: the saved, parameterised description of a strategy.
 *
 * One config drives the backtest (Phase 2), the live runner (Phase 3) and the
 * alerts (Phase 5). Only parameters the engine actually honours belong here;
 * adding a field without wiring it into the engine would make backtests lie.
 *
 * Each strategy TYPE has its own settings and engine:
 *   level-touch         Weekly high/mid/low touches with a trend filter.
 *                       DEFAULT_CONFIG reproduces the strategy that used to be
 *                       hard-coded in GiftNiftyBacktest.jsx.
 *   hma-cross-pullback  Fast line crosses the slow line; enter on the first
 *                       pullback to the fast line, re-enter at that touch point;
 *                       stop at the previous trend's swing; target = R x risk.
 */

import { STRATEGY_SETUPS } from './rules/levelTouch.js';
import { PA_SETUP_CATALOGUE, PA_INSTRUMENT_MODES } from './rules/priceActionHma.js';
import { INDICATOR_TYPES } from './indicators.js';

export { PA_SETUP_CATALOGUE, PA_INSTRUMENT_MODES };

export const CONFIG_VERSION = 1;

export { INDICATOR_TYPES };
export const INDICATOR_LABEL = { hma: 'HMA', sma: 'SMA' };

export const TIMEFRAMES = ['minute', '3minute', '5minute', '10minute', '15minute', '30minute', '60minute'];

export const SETUP_CATALOGUE = STRATEGY_SETUPS.map(({ key, name, side }) => ({ key, name, side }));

export const DEFAULT_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  type: 'level-touch',
  instrument: { token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' },
  timeframe: '15minute',
  // Levels = high / mid / low of the previous Wed→Tue week; traded the following week.
  levels: { source: 'weekly-range' },
  // Two trend lines, each an HMA or SMA. Long when both are rising, else short.
  trend: { fastType: 'hma', fastPeriod: 50, slowType: 'hma', slowPeriod: 200 },
  setups: SETUP_CATALOGUE.map((s) => s.key),
  session: { start: '09:15', end: '15:30', exitTime: '15:15' },
  risk: { lots: 1, lotSize: 1 },
  alerts: { touch: true, confirmed: true },
});

export const DEFAULT_CROSS_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  type: 'hma-cross-pullback',
  instrument: { token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' },
  timeframe: '15minute',
  trend: { fastType: 'hma', fastPeriod: 50, slowType: 'hma', slowPeriod: 130 },
  // afterStop: 'exit' = exit at the stop. 'red-candle' = when the stop is breached,
  // hold; exit only if price passes the high (short) / low (long) of the first red
  // (green) candle after the breach - otherwise the trade runs to its target.
  // 'flip' = exit at the stop and immediately flip once into the breakout direction
  // with stop at the original entry and target = targetR x risk.
  // 'reverse-touch' = exit at the stop; no reversal while a trade is open - after the stop
  // the opposite setup is traded at its HMA 50 touch level (an earlier touch counts).
  // targetMode: 'r' = targetR x risk; 'weekly-fib' = prior expiry week H/M/L + 1.68 Fib.
  exits: { targetR: 2, targetMode: 'r', afterStop: 'exit', trailAtTarget: false },
  reentry: true,
  // positions: 'single' = one trade, an opposite entry reverses it. 'both' = one short and
  // one long can be open together, each with its own stop and target.
  positions: 'single',
  // overnight: exit only on stop / target / reversal. intraday: also flat at
  // session.exitTime, no entries until session.start the next day. expiry: carry
  // across sessions and close at the NIFTY weekly expiry 15:30 close.
  holding: 'overnight',
  // Trading hours: trades are placed/exited only in [start, end). The setup and
  // touch points are read from the whole chart (GIFT NIFTY trades ~06:30-02:45).
  session: { start: '09:15', end: '15:30', exitTime: '15:15' },
  risk: { lots: 1, lotSize: 1, minStop: 0, maxStop: 0, sizingMode: 'flat' },
  execution: 'signal',
  instrumentMode: 'index',
  spread: { width: 300, credit: 95 },
  // Which sides are traded. A side that is off starts no setups at all.
  trade: { long: true, short: true },
  // Short-side settings. null = shorts use the same settings as longs (the fields above).
  // Otherwise { trend, exits: { targetR, targetMode, afterStop }, reentry, risk: { minStop, maxStop } }.
  short: null,
  filters: { skipShortBetweenLines: false, skipLongBetweenLines: false },
  alerts: { touch: true },
  // Analysis only: drawn on the trade chart and recorded on each trade (value at
  // entry / exit). It does NOT affect entries or exits.
  overlay: { enabled: true, type: 'sma', period: 50 },
});

export const DEFAULT_PA_HMA_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  type: 'price-action-hma',
  instrument: { token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' },
  timeframe: '15minute',
  trend: { fastType: 'hma', fastPeriod: 50, slowType: 'hma', slowPeriod: 130 },
  overlay: { enabled: true, type: 'sma', period: 50 },
  paSetups: ['trend-pullback', 'bos-breakout', 'liquidity-sweep', 'dual-opt-sma50', 'opt-long-sl-break'],
  pillars: { chopFilter: true, knifeVeto: true, roomToRunGuard: false, climaxCap: true },
  fractalBars: 3,
  maxDte: 5,
  exits: { targetR: 2.2, targetMode: 'r', afterStop: 'flip', trailAtTarget: true },
  holding: 'expiry',
  session: { start: '09:30', entryCutoff: '14:45', end: '15:30', exitTime: '15:15' },
  // 25 hedged lots on Rs 20L Zerodha capital (~Rs 13.6L Zerodha Basket margin, Rs 6.4L free cash buffer; pure 2-leg 300w spread, zero Condor!)
  risk: { lots: 25, lotSize: 65, minStop: 115, maxStop: 220, sizingMode: 'flat' },
  execution: 'nifty50',
  instrumentMode: 'credit-spread',
  spread: { width: 300, credit: 85 },
  trade: { long: true, short: true },
  alerts: { touch: true, confirmed: true },
});

export const STRATEGY_TYPES = [
  { key: 'level-touch', label: 'Weekly Levels', description: 'Trade touches of last week\'s high, mid and low with a trend filter.' },
  { key: 'hma-cross-pullback', label: 'Cross Pullback', description: 'Fast line crosses the slow line; enter on the pullback to the fast line.' },
  { key: 'price-action-hma', label: 'Price Action HMA', description: 'Balanced 5-family Price Action (Value Pullbacks, BOS Breakouts, Liquidity Sweeps, Dual-ATM SMA 50 Mirror, Sold-Option Long Stretch-SL Breakdown) with HMA 50/130 + SMA 50 & Zerodha 2-leg weekly spreads.' },
];
export const DEFAULTS_BY_TYPE = {
  'level-touch': DEFAULT_CONFIG,
  'hma-cross-pullback': DEFAULT_CROSS_CONFIG,
  'price-action-hma': DEFAULT_PA_HMA_CONFIG,
};
export const HOLDING_MODES = ['overnight', 'intraday', 'expiry'];
export const TARGET_MODES = ['r', 'weekly-fib'];
export const STOP_MODES = ['exit', 'red-candle', 'flip', 'reverse-touch'];
export const POSITION_MODES = ['single', 'both'];
export const SIZING_MODES = ['flat', 'two-tier'];
export const EXECUTION_MODES = ['signal', 'nifty50'];
export const INSTRUMENT_MODES = ['index', 'credit-spread', 'regime-switched'];

const clone = (v) => JSON.parse(JSON.stringify(v));
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/**
 * Fill defaults and validate. Returns { config, errors } — errors is an array
 * of { field, message }; config is only safe to use when errors is empty.
 */
export function normalizeConfig(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const type = src.type ?? 'level-touch';
  if (type === 'hma-cross-pullback') return normalizeCrossPullback(src);
  if (type === 'price-action-hma') return normalizePriceActionHma(src);
  if (type !== 'level-touch') {
    return { config: clone(DEFAULT_CONFIG), errors: [{ field: 'type', message: `Unknown strategy type: ${type}` }] };
  }
  return normalizeLevelTouch(src);
}

function checkInstrument(config, err) {
  const token = Number(config.instrument.token);
  if (!isInt(token, 1, Number.MAX_SAFE_INTEGER)) err('instrument.token', 'Instrument token must be a positive whole number');
  config.instrument.token = token;
  config.instrument.symbol = String(config.instrument.symbol || '').trim().toUpperCase();
  if (!config.instrument.symbol) err('instrument.symbol', 'Instrument symbol is required');
  config.instrument.exchange = String(config.instrument.exchange || '').trim().toUpperCase();
  if (!TIMEFRAMES.includes(config.timeframe)) err('timeframe', `Timeframe must be one of ${TIMEFRAMES.join(', ')}`);
}

function checkTrend(config, err) {
  const { fastType, fastPeriod, slowType, slowPeriod } = config.trend;
  if (!INDICATOR_TYPES.includes(fastType)) err('trend.fastType', 'Fast line must be HMA or SMA');
  if (!INDICATOR_TYPES.includes(slowType)) err('trend.slowType', 'Slow line must be HMA or SMA');
  if (!isInt(fastPeriod, 2, 500)) err('trend.fastPeriod', 'Fast line period must be 2–500');
  if (!isInt(slowPeriod, 2, 1000)) err('trend.slowPeriod', 'Slow line period must be 2–1000');
  // Same indicator twice only makes sense with a longer slow line; mixed types may share a period.
  if (fastType === slowType && isInt(fastPeriod, 2, 500) && isInt(slowPeriod, 2, 1000) && fastPeriod >= slowPeriod) {
    err('trend.slowPeriod', 'Slow line period must be longer than the fast one');
  }
}

function checkRisk(config, err, withMinStop = false) {
  if (!isInt(config.risk.lots, 1, 1000)) err('risk.lots', 'Lots must be 1–1000');
  if (!isInt(config.risk.lotSize, 1, 100000)) err('risk.lotSize', 'Lot size must be a positive whole number');
  if (withMinStop && !isInt(config.risk.minStop, 0, 2000)) err('risk.minStop', 'Min stop must be 0–2000 pts');
  if (withMinStop && !isInt(config.risk.maxStop ?? 0, 0, 5000)) err('risk.maxStop', 'Max stop must be 0–5000 pts (0 = no limit)');
  else if (withMinStop) config.risk.maxStop = config.risk.maxStop ?? 0;
  if (withMinStop) {
    config.risk.sizingMode = config.risk.sizingMode ?? 'flat';
    if (!SIZING_MODES.includes(config.risk.sizingMode)) err('risk.sizingMode', 'Sizing mode must be "flat" or "two-tier"');
  }
}

function checkTimes(session, keys, err) {
  let ok = true;
  for (const k of keys) {
    if (typeof session[k] !== 'string' || !HHMM.test(session[k])) { err(`session.${k}`, 'Use HH:MM (24-hour)'); ok = false; }
  }
  return ok;
}

function checkExits(exits, err) {
  const r = Number(exits.targetR);
  if (!Number.isFinite(r) || r < 0.5 || r > 20) err('exits.targetR', 'Target must be 0.5–20 × risk');
  exits.targetR = Math.round(r * 100) / 100;
  if (!TARGET_MODES.includes(exits.targetMode)) err('exits.targetMode', 'Target mode must be "r" or "weekly-fib"');
  if (!STOP_MODES.includes(exits.afterStop)) err('exits.afterStop', 'After the stop must be "exit", "red-candle", "flip" or "reverse-touch"');
  exits.trailAtTarget = !!exits.trailAtTarget;
}

/**
 * Cross Pullback settings for one side: shorts use config.short when set, otherwise the
 * shared fields (which are also the long side's settings).
 */
export function sideConfig(config, side) {
  const own = side === 'short' && config.short ? config.short : null;
  return {
    enabled: config.trade ? config.trade[side] !== false : true,
    trend: own?.trend ?? config.trend,
    exits: own?.exits ?? config.exits,
    reentry: own ? own.reentry : !!config.reentry,
    minStop: (own ? own.risk?.minStop : config.risk?.minStop) || 0,
    maxStop: (own ? own.risk?.maxStop : config.risk?.maxStop) || 0,
    skipBetweenLines: side === 'short' ? !!config.filters?.skipShortBetweenLines : !!config.filters?.skipLongBetweenLines,
  };
}

function normalizeCrossPullback(src) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  const d = DEFAULT_CROSS_CONFIG;
  const config = {
    version: CONFIG_VERSION,
    type: 'hma-cross-pullback',
    instrument: { ...d.instrument, ...(src.instrument || {}) },
    timeframe: src.timeframe ?? d.timeframe,
    trend: { ...d.trend, ...(src.trend || {}) },
    exits: { ...d.exits, ...(src.exits || {}) },
    reentry: src.reentry ?? d.reentry,
    positions: src.positions ?? d.positions,
    holding: src.holding ?? d.holding,
    session: { ...d.session, ...(src.session || {}) },
    risk: { ...d.risk, ...(src.risk || {}) },
    execution: src.execution ?? d.execution,
    instrumentMode: src.instrumentMode ?? d.instrumentMode,
    spread: { ...d.spread, ...(src.spread || {}) },
    trade: { ...d.trade, ...(src.trade || {}) },
    short: null,
    filters: { ...d.filters, ...(src.filters || {}) },
    alerts: { ...d.alerts, ...(src.alerts || {}) },
    overlay: { ...d.overlay, ...(src.overlay || {}) },
  };
  checkInstrument(config, err);
  checkTrend(config, err);
  config.overlay.enabled = !!config.overlay.enabled;
  if (!INDICATOR_TYPES.includes(config.overlay.type)) err('overlay.type', 'Chart line must be SMA or HMA');
  if (!isInt(config.overlay.period, 2, 1000)) err('overlay.period', 'Chart line period must be 2–1000');
  checkExits(config.exits, err);
  if (config.positions == null) config.positions = 'single';
  if (!POSITION_MODES.includes(config.positions)) err('positions', 'Positions must be "single" or "both"');
  config.reentry = !!config.reentry;
  if (!HOLDING_MODES.includes(config.holding)) err('holding', 'Holding must be overnight, intraday, or expiry');
  if (checkTimes(config.session, ['start', 'end', 'exitTime'], err)) {
    const [st, en, ex] = ['start', 'end', 'exitTime'].map((k) => toMinutes(config.session[k]));
    if (st >= en) err('session.end', 'Trading hours must end after they start');
    else if (ex <= st || ex > en) err('session.exitTime', 'Intraday close must be within trading hours');
  }
  checkRisk(config, err, true);
  config.trade = { long: config.trade.long !== false, short: config.trade.short !== false };
  if (!config.trade.long && !config.trade.short) err('trade', 'Trade at least one side');
  if (src.short && typeof src.short === 'object') {
    const s = src.short;
    const short = {
      trend: { ...config.trend, ...(s.trend || {}) },
      exits: { ...config.exits, ...(s.exits || {}) },
      reentry: !!(s.reentry ?? config.reentry),
      risk: { minStop: s.risk?.minStop ?? config.risk.minStop, maxStop: s.risk?.maxStop ?? config.risk.maxStop },
    };
    const serr = (field, message) => err(`short.${field}`, message);
    checkTrend(short, serr);
    checkExits(short.exits, serr);
    if (!isInt(short.risk.minStop, 0, 2000)) serr('risk.minStop', 'Min stop must be 0–2000 pts');
    if (!isInt(short.risk.maxStop, 0, 5000)) serr('risk.maxStop', 'Max stop must be 0–5000 pts (0 = no limit)');
    config.short = short;
  }
  config.filters.skipShortBetweenLines = !!config.filters.skipShortBetweenLines;
  config.filters.skipLongBetweenLines = !!config.filters.skipLongBetweenLines;
  if (!EXECUTION_MODES.includes(config.execution)) err('execution', 'Execution must be "signal" or "nifty50"');
  if (!INSTRUMENT_MODES.includes(config.instrumentMode)) err('instrumentMode', 'Instrument mode must be "index", "credit-spread", or "regime-switched"');
  const w = Number(config.spread.width);
  if (!isInt(w, 50, 1000)) err('spread.width', 'Spread wing width must be 50–1000 pts');
  config.spread.width = w;
  const cr = Number(config.spread.credit);
  if (!Number.isFinite(cr) || cr < 5 || cr > 500) err('spread.credit', 'Assumed credit must be 5–500 pts');
  config.spread.credit = Math.round(cr * 100) / 100;
  config.alerts.touch = !!config.alerts.touch;
  return { config, errors };
}

function normalizePriceActionHma(src) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  const d = DEFAULT_PA_HMA_CONFIG;
  const knownPa = new Set(PA_SETUP_CATALOGUE.map((s) => s.key));
  const rawSetups = Array.isArray(src.paSetups) ? [...new Set(src.paSetups)] : clone(d.paSetups);

  const config = {
    version: CONFIG_VERSION,
    type: 'price-action-hma',
    instrument: { ...d.instrument, ...(src.instrument || {}) },
    timeframe: src.timeframe ?? d.timeframe,
    trend: { ...d.trend, ...(src.trend || {}) },
    overlay: { ...d.overlay, ...(src.overlay || {}) },
    paSetups: rawSetups,
    pillars: {
      chopFilter: Boolean(src.pillars?.chopFilter ?? d.pillars.chopFilter),
      knifeVeto: Boolean(src.pillars?.knifeVeto ?? d.pillars.knifeVeto),
      roomToRunGuard: Boolean(src.pillars?.roomToRunGuard ?? d.pillars.roomToRunGuard),
      climaxCap: Boolean(src.pillars?.climaxCap ?? d.pillars.climaxCap),
    },
    fractalBars: src.fractalBars ?? d.fractalBars,
    maxDte: src.maxDte ?? d.maxDte,
    exits: { ...d.exits, ...(src.exits || {}) },
    holding: src.holding ?? d.holding,
    session: { ...d.session, ...(src.session || {}) },
    risk: { ...d.risk, ...(src.risk || {}) },
    execution: src.execution ?? d.execution,
    instrumentMode: src.instrumentMode ?? d.instrumentMode,
    spread: { ...d.spread, ...(src.spread || {}) },
    trade: { ...d.trade, ...(src.trade || {}) },
    alerts: { ...d.alerts, ...(src.alerts || {}) },
  };

  checkInstrument(config, err);
  checkTrend(config, err);
  config.overlay.enabled = config.overlay.enabled !== false;
  if (!INDICATOR_TYPES.includes(config.overlay.type)) err('overlay.type', 'Compass line must be SMA or HMA');
  if (!isInt(config.overlay.period, 2, 1000)) err('overlay.period', 'Compass line period must be 2–1000');

  const unknown = config.paSetups.filter((k) => !knownPa.has(k));
  if (unknown.length) err('paSetups', `Unknown price-action setups: ${unknown.join(', ')}`);
  if (!config.paSetups.length) err('paSetups', 'Enable at least one price-action setup family');
  config.paSetups = PA_SETUP_CATALOGUE.map((s) => s.key).filter((k) => config.paSetups.includes(k));

  if (!isInt(config.fractalBars, 2, 10)) err('fractalBars', 'Fractal bars must be 2–10');
  if (!isInt(config.maxDte, 1, 14)) err('maxDte', 'Max DTE must be 1–14 days');
  checkExits(config.exits, err);
  if (!HOLDING_MODES.includes(config.holding)) err('holding', 'Holding must be overnight, intraday, or expiry');
  if (checkTimes(config.session, ['start', 'entryCutoff', 'end', 'exitTime'], err)) {
    const [st, cu, en, ex] = ['start', 'entryCutoff', 'end', 'exitTime'].map((k) => toMinutes(config.session[k]));
    if (st >= en) err('session.end', 'Trading hours must end after they start');
    else {
      if (cu < st || cu >= en) err('session.entryCutoff', 'New-entry cutoff must be inside trading hours');
      if (ex <= st || ex > en) err('session.exitTime', 'Exit time must be inside trading hours');
    }
  }
  checkRisk(config, err, true);
  config.trade = { long: config.trade.long !== false, short: config.trade.short !== false };
  if (!config.trade.long && !config.trade.short && !config.paSetups.includes('chop-condor')) {
    err('trade', 'Enable at least longs, shorts, or Dual-Theta-Chop Condor');
  }
  if (!EXECUTION_MODES.includes(config.execution)) err('execution', 'Execution must be "signal" or "nifty50"');
  if (!PA_INSTRUMENT_MODES.includes(config.instrumentMode)) {
    err('instrumentMode', `Instrument mode must be one of ${PA_INSTRUMENT_MODES.join(', ')}`);
  }
  const w = Number(config.spread.width);
  if (!isInt(w, 50, 1000)) err('spread.width', 'Spread wing width must be 50–1000 pts');
  config.spread.width = w;
  const cr = Number(config.spread.credit);
  if (!Number.isFinite(cr) || cr < 5 || cr > 500) err('spread.credit', 'Assumed credit must be 5–500 pts');
  config.spread.credit = Math.round(cr * 100) / 100;
  config.alerts.touch = !!config.alerts.touch;
  config.alerts.confirmed = config.alerts.confirmed !== false;
  return { config, errors };
}

function normalizeLevelTouch(src) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  const d = DEFAULT_CONFIG;

  const config = {
    version: CONFIG_VERSION,
    type: src.type ?? d.type,
    instrument: { ...d.instrument, ...(src.instrument || {}) },
    timeframe: src.timeframe ?? d.timeframe,
    levels: { ...d.levels, ...(src.levels || {}) },
    trend: { ...d.trend, ...(src.trend || {}) },
    setups: Array.isArray(src.setups) ? [...new Set(src.setups)] : clone(d.setups),
    session: { ...d.session, ...(src.session || {}) },
    risk: { ...d.risk, ...(src.risk || {}) },
    alerts: { ...d.alerts, ...(src.alerts || {}) },
  };

  checkInstrument(config, err);
  if (config.levels.source !== 'weekly-range') err('levels.source', 'Only weekly-range levels are supported');
  checkTrend(config, err);

  const known = new Set(SETUP_CATALOGUE.map((s) => s.key));
  const unknown = config.setups.filter((k) => !known.has(k));
  if (unknown.length) err('setups', `Unknown setups: ${unknown.join(', ')}`);
  if (!config.setups.length) err('setups', 'Pick at least one setup');
  // Keep catalogue order so configs compare and display consistently.
  config.setups = SETUP_CATALOGUE.map((s) => s.key).filter((k) => config.setups.includes(k));

  const { start, end, exitTime } = config.session;
  for (const [k, v] of Object.entries({ start, end, exitTime })) {
    if (typeof v !== 'string' || !HHMM.test(v)) err(`session.${k}`, 'Use HH:MM (24-hour)');
  }
  if ([start, end, exitTime].every((v) => typeof v === 'string' && HHMM.test(v))) {
    if (toMinutes(start) >= toMinutes(end)) err('session.end', 'Session must end after it starts');
    if (toMinutes(exitTime) < toMinutes(start) || toMinutes(exitTime) > toMinutes(end)) {
      err('session.exitTime', 'Exit time must be inside the session');
    }
  }

  checkRisk(config, err);

  config.alerts.touch = !!config.alerts.touch;
  config.alerts.confirmed = !!config.alerts.confirmed;

  return { config, errors };
}

/** "HMA 50/200" when both lines share a type, else "HMA 50 + SMA 200". */
export function describeTrend(t) {
  const f = INDICATOR_LABEL[t.fastType || 'hma'];
  const s = INDICATOR_LABEL[t.slowType || 'hma'];
  return f === s ? `${f} ${t.fastPeriod}/${t.slowPeriod}` : `${f} ${t.fastPeriod} + ${s} ${t.slowPeriod}`;
}

/** Human summary for list rows, e.g. "GIFTNIFTY · 15m · HMA 50/200 · 6 setups". */
export function describeConfig(c) {
  const tf = c.timeframe === 'minute' ? '1m' : c.timeframe.replace('minute', 'm');
  if (c.type === 'price-action-hma') {
    const ma = `${INDICATOR_LABEL[c.overlay?.type || 'sma']} ${c.overlay?.period || 50}`;
    const modeTag = {
      index: 'Index',
      'credit-spread': `${c.spread?.width || 300}w Credit Spread`,
      'condor-adjusted': `${c.spread?.width || 300}w Spread + Condor`,
      'ironfly-defend': `${c.spread?.width || 300}w Spread + Iron Fly`,
      'adaptive-hedged': 'Adaptive Hedged',
    }[c.instrumentMode] || c.instrumentMode;
    const execTag = c.execution === 'nifty50' ? ' · on NIFTY 50' : '';
    const dteTag = c.instrumentMode !== 'index' && c.maxDte ? ` · DTE ≤ ${c.maxDte}d` : '';
    const flipTag = c.exits?.afterStop === 'flip' ? ' · guarded flip' : '';
    return `${c.instrument.symbol} · ${tf} · PA (${describeTrend(c.trend)} + ${ma}) · ${c.paSetups?.length || 0} families · ${modeTag}${flipTag}${dteTag}${execTag} · ${c.holding}`;
  }
  if (c.type === 'hma-cross-pullback') {
    const rules = (exits, risk) => {
      const targetTag = exits.targetMode === 'weekly-fib' ? 'weekly fib' : `${exits.targetR}R`;
      const stopTag = { 'red-candle': ' · red-candle stop', flip: ' · flip on stop', 'reverse-touch': ' · reverse on next touch' }[exits.afterStop] || '';
      const minTag = risk?.minStop > 0 ? ` · min SL ${risk.minStop}` : '';
      const maxTag = risk?.maxStop > 0 ? ` · max SL ${risk.maxStop}` : '';
      const trailTag = exits.trailAtTarget ? ' · trail BE at target' : '';
      return `${targetTag}${stopTag}${minTag}${maxTag}${trailTag}`;
    };
    const posTag = c.positions === 'both' ? ' · long + short together' : '';
    const filterTag = (c.filters?.skipShortBetweenLines ? ' · skip short between lines' : '') + (c.filters?.skipLongBetweenLines ? ' · skip long between lines' : '');
    const sideTag = c.trade?.long === false ? ' · shorts only' : c.trade?.short === false ? ' · longs only' : '';
    const sizeTag = c.risk?.sizingMode === 'two-tier' ? ' · 2-tier sizing' : '';
    const execTag = c.execution === 'nifty50' ? ' · on NIFTY 50' : '';
    const instTag = c.instrumentMode === 'credit-spread'
      ? ` · ${c.spread?.width || 300}w credit spread`
      : c.instrumentMode === 'regime-switched'
        ? ` · regime-switched (${c.spread?.width || 300}w)`
        : '';
    const main = `${describeTrend(c.trend)} cross · ${rules(c.exits, c.risk)}`;
    const trend = c.short && c.trade?.short !== false
      ? `${c.trade?.long === false ? '' : `long ${main} · `}short ${describeTrend(c.short.trend)} cross · ${rules(c.short.exits, c.short.risk)}`
      : main;
    return `${c.instrument.symbol} · ${tf} · ${trend}${posTag}${filterTag}${sideTag}${sizeTag}${execTag}${instTag} · ${c.holding}`;
  }
  return `${c.instrument.symbol} · ${tf} · ${describeTrend(c.trend)} · ${c.setups.length} setup${c.setups.length === 1 ? '' : 's'}`;
}
