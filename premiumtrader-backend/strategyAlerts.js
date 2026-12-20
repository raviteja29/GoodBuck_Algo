// Strategy triggers: the alert engine runs a whole strategy on GIFT NIFTY 15m and sends
// a message to buy when it signals and another to exit. Nothing is ordered: it's a
// paper/alert strategy. Today there is one, "defA80" (strategy/defA.js).
//
// Open and recent positions live in meta under `strategy_positions:<alert id>` so that
// editing the trigger or turning it off and on doesn't lose a position being watched.

import { getMeta, setMeta } from './db/index.js';
import { escapeHtml } from './telegram.js';
import {
  DEFA, lines, findSetups, signalOf, pickExpiry, optionState, planTrade, giftCrossBack, findExit,
  EXIT_TEXT, istDay, istHM,
} from './strategy/defA.js';

export const STRATEGIES = { defA80: 'Definition A · 80-trade rules' };
export const NIFTY_SPOT_TOKEN = 256265;
const M15 = 15 * 60000;
const LOOKBACK_DAYS = 25;
const STALE_MS = 30 * 60000; // a signal older than this when first seen is not sent (server was down)
const KEEP_CLOSED = 30;

const key = (id) => `strategy_positions:${id}`;
export function loadPositions(db, id) {
  try { return JSON.parse(getMeta(db, key(id)) || '[]'); } catch { return []; }
}
const savePositions = (db, id, list) => {
  const open = list.filter((p) => p.status !== 'closed');
  const closed = list.filter((p) => p.status === 'closed').slice(-KEEP_CLOSED);
  setMeta(db, key(id), JSON.stringify([...closed, ...open]));
};

const n2 = (v) => (Number.isFinite(v) ? v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-');
const n0 = (v) => (Number.isFinite(v) ? Math.round(v).toLocaleString('en-IN') : '-');
const rs = (v) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}₹${n0(Math.abs(v))}` : '-');
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayText = (d) => `${Number(d.slice(8, 10))} ${MON[Number(d.slice(5, 7)) - 1]}`;
const when = (ms) => `${dayText(istDay(ms))} ${istHM(ms)}`;
const dte = (exp, day) => Math.round((Date.parse(`${exp}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86400000);
export const contractText = (p) => `NIFTY ${dayText(p.expiry)} ${p.strike} ${p.type}`;

export function entryMessage(p) {
  const oppType = p.type === 'CE' ? 'PE' : 'CE';
  const html = [
    `🟢 <b>BUY ${escapeHtml(contractText(p))}</b> · Definition A`,
    `GIFT ${p.side} signal on the ${istHM(p.signalTs)} candle · level ${n2(p.gift.level)} · Pattern ${p.pattern} · ${p.dte} day${p.dte === 1 ? '' : 's'} to expiry`,
    `Buy near <b>₹${n2(p.entry)}</b> · <b>${p.lots} lot${p.lots > 1 ? 's' : ''}</b> (${p.qty}) for ${rs(p.budget)} risk`,
    `Stop: <b>₹${n2(p.optionStop)}</b> (−50%): place it as an SL order`,
    `Exit when: GIFT HMA 50 crosses back over HMA 130 · ${p.strike} ${oppType} trades above ₹${n2(p.oppPrevHi)} · after ₹${n2(p.trailFrom)} (+60%) it closes below its 15m HMA 50 · ${dayText(p.expiry)} 15:15`,
    '<i>Alert only: no order was placed.</i>',
  ].join('\n');
  const push = {
    title: `🟢 BUY ${contractText(p)}`,
    body: `Near ₹${n2(p.entry)} · ${p.lots} lot${p.lots > 1 ? 's' : ''} · SL ₹${n2(p.optionStop)} (−50%)\nGIFT ${p.side} · Pattern ${p.pattern}`,
    tag: `defa-${p.id}`,
  };
  return { html, push };
}

export function exitMessage(p) {
  const pending = p.status === 'exiting';
  const html = pending
    ? [`🔴 <b>EXIT ${escapeHtml(contractText(p))}</b> at the 09:15 open`, `${EXIT_TEXT[p.exit.reason]} (GIFT ${when(p.exit.ts)}).`].join('\n')
    : [
      `🔴 <b>EXIT ${escapeHtml(contractText(p))}</b>`,
      `${EXIT_TEXT[p.exit.reason]} · ${istHM(p.exit.ts)} candle · near ₹${n2(p.exit.price)}`,
      `Entry ₹${n2(p.entry)} → ₹${n2(p.exit.price)}: <b>${rs(p.pnl)}</b> on ${p.lots} lot${p.lots > 1 ? 's' : ''}`,
    ].join('\n');
  const push = {
    title: `🔴 EXIT ${contractText(p)}${pending ? ' at the open' : ''}`,
    body: pending ? EXIT_TEXT[p.exit.reason] : `${EXIT_TEXT[p.exit.reason]} · near ₹${n2(p.exit.price)} · ${rs(p.pnl)}`,
    tag: `defa-${p.id}`,
  };
  return { html, push };
}

/** Kite rows for NIFTY weekly/monthly options → { expiries, find(expiry, strike, type) }. */
export function niftyOptions(instruments) {
  const rows = (instruments || []).filter((i) => i.exchange === 'NFO' && i.name === 'NIFTY' && (i.instrument_type === 'CE' || i.instrument_type === 'PE'));
  const exp = (i) => (i.expiry instanceof Date ? i.expiry.toISOString().slice(0, 10) : String(i.expiry).slice(0, 10));
  const index = new Map(rows.map((i) => [`${exp(i)}|${Number(i.strike)}|${i.instrument_type}`, i]));
  return {
    expiries: [...new Set(rows.map(exp))],
    find: (e, strike, type) => {
      const i = index.get(`${e}|${strike}|${type}`);
      return i ? { token: Number(i.instrument_token), symbol: i.tradingsymbol, lot: Number(i.lot_size) || DEFA.lot } : null;
    },
  };
}

/**
 * One look at the market for a strategy trigger.
 * @param ctx.candles(token, { from, option }) => completed 15m candles (cached via Kite)
 * @param ctx.loadInstruments() => Kite instrument rows
 * @param ctx.notify(html, push, opts) => Promise
 * @param ctx.logEvent(kind, message)
 * @returns {{ lastTs, snapshot, error }}
 */
export async function checkDefA({ db, row, cfg, candles, loadInstruments, notify, logEvent, now = Date.now(), from }) {
  const gift = await candles(291849, { from });
  if (gift.length < 300) return { error: `Not enough GIFT history yet: ${gift.length} candles` };
  const GL = lines(gift);
  const last = gift.length - 1;
  const lastTs = gift[last].time;
  const { setups } = findSetups(gift, GL);
  const positions = loadPositions(db, row.id);
  const events = [];
  let lastSignal = null;

  // 1. New signals (only candles after the one seen last time; none on the first look).
  const fresh = row.last_candle_ts == null ? [] : setups.map(signalOf).filter((s) => s && s.ts > row.last_candle_ts);
  for (const sig of fresh) {
    if (positions.some((p) => p.signalTs === sig.ts)) continue;
    const base = { ts: sig.ts, side: sig.side };
    if (now - (sig.ts + M15) > STALE_MS) {
      lastSignal = { ...base, skipped: 'seen too late (the server was not checking)' };
      logEvent('skipped', `${row.name}: GIFT ${sig.side} signal at ${when(sig.ts)} seen too late, not sent`);
      continue;
    }
    let plan; let p;
    try {
      const day = istDay(sig.ts);
      const opts = niftyOptions(await loadInstruments());
      const expiry = pickExpiry(opts.expiries, day);
      if (!expiry) throw new Error('no NIFTY expiry within 12 days');
      const spotBar = (await candles(NIFTY_SPOT_TOKEN, { from: day })).find((b) => b.time === sig.ts);
      if (!spotBar) throw new Error('no NIFTY 50 candle for the signal');
      const strike = Math.round(spotBar.close / 50) * 50;
      const type = sig.side === 'long' ? 'CE' : 'PE';
      const buyI = opts.find(expiry, strike, type);
      const oppI = opts.find(expiry, strike, type === 'CE' ? 'PE' : 'CE');
      if (!buyI || !oppI) throw new Error(`NIFTY ${expiry} ${strike} options not listed`);
      const bBars = await candles(buyI.token, { from, option: true });
      const oBars = await candles(oppI.token, { from, option: true });
      const buy = optionState(bBars, sig.ts);
      const opp = optionState(oBars, sig.ts);
      plan = planTrade({ sig, spot: spotBar.close, strike, buy, opp, lot: buyI.lot, budget: cfg.riskBudget });
      p = {
        id: `${sig.ts}`, side: sig.side, signalTs: sig.ts, subcase: sig.subcase, expiry, strike, type, dte: dte(expiry, day),
        token: buyI.token, symbol: buyI.symbol, oppToken: oppI.token, oppSymbol: oppI.symbol, lot: buyI.lot, budget: cfg.riskBudget,
        entryTs: buy?.ts ?? sig.ts,
      };
    } catch (e) {
      lastSignal = { ...base, skipped: e.message };
      logEvent('skipped', `${row.name}: GIFT ${sig.side} signal at ${when(sig.ts)} not checked: ${e.message}`);
      continue;
    }
    if (!plan.ok) {
      lastSignal = { ...base, skipped: plan.reason, contract: contractText(p) };
      logEvent('skipped', `${row.name}: GIFT ${sig.side} signal at ${when(sig.ts)} skipped, ${plan.reason} (${contractText(p)})`);
      continue;
    }
    Object.assign(p, {
      status: 'open', pattern: plan.pattern, entry: plan.entry, lots: plan.lots, qty: plan.qty, gift: plan.gift,
      optionStop: plan.optionStop, trailFrom: plan.trailFrom, oppPrevHi: plan.oppPrevHi, openedAt: now,
    });
    positions.push(p);
    lastSignal = { ...base, taken: contractText(p) };
    logEvent('fired', `${row.name}: BUY ${contractText(p)} near ₹${n2(p.entry)}, ${p.lots} lots (Pattern ${p.pattern})`);
    events.push({ p, kind: 'entry' });
  }

  // 2. Exits for open positions.
  for (const p of positions) {
    if (p.status === 'closed') continue;
    const bBars = await candles(p.token, { from, option: true });
    const oBars = await candles(p.oppToken, { from, option: true });
    const crossTs = giftCrossBack(gift, GL, p.side, p.signalTs);
    let ex = findExit(p, bBars, lines(bBars), oBars, crossTs);
    const expired = istDay(now) > p.expiry || (istDay(now) === p.expiry && istHM(now) >= '15:30');
    if (!ex && expired) {
      const lastBar = bBars.filter((b) => istDay(b.time) <= p.expiry).at(-1);
      ex = { reason: 'expiry', ts: lastBar?.time ?? now, price: lastBar?.close ?? 0 };
    }
    if (!ex) continue;
    const was = p.status;
    if (ex.pending) {
      if (was === 'exiting') continue;
      p.status = 'exiting'; p.exit = { reason: ex.reason, ts: ex.ts, price: null };
      events.push({ p, kind: 'exit' });
    } else {
      p.status = 'closed'; p.exit = { reason: ex.reason, ts: ex.ts, price: ex.price }; p.pnl = (ex.price - p.entry) * p.qty; p.closedAt = now;
      events.push({ p, kind: was === 'exiting' ? 'closed' : 'exit' });
    }
    logEvent('exit', `${row.name}: ${p.status === 'exiting' ? 'exit at the open' : 'exit'} ${contractText(p)}: ${EXIT_TEXT[ex.reason]}${p.pnl != null ? ` (${rs(p.pnl)})` : ''}`);
  }
  savePositions(db, row.id, positions);

  // 3. Messages (after saving, so a slow channel can't make us send twice).
  let error = null;
  for (const e of events) {
    const m = e.kind === 'entry' ? entryMessage(e.p) : exitMessage(e.p);
    const r = await notify(m.html, m.push, { silent: e.kind === 'closed' });
    if (r?.error) error = r.error;
  }

  const cur = setups.at(-1);
  const snapshot = {
    ts: lastTs, close: gift[last].close,
    trend: GL.h50[last] != null && GL.h130[last] != null ? (GL.h50[last] > GL.h130[last] ? 'up' : 'down') : null,
    setup: cur && cur.endTs == null ? { side: cur.side, since: cur.crossTs, level: cur.level, stop: cur.stop, signalled: cur.signals.length > 0 } : null,
    lastSignal: lastSignal || P(row.snapshot)?.lastSignal || null,
    positions: positions.slice(-10).reverse().map((p) => ({
      id: p.id, contract: contractText(p), side: p.side, status: p.status, entry: p.entry, lots: p.lots, optionStop: p.optionStop,
      pattern: p.pattern, signalTs: p.signalTs, exit: p.exit || null, pnl: p.pnl ?? null,
    })),
  };
  return { lastTs, snapshot, error };
}

const P = (v) => { try { return v == null ? null : JSON.parse(v); } catch { return null; } };
