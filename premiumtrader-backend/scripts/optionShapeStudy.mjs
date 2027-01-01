// "Similar option charts": does the SHAPE of an option's own 15m chart (price + HMA 50 / HMA 130 / SMA 50
// drawn on the option) predict what that option does the next day? Analysis only — reads, writes nothing.
//
//   node premiumtrader-backend/scripts/optionShapeStudy.mjs
//
// Charts: every stored option contract — GoCharting 15m closes in data/render.db, plus the app's own Kite
// option candles in data/live.db for expiries GoCharting doesn't have. Bars 09:15–15:15 on weekdays.
// Query: each contract at each day's 15:15 close, with a next trading day before expiry and premium >= 20.
// Shape = the last 2 trading days (~50 bars) of price, HMA 50, HMA 130, SMA 50 on the option chart; the
// score is the average correlation of the four paths (shape only, the level doesn't matter).
// Matches: earlier windows (their next day closed before this window started), days-to-expiry within 1,
// top 3 from 3 different days. Prediction = the 3 matches' next-day moves; target = this option's next-day
// close vs today's 15:15 close. Baselines: "always down" (options decay) and "same as today".

import { DatabaseSync } from 'node:sqlite';
import { computeHMASeries, computeSMASeries } from '../strategy/indicators.js';
import { expiryDates } from '../expiries.js';

const DATA = new URL('../data/', import.meta.url).pathname;
const IST = 330 * 60000, DAY = 86400000, WIN_DAYS = 2, TOP = 3, MIN_PREMIUM = 20;
const iso = (ts) => new Date(ts + IST).toISOString();
const M1 = '123456789OND', M3 = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const exps = expiryDates('2023-09-01', '2027-01-31');

// ---- load charts: key "expiry|strike|type" -> [{ts, close}]
const charts = new Map();
const add = (key, ts, close) => { if (!charts.has(key)) charts.set(key, []); charts.get(key).push({ ts, close }); };
const g = new DatabaseSync(`${DATA}render.db`, { readOnly: true });
for (const { symbol, ts_ms, close } of g.prepare('SELECT symbol, ts_ms, close FROM gocharting_option_bars ORDER BY symbol, ts_ms').iterate()) {
  let m = symbol.match(/^NSE:NIFTY(\d\d)([1-9OND])(\d\d)(\d{5})(CE|PE)$/), expiry;
  if (m) expiry = `20${m[1]}-${String(M1.indexOf(m[2]) + 1).padStart(2, '0')}-${m[3]}`;
  else {
    m = symbol.match(/^NSE:NIFTY(\d\d)([A-Z]{3})(\d{5})(CE|PE)$/);
    if (!m) continue;
    const ym = `20${m[1]}-${String(M3.indexOf(m[2]) + 1).padStart(2, '0')}`;
    expiry = exps.filter((e) => e.startsWith(ym)).at(-1);
    m = [null, null, null, null, m[3], m[4]];
  }
  add(`${expiry}|${Number(m[4])}|${m[5]}`, ts_ms, close);
}
const gocharting = new Set(charts.keys());
const k = new DatabaseSync(`${DATA}live.db`, { readOnly: true });
let kiteAdded = 0;
for (const r of k.prepare(`SELECT o.expiry, o.strike, o.type, c.ts, c.close FROM candles c JOIN option_contracts o USING (instrument_token)
    WHERE c.interval = '15minute' ORDER BY o.expiry, o.strike, o.type, c.ts`).iterate()) {
  const key = `${r.expiry}|${Number(r.strike)}|${r.type}`;
  if (gocharting.has(key)) continue;
  if (!charts.get(key)?.length) kiteAdded += 1;
  add(key, r.ts, r.close);
}

// ---- windows
const windows = []; // { key, type, ts (query close), start, dte, nextTs, next (% change), today (% change), vec }
const L = 50; // points per path (resampled)
function resample(arr) {
  const out = new Float64Array(L);
  for (let i = 0; i < L; i++) out[i] = arr[Math.round((i * (arr.length - 1)) / (L - 1))];
  return out;
}
function zscore(a) {
  let m = 0; for (const v of a) m += v; m /= a.length;
  let s = 0; for (const v of a) s += (v - m) ** 2; s = Math.sqrt(s);
  if (!s) return null;
  return a.map((v) => (v - m) / s);
}
for (const [key, raw] of charts) {
  const [expiry, , type] = key.split('|');
  const bars = raw.filter((b) => { const t = iso(b.ts), hm = t.slice(11, 16), wd = new Date(b.ts + IST).getUTCDay(); return wd >= 1 && wd <= 5 && hm >= '09:15' && hm <= '15:15'; });
  if (bars.length < 200) continue;
  const c = bars.map((b) => ({ time: b.ts, open: b.close, high: b.close, low: b.close, close: b.close }));
  const h50 = computeHMASeries(c, 50), h130 = computeHMASeries(c, 130), s50 = computeSMASeries(c, 50);
  const dayEnd = []; // index of the last bar of each day (15:15 only)
  for (let i = 0; i < bars.length; i++) if (iso(bars[i].ts).slice(11, 16) === '15:15') dayEnd.push(i);
  for (let d = WIN_DAYS; d + 1 < dayEnd.length; d++) {
    const i = dayEnd[d], j = dayEnd[d + 1], st = dayEnd[d - WIN_DAYS] + 1, prev = dayEnd[d - 1];
    const day = iso(bars[i].ts).slice(0, 10), nextDay = iso(bars[j].ts).slice(0, 10);
    if (nextDay > expiry || bars[i].close < MIN_PREMIUM) continue;
    const seg = (s) => { const out = []; for (let q = st; q <= i; q++) { if (!Number.isFinite(s[q])) return null; out.push(s[q]); } return out; };
    const paths = [bars.slice(st, i + 1).map((b) => b.close), seg(h50), seg(h130), seg(s50)];
    if (paths.some((p) => !p || p.length < 30)) continue;
    const zs = paths.map((p) => zscore(resample(p)));
    if (zs.some((z) => !z)) continue;
    const vec = new Float64Array(4 * L);
    zs.forEach((z, q) => vec.set(z, q * L));
    windows.push({
      key, type, day, ts: bars[i].ts, start: bars[st].ts, nextTs: bars[j].ts,
      dte: Math.round((Date.parse(expiry) - Date.parse(day)) / DAY),
      next: ((bars[j].close - bars[i].close) / bars[i].close) * 100,
      today: ((bars[i].close - bars[prev].close) / bars[prev].close) * 100,
      vec,
    });
  }
}
windows.sort((a, b) => a.ts - b.ts);

// ---- walk-forward matching
const rows = [];
for (const q of windows) {
  const cands = [];
  for (const c of windows) {
    if (c.nextTs >= q.start) break; // sorted by ts; nextTs > ts, so later ones can't qualify either… almost: keep scanning safely below
    if (Math.abs(c.dte - q.dte) > 1) continue;
    let dot = 0; const a = q.vec, b = c.vec;
    for (let t = 0; t < a.length; t++) dot += a[t] * b[t];
    cands.push({ c, score: dot / 4 }); // average correlation of the four paths
  }
  if (cands.length < 50) continue;
  cands.sort((x, y) => y.score - x.score);
  const top = [];
  for (const m of cands) { if (top.length >= TOP) break; if (top.every((t) => t.c.day !== m.c.day)) top.push(m); }
  const ups = top.filter((m) => m.c.next > 0).length;
  rows.push({ q, ups, avgNext: top.reduce((s, m) => s + m.c.next, 0) / TOP, score: top[0].score });
}

// ---- report
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '-');
const right = (r) => (r.q.next > 0) === (r.ups >= 2);
const n = rows.length, downs = rows.filter((r) => r.q.next <= 0).length;
console.log(`Option charts: ${charts.size} contracts (${gocharting.size} GoCharting, ${kiteAdded} more from the app's Kite archive); ` +
  `${windows.length} day-end windows; ${n} walk-forward predictions; ${new Set(rows.map((r) => r.q.day)).size} different days\n`);
console.log('| Rule | Predictions | Direction right |');
console.log('|---|---|---|');
console.log(`| Similar option-chart shape (top 3 vote) | ${n} | ${pct(rows.filter(right).length, n)} |`);
for (const a of [3, 0]) {
  const gsub = rows.filter((r) => r.ups === a);
  console.log(`| … all 3 say ${a ? 'up' : 'down'} | ${gsub.length} | ${pct(gsub.filter(right).length, gsub.length)} |`);
}
const strong = rows.filter((r) => r.score >= 0.9);
console.log(`| … best match correlation >= 0.9 | ${strong.length} | ${pct(strong.filter(right).length, strong.length)} |`);
console.log(`| Baseline: always "down" (decay) | ${n} | ${pct(downs, n)} |`);
console.log(`| Baseline: same direction as today | ${n} | ${pct(rows.filter((r) => (r.q.next > 0) === (r.q.today > 0)).length, n)} |`);

// Money test: buy the option when the matches say up, sell it when they say down, vs always selling.
const avg = (xs) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : 0);
const follow = rows.map((r) => (r.ups >= 2 ? r.q.next : -r.q.next));
const alwaysSell = rows.map((r) => -r.q.next);
console.log(`\nNext-day result, % of premium per trade: follow the matches ${avg(follow).toFixed(2)}% · always sell ${avg(alwaysSell).toFixed(2)}%`);
const lo = rows.filter((r) => r.ups <= 1), hi = rows.filter((r) => r.ups >= 2);
console.log(`Actual next-day move when the matches say down: ${avg(lo.map((r) => r.q.next)).toFixed(2)}% (n=${lo.length}) · say up: ${avg(hi.map((r) => r.q.next)).toFixed(2)}% (n=${hi.length})`);
// Stability by half and by option type
const half = Math.floor(n / 2);
console.log(`Direction right: first half ${pct(rows.slice(0, half).filter(right).length, half)} (always down ${pct(rows.slice(0, half).filter((r) => r.q.next <= 0).length, half)}) · ` +
  `second half ${pct(rows.slice(half).filter(right).length, n - half)} (always down ${pct(rows.slice(half).filter((r) => r.q.next <= 0).length, n - half)})`);
for (const t of ['CE', 'PE']) {
  const s = rows.filter((r) => r.q.type === t);
  console.log(`  ${t}: ${s.length} predictions, right ${pct(s.filter(right).length, s.length)}, always down ${pct(s.filter((r) => r.q.next <= 0).length, s.length)}`);
}

// ---- Is the up/down gap real? Compare with plain momentum and treat each day as one sample.
const gap = (rs, pick) => avg(rs.filter(pick).map((r) => r.q.next)) - avg(rs.filter((r) => !pick(r)).map((r) => r.q.next));
const byShape = (r) => r.ups >= 2, byMomentum = (r) => r.q.today > 0;
console.log(`\nGap in next-day move, "up" group minus "down" group (percentage points):`);
console.log(`  shape matches: ${gap(rows, byShape).toFixed(2)} · plain momentum (today up vs down): ${gap(rows, byMomentum).toFixed(2)}`);
for (const [lab, rs] of [['first half', rows.slice(0, half)], ['second half', rows.slice(half)]]) {
  console.log(`  ${lab}: shape ${gap(rs, byShape).toFixed(2)} · momentum ${gap(rs, byMomentum).toFixed(2)}`);
}
// Within momentum groups: does shape add anything once you know today's direction?
for (const [lab, rs] of [['today up', rows.filter(byMomentum)], ['today down', rows.filter((r) => !byMomentum(r))]]) {
  console.log(`  ${lab}: shape gap ${gap(rs, byShape).toFixed(2)} (n=${rs.length})`);
}
// Day-clustered: per day, (avg next of "up" calls) - (avg next of "down" calls); t-stat over days.
const days = new Map();
for (const r of rows) { if (!days.has(r.q.day)) days.set(r.q.day, []); days.get(r.q.day).push(r); }
const dg = [...days.values()].filter((rs) => rs.some(byShape) && rs.some((r) => !byShape(r))).map((rs) => gap(rs, byShape));
const m = avg(dg), sd = Math.sqrt(avg(dg.map((x) => (x - m) ** 2)));
console.log(`  per-day gap: ${m.toFixed(2)} over ${dg.length} days, t = ${(m / (sd / Math.sqrt(dg.length))).toFixed(1)}`);
