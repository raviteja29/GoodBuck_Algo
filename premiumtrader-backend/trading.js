// Phase 3 (D): trading the live signals as NIFTY 300-wide credit spreads.
//
// The signal comes from GIFT NIFTY (the live engine, live.js); the order goes on
// NIFTY 50 options:
//   short signal → bear call spread: sell the nearest-50 CE, buy CE + width
//   long  signal → bull put spread:  sell the nearest-50 PE, buy PE − width
// Entry: the BUY leg first, then the SELL leg (margin benefit, never naked).
// Exit:  buy back the SOLD leg first, then sell the BOUGHT leg.
//
// What to hold is decided by the strategy itself: the live engine reports the
// strategy's open trades (at each candle close, and on a tick at a watched level
// as if the candle closed there). reconcile() compares them with our spread
// positions: a new strategy trade opens a spread, a spread whose trade has ended
// is closed. Flips, reversals and restarts all fall out of that comparison.
//
// Triggers (price alerts with a spread action, alerts.js) open a spread
// automatically when their level is reached: credit or debit, bullish or
// bearish, 300 wide, strikes from NIFTY 50 at that moment.
//   credit bullish → sell PE ATM, buy PE ATM − 300   credit bearish → sell CE ATM, buy CE ATM + 300
//   debit  bullish → buy  CE ATM, sell CE ATM + 300   debit  bearish → buy PE ATM, sell PE ATM − 300
//
// Modes per strategy: 'alerts' (nothing), 'confirm' (ask with a button on
// Telegram / desktop / Live screen), 'auto'. Paper mode (default) fills at the
// option's last price and places no orders. Real orders need a Kite static IP
// (since 1 Apr 2026); KITE_ORDER_PROXY routes only order calls through a proxy.

import express from 'express';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { getMeta, setMeta } from './db/index.js';
import { loadKiteSession } from './kiteSession.js';
import { requireSession, listStrategies, getStrategy } from './strategies.js';
import { notifyChannels, nseOpen } from './alerts.js';
import { validateExits, checkExits, positionNow, exitTokens, ruleText } from './exits.js';
import { escapeHtml } from './telegram.js';
import { checkActionSignature } from './push.js';
import * as P1 from './phase1.js';
import { passesSoldOptionDecayGate, evaluateSoldOptionHlmLifecycle } from './strategy/rules/priceActionHma.js';
import { computeHMASeries } from './strategy/indicators.js';

export const NIFTY_TOKEN = 256265;
export const SPREAD_WIDTH = 300;
export const SPREAD_KINDS = ['credit', 'debit'];
export const BIASES = { bullish: 'long', bearish: 'short' };
export const MODES = ['alerts', 'confirm', 'auto'];
const SETTINGS_KEY = 'trading_settings';
const PREFS_KEY = 'trading_strategies';
export const DEFAULT_SETTINGS = Object.freeze({
  live: false,          // false = paper (no orders)
  stopped: false,       // "Stop new trades": no new entries (exits still run)
  maxLots: 2,           // all open spreads together
  dailyLossLimit: 20000, // ₹ realised today; past it, no new entries today
  bufferPct: 0.5,       // limit price = LTP ± this %
  maxChasePct: 1,       // never move the limit more than this % from the first price
});
// package: 'spread' = one 300W credit spread per signal (lots = spread lots);
//          'phase1' = the backtested Strategy #4 + Idea B package (phase1.js; lots = units of 3 + 1).
export const PACKAGES = ['spread', 'phase1'];
const DEFAULT_PREFS = { mode: 'alerts', lots: 1, package: 'spread' };
const CONFIRM_TTL_MS = 15 * 60000;
const FILL_WAIT_MS = 10000;
const REPRICES = 3;
const LEG_ATTEMPTS = 3;
const IST_MS = 330 * 60000;
const OPEN_STATES = ['opening', 'open', 'partial', 'closing'];
const EXIT_RETRY_MS = 30000; // after a failed close on an exit rule, wait before trying again

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (v) => Math.round(v * 100) / 100;
const tickUp = (p) => Math.ceil(p * 20 - 1e-9) / 20;     // NIFTY options tick 0.05
const tickDown = (p) => Math.floor(p * 20 + 1e-9) / 20;
const todayIST = (now) => new Date(now + IST_MS).toISOString().slice(0, 10);
const isoDay = (v) => (v instanceof Date ? new Date(v.getTime() + IST_MS).toISOString().slice(0, 10) : String(v).slice(0, 10));
const num = (v) => (Number.isFinite(v) ? v.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '-');
const rupees = (v) => (Number.isFinite(v) ? `₹${Math.round(v).toLocaleString('en-IN')}` : '-');
const SIDE = { short: 'Short', long: 'Long' };

// ---------- settings ----------

export function tradingSettings(db) {
  return { ...DEFAULT_SETTINGS, ...(getMeta(db, SETTINGS_KEY) || {}) };
}

export function saveTradingSettings(db, patch) {
  const cur = tradingSettings(db);
  const next = { ...cur };
  const errors = [];
  if ('live' in patch) next.live = !!patch.live;
  if ('stopped' in patch) next.stopped = !!patch.stopped;
  const posNum = (k, min, max) => {
    if (!(k in patch)) return;
    const v = Number(patch[k]);
    if (!Number.isFinite(v) || v < min || v > max) errors.push({ field: k, message: `${k} must be between ${min} and ${max}` });
    else next[k] = v;
  };
  posNum('maxLots', 1, 100);
  posNum('dailyLossLimit', 0, 10000000);
  posNum('bufferPct', 0, 5);
  posNum('maxChasePct', 0, 10);
  if (errors.length) { const e = new Error(errors[0].message); e.status = 400; e.errors = errors; throw e; }
  setMeta(db, SETTINGS_KEY, next);
  return next;
}

export function strategyPrefs(db, id) {
  const all = getMeta(db, PREFS_KEY) || {};
  return { ...DEFAULT_PREFS, ...(all[id] || {}) };
}

export function saveStrategyPrefs(db, id, patch, now = Date.now()) {
  const all = getMeta(db, PREFS_KEY) || {};
  const cur = { ...DEFAULT_PREFS, ...(all[id] || {}) };
  const next = { ...cur };
  if ('mode' in patch) {
    if (!MODES.includes(patch.mode)) { const e = new Error('Mode must be alerts, confirm or auto'); e.status = 400; throw e; }
    next.mode = patch.mode;
    // Only trades the strategy enters from now on are traded (not one already running).
    if (patch.mode !== cur.mode) next.since = now;
  }
  if ('package' in patch) {
    if (!PACKAGES.includes(patch.package)) { const e = new Error('Package must be spread or phase1'); e.status = 400; throw e; }
    next.package = patch.package;
  }
  if ('lots' in patch) {
    const lots = Number(patch.lots);
    if (!Number.isInteger(lots) || lots < 1 || lots > 100) { const e = new Error('Lots must be a whole number from 1 to 100'); e.status = 400; throw e; }
    next.lots = lots;
  }
  all[id] = next;
  setMeta(db, PREFS_KEY, all);
  return next;
}

// ---------- positions ----------

const J = (v) => (v == null ? null : JSON.stringify(v));
const P = (v) => (v == null ? null : JSON.parse(v));
const rowToPosition = (r) => r && ({
  id: r.id, strategyId: r.strategy_id, mode: r.mode, side: r.side, signalTs: r.signal_ts, status: r.status,
  optionType: r.option_type, shortStrike: r.short_strike, longStrike: r.long_strike, expiry: r.expiry,
  lots: r.lots, qty: r.qty, legs: P(r.legs) || [], pnl: r.pnl, exitReason: r.exit_reason, error: r.error,
  exitRequestedAt: r.exit_requested_at, expiresAt: r.expires_at, openedAt: r.opened_at, closedAt: r.closed_at,
  createdAt: r.created_at, updatedAt: r.updated_at, plan: P(r.plan),
  triggerId: r.trigger_id, kind: r.kind || 'credit', exits: P(r.exits), margin: r.margin,
});
export const getPosition = (db, id) => rowToPosition(db.prepare('SELECT * FROM trade_positions WHERE id = ?').get(id));
function patchPosition(db, id, fields, now = Date.now()) {
  const map = { status: 'status', legs: 'legs', pnl: 'pnl', exitReason: 'exit_reason', error: 'error', exitRequestedAt: 'exit_requested_at', openedAt: 'opened_at', closedAt: 'closed_at', optionType: 'option_type', shortStrike: 'short_strike', longStrike: 'long_strike', expiry: 'expiry', qty: 'qty', lots: 'lots', mode: 'mode', plan: 'plan', exits: 'exits', margin: 'margin' };
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${map[k]} = ?`);
    vals.push(k === 'legs' || k === 'plan' || k === 'exits' ? J(v) : v);
  }
  db.prepare(`UPDATE trade_positions SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...vals, now, id);
  return getPosition(db, id);
}

export function listPositions(db, { since = 0, limit = 100 } = {}) {
  return db.prepare(`SELECT * FROM trade_positions WHERE status IN ('awaiting','opening','open','partial','closing') OR updated_at >= ?
    ORDER BY created_at DESC LIMIT ?`).all(since, limit).map(rowToPosition);
}

/** Realised P&L (₹) of spreads closed today (IST). */
export function realisedToday(db, now = Date.now()) {
  const day = todayIST(now);
  const from = Date.parse(`${day}T00:00:00+05:30`);
  return db.prepare("SELECT COALESCE(SUM(pnl), 0) AS p FROM trade_positions WHERE closed_at >= ? AND status = 'closed'").get(from).p;
}

export const isPackage = (pos) => pos?.plan?.package === 'phase1';
/** Lots open now. A package counts its open legs (spread lots once, not per leg; Opp; pyramid). */
const openLots = (db) => db.prepare(`SELECT * FROM trade_positions WHERE status IN (${OPEN_STATES.map(() => '?').join(',')})`).all(...OPEN_STATES).map(rowToPosition)
  .reduce((n, p) => n + (isPackage(p) && p.legs.some((l) => l.lots) ? p.legs.filter((l) => l.group !== 'hedge' && l.entry && !l.exit).reduce((k, l) => k + l.lots, 0) : p.lots), 0);

// ---------- the spread ----------

/**
 * Strikes and contracts: ATM (nearest 50) from NIFTY 50, the other leg ± width,
 * this week's expiry (next week's on expiry day). shortStrike is the SOLD strike,
 * longStrike the BOUGHT one.
 *   credit: sell ATM, buy further out (short side: CE above; long side: PE below)
 *   debit:  buy ATM, sell further out (long side: CE above; short side: PE below)
 */
export function planSpread({ side, kind = 'credit', niftyLtp, width = SPREAD_WIDTH, shortOffset = 0, lots = 1, instruments, now = Date.now() }) {
  if (!Number.isFinite(niftyLtp)) throw new Error('No NIFTY 50 price yet');
  const atm = Math.round(niftyLtp / 50) * 50;
  const credit = kind !== 'debit';
  const optionType = (side === 'short') === credit ? 'CE' : 'PE';
  const baseShort = credit
    ? (optionType === 'CE' ? atm + shortOffset : atm - shortOffset)
    : atm;
  const out = optionType === 'CE' ? baseShort + width : baseShort - width;
  const shortStrike = credit ? baseShort : out;
  const longStrike = credit ? out : baseShort;
  const today = todayIST(now);
  const opts = (instruments || []).filter((i) => i.exchange === 'NFO' && i.name === 'NIFTY' && i.instrument_type === optionType);
  const expiries = [...new Set(opts.map((i) => isoDay(i.expiry)))].filter((e) => e > today).sort();
  const expiry = expiries[0];
  if (!expiry) throw new Error('No NIFTY option expiry found');
  const find = (strike) => {
    const i = opts.find((o) => isoDay(o.expiry) === expiry && Number(o.strike) === strike);
    if (!i) throw new Error(`NIFTY ${expiry} ${strike} ${optionType} not found`);
    return { token: Number(i.instrument_token), symbol: i.tradingsymbol, lotSize: Number(i.lot_size) || 1 };
  };
  const sell = find(shortStrike);
  const buy = find(longStrike);
  const qty = lots * sell.lotSize;
  return {
    side, kind: credit ? 'credit' : 'debit', width, optionType, shortStrike, longStrike, expiry, lots, qty, niftyLtp,
    legs: [
      { role: 'buy', strike: longStrike, symbol: buy.symbol, token: buy.token, qty },
      { role: 'sell', strike: shortStrike, symbol: sell.symbol, token: sell.token, qty },
    ],
  };
}

export const spreadText = (p) => (p.kind === 'debit'
  ? `Buy ${p.longStrike} ${p.optionType} / Sell ${p.shortStrike} ${p.optionType}`
  : `Sell ${p.shortStrike} ${p.optionType} / Buy ${p.longStrike} ${p.optionType}`);

/**
 * Risk and reward of a spread at given leg prices (per unit, and ₹ for qty).
 * credit: net = sell − buy received; max profit = net, max loss = width − net.
 * debit:  net = buy − sell paid;     max profit = width − net, max loss = net.
 * rr = max profit ÷ max loss. breakeven: on the ATM side by net.
 */
export function spreadMetrics({ kind = 'credit', optionType, shortStrike, longStrike, buyPrice, sellPrice, qty = 1 }) {
  if (!Number.isFinite(buyPrice) || !Number.isFinite(sellPrice)) return null;
  const width = Math.abs(shortStrike - longStrike);
  const credit = kind !== 'debit';
  const net = r2(credit ? sellPrice - buyPrice : buyPrice - sellPrice);
  const maxProfit = r2(credit ? net : width - net);
  const maxLoss = r2(credit ? width - net : net);
  const atm = credit ? shortStrike : longStrike;
  const breakeven = r2(optionType === 'CE' ? atm + net : atm - net);
  return {
    net, width, maxProfit, maxLoss, breakeven,
    rr: maxLoss > 0 ? r2(maxProfit / maxLoss) : null,
    maxProfitRs: r2(maxProfit * qty), maxLossRs: r2(maxLoss * qty),
  };
}

/** ₹ P&L of a spread from its legs' fill prices (exit prices, or `marks` for open legs). */
export function spreadPnl(legs, marks = {}) {
  let total = 0;
  for (const l of legs) {
    const entry = l.entry?.price;
    const exit = l.exit?.price ?? marks[l.token];
    if (!Number.isFinite(entry) || !Number.isFinite(exit)) return null;
    total += (l.role === 'buy' ? exit - entry : entry - exit) * (l.entry.qty ?? l.qty);
  }
  return r2(total);
}

// ---------- order execution ----------

/** Paper: fill at the last price. */
export function paperBroker({ ltp }) {
  return {
    paper: true,
    async fill(leg, txn) {
      const p = (await ltp([leg]))[leg.token];
      if (!Number.isFinite(p)) throw new Error(`No price for ${leg.symbol}`);
      return { orderId: `paper-${randomUUID().slice(0, 8)}`, price: p, qty: leg.qty, txn };
    },
  };
}

/**
 * Real orders on Kite: LIMIT at LTP ± buffer, re-priced every 10 s (never more
 * than maxChase from the first price), cancelled after REPRICES tries.
 * kc: KiteConnect whose order calls go out through the static IP.
 */
export function kiteBroker({ kc, ltp, settings, tag, wait = sleep, waitMs = FILL_WAIT_MS }) {
  const priceFor = (txn, p, first) => {
    const buf = settings.bufferPct / 100;
    const chase = settings.maxChasePct / 100;
    return txn === 'BUY' ? tickUp(Math.min(p * (1 + buf), first * (1 + chase))) : tickDown(Math.max(p * (1 - buf), first * (1 - chase)));
  };
  async function waitFill(orderId) {
    const steps = Math.max(1, Math.round(waitMs / 1000));
    for (let i = 0; i < steps; i += 1) {
      await wait(waitMs / steps);
      const h = await kc.getOrderHistory(orderId);
      const last = h?.[h.length - 1];
      if (last?.status === 'COMPLETE') return { done: true, price: Number(last.average_price), qty: Number(last.filled_quantity) };
      if (last?.status === 'REJECTED' || last?.status === 'CANCELLED') return { done: false, dead: true, reason: last.status_message || last.status, filled: Number(last.filled_quantity) || 0, price: Number(last.average_price) || null };
    }
    return { done: false };
  }
  return {
    paper: false,
    async fill(leg, txn) {
      const first = (await ltp([leg]))[leg.token];
      if (!Number.isFinite(first)) throw new Error(`No price for ${leg.symbol}`);
      const { order_id: orderId } = await kc.placeOrder('regular', {
        exchange: 'NFO', tradingsymbol: leg.symbol, transaction_type: txn, quantity: leg.qty,
        product: 'NRML', order_type: 'LIMIT', price: priceFor(txn, first, first), validity: 'DAY', tag,
      });
      for (let k = 0; k <= REPRICES; k += 1) {
        const r = await waitFill(orderId);
        if (r.done) return { orderId, price: r.price, qty: r.qty, txn };
        if (r.dead) {
          if (r.filled > 0) return { orderId, price: r.price, qty: r.filled, txn, partial: true };
          throw new Error(`${leg.symbol} ${txn}: ${r.reason}`);
        }
        if (k === REPRICES) break;
        const p = (await ltp([leg]))[leg.token];
        if (Number.isFinite(p)) await kc.modifyOrder('regular', orderId, { order_type: 'LIMIT', price: priceFor(txn, p, first), quantity: leg.qty });
      }
      await kc.cancelOrder('regular', orderId).catch(() => {});
      const h = await kc.getOrderHistory(orderId).catch(() => []);
      const last = h?.[h.length - 1];
      const filled = Number(last?.filled_quantity) || 0;
      if (filled > 0) return { orderId, price: Number(last.average_price), qty: filled, txn, partial: true };
      throw new Error(`${leg.symbol} ${txn}: not filled within ${settings.maxChasePct}% of ${num(first)}`);
    },
  };
}

// ---------- trader ----------

/**
 * @param deps
 *   kiteFor(token, { orders }) → KiteConnect (orders: through KITE_ORDER_PROXY)
 *   loadInstruments() → Kite instrument list
 *   quote(token) → { ltp } from the live feed (NIFTY 50)
 *   telegram, push   delivery
 *   brokerFor(settings, session) (tests)
 */
export function createTrader(db, { kiteFor = null, loadInstruments = null, quote = () => ({}), telegram = null, push = null, brokerFor = null, fetchBars = null, manageEveryMs = 60000, log = console, now: clock = () => Date.now() } = {}) {
  const queues = new Map(); // strategy id → promise chain (one action at a time per strategy)
  const serial = (id, fn) => {
    const prev = queues.get(id) || Promise.resolve();
    const next = prev.then(fn, fn);
    queues.set(id, next.catch(() => {}));
    return next;
  };

  const notify = (html, text, { title, action = null, buttons = null, tag = 'trade' } = {}) => notifyChannels(
    { telegram: telegram && { send: (t, o) => telegram.send(t, { ...o, buttons }) }, push },
    html, { title, body: text, tag, url: '/#triggers', action },
  ).then((r) => { if (r.error) log.warn?.(`[TRADE] ${r.error}`); return r; });

  const sourceName = (pos) => (pos.triggerId
    ? db.prepare('SELECT name FROM alerts WHERE id = ?').get(pos.triggerId)?.name || 'Trigger'
    : getStrategy(db, pos.strategyId)?.name || 'Strategy');
  const queueKey = (pos) => (pos.triggerId ? `trigger:${pos.triggerId}` : pos.strategyId);

  async function ltpOf(legs) {
    const session = loadKiteSession(db, clock());
    if (!session) throw new Error('Kite is not logged in');
    const kc = kiteFor(session.access_token);
    const keys = legs.map((l) => `NFO:${l.symbol}`);
    const r = await kc.getLTP(keys);
    return Object.fromEntries(legs.map((l) => [l.token, Number(r?.[`NFO:${l.symbol}`]?.last_price)]));
  }

  function broker(settings) {
    const session = loadKiteSession(db, clock());
    if (brokerFor) return brokerFor(settings, session);
    if (!settings.live) return paperBroker({ ltp: ltpOf });
    if (!session) throw new Error('Kite is not logged in');
    return kiteBroker({ kc: kiteFor(session.access_token, { orders: true }), ltp: ltpOf, settings, tag: 'GoodBuck' });
  }

  async function niftyLtp() {
    const q = quote(NIFTY_TOKEN);
    if (Number.isFinite(q?.ltp) && clock() - (q.ts || 0) < 120000) return q.ltp;
    const session = loadKiteSession(db, clock());
    if (!session) throw new Error('Kite is not logged in');
    const r = await kiteFor(session.access_token).getLTP(['NSE:NIFTY 50']);
    return Number(r?.['NSE:NIFTY 50']?.last_price);
  }

  /** Why a new spread can't be opened now, or null. */
  function blockedReason(lots, settings = tradingSettings(db), now = clock()) {
    if (settings.stopped) return 'Trading is stopped (Stop new trades is on)';
    if (!loadKiteSession(db, now)) return 'Kite is not logged in';
    if (openLots(db) + lots > settings.maxLots) return `Max lots ${settings.maxLots} reached`;
    if (settings.dailyLossLimit > 0 && realisedToday(db, now) <= -settings.dailyLossLimit) return `Daily loss limit ${rupees(settings.dailyLossLimit)} reached`;
    return null;
  }

  async function openSpread(posId) {
    const now = clock();
    let pos = getPosition(db, posId);
    if (!pos || !['awaiting', 'planned'].includes(pos.status)) return pos;
    if (isPackage(pos)) return openPackage(pos);
    const settings = tradingSettings(db);
    const s = { name: sourceName(pos) };
    const strat = pos.triggerId ? null : getStrategy(db, pos.strategyId);
    const isPaHma = strat?.config?.type === 'price-action-hma';
    const width = pos.triggerId ? SPREAD_WIDTH : strat?.config?.spread?.width || SPREAD_WIDTH;
    const shortOffset = isPaHma ? 50 : 0;
    const why = blockedReason(pos.lots, settings, now);
    if (why) {
      pos = patchPosition(db, posId, { status: 'skipped', error: why }, now);
      await notify(`<b>${escapeHtml(s.name)}</b> · ${SIDE[pos.side]} spread not placed\n${escapeHtml(why)}`, `${SIDE[pos.side]} spread not placed: ${why}`, { title: 'Spread not placed' });
      return pos;
    }
    if (isPaHma && P1.isOpeningBar(pos.signalTs)) {
      const msg = 'Entry on the 09:15 opening bar (skipped per Option B rule)';
      pos = patchPosition(db, posId, { status: 'skipped', error: msg }, now);
      await notify(`<b>${escapeHtml(s.name)}</b> · ${SIDE[pos.side]} spread not placed\n${escapeHtml(msg)}`, `${SIDE[pos.side]} spread not placed: ${msg}`, { title: 'Spread not placed' });
      return pos;
    }
    let plan;
    try {
      plan = planSpread({ side: pos.side, kind: pos.kind, niftyLtp: await niftyLtp(), width, shortOffset, lots: pos.lots, instruments: await loadInstruments(), now });
    } catch (e) {
      pos = patchPosition(db, posId, { status: 'failed', error: e.message }, now);
      await notify(`<b>${escapeHtml(s.name)}</b> · spread not placed\n${escapeHtml(e.message)}`, `Spread not placed: ${e.message}`, { title: 'Spread not placed' });
      return pos;
    }
    let paMeta = null;
    if (isPaHma) {
      const dte = P1.daysBetween(todayIST(now), plan.expiry);
      const maxDte = strat.config.maxDte ?? 5;
      if (dte > maxDte) {
        const msg = `DTE ${dte}d > maxDte ${maxDte}d weekly theta window`;
        pos = patchPosition(db, posId, { status: 'skipped', optionType: plan.optionType, shortStrike: plan.shortStrike, longStrike: plan.longStrike, expiry: plan.expiry, error: msg }, now);
        await notify(`<b>${escapeHtml(s.name)}</b> · ${SIDE[pos.side]} spread skipped\n${escapeHtml(msg)}`, `Spread skipped: ${msg}`, { title: 'Spread skipped' });
        return pos;
      }
      if (fetchBars || kiteFor) {
        try {
          const rawOpt = await barsFor(plan.legs[1].token, now, 16);
          const upTo = P1.lastClosedBar(now, 0);
          const optBars = P1.optionBars(rawOpt).filter((b) => b.ts <= upTo);
          if (optBars.length >= 50) {
            const gate = passesSoldOptionDecayGate(optBars, optBars.length - 1, { expiryDate: plan.expiry });
            if (!gate.ok) {
              const msg = `E1 / HLM-D Sold-Option Gate vetoed ${plan.legs[1].symbol} (${gate.reason}: close ${num(gate.close)}, SMA50 ${num(gate.sma50)})`;
              pos = patchPosition(db, posId, { status: 'skipped', optionType: plan.optionType, shortStrike: plan.shortStrike, longStrike: plan.longStrike, expiry: plan.expiry, error: msg }, now);
              await notify(`<b>${escapeHtml(s.name)}</b> · ${SIDE[pos.side]} spread vetoed\n${escapeHtml(msg)}`, `Spread vetoed: ${msg}`, { title: 'Spread vetoed' });
              return pos;
            }
            paMeta = {
              paHma: true,
              dte,
              flipped: !!pos.plan?.flipped,
              prevWeekFib: gate.prevWeekFib || null,
              lastBarTs: optBars.at(-1)?.ts ?? 0,
            };
          }
        } catch (e) {
          log.warn?.(`[TRADE] PA option gate fetch (${plan.legs[1].symbol}): ${e.message}`);
        }
      }
      try {
        const qt = await ltpOf(plan.legs);
        const estCred = (qt[plan.legs[1].token] ?? 0) - (qt[plan.legs[0].token] ?? 0);
        if (Number.isFinite(estCred) && estCred > 0 && estCred < 24) {
          const msg = `Spread credit ₹${num(r2(estCred))} < ₹24 minimum floor`;
          pos = patchPosition(db, posId, { status: 'skipped', optionType: plan.optionType, shortStrike: plan.shortStrike, longStrike: plan.longStrike, expiry: plan.expiry, error: msg }, now);
          await notify(`<b>${escapeHtml(s.name)}</b> · ${SIDE[pos.side]} spread skipped\n${escapeHtml(msg)}`, `Spread skipped: ${msg}`, { title: 'Spread skipped' });
          return pos;
        }
      } catch { /* broker fill will enforce real prices */ }
      if (!paMeta) paMeta = { paHma: true, dte, flipped: !!pos.plan?.flipped, prevWeekFib: null, lastBarTs: 0 };
    }
    const mode = settings.live ? 'live' : 'paper';
    pos = patchPosition(db, posId, { status: 'opening', mode, optionType: plan.optionType, shortStrike: plan.shortStrike, longStrike: plan.longStrike, expiry: plan.expiry, qty: plan.qty, legs: plan.legs, plan: { niftyLtp: plan.niftyLtp, ...(paMeta || {}) } }, now);
    const b = broker(settings);
    const legs = plan.legs.map((l) => ({ ...l }));
    // 1. Buy leg first.
    try {
      legs[0].entry = await b.fill(legs[0], 'BUY');
    } catch (e) {
      pos = patchPosition(db, posId, { status: 'failed', legs, error: `Buy leg: ${e.message}` }, clock());
      await notify(`<b>${escapeHtml(s.name)}</b> · ${SIDE[pos.side]} spread not placed\nBuy leg ${escapeHtml(legs[0].symbol)}: ${escapeHtml(e.message)}`, `Spread not placed. Buy leg ${legs[0].symbol}: ${e.message}`, { title: 'Spread not placed' });
      return pos;
    }
    if (legs[0].entry.partial) legs[1].qty = legs[0].entry.qty; // sell only what is covered
    // 2. Sell leg, up to 3 attempts.
    let lastErr = null;
    for (let a = 0; a < LEG_ATTEMPTS && !legs[1].entry; a += 1) {
      try { legs[1].entry = await b.fill(legs[1], 'SELL'); } catch (e) { lastErr = e; }
    }
    if (!legs[1].entry) {
      pos = patchPosition(db, posId, { status: 'partial', legs, error: `Sell leg: ${lastErr?.message}` }, clock());
      await notify(`⚠️ <b>${escapeHtml(s.name)}</b> · sell leg NOT placed\nBought ${escapeHtml(legs[0].symbol)} × ${legs[0].entry.qty} @ ${num(legs[0].entry.price)}; selling ${escapeHtml(legs[1].symbol)} failed ${LEG_ATTEMPTS} times: ${escapeHtml(lastErr?.message || '')}\nThe bought leg is open. Check Kite.`, `Sell leg not placed: ${lastErr?.message}. The bought leg ${legs[0].symbol} is open.`, { title: 'Sell leg failed' });
      return pos;
    }
    const entryCredit = r2((legs[1].entry.price ?? 0) - (legs[0].entry.price ?? 0));
    const nextPlan = pos.plan?.paHma ? { ...pos.plan, entryCredit, openedBarTs: P1.lastClosedBar(clock(), 0) } : pos.plan;
    pos = patchPosition(db, posId, { status: 'open', legs, openedAt: clock(), error: null, plan: nextPlan }, clock());
    const margin = await marginFor(legs);
    if (margin) pos = patchPosition(db, posId, { margin }, clock());
    refreshWatch();
    const m = spreadMetrics({ ...plan, buyPrice: legs[0].entry.price, sellPrice: legs[1].entry.price, qty: legs[1].entry.qty });
    const netWord = plan.kind === 'debit' ? 'Debit' : 'Credit';
    await notify(
      `${mode === 'paper' ? '📝 <b>Paper</b> · ' : '🟢 '}<b>${escapeHtml(s.name)}</b> · ${plan.kind} spread placed\n${escapeHtml(spreadText(plan))} · ${plan.expiry}\n${legs.map((l) => `${l.role === 'buy' ? 'Bought' : 'Sold'} ${escapeHtml(l.symbol)} × ${l.entry.qty} @ ${num(l.entry.price)}`).join('\n')}\n${netWord} ${num(m.net)} pts · max profit ${rupees(m.maxProfitRs)} · max loss ${rupees(m.maxLossRs)} · R:R ${num(m.rr)} · NIFTY ${num(plan.niftyLtp)}`,
      `${mode === 'paper' ? 'Paper: ' : ''}${spreadText(plan)} ${plan.expiry} placed. ${netWord} ${num(m.net)} pts, R:R ${num(m.rr)}.`,
      { title: `${s.name}: spread placed` },
    );
    if (pos.exits?.length) await notify(`<b>${escapeHtml(s.name)}</b> · exits set\n${pos.exits.map((r) => escapeHtml(ruleText(r))).join('\n')}${margin ? `\nMargin ${rupees(margin)}` : ''}`, pos.exits.map(ruleText).join(' · '), { title: `${s.name}: exits set` });
    return pos;
  }

  /** Margin Kite blocks for the spread (both legs together, with the hedge benefit), or null. */
  async function marginFor(legs) {
    try {
      const session = loadKiteSession(db, clock());
      if (!session || !kiteFor) return null;
      const kc = kiteFor(session.access_token);
      if (typeof kc.orderBasketMargins !== 'function') return null;
      const orders = legs.map((l) => ({ exchange: 'NFO', tradingsymbol: l.symbol, transaction_type: l.role === 'buy' ? 'BUY' : 'SELL', variety: 'regular', product: 'NRML', order_type: 'MARKET', quantity: l.entry?.qty ?? l.qty, price: 0 }));
      const r = await kc.orderBasketMargins(orders, false, 'compact');
      const total = Number(r?.final?.total ?? r?.initial?.total);
      return total > 0 ? r2(total) : null;
    } catch (e) {
      log.warn?.(`[TRADE] margin: ${e.message}`);
      return null;
    }
  }

  // ----- exit rules, checked on every tick -----
  let watch = [];            // open positions with exit rules: [{ pos, tokens:Set }]
  let pkgWatch = [];         // open Phase-1 packages with an Opp or pyramid leg
  const exiting = new Set(); // position ids being closed by a rule
  const retryAt = new Map(); // position id → don't try an exit rule again before
  function refreshWatch() {
    watch = db.prepare("SELECT * FROM trade_positions WHERE status = 'open' AND exits IS NOT NULL").all().map(rowToPosition)
      .filter((p) => p.exits?.length)
      .map((pos) => ({ pos, tokens: new Set([...pos.legs.map((l) => l.token), ...exitTokens(pos.exits)]) }));
    pkgWatch = openPackages().filter((p) => p.plan?.p1 && (openLeg(p, 'opp') || openLeg(p, 'pyramid')));
  }
  const lastPrice = (t) => { const q = quote(t); return Number.isFinite(q?.ltp) ? q.ltp : null; };

  /** A live tick: close any open spread whose exit rule is now met (NSE hours only). */
  function onPrice(token, ltp, t = clock()) {
    if (!nseOpen(t)) return;
    if (pkgWatch.length) onPackagePrice(token, ltp);
    if (!watch.length) return;
    for (const { pos, tokens } of watch) {
      if (!tokens.has(Number(token)) || exiting.has(pos.id) || (retryAt.get(pos.id) || 0) > t) continue;
      const prices = Object.fromEntries([...tokens].map((k) => [k, lastPrice(k)]));
      prices[Number(token)] = ltp;
      const hit = checkExits(pos, prices);
      if (!hit) continue;
      exiting.add(pos.id);
      log.info?.(`[TRADE] ${hit.text} → closing ${pos.id}`);
      serial(queueKey(pos), () => closeSpread(pos.id, hit.text))
        .then((p) => { if (p?.status !== 'closed') retryAt.set(pos.id, clock() + EXIT_RETRY_MS); })
        .catch((e) => { log.warn?.(`[TRADE] exit ${pos.id}: ${e.message}`); retryAt.set(pos.id, clock() + EXIT_RETRY_MS); })
        .finally(() => { exiting.delete(pos.id); refreshWatch(); });
    }
  }

  /** Set (replace) the exit rules of an open spread. */
  function setExits(posId, input) {
    const pos = getPosition(db, posId);
    if (!pos) throw Object.assign(new Error('Trade not found'), { status: 404 });
    if (!['open', 'partial', 'opening', 'planned', 'awaiting'].includes(pos.status)) throw Object.assign(new Error(`The spread is ${pos.status}`), { status: 409 });
    const { errors, value } = validateExits(input);
    if (errors.length) throw Object.assign(new Error(errors[0].message), { status: 400, errors });
    const next = patchPosition(db, posId, { exits: value }, clock());
    retryAt.delete(posId);
    refreshWatch();
    return next;
  }

  async function closeSpread(posId, reason) {
    const now = clock();
    let pos = getPosition(db, posId);
    if (!pos || !['open', 'partial'].includes(pos.status)) return pos;
    const s = { name: sourceName(pos) };
    const settings = { ...tradingSettings(db), live: pos.mode === 'live' }; // close the way it was opened
    pos = patchPosition(db, posId, { status: 'closing', exitReason: reason }, now);
    const b = broker(settings);
    const legs = pos.legs.map((l) => ({ ...l }));
    // Sold legs first (buy them back), then the bought legs.
    const order = [...legs.keys()].sort((a, b) => (legs[a].role === 'sell' ? 0 : 1) - (legs[b].role === 'sell' ? 0 : 1));
    for (const i of order) {
      const l = legs[i];
      if (!l?.entry || l.exit) continue;
      let err = null;
      for (let a = 0; a < LEG_ATTEMPTS && !l.exit; a += 1) {
        try { l.exit = await b.fill({ ...l, qty: l.entry.qty }, l.role === 'sell' ? 'BUY' : 'SELL'); } catch (e) { err = e; }
      }
      if (!l.exit) {
        pos = patchPosition(db, posId, { status: 'open', legs, error: `Close ${l.symbol}: ${err?.message}` }, clock());
        await notify(`⚠️ <b>${escapeHtml(s.name)}</b> · closing failed\n${escapeHtml(l.symbol)}: ${escapeHtml(err?.message || '')}\nCheck Kite; press Close again on the Live screen.`, `Closing ${l.symbol} failed: ${err?.message}`, { title: 'Close failed' });
        return pos;
      }
    }
    const pnl = spreadPnl(legs.filter((l) => l.entry));
    const pct = pos.margin > 0 && Number.isFinite(pnl) ? ` · ${r2((pnl / pos.margin) * 100)}% on margin` : '';
    pos = patchPosition(db, posId, { status: 'closed', legs, pnl, closedAt: clock(), error: null, exitRequestedAt: null}, clock());
    refreshWatch();
    await notify(
      `${pnl >= 0 ? '🟢' : '🔴'} ${pos.mode === 'paper' ? '<b>Paper</b> · ' : ''}<b>${escapeHtml(s.name)}</b> · spread closed (${escapeHtml(reason)})\n${escapeHtml(spreadText(pos))} · <b>${rupees(pnl)}</b>${pct}`,
      `${pos.mode === 'paper' ? 'Paper: ' : ''}${spreadText(pos)} closed (${reason}). P&L ${rupees(pnl)}${pct}.`,
      { title: `${s.name}: spread closed` },
    );
    return pos;
  }

  // ----- Phase-1 package (phase1.js): spread + Opp buy + Idea B pyramid -----

  const legsText = (legs) => legs.filter((l) => l.entry).map((l) => `${l.role === 'buy' ? 'Bought' : 'Sold'} ${escapeHtml(l.symbol)} × ${l.entry.qty} @ ${num(l.entry.price)}${l.exit ? ` → ${num(l.exit.price)}` : ''}`).join('\n');
  const openLeg = (pos, group) => pos.legs.find((l) => l.group === group && l.entry && !l.exit);
  const pkgMode = (pos) => (pos.mode === 'paper' ? '📝 <b>Paper</b> · ' : '');

  /** 15m candles of an option (Kite historical), last ~12–16 days. */
  async function barsFor(token, now, lookbackDays = 12) {
    if (fetchBars) return fetchBars(token, now);
    const session = loadKiteSession(db, now);
    if (!session) throw new Error('Kite is not logged in');
    return kiteFor(session.access_token).getHistoricalData(token, '15minute', new Date(now - lookbackDays * 86400000), new Date(now), false, false);
  }

  async function openPackage(pos) {
    const now = clock();
    const settings = tradingSettings(db);
    const s = { name: sourceName(pos) };
    const units = pos.plan?.units || pos.lots;
    const skip = async (why, fields = {}) => {
      pos = patchPosition(db, pos.id, { status: 'skipped', error: why, ...fields }, clock());
      await notify(`<b>${escapeHtml(s.name)}</b> · ${SIDE[pos.side]} package not placed\n${escapeHtml(why)}`, `${SIDE[pos.side]} package not placed: ${why}`, { title: 'Package not placed' });
      return pos;
    };
    if (P1.isOpeningBar(pos.signalTs)) return skip('Entry on the 09:15 bar (skipped, as in the backtest)');
    let plan;
    try {
      plan = P1.planPackage({ side: pos.side, niftyLtp: await niftyLtp(), instruments: await loadInstruments(), now });
    } catch (e) {
      pos = patchPosition(db, pos.id, { status: 'failed', error: e.message }, now);
      await notify(`<b>${escapeHtml(s.name)}</b> · package not placed\n${escapeHtml(e.message)}`, `Package not placed: ${e.message}`, { title: 'Package not placed' });
      return pos;
    }
    const lots = P1.packageLots(plan, units);
    const why = blockedReason(lots, settings, now);
    const base = { optionType: plan.optionType, shortStrike: plan.shortStrike, longStrike: plan.longStrike, expiry: plan.expiry };
    if (why) return skip(why, base);
    const prices = await ltpOf([plan.sell, plan.opp]);
    const skew = P1.skewOf(prices[plan.opp.token], prices[plan.sell.token]);
    if (!(skew < P1.PHASE1.skewMax)) return skip(`Skew ${num(r2(skew))} (Opp ${num(prices[plan.opp.token])} ÷ sell ${num(prices[plan.sell.token])}) ≥ ${P1.PHASE1.skewMax}`, base);

    const mode = settings.live ? 'live' : 'paper';
    const legs = P1.packageLegs(plan, units);
    const info = { package: 'phase1', units, niftyLtp: plan.niftyLtp, dte: plan.dte, skew: r2(skew), oppStrike: plan.oppStrike, oppType: plan.oppType, withOpp: plan.withOpp };
    pos = patchPosition(db, pos.id, { status: 'opening', mode, ...base, qty: legs[1].qty, lots, legs, plan: info }, now);
    const b = broker(settings);
    try {
      legs[0].entry = await b.fill(legs[0], 'BUY');
    } catch (e) {
      pos = patchPosition(db, pos.id, { status: 'failed', legs, error: `Buy leg: ${e.message}` }, clock());
      await notify(`<b>${escapeHtml(s.name)}</b> · package not placed\nBuy leg ${escapeHtml(legs[0].symbol)}: ${escapeHtml(e.message)}`, `Package not placed. Buy leg ${legs[0].symbol}: ${e.message}`, { title: 'Package not placed' });
      return pos;
    }
    if (legs[0].entry.partial) legs[1].qty = legs[0].entry.qty;
    let lastErr = null;
    for (let a = 0; a < LEG_ATTEMPTS && !legs[1].entry; a += 1) {
      try { legs[1].entry = await b.fill(legs[1], 'SELL'); } catch (e) { lastErr = e; }
    }
    if (!legs[1].entry) {
      pos = patchPosition(db, pos.id, { status: 'partial', legs, error: `Sell leg: ${lastErr?.message}` }, clock());
      await notify(`⚠️ <b>${escapeHtml(s.name)}</b> · sell leg NOT placed\n${legsText(legs)}\nSelling ${escapeHtml(legs[1].symbol)} failed: ${escapeHtml(lastErr?.message || '')}\nThe bought leg is open. Check Kite.`, `Sell leg not placed: ${lastErr?.message}`, { title: 'Sell leg failed' });
      return pos;
    }
    let oppErr = null;
    if (legs[2]) {
      try { legs[2].entry = await b.fill(legs[2], 'BUY'); } catch (e) { oppErr = e.message; legs.pop(); }
    }
    const opp = legs.find((l) => l.group === 'opp' && l.entry);
    const p1 = opp ? P1.newState({ oppEntry: opp.entry.price, entryTs: pos.signalTs, expiry: plan.expiry, units }) : null;
    pos = patchPosition(db, pos.id, { status: 'open', legs, openedAt: clock(), error: oppErr ? `Opp leg: ${oppErr}` : null, plan: { ...info, withOpp: !!opp, p1 } }, clock());
    const margin = await marginFor(legs);
    if (margin) pos = patchPosition(db, pos.id, { margin }, clock());
    refreshWatch();
    await notify(
      `${mode === 'paper' ? '📝 <b>Paper</b> · ' : '🟢 '}<b>${escapeHtml(s.name)}</b> · Phase-1 package placed\n${escapeHtml(P1.packageText({ ...plan, withOpp: !!opp }))} · ${plan.expiry} (${plan.dte}d) · skew ${num(r2(skew))}\n${legsText(legs)}${oppErr ? `\n⚠️ Opp leg not placed: ${escapeHtml(oppErr)}` : ''}\nNIFTY ${num(plan.niftyLtp)}`,
      `${mode === 'paper' ? 'Paper: ' : ''}${P1.packageText({ ...plan, withOpp: !!opp })} ${plan.expiry} placed.`,
      { title: `${s.name}: package placed` },
    );
    return pos;
  }

  /** Close the open legs of the given groups (sold first). Returns the position (closed when nothing is left). */
  async function closeGroups(posId, groups, reason) {
    let pos = getPosition(db, posId);
    if (!pos || !['open', 'partial'].includes(pos.status)) return pos;
    const s = { name: sourceName(pos) };
    const b = broker({ ...tradingSettings(db), live: pos.mode === 'live' });
    const legs = pos.legs.map((l) => ({ ...l }));
    const todo = [...legs.keys()].filter((i) => groups.includes(legs[i].group) && legs[i].entry && !legs[i].exit)
      .sort((a, c) => (legs[a].role === 'sell' ? 0 : 1) - (legs[c].role === 'sell' ? 0 : 1));
    for (const i of todo) {
      const l = legs[i];
      let err = null;
      for (let a = 0; a < LEG_ATTEMPTS && !l.exit; a += 1) {
        try { l.exit = { ...(await b.fill({ ...l, qty: l.entry.qty }, l.role === 'sell' ? 'BUY' : 'SELL')), reason, at: clock() }; } catch (e) { err = e; }
      }
      if (!l.exit) {
        pos = patchPosition(db, posId, { legs, error: `Close ${l.symbol}: ${err?.message}` }, clock());
        await notify(`⚠️ <b>${escapeHtml(s.name)}</b> · closing failed\n${escapeHtml(l.symbol)}: ${escapeHtml(err?.message || '')}\nCheck Kite; press Close on the Live screen.`, `Closing ${l.symbol} failed: ${err?.message}`, { title: 'Close failed' });
        return pos;
      }
    }
    const left = legs.some((l) => l.entry && !l.exit);
    if (!left) {
      const pnl = spreadPnl(legs.filter((l) => l.entry));
      pos = patchPosition(db, posId, { status: 'closed', legs, pnl, closedAt: clock(), error: null, exitRequestedAt: null, exitReason: pos.exitReason || reason }, clock());
    } else {
      pos = patchPosition(db, posId, { legs }, clock());
    }
    refreshWatch();
    const done = legs.filter((l, i) => todo.includes(i));
    if (done.length) {
      const part = spreadPnl(done);
      await notify(
        `${part >= 0 ? '🟢' : '🔴'} ${pkgMode(pos)}<b>${escapeHtml(s.name)}</b> · ${escapeHtml(done.map((l) => l.label || l.symbol).join(', '))} closed (${escapeHtml(reason)}) · ${rupees(part)}\n${legsText(done)}${pos.status === 'closed' ? `\nPackage closed · <b>${rupees(pos.pnl)}</b>` : ''}`,
        `${done.map((l) => l.label || l.symbol).join(', ')} closed (${reason}): ${rupees(part)}${pos.status === 'closed' ? `. Package ${rupees(pos.pnl)}` : ''}`,
        { title: `${s.name}: ${pos.status === 'closed' ? 'package closed' : 'leg closed'}` },
      );
    }
    return pos;
  }

  /** The GIFT trade ended: close the spread; the Opp leg stays as a runner only after a target exit in an up-trend. */
  async function endCore(posId, reason, exitReason) {
    let pos = getPosition(db, posId);
    if (!pos || !['open', 'partial'].includes(pos.status)) return pos;
    const p1 = pos.plan?.p1;
    let keep = { keep: false, why: 'no Opp leg' };
    const opp = openLeg(pos, 'opp');
    if (p1 && opp) {
      try {
        const now = clock();
        const bars = P1.optionBars(await barsFor(opp.token, now)).filter((x) => x.ts <= P1.lastClosedBar(now, 0));
        const price = (await ltpOf([opp]))[opp.token];
        keep = P1.runnerDecision(p1, { exitReason, price, lastBar: bars.at(-1) });
      } catch (e) { keep = { keep: false, why: `no option data (${e.message})` }; }
    }
    if (!keep.keep) return closeGroups(posId, ['hedge', 'spread', 'opp', 'pyramid'], reason);
    pos = patchPosition(db, posId, { plan: { ...pos.plan, p1: { ...p1, phase: 'runner', floor: keep.floor } }, exitReason: reason, exitRequestedAt: null }, clock());
    pos = await closeGroups(posId, ['hedge', 'spread'], `${reason}; Opp kept as runner (${keep.why}, floor ${num(keep.floor)})`);
    return pos;
  }

  async function addPyramid(posId, why) {
    let pos = getPosition(db, posId);
    const opp = openLeg(pos, 'opp');
    if (!pos || pos.status !== 'open' || !opp || pos.plan?.p1?.pyramid || pos.plan?.p1?.pyramidDone) return pos;
    const s = { name: sourceName(pos) };
    const units = pos.plan.units || 1;
    const p1 = { ...pos.plan.p1, pyramidDone: true };
    const blocked = blockedReason(units, tradingSettings(db), clock());
    if (blocked) {
      patchPosition(db, posId, { plan: { ...pos.plan, p1 } }, clock());
      await notify(`<b>${escapeHtml(s.name)}</b> · Idea B pyramid not added\n${escapeHtml(blocked)}`, `Pyramid not added: ${blocked}`, { title: 'Pyramid not added' });
      return pos;
    }
    const leg = { ...opp, group: 'pyramid', lots: units, qty: opp.entry.qty / (opp.lots || 1) * units, label: `Pyramid ${opp.strike} ${opp.optionType}`, entry: null, exit: null };
    try {
      leg.entry = await broker({ ...tradingSettings(db), live: pos.mode === 'live' }).fill(leg, 'BUY');
    } catch (e) {
      patchPosition(db, posId, { plan: { ...pos.plan, p1 } }, clock());
      await notify(`⚠️ <b>${escapeHtml(s.name)}</b> · Idea B pyramid not placed\n${escapeHtml(e.message)}`, `Pyramid not placed: ${e.message}`, { title: 'Pyramid failed' });
      return pos;
    }
    p1.pyramid = { price: leg.entry.price, at: clock() };
    pos = patchPosition(db, posId, { legs: [...pos.legs, leg], plan: { ...pos.plan, p1 } }, clock());
    refreshWatch();
    await notify(`${pkgMode(pos)}<b>${escapeHtml(s.name)}</b> · Idea B pyramid added (${escapeHtml(why)})\nBought ${escapeHtml(leg.symbol)} × ${leg.entry.qty} @ ${num(leg.entry.price)} · stop ${num(r2(leg.entry.price * P1.PHASE1.pyramid.floor))}`,
      `Pyramid added: ${leg.symbol} @ ${num(leg.entry.price)}`, { title: `${s.name}: pyramid added` });
    return pos;
  }

  async function runActions(posId, actions) {
    for (const a of actions) {
      const pos = getPosition(db, posId);
      if (!pos || pos.status !== 'open') return;
      if (a.type === 'closeOpp') await closeGroups(posId, ['opp', 'pyramid'], a.reason);
      else if (a.type === 'closePyramid') await closeGroups(posId, ['pyramid'], a.reason);
      else if (a.type === 'addPyramid') await addPyramid(posId, a.reason);
    }
  }

  function openPackages() {
    return db.prepare("SELECT * FROM trade_positions WHERE status = 'open' AND plan IS NOT NULL").all().map(rowToPosition).filter(isPackage);
  }

  function openPaSpreads() {
    return db.prepare("SELECT * FROM trade_positions WHERE status = 'open' AND plan IS NOT NULL").all().map(rowToPosition).filter((p) => p.plan?.paHma);
  }

  /** Every minute: expiry-day exit, 15m-close rules for Phase-1 Opp legs, and PA-HMA 50-OTM spread lifecycle (92% decay, 1.05R SL, Master HLM-D & 2-Step Snapback TP). */
  async function manage(now = clock()) {
    for (const pos of openPackages()) {
      await serial(queueKey(pos), async () => {
        let cur = getPosition(db, pos.id);
        if (!cur || cur.status !== 'open') return;
        const p1 = cur.plan.p1 || { expiry: cur.expiry, lastBarTs: Infinity };
        if (P1.expiryExitDue(p1, now)) { await closeGroups(cur.id, ['hedge', 'spread', 'opp', 'pyramid'], 'expiry day'); return; }
        const upTo = P1.lastClosedBar(now);
        const opp = openLeg(cur, 'opp');
        if (!opp || !(upTo > p1.lastBarTs) || !nseOpen(now)) return;
        const bars = P1.optionBars(await barsFor(opp.token, now)).filter((b) => b.ts > p1.lastBarTs && b.ts <= upTo);
        for (const bar of bars) {
          cur = getPosition(db, pos.id);
          if (!cur || cur.status !== 'open') return;
          const st = cur.plan.p1;
          const r = P1.onBar(st, bar, { oppOpen: !!openLeg(cur, 'opp'), pyramidOpen: !!openLeg(cur, 'pyramid') });
          patchPosition(db, cur.id, { plan: { ...cur.plan, p1: r.state } }, clock());
          await runActions(cur.id, r.actions);
        }
      }).catch((e) => log.warn?.(`[TRADE] package ${pos.id}: ${e.message}`));
    }

    for (const pos of openPaSpreads()) {
      await serial(queueKey(pos), async () => {
        const cur = getPosition(db, pos.id);
        if (!cur || cur.status !== 'open' || !nseOpen(now)) return;
        const istNow = P1.istOf(now);
        if (cur.expiry && istNow.slice(0, 10) >= cur.expiry && istNow.slice(11, 16) >= '15:15') {
          await closeSpread(cur.id, 'expiry exit');
          return;
        }
        const buyLeg = cur.legs.find((l) => l.role === 'buy');
        const sellLeg = cur.legs.find((l) => l.role === 'sell');
        if (!buyLeg || !sellLeg) return;
        const cred = Number(cur.plan?.entryCredit ?? ((sellLeg.entry?.price ?? 0) - (buyLeg.entry?.price ?? 0)));
        if (!(cred > 0)) return;
        const slMult = cur.plan?.flipped ? 0.70 : 1.05;

        // Live LTP check for 92% credit decay target & 1.05R / 0.70R broker catastrophe stop
        try {
          const qt = await ltpOf([buyLeg, sellLeg]);
          const debNow = Math.max(0.05, (qt[sellLeg.token] ?? 0) - (qt[buyLeg.token] ?? 0));
          if (Number.isFinite(qt[sellLeg.token]) && Number.isFinite(qt[buyLeg.token])) {
            if (debNow <= 0.08 * cred) {
              await closeSpread(cur.id, '92% credit decay');
              return;
            }
            if ((debNow - cred) >= slMult * cred) {
              await closeSpread(cur.id, '1.05R broker sl');
              return;
            }
          }
        } catch { /* fall through to 15m closed-bar lifecycle */ }

        const upTo = P1.lastClosedBar(now);
        if (!(upTo > (cur.plan?.lastBarTs || 0)) || !(fetchBars || kiteFor)) return;
        const [rawSold, rawBuy] = await Promise.all([barsFor(sellLeg.token, now, 16), barsFor(buyLeg.token, now, 16)]);
        const soldBars = P1.optionBars(rawSold).filter((b) => b.ts <= upTo);
        const buyBars = P1.optionBars(rawBuy).filter((b) => b.ts <= upTo);
        if (soldBars.length < 10 || !buyBars.length) return;
        const latestBar = soldBars.at(-1);
        const buyMap = new Map(buyBars.map((b) => [b.ist, b.close]));
        const latestBuyClose = buyMap.get(latestBar.ist) ?? buyBars.at(-1).close;
        const barDeb = Math.max(0.05, latestBar.close - latestBuyClose);

        const openedTs = cur.plan?.openedBarTs ?? cur.signalTs ?? 0;
        let entryIdx = soldBars.findIndex((b) => b.ts >= openedTs);
        if (entryIdx < 0) entryIdx = Math.max(0, soldBars.length - 2);

        // Check GIFT 15m HMA 50 alignment at latest closed 15m bar
        let giftAgainstHma50 = false;
        try {
          const giftRows = db.prepare("SELECT ts, close FROM candles WHERE instrument_token = 291849 AND interval = '15minute' AND ts <= ? ORDER BY ts DESC LIMIT 70").all(upTo).reverse();
          if (giftRows.length >= 58) {
            const gh50 = computeHMASeries(giftRows, 50);
            const gLast = giftRows.at(-1);
            const hLast = gh50.at(-1);
            if (Number.isFinite(hLast)) {
              giftAgainstHma50 = cur.side === 'long' ? gLast.close < hLast : gLast.close > hLast;
            }
          }
        } catch { /* ignore if GIFT cache absent */ }

        const hlm = evaluateSoldOptionHlmLifecycle({
          optionBars: soldBars,
          entryIndex: entryIdx,
          atIndex: soldBars.length - 1,
          expiryDate: cur.expiry,
          prevWeekFib: cur.plan?.prevWeekFib ?? undefined,
          giftAgainstHma50,
          spreadCredit: cred,
          spreadDebit: barDeb,
        });
        patchPosition(db, cur.id, { plan: { ...cur.plan, prevWeekFib: hlm.prevWeekFib ?? cur.plan?.prevWeekFib ?? null, lastBarTs: latestBar.ts } }, clock());
        if (hlm.earlyStop) {
          await closeSpread(cur.id, hlm.reason);
        }
      }).catch((e) => log.warn?.(`[TRADE] pa-hma ${pos.id}: ${e.message}`));
    }
  }

  /** Fixed-price stops (Opp −35% while the GIFT trade is open, pyramid 0.72×) on the tick. */
  const stopping = new Set();
  function onPackagePrice(token, ltp) {
    for (const pos of pkgWatch) {
      const opp = openLeg(pos, 'opp') || openLeg(pos, 'pyramid');
      if (!opp || opp.token !== Number(token) || stopping.has(pos.id)) continue;
      const actions = P1.onTick(pos.plan.p1, ltp, { oppOpen: !!openLeg(pos, 'opp'), pyramidOpen: !!openLeg(pos, 'pyramid') });
      if (!actions.length) continue;
      stopping.add(pos.id);
      serial(queueKey(pos), () => runActions(pos.id, actions))
        .catch((e) => log.warn?.(`[TRADE] stop ${pos.id}: ${e.message}`))
        .finally(() => { stopping.delete(pos.id); refreshWatch(); });
    }
  }

  /** Ask before opening (confirm mode). */
  async function askOpen(s, trade, prefs, now) {
    const id = randomUUID();
    const pkg = prefs.package === 'phase1';
    db.prepare(`INSERT INTO trade_positions (id, strategy_id, mode, side, signal_ts, status, lots, qty, legs, plan, expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'awaiting', ?, 0, '[]', ?, ?, ?, ?)`).run(id, s.id, tradingSettings(db).live ? 'live' : 'paper', trade.side, trade.entryTs, prefs.lots, pkg ? J({ package: 'phase1', units: prefs.lots }) : null, now + CONFIRM_TTL_MS, now, now);
    let hint = '';
    if (pkg) {
      try {
        const plan = P1.planPackage({ side: trade.side, niftyLtp: await niftyLtp(), instruments: await loadInstruments(), now });
        hint = `\n${P1.packageText(plan)} · ${plan.expiry} · ${prefs.lots} unit${prefs.lots > 1 ? 's' : ''} (strikes from NIFTY ${num(plan.niftyLtp)} now)`;
      } catch { /* shown without strikes */ }
    } else try {
      const shortOffset = s.config?.type === 'price-action-hma' ? 50 : 0;
      const plan = planSpread({ side: trade.side, niftyLtp: await niftyLtp(), width: s.config.spread?.width || 300, shortOffset, lots: prefs.lots, instruments: await loadInstruments(), now });
      hint = `\n${spreadText(plan)} · ${plan.expiry} · ${prefs.lots} lot${prefs.lots > 1 ? 's' : ''} (strikes from NIFTY ${num(plan.niftyLtp)} now)`;
    } catch { /* shown without strikes */ }
    await notify(
      `🔔 <b>${escapeHtml(s.name)}</b> · ${SIDE[trade.side]} entry at ${num(trade.entry)} · SL ${num(trade.stop)}${hint}\nPlace the spread? (valid 15 min)`,
      `${SIDE[trade.side]} entry at ${num(trade.entry)}. Place the spread?${hint.replace('\n', ' ')}`,
      { title: `${s.name}: place ${trade.side} ${pkg ? 'package' : 'spread'}?`, action: { op: `trade:${id}:open`, label: pkg ? 'Place package' : 'Place spread' }, buttons: [[{ text: pkg ? 'Place Phase-1 package' : 'Place 300W spread', callback_data: `tr:${id}:open` }, { text: 'Skip', callback_data: `tr:${id}:skip` }]], tag: `trade-${id}` },
    );
    return id;
  }

  async function askClose(s, pos, reason, now) {
    patchPosition(db, pos.id, { exitRequestedAt: now, exitReason: reason }, now);
    await notify(
      `🔔 <b>${escapeHtml(s.name)}</b> · strategy exit (${escapeHtml(reason)})\n${escapeHtml(spreadText(pos))} · close the spread?`,
      `Strategy exit (${reason}). Close ${spreadText(pos)}?`,
      { title: `${s.name}: close spread?`, action: { op: `trade:${pos.id}:close`, label: 'Close spread' }, buttons: [[{ text: 'Close spread', callback_data: `tr:${pos.id}:close` }]], tag: `trade-${pos.id}` },
    );
  }

  /**
   * The strategy's open trades (from the live engine) → open / close spreads.
   * @param {object} s       strategy
   * @param {Array}  desired open trades [{ side, entryTs, entry, stop, target }]
   * @param {object} ctx     { reason: 'touch'|'close', exitReason? }
   */
  function reconcile(s, desired, ctx = {}) {
    return serial(s.id, async () => {
      const now = clock();
      const prefs = strategyPrefs(db, s.id);
      if (prefs.mode === 'alerts') return;
      const want = new Map((desired || []).map((t) => [`${t.side}:${t.entryTs}`, t]));
      const mine = db.prepare("SELECT * FROM trade_positions WHERE strategy_id = ? AND status IN ('awaiting','opening','open','partial','closing')").all(s.id).map(rowToPosition);

      // Ended trades: close (auto) or ask (confirm); stale questions expire.
      for (const p of mine) {
        if (want.has(`${p.side}:${p.signalTs}`)) continue;
        if (p.status === 'awaiting') { patchPosition(db, p.id, { status: 'expired', error: 'The strategy no longer has this trade' }, now); continue; }
        if (!['open', 'partial'].includes(p.status)) continue;
        if (isPackage(p) && p.plan?.p1?.phase === 'runner') continue; // spread already closed; Opp/pyramid managed on their own
        const reason = ctx.exitReason || 'strategy exit';
        if (isPackage(p)) {
          if (prefs.mode === 'auto') await endCore(p.id, reason, ctx.exitReason);
          else if (!p.exitRequestedAt) { patchPosition(db, p.id, { plan: { ...p.plan, giftExit: ctx.exitReason || null } }, now); await askClose(s, p, reason, now); }
          continue;
        }
        if (prefs.mode === 'auto') await closeSpread(p.id, reason);
        else if (!p.exitRequestedAt) await askClose(s, p, reason, now);
      }
      for (const p of mine) if (p.status === 'awaiting' && p.expiresAt < now) patchPosition(db, p.id, { status: 'expired', error: 'Not confirmed in 15 minutes' }, now);

      // New trades since trading was switched on: open (auto) or ask (confirm). Never the same trade twice.
      for (const t of want.values()) {
        if (!(t.entryTs >= (prefs.since || 0) - 15 * 60000)) continue;
        const seen = db.prepare('SELECT 1 FROM trade_positions WHERE strategy_id = ? AND side = ? AND signal_ts = ?').get(s.id, t.side, t.entryTs);
        if (seen) continue;
        if (prefs.package === 'phase1') {
          // Backtest: a new signal is not taken while the previous package (runner / pyramid) is still open.
          const busy = db.prepare("SELECT * FROM trade_positions WHERE strategy_id = ? AND status IN ('open','partial','closing')").all(s.id).map(rowToPosition).find((p) => isPackage(p) && p.plan?.p1?.phase === 'runner');
          if (busy) {
            db.prepare(`INSERT INTO trade_positions (id, strategy_id, mode, side, signal_ts, status, lots, qty, legs, plan, error, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, 'skipped', ?, 0, '[]', ?, ?, ?, ?)`).run(randomUUID(), s.id, tradingSettings(db).live ? 'live' : 'paper', t.side, t.entryTs, prefs.lots, J({ package: 'phase1', units: prefs.lots }), 'The previous package (Opp runner / pyramid) is still open', now, now);
            continue;
          }
        }
        if (prefs.mode === 'auto') {
          const id = randomUUID();
          const initPlan = prefs.package === 'phase1'
            ? J({ package: 'phase1', units: prefs.lots })
            : (s.config?.type === 'price-action-hma' ? J({ paHma: true, flipped: !!t.flipped }) : null);
          db.prepare(`INSERT INTO trade_positions (id, strategy_id, mode, side, signal_ts, status, lots, qty, legs, plan, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'planned', ?, 0, '[]', ?, ?, ?)`).run(id, s.id, tradingSettings(db).live ? 'live' : 'paper', t.side, t.entryTs, prefs.lots, initPlan, now, now);
          await openSpread(id);
        } else {
          await askOpen(s, t, prefs, now);
        }
      }
    }).catch((e) => log.warn?.(`[TRADE] ${s.name}: ${e.message}`));
  }

  /** A button press (Telegram / desktop / Live screen): "<id>:open|skip|close". */
  async function act(op) {
    const [, id, what] = String(op).match(/^(?:trade|tr):([\w-]+):(open|skip|close)$/) || [];
    if (!id) throw Object.assign(new Error('Unknown action'), { status: 400 });
    const pos = getPosition(db, id);
    if (!pos) throw Object.assign(new Error('Trade not found'), { status: 404 });
    if (what === 'skip') {
      if (pos.status !== 'awaiting') return { message: `Already ${pos.status}`, position: pos };
      return { message: 'Skipped', position: patchPosition(db, id, { status: 'skipped', error: 'Skipped by you' }) };
    }
    if (what === 'open') {
      if (pos.status !== 'awaiting') return { message: `Already ${pos.status}`, position: pos };
      if (pos.expiresAt < clock()) return { message: 'Expired', position: patchPosition(db, id, { status: 'expired', error: 'Not confirmed in 15 minutes' }) };
      const p = await serial(queueKey(pos), () => openSpread(id));
      return { message: p.status === 'open' ? 'Spread placed' : `Not placed: ${p.error}`, position: p };
    }
    if (!['open', 'partial'].includes(pos.status)) return { message: `Already ${pos.status}`, position: pos };
    // A package whose GIFT trade ended (confirm mode): close the spread and apply the runner rule.
    if (isPackage(pos) && pos.exitRequestedAt && pos.plan?.p1?.phase !== 'runner') {
      const p = await serial(queueKey(pos), () => endCore(id, pos.exitReason || 'strategy exit', pos.plan?.giftExit));
      return { message: p.status === 'closed' ? `Closed · ${rupees(p.pnl)}` : p.plan?.p1?.phase === 'runner' ? 'Spread closed; Opp kept as runner' : `Not closed: ${p.error}`, position: p };
    }
    const p = await serial(queueKey(pos), () => closeSpread(id, pos.exitReason || 'closed by you'));
    return { message: p.status === 'closed' ? `Closed · ${rupees(p.pnl)}` : `Not closed: ${p.error}`, position: p };
  }

  /**
   * A trigger fired: open its spread now (automatic, like Kite's alert trigger orders).
   * Fires once per trigger and moment (UNIQUE trigger_id, signal_ts).
   * @param {{ id: string, name: string }} trigger   the alert row
   * @param {{ kind, bias, lots }} action
   * @param {number} ts  when it fired
   */
  function openTrigger(trigger, action, ts) {
    return serial(`trigger:${trigger.id}`, async () => {
      const now = clock();
      const id = randomUUID();
      const exits = action.exits?.length ? JSON.stringify(action.exits) : null;
      const res = db.prepare(`INSERT OR IGNORE INTO trade_positions (id, strategy_id, trigger_id, kind, mode, side, signal_ts, status, lots, qty, legs, exits, created_at, updated_at)
        VALUES (?, NULL, ?, ?, ?, ?, ?, 'planned', ?, 0, '[]', ?, ?, ?)`).run(id, trigger.id, action.kind, tradingSettings(db).live ? 'live' : 'paper', BIASES[action.bias], ts, action.lots, exits, now, now);
      if (!res.changes) return null;
      return openSpread(id);
    }).catch((e) => { log.warn?.(`[TRADE] trigger ${trigger.name}: ${e.message}`); return null; });
  }

  /** What a trigger would trade right now: strikes, leg prices, credit/debit, max profit/loss, R:R. */
  async function previewSpread({ kind = 'credit', bias = 'bullish', lots = 1 } = {}) {
    const plan = planSpread({ side: BIASES[bias], kind, niftyLtp: await niftyLtp(), lots, instruments: await loadInstruments(), now: clock() });
    const live = (t) => { const q = quote(t); return Number.isFinite(q?.ltp) && clock() - (q.ts || 0) < 120000 ? q.ltp : null; };
    let prices = Object.fromEntries(plan.legs.map((l) => [l.token, live(l.token)]));
    if (plan.legs.some((l) => prices[l.token] == null)) prices = await ltpOf(plan.legs);
    const [buy, sell] = plan.legs;
    return { ...plan, prices, metrics: spreadMetrics({ ...plan, buyPrice: prices[buy.token], sellPrice: prices[sell.token], qty: plan.qty }) };
  }

  /** Tokens the live feed should follow: NIFTY 50 (strikes) and every open leg (P&L). */
  function feedTokens() {
    const anyTrigger = db.prepare("SELECT config FROM alerts WHERE state = 'armed'").all().some((r) => P(r.config)?.action?.type === 'spread');
    const anyOn = anyTrigger || listStrategies(db).some((s) => s.status === 'active' && strategyPrefs(db, s.id).mode !== 'alerts');
    const open = db.prepare("SELECT legs, exits FROM trade_positions WHERE status IN ('opening','open','partial','closing')").all();
    const legs = open.flatMap((r) => P(r.legs) || []);
    refreshWatch();
    return [...new Set([...(anyOn ? [NIFTY_TOKEN] : []), ...legs.map((l) => l.token), ...open.flatMap((r) => exitTokens(P(r.exits)))])];
  }

  refreshWatch();
  if (manageEveryMs > 0) {
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      manage().catch((e) => log.warn?.(`[TRADE] manage: ${e.message}`)).finally(() => { busy = false; });
    }, manageEveryMs);
    timer.unref?.();
  }
  return { reconcile, act, openSpread, closeSpread, openTrigger, previewSpread, onPrice, setExits, feedTokens, blockedReason, manage, wanted: (id) => strategyPrefs(db, id).mode !== 'alerts' };
}

// ---------- /api/trading ----------

/** Where a spread came from, for lists: the trigger's or the strategy's name. */
function sourceOf(db, p) {
  if (p.triggerId) return { type: 'trigger', name: db.prepare('SELECT name FROM alerts WHERE id = ?').get(p.triggerId)?.name || 'Trigger (deleted)' };
  return { type: 'strategy', name: getStrategy(db, p.strategyId)?.name || 'Strategy (deleted)' };
}

/** Every spread opened in the last `days` days (trade history), newest first. */
export function tradeHistory(db, { days = 90, now = Date.now() } = {}) {
  return db.prepare(`SELECT * FROM trade_positions WHERE created_at >= ? AND status NOT IN ('awaiting','expired')
    ORDER BY created_at DESC`).all(now - days * 86400000).map(rowToPosition).map((p) => ({ ...p, source: sourceOf(db, p), exitsText: (p.exits || []).map(ruleText) }));
}

export function tradingRouter(db, { verifyToken, trader, quote = () => ({}) }) {
  const r = express.Router();
  const json = express.json();
  const fail = (res, e) => res.status(e.status || 500).json({ error: e.message, errors: e.errors });

  // Notification button: no login, a signature per action instead.
  r.post('/act', json, async (req, res) => {
    const { op, sig } = req.body || {};
    if (!checkActionSignature(db, String(op || ''), sig)) return res.status(403).json({ error: 'Not allowed' });
    try { res.json(await trader.act(op)); } catch (e) { fail(res, e); }
  });

  r.use(requireSession(db, verifyToken));

  r.get('/state', (req, res) => {
    const now = Date.now();
    const positions = listPositions(db, { since: now - 7 * 86400000 }).map((p) => {
      const marks = Object.fromEntries((p.legs || []).map((l) => [l.token, quote(l.token)?.ltp]));
      for (const t of exitTokens(p.exits)) marks[t] = quote(t)?.ltp;
      const live = ['open', 'partial', 'closing'].includes(p.status);
      return { ...p, source: sourceOf(db, p), livePnl: live ? spreadPnl(p.legs.filter((l) => l.entry), marks) : null, now: live ? positionNow(p, marks) : null, marks: live ? marks : null, exitsText: (p.exits || []).map(ruleText) };
    });
    const strategies = listStrategies(db).map((s) => ({ id: s.id, name: s.name, status: s.status, ...strategyPrefs(db, s.id) }));
    res.json({
      settings: tradingSettings(db),
      // 'static': this server's own IP is the one registered at Kite (KITE_STATIC_IP, set on the droplet).
      orderRoute: process.env.KITE_ORDER_PROXY ? 'proxy' : process.env.KITE_STATIC_IP ? 'static' : 'direct',
      realisedToday: realisedToday(db, now),
      openLots: openLots(db),
      strategies,
      positions,
    });
  });

  // What a trigger would trade now (strikes, prices, R:R). ?kind=credit|debit&bias=bullish|bearish&lots=1
  r.get('/preview', async (req, res) => {
    const { kind = 'credit', bias = 'bullish' } = req.query;
    const lots = Number(req.query.lots || 1);
    if (!SPREAD_KINDS.includes(kind) || !(bias in BIASES) || !Number.isInteger(lots) || lots < 1 || lots > 100) return res.status(400).json({ error: 'Check kind, bias and lots' });
    try { res.json(await trader.previewSpread({ kind, bias, lots })); } catch (e) { res.status(503).json({ error: e.message }); }
  });

  r.get('/history', (req, res) => {
    const days = Math.min(400, Math.max(1, Number(req.query.days) || 90));
    res.json({ days, positions: tradeHistory(db, { days }) });
  });

  r.put('/settings', json, (req, res) => {
    try { res.json(saveTradingSettings(db, req.body || {})); } catch (e) { fail(res, e); }
  });

  r.put('/strategies/:id', json, (req, res) => {
    if (!getStrategy(db, req.params.id)) return res.status(404).json({ error: 'Strategy not found' });
    try { res.json(saveStrategyPrefs(db, req.params.id, req.body || {})); } catch (e) { fail(res, e); }
  });

  r.put('/positions/:id/exits', json, (req, res) => {
    try { res.json(trader.setExits(req.params.id, req.body?.exits)); } catch (e) { fail(res, e); }
  });

  r.post('/positions/:id/:what', async (req, res) => {
    if (!['open', 'skip', 'close'].includes(req.params.what)) return res.status(404).json({ error: 'Unknown action' });
    try { res.json(await trader.act(`trade:${req.params.id}:${req.params.what}`)); } catch (e) { fail(res, e); }
  });

  return r;
}
