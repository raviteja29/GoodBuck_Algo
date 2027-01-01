// Cross Pullback (HMA 50/130, 15m) credit-spread study on GIFT NIFTY.
// Analysis only: reads the candles table, prints tables, writes nothing, never trades.
//
//   node premiumtrader-backend/scripts/crossPullbackStudy.mjs            (uses DB_PATH, e.g. /var/data/goodbuck.db)
//   node premiumtrader-backend/scripts/crossPullbackStudy.mjs --db=path  (any SQLite file with the candles table)
//
// Base plan: target 1R, hold to expiry, max stop 200, session 09:15-15:30.
// Variants change one thing at a time so each row shows what that choice does.

import { DatabaseSync } from 'node:sqlite';
import { normalizeConfig, DEFAULT_CROSS_CONFIG } from '../strategy/config.js';
import { runStrategy } from '../strategy/backtest.js';
import { lotOn } from '../levelTrades.js';

const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const DB = arg('db') || process.env.DB_PATH || new URL('../data/goodbuck.db', import.meta.url).pathname;
const db = new DatabaseSync(DB, { readOnly: true });
const candles = db.prepare("SELECT ts, open, high, low, close FROM candles WHERE instrument_token = 291849 AND interval = '15minute' ORDER BY ts").all()
  .map((r) => ({ time: r.ts, open: r.open, high: r.high, low: r.low, close: r.close, volume: 0 }));
if (candles.length < 1000) { console.log(`Only ${candles.length} GIFT candles in ${DB}`); process.exit(1); }

const day = (ts) => new Date(ts + 330 * 60000).toISOString().slice(0, 10);
const from = day(candles[0].time + 30 * 86400000); // ~1 month warm-up for HMA 130
const to = day(candles.at(-1).time);

const base = {
  exits: { targetR: 1, targetMode: 'r', afterStop: 'exit' },
  holding: 'expiry',
  positions: 'both',
  risk: { lots: 1, lotSize: 1, minStop: 0, maxStop: 200 },
  overlay: { enabled: false },
};
const merge = (o) => {
  const { config, errors } = normalizeConfig({ ...DEFAULT_CROSS_CONFIG, ...base, ...o,
    exits: { ...base.exits, ...o.exits }, risk: { ...base.risk, ...o.risk } });
  if (errors.length) throw new Error(JSON.stringify(errors));
  return config;
};

const VARIANTS = [
  ['A  Plan: both sides, SL exit', {}],
  ['B  One at a time, SL exit', { positions: 'single' }],
  ['C  One at a time, reverse on touch', { positions: 'single', exits: { afterStop: 'reverse-touch' } }],
  ['D  One at a time, flip on SL', { positions: 'single', exits: { afterStop: 'flip' } }],
  ['E  Plan, no max stop', { risk: { maxStop: 0 } }],
  ['F  Plan, target 2R', { exits: { targetR: 2 } }],
  ['G  Plan, weekly Fib target', { exits: { targetMode: 'weekly-fib' } }],
  ['H  Plan, overnight (no expiry exit)', { holding: 'overnight' }],
];

function stats(trades) {
  const n = trades.length;
  const pts = trades.map((t) => t.points);
  const wins = pts.filter((p) => p > 0).length;
  let eq = 0, peak = 0, dd = 0, eqRs = 0, peakRs = 0, ddRs = 0, streak = 0, worstStreak = 0;
  for (const t of [...trades].sort((a, b) => (a.exitTs ?? a.entryTs) - (b.exitTs ?? b.entryTs))) {
    eq += t.points; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq);
    eqRs += t.points * lotOn(day(t.entryTs)); peakRs = Math.max(peakRs, eqRs); ddRs = Math.max(ddRs, peakRs - eqRs);
    streak = t.points < 0 ? streak + 1 : 0; worstStreak = Math.max(worstStreak, streak);
  }
  const risks = trades.map((t) => Math.abs(t.entryPrice - t.stop)).filter(Number.isFinite);
  const months = new Map();
  for (const t of trades) { const m = day(t.entryTs).slice(0, 7); months.set(m, (months.get(m) || 0) + t.points); }
  const worstMonth = [...months.entries()].sort((a, b) => a[1] - b[1])[0];
  return {
    n, wins, winPct: n ? (100 * wins / n) : 0,
    pts: eq, avg: n ? eq / n : 0, worst: n ? Math.min(...pts) : 0,
    avgRisk: risks.length ? risks.reduce((a, b) => a + b, 0) / risks.length : 0,
    dd, rs: eqRs, ddRs, worstStreak, worstMonth,
    byExit: trades.reduce((m, t) => (m[t.exitReason] = (m[t.exitReason] || 0) + 1, m), {}),
  };
}

const r0 = (x) => Math.round(x).toLocaleString('en-IN');
console.log(`GIFT NIFTY 15m · ${from} → ${to} · ${candles.length} candles · P&L in index points, ₹ = points × NIFTY lot of the entry date\n`);
const rows = [];
for (const [label, o] of VARIANTS) {
  const { trades } = runStrategy({ candles, from, to, config: merge(o) });
  const s = stats(trades);
  const sides = ['short', 'long'].map((side) => stats(trades.filter((t) => t.side === side)));
  rows.push({ label, s, sides, trades });
}
console.table(Object.fromEntries(rows.map(({ label, s }) => [label, {
  trades: s.n, 'win %': s.winPct.toFixed(0), points: r0(s.pts), 'avg/trade': s.avg.toFixed(1),
  'avg risk': s.avgRisk.toFixed(0), 'worst trade': r0(s.worst), 'max DD pts': r0(s.dd),
  '₹ total (1 lot)': r0(s.rs), '₹ max DD': r0(s.ddRs), 'loss streak': s.worstStreak,
  'worst month': s.worstMonth ? `${s.worstMonth[0]} ${r0(s.worstMonth[1])}` : '-',
}])));

console.log('\nShort vs long');
console.table(Object.fromEntries(rows.flatMap(({ label, sides }) => ['short', 'long'].map((side, i) => [`${label.slice(0, 2)} ${side}`, {
  trades: sides[i].n, 'win %': sides[i].winPct.toFixed(0), points: r0(sides[i].pts), 'max DD pts': r0(sides[i].dd),
}]))));

console.log('\nHow trades ended');
console.table(Object.fromEntries(rows.map(({ label, s }) => [label.slice(0, 2), s.byExit])));

console.log('\nBy year (plan A)');
const byYear = new Map();
for (const t of rows[0].trades) { const y = day(t.entryTs).slice(0, 4); if (!byYear.has(y)) byYear.set(y, []); byYear.get(y).push(t); }
console.table(Object.fromEntries([...byYear].map(([y, ts]) => { const s = stats(ts); return [y, { trades: s.n, 'win %': s.winPct.toFixed(0), points: r0(s.pts), 'max DD pts': r0(s.dd) }]; })));
