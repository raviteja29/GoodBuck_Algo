// GIFT NIFTY Cross Pullback signal, measured in NIFTY 50 index points, Dec 2023 -> today.
// Uses the app's own engine (strategy/backtest.js runStrategy) and the saved "Strat1" config.
// Analysis only: reads the DB, writes nothing, never trades.
//
//   node premiumtrader-backend/scripts/signalStudy.mjs                 (data/live.db, else data/render.db)
//   node premiumtrader-backend/scripts/signalStudy.mjs --db=path --cost=10
//
// Every trade is valued as NIFTY 50 points from entry close to exit close in the trade's direction
// (execution 'nifty50', instrumentMode 'index'), minus --cost points per trade (futures costs + slippage).
// Part 1: Strat1 and its two filters. Part 2: a grid of variants. Part 3: anchored walk-forward that
// picks a variant using only earlier trades, then trades it in the next 6 months.

import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { normalizeConfig } from '../strategy/config.js';
import { runStrategy } from '../strategy/backtest.js';
import { lotOn } from '../levelTrades.js';

const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const live = new URL('../data/live.db', import.meta.url).pathname;
const DB = arg('db') || (existsSync(live) ? live : new URL('../data/render.db', import.meta.url).pathname);
const COST = Number(arg('cost') ?? 10);
const db = new DatabaseSync(DB, { readOnly: true });
const load = (token) => db.prepare("SELECT ts, open, high, low, close FROM candles WHERE instrument_token = ? AND interval = '15minute' ORDER BY ts").all(token)
  .map((r) => ({ time: r.ts, open: r.open, high: r.high, low: r.low, close: r.close, volume: 0 }));
const gift = load(291849);
const nifty = load(256265);
const saved = db.prepare("SELECT config FROM strategies WHERE name = 'Strat1'").get();
if (!saved) { console.log('No strategy named Strat1 in', DB); process.exit(1); }
const STRAT1 = JSON.parse(saved.config);

const day = (ts) => new Date(ts + 330 * 60000).toISOString().slice(0, 10);
const from = day(gift[0].time + 30 * 86400000); // warm-up for HMA 130
const to = day(Math.min(gift.at(-1).time, nifty.at(-1).time));

function run(over) {
  const merged = {
    ...STRAT1, ...over,
    instrumentMode: 'index', execution: 'nifty50',
    exits: { ...STRAT1.exits, ...over.exits },
    session: { ...STRAT1.session, ...over.session },
    risk: { ...STRAT1.risk, lots: 1, lotSize: 1, ...over.risk },
    filters: { ...STRAT1.filters, ...over.filters },
  };
  const { config, errors } = normalizeConfig(merged);
  if (errors.length) throw new Error(JSON.stringify(errors));
  const { trades } = runStrategy({ candles: gift, from, to, config, executionCandles: nifty });
  return trades.map((t) => ({ side: t.side, entryTs: t.entryTs, exitTs: t.exitTs ?? t.entryTs, day: day(t.entryTs),
    exitReason: t.exitReason, gross: t.rawPoints, pts: t.rawPoints - COST }));
}

function stats(tr) {
  const n = tr.length;
  let eq = 0, pk = 0, dd = 0, rs = 0;
  for (const t of [...tr].sort((a, b) => a.exitTs - b.exitTs)) { eq += t.pts; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); rs += t.pts * lotOn(t.day); }
  const win = tr.filter((t) => t.pts > 0).length;
  const gw = tr.filter((t) => t.pts > 0).reduce((a, t) => a + t.pts, 0);
  const gl = -tr.filter((t) => t.pts <= 0).reduce((a, t) => a + t.pts, 0);
  return { n, win: n ? 100 * win / n : 0, pts: eq, gross: tr.reduce((a, t) => a + t.gross, 0), avg: n ? eq / n : 0, pf: gl ? gw / gl : Infinity, dd, rs };
}
const f0 = (x) => Math.round(x).toLocaleString('en-IN');
const row = (s) => ({ trades: s.n, 'win %': s.win.toFixed(0), 'gross pts': f0(s.gross), 'net pts': f0(s.pts), 'avg net': s.avg.toFixed(1),
  PF: s.pf.toFixed(2), 'max DD pts': f0(s.dd), 'Rs 1 lot': f0(s.rs) });
const halves = (tr) => {
  const g = new Map();
  for (const t of tr) { const h = `${t.day.slice(0, 4)}-H${Number(t.day.slice(5, 7)) <= 6 ? 1 : 2}`; if (!g.has(h)) g.set(h, []); g.get(h).push(t); }
  return g;
};

console.log(`DB ${DB}\nGIFT NIFTY signal (Strat1 engine), NIFTY 50 execution, ${from} -> ${to}; cost ${COST} pts/trade; ` +
  `Rs = net points x NIFTY lot of the entry date\nStrat1 as saved: ${JSON.stringify({ exits: STRAT1.exits, session: STRAT1.session, minStop: STRAT1.risk?.minStop, holding: STRAT1.holding, positions: STRAT1.positions, filters: STRAT1.filters })}\n`);

// ---------------------------------------------------------------- Part 1
const P1 = [
  ['Strat1 as saved', {}],
  ['+ skip 09:15 (start 09:30)', { session: { start: '09:30' } }],
  ['+ skip short between lines', { filters: { skipShortBetweenLines: true } }],
  ['Core: both filters', { session: { start: '09:30' }, filters: { skipShortBetweenLines: true } }],
];
const p1 = P1.map(([label, o]) => [label, run(o)]);
console.log('=== 1. STRAT1 AND ITS FILTERS ===');
console.table(Object.fromEntries(p1.map(([l, tr]) => [l, row(stats(tr))])));
console.log('Net points by half-year:');
const hs = [...new Set(p1.flatMap(([, tr]) => [...halves(tr).keys()]))].sort();
console.table(Object.fromEntries(p1.map(([l, tr]) => { const g = halves(tr); return [l, Object.fromEntries(hs.map((h) => [h, f0(stats(g.get(h) || []).pts)]))]; })));
for (const [l, tr] of [p1[0], p1[3]]) {
  console.log(`${l}: long ${f0(stats(tr.filter((t) => t.side === 'long')).pts)} pts (${tr.filter((t) => t.side === 'long').length}) | ` +
    `short ${f0(stats(tr.filter((t) => t.side === 'short')).pts)} pts (${tr.filter((t) => t.side === 'short').length})`);
}
const first = nifty.find((c) => day(c.time) >= from), last = nifty.at(-1);
console.log(`NIFTY 50 buy & hold over the same period: ${f0(last.close - first.close)} pts\n`);

// ---------------------------------------------------------------- Part 2
const grid = [];
for (const tgt of [['weekly-fib', 2], ['r', 1], ['r', 2], ['r', 3]])
  for (const afterStop of ['flip', 'exit', 'reverse-touch'])
    for (const minStop of [0, 100])
      for (const start of ['09:15', '09:30'])
        for (const skipS of [false, true])
          grid.push({ label: `${tgt[0] === 'r' ? tgt[1] + 'R' : 'fib'} ${afterStop} min${minStop} ${start}${skipS ? ' skipS' : ''}`,
            o: { exits: { targetMode: tgt[0], targetR: tgt[1], afterStop }, risk: { minStop }, session: { start }, filters: { skipShortBetweenLines: skipS } } });
const t0 = Date.now();
for (const g of grid) g.trades = run(g.o);
const ranked = grid.map((g) => ({ ...g, s: stats(g.trades) })).sort((a, b) => b.s.pts - a.s.pts);
console.log(`=== 2. VARIANT GRID (${grid.length} variants, ${((Date.now() - t0) / 1000).toFixed(0)}s) ===`);
const pos = ranked.filter((g) => g.s.pts > 0).length;
const med = ranked[Math.floor(ranked.length / 2)].s;
console.log(`Profitable after costs: ${pos}/${grid.length} | median variant ${f0(med.pts)} net pts, DD ${f0(med.dd)}`);
console.log('Top 8 and bottom 4:');
console.table(Object.fromEntries([...ranked.slice(0, 8), ...ranked.slice(-4)].map((g) => [g.label, row(g.s)])));
const dim = (fn) => {
  const m = new Map();
  for (const g of ranked) { const k = fn(g.label); if (!m.has(k)) m.set(k, []); m.get(k).push(g.s.pts); }
  return Object.fromEntries([...m].map(([k, v]) => [k, { variants: v.length, 'avg net pts': f0(v.reduce((a, b) => a + b, 0) / v.length) }]));
};
console.log('Average over the grid, by each setting:');
console.table({ ...dim((l) => 'target ' + l.split(' ')[0]), ...dim((l) => 'stop ' + l.split(' ')[1]), ...dim((l) => l.split(' ')[2]),
  ...dim((l) => 'start ' + l.split(' ')[3]), ...dim((l) => (l.includes('skipS') ? 'skip short-between' : 'no short filter')) });

// ---------------------------------------------------------------- Part 3
console.log('\n=== 3. ANCHORED WALK-FORWARD (pick the best variant on earlier trades by net pts / max DD, trade it for 6 months) ===');
const windows = [];
for (let y = 2024; y <= 2026; y++) for (const h of [1, 2]) {
  const s = `${y}-${h === 1 ? '01' : '07'}-01`, e = h === 1 ? `${y}-07-01` : `${y + 1}-01-01`;
  if (s >= '2024-07-01' && s <= to) windows.push([s, e]);
}
const score = (s) => (s.n < 10 ? -Infinity : s.pts / Math.max(s.dd, 100));
const wfTrades = [], fixedTrades = [];
const core = p1[3][1];
const wfRows = {};
for (const [ws, we] of windows) {
  const startTs = Date.parse(`${ws}T00:00:00+05:30`);
  let best = null;
  for (const g of grid) {
    const sc = score(stats(g.trades.filter((t) => t.exitTs < startTs)));
    if (!best || sc > best.sc) best = { g, sc };
  }
  const inW = (t) => t.day >= ws && t.day < we;
  const pick = best.g.trades.filter(inW);
  wfTrades.push(...pick); fixedTrades.push(...core.filter(inW));
  const all = grid.map((g) => stats(g.trades.filter(inW)).pts).sort((a, b) => a - b);
  wfRows[`${ws.slice(0, 7)}..`] = { 'picked variant': best.g.label, 'picked net pts': f0(stats(pick).pts),
    'Core Strat1 net pts': f0(stats(core.filter(inW)).pts), 'grid median': f0(all[Math.floor(all.length / 2)]),
    'grid worst': f0(all[0]), 'grid best': f0(all.at(-1)) };
}
console.table(wfRows);
console.table({ 'Walk-forward pick': row(stats(wfTrades)), 'Core Strat1 (fixed)': row(stats(fixedTrades)) });

// ---------------------------------------------------------------- Part 4
console.log('\n=== 4. TREND-PERIOD SENSITIVITY (best settings: weekly-fib, flip, minStop 100, start 09:30) ===');
const P4 = {};
for (const [fast, slow] of [[34, 89], [40, 100], [50, 100], [50, 130], [50, 200], [60, 150], [70, 180], [100, 260]]) {
  const tr = run({ trend: { ...STRAT1.trend, fastPeriod: fast, slowPeriod: slow }, session: { start: '09:30' } });
  const s = stats(tr), g = halves(tr);
  P4[`HMA ${fast}/${slow}`] = { ...row(s), 'losing half-years': [...g.values()].filter((x) => stats(x).pts < 0).length };
}
console.table(P4);
