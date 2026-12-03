// Next-day prediction from "similar week" × "similar day" on GIFT NIFTY 15m.
// Analysis only: prints tables, writes nothing, never trades.
//
//   node premiumtrader-backend/scripts/nextDayStudy.mjs            (uses DB_PATH, e.g. /var/data/goodbuck.db)
//   node premiumtrader-backend/scripts/nextDayStudy.mjs --db=path
//
// The fixed week is the last completed expiry week (day after one expiry → the next expiry).
// The rolling day is the latest complete day, 0…4 trading days after that week ended.
// For every earlier run of the same number of trading days (similar week, current score:
// the three lines' gaps and shapes, price not scored), the day at the same position after
// it (±1 day) is scored against the rolling day. Combined = week score × day score.
// The top 3 (non-overlapping) say what the NEXT day does:
//   (a) up / down, (b) range and high / low, (c) which of the week's High / Mid / Low it touches
//   and where it closes against them. Each match is measured against its own week's levels.
// Walk-forward: every past prediction only uses data from before its fixed week.

import { DatabaseSync } from 'node:sqlite';
import { computeHMASeries, computeSMASeries } from '../strategy/indicators.js';
import { SIMILARITY, dayProfiles, stretchOf, scoreWeek, weekdaysBetween } from '../similarity.js';
import { expiryDates } from './expiries.mjs';

const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const DB = arg('db') || process.env.DB_PATH || new URL('../data/goodbuck.db', import.meta.url).pathname;
const TOKEN = 291849;
const TOP = 3;
const IST = 330 * 60000, DAY = 86400000;
const cfg = SIMILARITY;

const db = new DatabaseSync(DB, { readOnly: true });
const bars = db.prepare("SELECT ts, open, high, low, close FROM candles WHERE instrument_token = ? AND interval = '15minute' ORDER BY ts").all(TOKEN);
if (bars.length < 1000) { console.log(`Only ${bars.length} GIFT candles in ${DB}`); process.exit(1); }
const lastTs = bars.at(-1).ts;
const fast = computeHMASeries(bars, 50), slow = computeHMASeries(bars, 130), sma = computeSMASeries(bars, 50);
const iso = (d) => d.toISOString().slice(0, 10);
const sessDay = (ts) => iso(new Date(ts + IST - cfg.dayStartMin * 60000));
const fmt = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: '2-digit', timeZone: 'UTC' });

// Trading days (complete ones only) with their OHLC.
const days = dayProfiles(bars, fast, slow, sma, cfg).filter((d) => d.start + DAY <= lastTs + 15 * 60000);
const ohlc = new Map();
for (const b of bars) {
  const k = sessDay(b.ts), o = ohlc.get(k);
  if (!o) ohlc.set(k, { open: b.open, high: b.high, low: b.low, close: b.close });
  else { o.high = Math.max(o.high, b.high); o.low = Math.min(o.low, b.low); o.close = b.close; }
}
const ix = new Map(days.map((d, i) => [d.day, i]));
const stats = (i) => ohlc.get(days[i].day);
const levelsOf = (dayKeys) => {
  const os = dayKeys.map((k) => ohlc.get(k)).filter(Boolean);
  const high = Math.max(...os.map((o) => o.high)), low = Math.min(...os.map((o) => o.low));
  return { High: high, Mid: (high + low) / 2, Low: low };
};
const zoneOf = (close, L) => (close > L.High ? 'above High' : close >= L.Mid ? 'Mid–High' : close >= L.Low ? 'Low–Mid' : 'below Low');

/** What day i+1 did after day i, against levels L. */
function nextDay(i, L) {
  const prev = stats(i).close, n = stats(i + 1);
  const touched = Object.fromEntries(Object.entries(L).map(([k, v]) => [k, Math.min(n.low, prev) <= v && Math.max(n.high, prev) >= v]));
  return {
    day: days[i + 1].day, chgPct: ((n.close - prev) / prev) * 100, chg: n.close - prev,
    rangePct: ((n.high - n.low) / prev) * 100, range: n.high - n.low,
    upPct: ((n.high - prev) / prev) * 100, downPct: ((prev - n.low) / prev) * 100,
    touched, zone: zoneOf(n.close, L),
  };
}

const stretchCache = new Map();
const stretch = (j, n) => { const k = `${j}:${n}`; if (!stretchCache.has(k)) stretchCache.set(k, stretchOf(days, j, n, cfg)); return stretchCache.get(k); };
const dayCfg = { ...cfg, minBuckets: cfg.minHoursPerDay };

// Expiry weeks as trading-day index ranges.
const expiries = expiryDates(days[0].day, iso(new Date(lastTs + 10 * DAY)));
const weeks = [];
for (let k = 1; k < expiries.length; k++) {
  const idxs = days.map((d, i) => (d.day > expiries[k - 1] && d.day <= expiries[k] ? i : -1)).filter((i) => i >= 0);
  if (idxs.length < 2 || days[idxs.at(-1)].day !== expiries[k]) continue; // complete weeks only
  const allKeys = [...ohlc.keys()].filter((d) => d > expiries[k - 1] && d <= expiries[k]);
  weeks.push({ from: expiries[k - 1], expiry: expiries[k], first: idxs[0], last: idxs.at(-1), n: idxs.length, levels: levelsOf(allKeys), nextExpiry: expiries[k + 1] });
}

/** Score every earlier run against the fixed week once. */
function weekScores(w) {
  const cur = stretch(w.first, w.n);
  const c = { ...cfg, minBuckets: w.n * cfg.minHoursPerDay };
  const out = [];
  for (let j = 0; j + w.n - 1 < w.first; j++) {
    const e = j + w.n - 1;
    if (weekdaysBetween(days[j].day, days[e].day) !== w.n) continue;
    const s = scoreWeek(cur, stretch(j, w.n), w.n * 24 - 1, c);
    if (s) out.push({ j, e, score: s.score });
  }
  return out;
}

/** Predict the day after `d` (index), k days after week w ended. */
function predict(w, ws, d, k) {
  const curDay = stretch(d, 1);
  const cands = [];
  for (const { j, e, score } of ws) {
    let best = null;
    for (const o of [k - 1, k, k + 1]) {
      const c = e + o;
      if (o < 0 || c + 1 >= w.first) continue; // its next day must be known before the fixed week starts
      const s = scoreWeek(curDay, stretch(c, 1), 23, dayCfg);
      if (s && (!best || s.score > best.score)) best = { c, o, score: s.score };
    }
    if (best) cands.push({ j, e, wScore: score, c: best.c, o: best.o, dScore: best.score, combined: (score * best.score) / 100 });
  }
  cands.sort((a, b) => b.combined - a.combined);
  const top = [];
  for (const m of cands) {
    if (top.length >= TOP) break;
    if (top.every((t) => Math.abs(t.j - m.j) >= w.n)) top.push(m);
  }
  for (const m of top) m.next = nextDay(m.c, levelsOf(days.slice(m.j, m.e + 1).map((x) => x.day)));
  if (!top.length) return null;
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const ups = top.filter((m) => m.next.chgPct > 0).length;
  const zones = {};
  for (const m of top) zones[m.next.zone] = (zones[m.next.zone] || 0) + 1;
  const zone = Object.entries(zones).sort((a, b) => b[1] - a[1])[0];
  return {
    top, ups,
    dir: ups * 2 > top.length ? 'up' : 'down', agree: Math.max(ups, top.length - ups),
    rangePct: med(top.map((m) => m.next.rangePct)), upPct: med(top.map((m) => m.next.upPct)), downPct: med(top.map((m) => m.next.downPct)),
    touch: Object.fromEntries(['High', 'Mid', 'Low'].map((L) => [L, top.filter((m) => m.next.touched[L]).length])),
    zone: zone[1] > 1 ? zone[0] : top[0].next.zone,
  };
}

// ---------- Walk-forward over history ----------
const rows = [];
const latest = [];
for (let wi = 0; wi < weeks.length; wi++) {
  const w = weeks[wi];
  if (w.first < 60) continue; // need history before it
  const ws = weekScores(w);
  if (ws.length < 30) continue;
  const recent = wi >= weeks.length - 2;
  for (let k = 0; ; k++) {
    const d = w.last + k, target = d + 1;
    if (d >= days.length) break;
    if (target >= days.length) { // the next day hasn't happened yet
      if (wi === weeks.length - 1) { const p = predict(w, ws, d, k); if (p) latest.push({ w, k, from: days[d].day, target: null, p }); }
      break;
    }
    if (w.nextExpiry && days[target].day > w.nextExpiry) break; // next week takes over as the fixed week
    const p = predict(w, ws, d, k);
    if (!p) continue;
    const prevRanges = [];
    for (let q = Math.max(1, d - 9); q <= d; q++) prevRanges.push(((stats(q).high - stats(q).low) / stats(q - 1).close) * 100);
    const actual = nextDay(d, w.levels);
    const row = { w, k, from: days[d].day, target: actual.day, p, actual, naiveRange: prevRanges.reduce((x, y) => x + y, 0) / prevRanges.length };
    rows.push(row);
    if (recent) latest.push(row);
  }
}

// ---------- Output ----------
const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '-');
const f1 = (x) => x.toFixed(2);
console.log(`GIFT NIFTY 15m: ${fmt(days[0].day)} → ${fmt(days.at(-1).day)}, ${days.length} trading days, ${rows.length} next-day predictions (walk-forward, top ${TOP})`);

const ups = rows.filter((r) => r.actual.chgPct > 0).length;
const hit = rows.filter((r) => (r.actual.chgPct > 0) === (r.p.dir === 'up')).length;
console.log('\n## (a) Up / down\n');
console.log('| | Predictions | Correct | Accuracy |');
console.log('|---|---|---|---|');
console.log(`| Similar week × day | ${rows.length} | ${hit} | ${pct(hit, rows.length)} |`);
for (const a of [3, 2]) {
  const g = rows.filter((r) => r.p.agree === a && r.p.top.length === 3);
  const h = g.filter((r) => (r.actual.chgPct > 0) === (r.p.dir === 'up')).length;
  console.log(`| … when ${a} of 3 matches agree | ${g.length} | ${h} | ${pct(h, g.length)} |`);
}
console.log(`| Baseline: always say "up" | ${rows.length} | ${ups} | ${pct(ups, rows.length)} |`);
console.log(`| Baseline: same as today | ${rows.length - 1} | ${rows.slice(1).filter((r, i) => (r.actual.chgPct > 0) === (rows[i].actual.chgPct > 0)).length} | ${pct(rows.slice(1).filter((r, i) => (r.actual.chgPct > 0) === (rows[i].actual.chgPct > 0)).length, rows.length - 1)} |`);

const mae = (f) => rows.reduce((s, r) => s + Math.abs(f(r) - r.actual.rangePct), 0) / rows.length;
console.log('\n## (b) Range (high − low, % of previous close)\n');
console.log('| | Avg error (% pts) | Within 0.25% | ');
console.log('|---|---|---|');
const within = (f) => pct(rows.filter((r) => Math.abs(f(r) - r.actual.rangePct) <= 0.25).length, rows.length);
console.log(`| Similar week × day (median of 3) | ${f1(mae((r) => r.p.rangePct))} | ${within((r) => r.p.rangePct)} |`);
console.log(`| Baseline: average of last 10 days | ${f1(mae((r) => r.naiveRange))} | ${within((r) => r.naiveRange)} |`);
console.log(`Actual average range: ${f1(rows.reduce((s, r) => s + r.actual.rangePct, 0) / rows.length)}%`);
const upHit = rows.filter((r) => (r.p.upPct > r.p.downPct) === (r.actual.upPct > r.actual.downPct)).length;
console.log(`Bigger side of the day (more room up or down from the previous close): predicted right ${pct(upHit, rows.length)}`);

console.log('\n## (c) Fixed week\'s High / Mid / Low on the next day\n');
console.log('| Level | Predicted touch (2+ of 3) right | Baseline (always the usual answer) | Actually touched |');
console.log('|---|---|---|---|');
for (const L of ['High', 'Mid', 'Low']) {
  const act = rows.filter((r) => r.actual.touched[L]).length;
  const right = rows.filter((r) => (r.p.touch[L] >= 2) === r.actual.touched[L]).length;
  console.log(`| ${L} | ${pct(right, rows.length)} | ${pct(Math.max(act, rows.length - act), rows.length)} | ${pct(act, rows.length)} of days |`);
}
const zr = rows.filter((r) => r.p.zone === r.actual.zone).length;
const zc = {}; for (const r of rows) zc[r.actual.zone] = (zc[r.actual.zone] || 0) + 1;
const common = Object.entries(zc).sort((a, b) => b[1] - a[1])[0];
console.log(`| Close zone | ${pct(zr, rows.length)} | ${pct(common[1], rows.length)} (always "${common[0]}") | |`);

console.log('\n## Up / down accuracy by day of the week being predicted\n');
console.log('| Rolling day → predicted | Predictions | Accuracy | Always "up" |');
console.log('|---|---|---|---|');
for (let k = 0; k <= 4; k++) {
  const g = rows.filter((r) => r.k === k);
  if (!g.length) continue;
  console.log(`| expiry +${k} → +${k + 1} | ${g.length} | ${pct(g.filter((r) => (r.actual.chgPct > 0) === (r.p.dir === 'up')).length, g.length)} | ${pct(g.filter((r) => r.actual.chgPct > 0).length, g.length)} |`);
}

console.log('\n## Latest weeks\n');
for (const r of latest) {
  const L = r.w.levels;
  console.log(`### Week ${fmt(days[r.w.first].day)} → ${fmt(r.w.expiry)} (H ${Math.round(L.High)} · M ${Math.round(L.Mid)} · L ${Math.round(L.Low)}) + day ${fmt(r.from)} → predict ${r.target ? fmt(r.target) : 'the next day'}\n`);
  console.log('| # | Similar week | Week score | Similar day | Position | Day score | Combined | Next day | Change | Range | Touched (own H/M/L) | Closed |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
  r.p.top.forEach((m, i) => {
    const t = Object.entries(m.next.touched).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none';
    console.log(`| ${i + 1} | ${fmt(days[m.j].day)} → ${fmt(days[m.e].day)} | ${m.wScore} | ${fmt(days[m.c].day)} | +${m.o} | ${m.dScore} | ${Math.round(m.combined)} | ${fmt(m.next.day)} | ${m.next.chgPct > 0 ? '+' : ''}${f1(m.next.chgPct)}% | ${f1(m.next.rangePct)}% | ${t} | ${m.next.zone} |`);
  });
  const p = r.p;
  const close = stats(ix.get(r.from)).close;
  console.log(`\nPrediction: **${p.dir}** (${p.agree}/${p.top.length}) · range ~${Math.round((p.rangePct / 100) * close)} pts (up to ~${Math.round(close * (1 + p.upPct / 100))}, down to ~${Math.round(close * (1 - p.downPct / 100))}) · touches: High ${p.touch.High}/3, Mid ${p.touch.Mid}/3, Low ${p.touch.Low}/3 · close ${p.zone}`);
  if (r.actual) {
    const a = r.actual, t = Object.entries(a.touched).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none';
    console.log(`Actual: **${a.chg > 0 ? 'up' : 'down'}** ${Math.round(a.chg)} pts · range ${Math.round(a.range)} pts · touched ${t} · close ${a.zone}`);
  }
  console.log('');
}
