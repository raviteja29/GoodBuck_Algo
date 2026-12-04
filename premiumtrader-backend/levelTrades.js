// Prediction + HMA trend trades with week-level exits. Analysis only — never places trades.
//
// SHORT (LONG is the mirror image):
//  - Setup: HMA 50 has crossed below HMA 130 (at a candle close) and is sloping down
//    (its last close below the close before).
//  - Filter: that day's next-day prediction says Down (2/3 or 3/3).
//  - Entry: any touch of the LIVE HMA 50 in 09:15–15:30, at the touch price (the open if
//    price opened at/above the line). One trade at a time; every touch while flat is taken.
//  - SL: the highest high since HMA 50 last turned up. Skipped if more than 200 points away.
//  - Exits are checked on 09:15–15:30 candles only (outside hours the trade carries on; a
//    level crossed at night but not reached again in session does not count — a gap at
//    09:15 fills at the open). The SL is checked on the entry candle too (conservative).
//  - Exit options: week Mid · week Low · half at Mid + half at Low · same-day 15:30 ·
//    expiry 15:30. Every option also ends at the expiry's 15:30 close (the levels roll then).
//    A target that is not beyond the entry = no trade for that option.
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
 * days: Map(date → { dir, agree, of, levels:{High,Mid,Low}, expiry }) — one per predicted session.
 * filter: 'pred' = side must match the prediction; 'none' = any day that has a prediction.
 */
export function simulateLevelTrades({ bars, fast, slow, days, exit, filter = 'pred', opts = LEVEL_TRADES }) {
  const closes = bars.map((b) => b.close);
  const inSession = (b) => {
    const m = istMin(b.ts), wd = new Date(b.ts + IST).getUTCDay();
    return wd !== 0 && wd !== 6 && m >= opts.sessionStartMin && m < opts.sessionEndMin;
  };
  const sessionEnd = (day) => Date.parse(`${day}T15:30:00+05:30`);
  const trades = [];
  let regime = null; // 'short' after HMA 50 crosses below HMA 130, 'long' after it crosses above
  let turnUp = -1, turnDown = -1; // the candle where HMA 50 last bottomed / peaked
  let pos = null;

  const finish = (leg, price, b, reason) => { leg.exit = price; leg.exitTs = b.ts; leg.reason = reason; };

  for (let i = 2; i < bars.length; i++) {
    const b = bars[i];
    const sess = inSession(b);
    let closedNow = false;

    // 1. Manage the open trade (session candles only).
    if (pos && sess) {
      const short = pos.side === 'short';
      const lastBar = b.ts + 15 * 60000 >= pos.endTs; // the 15:15 candle of the day the trade must end
      for (const leg of pos.legs) {
        if (leg.exit != null) continue;
        const hitSl = short ? b.high >= pos.sl : b.low <= pos.sl;
        if (hitSl) { finish(leg, i > pos.i && (short ? b.open >= pos.sl : b.open <= pos.sl) ? b.open : pos.sl, b, 'SL'); continue; }
        if (leg.target != null && i > pos.i && (short ? b.low <= leg.target : b.high >= leg.target)) {
          finish(leg, short ? Math.min(b.open, leg.target) : Math.max(b.open, leg.target), b, leg.name);
          continue;
        }
        if (lastBar) finish(leg, b.close, b, pos.endName);
      }
      if (pos.legs.every((l) => l.exit != null)) {
        const pts = pos.legs.reduce((s, l) => s + (short ? pos.entry - l.exit : l.exit - pos.entry), 0) / pos.legs.length;
        const exitTs = Math.max(...pos.legs.map((l) => l.exitTs));
        const reason = [...new Set(pos.legs.map((l) => l.reason))].join(' + ');
        trades.push({
          day: pos.day, side: pos.side, agree: pos.agree, of: pos.of, entryTs: pos.ts, entry: r2(pos.entry), sl: r2(pos.sl), risk: r2(pos.risk),
          zone: pos.zone, levels: pos.levels, exitTs, exitDay: istDate(exitTs), exit: r2(pos.legs.reduce((s, l) => s + l.exit, 0) / pos.legs.length),
          reason, pts: r2(pts), lot: pos.lot, rs: Math.round(pts * pos.lot), carried: istDate(exitTs) !== pos.day,
        });
        pos = null;
        closedNow = true; // a new trade from the next candle
      }
    }

    // 2. A new trade: flat, in session, a live setup sloping its way, a touch of the live HMA 50.
    if (!pos && !closedNow && sess && regime && turnUp >= 0 && turnDown >= 0) {
      const side = regime, short = side === 'short';
      const day = istDate(b.ts);
      const d = days.get(day);
      const sloping = short ? fast[i - 1] < fast[i - 2] : fast[i - 1] > fast[i - 2];
      const want = short ? 'down' : 'up';
      if (d && sloping && (filter === 'none' || d.dir === want)) {
        const live = liveLineAt(closes, 'hma', 50, i);
        const meet = live && liveMeetingPrice(live);
        if (meet != null && Number.isFinite(meet)) {
          const gapped = short ? b.open >= meet : b.open <= meet;
          const touched = short ? b.high >= meet : b.low <= meet;
          if (gapped || touched) {
            const entry = gapped ? b.open : meet;
            let sl = null;
            for (let j = short ? turnUp : turnDown; j < i; j++) sl = sl == null ? (short ? bars[j].high : bars[j].low) : short ? Math.max(sl, bars[j].high) : Math.min(sl, bars[j].low);
            const risk = short ? sl - entry : entry - sl;
            const L = d.levels;
            const far = short ? L.Low : L.High;
            const beyond = (lvl) => (short ? lvl < entry : lvl > entry);
            let legs = null;
            if (exit === 'mid') legs = beyond(L.Mid) ? [{ name: 'Mid', target: L.Mid }] : null;
            else if (exit === 'far') legs = beyond(far) ? [{ name: short ? 'Low' : 'High', target: far }] : null;
            else if (exit === 'split') legs = beyond(L.Mid) ? [{ name: 'Mid', target: L.Mid }, { name: short ? 'Low' : 'High', target: far }] : null;
            else legs = [{ name: null, target: null }];
            const endDay = exit === 'day' ? day : d.expiry;
            if (risk > 0 && risk <= opts.maxRisk && legs && endDay && sessionEnd(endDay) <= bars.at(-1).ts + 15 * 60000) {
              pos = {
                side, i, ts: b.ts, day, entry, sl, risk, legs, agree: d.agree, of: d.of, lot: lotOn(day),
                zone: zoneOf(entry, L), levels: [r2(L.High), r2(L.Mid), r2(L.Low)],
                endTs: sessionEnd(endDay), endName: exit === 'day' ? '15:30' : 'Expiry',
              };
              // The SL can be hit on the entry candle itself (conservative).
              const hit = short ? b.high >= sl : b.low <= sl;
              const endsNow = b.ts + 15 * 60000 >= pos.endTs; // entered on the last candle of its window
              if (hit || endsNow) {
                const out = hit ? sl : b.close, pts = short ? entry - out : out - entry;
                trades.push({
                  day, side, agree: d.agree, of: d.of, entryTs: b.ts, entry: r2(entry), sl: r2(sl), risk: r2(risk), zone: pos.zone, levels: pos.levels,
                  exitTs: b.ts, exitDay: day, exit: r2(out), reason: hit ? 'SL' : pos.endName, pts: r2(pts), lot: pos.lot, rs: Math.round(pts * pos.lot), carried: false,
                });
                pos = null;
              }
            }
          }
        }
      }
    }

    // 3. Candle close: HMA 50 turns and crosses (they apply from the next candle).
    if ([fast[i], fast[i - 1], fast[i - 2]].every(Number.isFinite)) {
      if (fast[i] > fast[i - 1] && fast[i - 1] <= fast[i - 2]) turnUp = i - 1;
      if (fast[i] < fast[i - 1] && fast[i - 1] >= fast[i - 2]) turnDown = i - 1;
    }
    if ([fast[i], fast[i - 1], slow[i], slow[i - 1]].every(Number.isFinite)) {
      if (fast[i - 1] >= slow[i - 1] && fast[i] < slow[i]) regime = 'short';
      else if (fast[i - 1] <= slow[i - 1] && fast[i] > slow[i]) regime = 'long';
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
    lists[e.key] = pred.sort((a, b) => b.entryTs - a.entryTs).map((x) => ({ ...x, entryTs: undefined, exitTs: undefined, entryAt: x.entryTs, exitAt: x.exitTs }));
  }
  return { tables: { maxRisk: LEVEL_TRADES.maxRisk, lots: NIFTY_LOTS, strategies }, lists };
}
