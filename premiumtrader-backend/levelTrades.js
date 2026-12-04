// Prediction + HMA trend trades with week-level exits. Analysis only — never places trades.
//
// SHORT (LONG is the mirror image):
//  - Setup: HMA 50 crosses below HMA 130 (confirmed at a candle close; a touch on that cross
//    candle counts). Each cross starts a new setup and cancels the previous one's marked
//    level; it never closes an open trade.
//  - Touch: the first touch of the LIVE HMA 50 while it slopes down (its last close below
//    the close before), at any hour. The touch price becomes the setup's level and its SL is
//    fixed then: the highest high since HMA 50 last turned up (> 200 points away = no setup).
//  - Entry: at the level, on a 09:15–15:30 candle that trades it — the touch candle itself if
//    the touch was in session, otherwise when price comes back to the level. Re-entries at the
//    same level while the setup lives (until its SL is hit or the next cross).
//  - Filter: the entry day's next-day prediction says Down (2/3 or 3/3).
//  - One open short and one open long at most; both can be open together, each with its SL.
//  - Exits are checked on 09:15–15:30 candles only (outside hours the trade carries on; a gap
//    past a level at 09:15 fills at the open). The SL is checked on the entry candle too.
//  - Exit options: week Mid · week Low · half at Mid + half at Low · same-day 15:30 ·
//    expiry 15:30. Every option also ends at the expiry's 15:30 close; a trade entered on
//    expiry day runs to the next expiry. A target not beyond the entry = no trade for that option.
//  - Levels: the fixed week (the last completed expiry week) of the entry day.
//  - ₹ = points × the NIFTY lot size in force on the entry day (futures-equivalent, no costs).

import { liveLineAt, liveMeetingPrice } from './strategy/indicators.js';

export const LEVEL_TRADES = {
  maxRisk: 200,
  sessionStartMin: 9 * 60 + 15,
  sessionEndMin: 15 * 60 + 30,
};

// NIFTY lot size by date (contracts from that day).
export const NIFTY_LOTS = [['2021-07-01', 50], ['2024-04-26', 25], ['2024-11-20', 75], ['2025-12-31', 65]];
export const lotOn = (day) => { let lot = NIFTY_LOTS[0][1]; for (const [d, l] of NIFTY_LOTS) if (day >= d) lot = l; return lot; };

export const EXITS = [
  { key: 'mid', label: 'Week Mid' },
  { key: 'far', label: 'Week Low (short) / High (long)' },
  { key: 'split', label: 'Half at Mid, half at Low/High' },
  { key: 'day', label: 'Same day 15:30' },
  { key: 'expiry', label: 'Expiry 15:30' },
];

const IST = 330 * 60000;
const iso = (d) => d.toISOString().slice(0, 10);
const istMin = (ts) => { const d = new Date(ts + IST); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const istDate = (ts) => iso(new Date(ts + IST));
const r2 = (v) => Math.round(v * 100) / 100;
const zoneOf = (p, L) => (p > L.High ? 'above High' : p >= L.Mid ? 'Mid–High' : p >= L.Low ? 'Low–Mid' : 'below Low');
export const ZONES = ['above High', 'Mid–High', 'Low–Mid', 'below Low'];

/**
 * bars: GIFT 15m candles oldest first; fast/slow: HMA 50 / HMA 130 at each close.
 * days: Map(date → { dir, agree, of, levels:{High,Mid,Low}, expiry }) — one per predicted session;
 *       `expiry` = the expiry a trade entered that day runs to.
 * filter: 'pred' = side must match the prediction; 'none' = any day that has a prediction.
 */
export function simulateLevelTrades({ bars, fast, slow, days, exit, filter = 'pred', opts = LEVEL_TRADES }) {
  const closes = bars.map((b) => b.close);
  const inSession = (b) => {
    const m = istMin(b.ts), wd = new Date(b.ts + IST).getUTCDay();
    return wd !== 0 && wd !== 6 && m >= opts.sessionStartMin && m < opts.sessionEndMin;
  };
  const sessionEnd = (day) => Date.parse(`${day}T15:30:00+05:30`);
  const lastEnd = bars.at(-1).ts + 15 * 60000;
  const tradesAt = (b, price) => b.low <= price && b.high >= price;
  const trades = [];
  let setup = null; // { side, level, sl, entries, dead }
  let turnUp = -1, turnDown = -1; // the candle where HMA 50 last bottomed / peaked
  const pos = { short: null, long: null };

  const record = (p, legs, exitBar) => {
    const short = p.side === 'short';
    const pts = legs.reduce((s, l) => s + (short ? p.entry - l.exit : l.exit - p.entry), 0) / legs.length;
    const exitTs = Math.max(...legs.map((l) => l.exitTs ?? exitBar.ts));
    trades.push({
      day: p.day, side: p.side, kind: p.kind, agree: p.agree, of: p.of, touchTs: p.touchTs, entryTs: p.ts, entry: r2(p.entry), sl: r2(p.sl), risk: r2(p.risk),
      zone: p.zone, levels: p.levels, expiry: p.endDay, exitTs, exitDay: istDate(exitTs), exit: r2(legs.reduce((s, l) => s + l.exit, 0) / legs.length),
      reason: [...new Set(legs.map((l) => l.reason))].join(' + '), pts: r2(pts), lot: p.lot, rs: Math.round(pts * p.lot), carried: istDate(exitTs) !== p.day,
    });
  };

  /** One session candle for an open trade; true when it is fully closed. */
  const manage = (p, b, i) => {
    const short = p.side === 'short';
    const lastBar = b.ts + 15 * 60000 >= p.endTs; // the 15:15 candle of the day the trade must end
    for (const leg of p.legs) {
      if (leg.exit != null) continue;
      if (short ? b.high >= p.sl : b.low <= p.sl) {
        Object.assign(leg, { exit: i > p.i && (short ? b.open >= p.sl : b.open <= p.sl) ? b.open : p.sl, exitTs: b.ts, reason: 'SL' });
      } else if (leg.target != null && i > p.i && (short ? b.low <= leg.target : b.high >= leg.target)) {
        Object.assign(leg, { exit: short ? Math.min(b.open, leg.target) : Math.max(b.open, leg.target), exitTs: b.ts, reason: leg.name });
      } else if (lastBar) {
        Object.assign(leg, { exit: b.close, exitTs: b.ts, reason: p.endName });
      }
    }
    if (p.legs.some((l) => l.exit == null)) return false;
    record(p, p.legs, b);
    return true;
  };

  for (let i = 2; i < bars.length; i++) {
    const b = bars[i];
    const sess = inSession(b);
    const closedNow = { short: false, long: false };

    // 1. Open trades (session candles only).
    if (sess) for (const side of ['short', 'long']) if (pos[side] && manage(pos[side], b, i)) { pos[side] = null; closedNow[side] = true; }

    // 2. A cross confirmed at this candle's close starts a new setup; a touch on the cross
    //    candle itself counts (e.g. HMA 50 crosses on the 09:15 candle that touched it).
    if ([fast[i], fast[i - 1], slow[i], slow[i - 1]].every(Number.isFinite)) {
      if (fast[i - 1] >= slow[i - 1] && fast[i] < slow[i]) setup = { side: 'short', level: null, sl: null, entries: 0, dead: false };
      else if (fast[i - 1] <= slow[i - 1] && fast[i] > slow[i]) setup = { side: 'long', level: null, sl: null, entries: 0, dead: false };
    }

    // 3. The live setup: first touch (any hour) marks the level and fixes the SL.
    if (setup && !setup.dead && setup.level == null) {
      const short = setup.side === 'short';
      const sloping = short ? fast[i - 1] < fast[i - 2] : fast[i - 1] > fast[i - 2];
      const live = sloping ? liveLineAt(closes, 'hma', 50, i) : null;
      const meet = live && liveMeetingPrice(live);
      if (meet != null && Number.isFinite(meet)) {
        const gapped = short ? b.open >= meet : b.open <= meet;
        if (gapped || (short ? b.high >= meet : b.low <= meet)) {
          const level = gapped ? live.a + live.b * b.open : meet;
          let sl = null;
          for (let j = short ? turnUp : turnDown; j >= 0 && j < i; j++) sl = sl == null ? (short ? bars[j].high : bars[j].low) : short ? Math.max(sl, bars[j].high) : Math.min(sl, bars[j].low);
          const risk = sl == null ? null : short ? sl - level : level - sl;
          if (risk == null || risk <= 0 || risk > opts.maxRisk) setup.dead = true;
          else Object.assign(setup, { level, sl, touchTs: b.ts });
        }
      }
    }

    // 4. Entry at the level on a session candle that trades it, while flat on that side.
    if (sess && setup && !setup.dead && setup.level != null) {
      const { side } = setup, short = side === 'short';
      const day = istDate(b.ts), d = days.get(day);
      if (!pos[side] && !closedNow[side] && d && (filter === 'none' || d.dir === (short ? 'down' : 'up')) && tradesAt(b, setup.level)) {
        const entry = setup.level, { sl } = setup, risk = short ? sl - entry : entry - sl;
        const L = d.levels, far = short ? L.Low : L.High;
        const beyond = (lvl) => (short ? lvl < entry : lvl > entry);
        let legs = null;
        if (exit === 'mid') legs = beyond(L.Mid) ? [{ name: 'Mid', target: L.Mid }] : null;
        else if (exit === 'far') legs = beyond(far) ? [{ name: short ? 'Low' : 'High', target: far }] : null;
        else if (exit === 'split') legs = beyond(L.Mid) ? [{ name: 'Mid', target: L.Mid }, { name: short ? 'Low' : 'High', target: far }] : null;
        else legs = [{ name: null, target: null }];
        const endDay = exit === 'day' ? day : d.expiry;
        if (legs && endDay && sessionEnd(endDay) <= lastEnd) {
          const kind = setup.entries === 0 ? (setup.touchTs === b.ts ? 'touch' : 'level') : 're-entry';
          setup.entries += 1;
          const p = {
            side, kind, i, ts: b.ts, touchTs: setup.touchTs, day, entry, sl, risk, legs, agree: d.agree, of: d.of, lot: lotOn(day),
            zone: zoneOf(entry, L), levels: [r2(L.High), r2(L.Mid), r2(L.Low)], endDay,
            endTs: sessionEnd(endDay), endName: exit === 'day' ? '15:30' : 'Expiry',
          };
          pos[side] = p;
          if (manage(p, b, i)) pos[side] = null; // SL on the entry candle, or entered on the last candle
        }
      }
    }

    // 5. A session candle through the SL ends the setup (no more re-entries).
    if (sess && setup && !setup.dead && setup.level != null && (setup.side === 'short' ? b.high >= setup.sl : b.low <= setup.sl)) setup.dead = true;

    // 6. Candle close: HMA 50 turns (they apply from the next candle).
    if ([fast[i], fast[i - 1], fast[i - 2]].every(Number.isFinite)) {
      if (fast[i] > fast[i - 1] && fast[i - 1] <= fast[i - 2]) turnUp = i - 1;
      if (fast[i] < fast[i - 1] && fast[i - 1] >= fast[i - 2]) turnDown = i - 1;
    }
  }
  return trades;
}

/** Totals, R, drawdown (points and ₹) and streaks for a list of trades. */
export function tradeStats(label, list) {
  const t = [...list].sort((a, b) => a.exitTs - b.exitTs);
  const n = t.length;
  if (!n) return { label, n: 0 };
  let eq = 0, peak = 0, dd = 0, eqR = 0, peakR = 0, ddR = 0, streak = 0, worstStreak = 0;
  const months = new Map();
  for (const x of t) {
    eq += x.pts; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq);
    eqR += x.rs; peakR = Math.max(peakR, eqR); ddR = Math.max(ddR, peakR - eqR);
    streak = x.pts < 0 ? streak + 1 : 0; worstStreak = Math.max(worstStreak, streak);
    const m = x.exitDay.slice(0, 7), o = months.get(m) || { pts: 0, rs: 0 };
    o.pts += x.pts; o.rs += x.rs; months.set(m, o);
  }
  const worst = [...months.entries()].sort((a, b) => a[1].pts - b[1].pts)[0];
  const sum = (f) => t.reduce((s, x) => s + f(x), 0);
  const heldDays = sum((x) => (Date.parse(x.exitDay) - Date.parse(x.day)) / 86400000);
  return {
    label, n,
    wins: t.filter((x) => x.pts > 0).length,
    sl: t.filter((x) => x.reason.includes('SL')).length,
    target: t.filter((x) => /Mid|Low|High/.test(x.reason)).length,
    avgRisk: r2(sum((x) => x.risk) / n), maxRisk: r2(Math.max(...t.map((x) => x.risk))),
    avgPts: r2(sum((x) => x.pts) / n), worstPts: r2(Math.min(...t.map((x) => x.pts))),
    gapLosses: t.filter((x) => x.pts < -x.risk - 0.01).length, avgR: r2(sum((x) => x.pts / x.risk) / n),
    totalPts: r2(eq), totalRs: Math.round(eqR), maxDdPts: r2(dd), maxDdRs: Math.round(ddR),
    worstStreak, worstMonth: worst ? { month: worst[0], pts: r2(worst[1].pts), rs: Math.round(worst[1].rs) } : null,
    avgDays: r2(heldDays / n), carried: t.filter((x) => x.carried).length,
  };
}

/** Every exit option: grouped stats, entry-zone breakdown, and the trades themselves. */
export function levelTradeTables({ bars, fast, slow, days }) {
  const strategies = [];
  const lists = {};
  for (const e of EXITS) {
    const pred = simulateLevelTrades({ bars, fast, slow, days, exit: e.key, filter: 'pred' });
    const any = simulateLevelTrades({ bars, fast, slow, days, exit: e.key, filter: 'none' });
    const groups = [];
    for (const side of ['short', 'long']) {
      const name = side === 'short' ? 'Short · Down' : 'Long · Up';
      const s = pred.filter((x) => x.side === side);
      groups.push(tradeStats(`${name} 3/3`, s.filter((x) => x.agree === 3)));
      groups.push(tradeStats(`${name} 2/3`, s.filter((x) => x.agree === 2)));
      groups.push(tradeStats(`${name} (all)`, s));
    }
    groups.push(tradeStats('Both sides', pred));
    const baseline = [
      tradeStats('Short · any prediction', any.filter((x) => x.side === 'short')),
      tradeStats('Long · any prediction', any.filter((x) => x.side === 'long')),
      tradeStats('Both · any prediction', any),
    ];
    const zones = [];
    for (const side of ['short', 'long']) for (const z of ZONES) {
      const s = pred.filter((x) => x.side === side && x.zone === z);
      if (s.length) zones.push(tradeStats(`${side === 'short' ? 'Short' : 'Long'} · entry ${z}`, s));
    }
    strategies.push({ key: e.key, label: e.label, groups, baseline, zones });
    lists[e.key] = pred.sort((a, b) => b.entryTs - a.entryTs).map((x) => ({ ...x, entryTs: undefined, exitTs: undefined, touchTs: undefined, entryAt: x.entryTs, exitAt: x.exitTs, touchAt: x.touchTs }));
  }
  return { tables: { maxRisk: LEVEL_TRADES.maxRisk, lots: NIFTY_LOTS, strategies }, lists };
}
