// Does adding NIFTY 50 to "Similar weeks" make the next-day prediction better?
// Analysis only: reads the DB, prints tables, writes nothing.
//
//   node premiumtrader-backend/scripts/similarityFeatureStudy.mjs [--db=path]   (default data/live.db)
//
// Same method as nextDayStudy.mjs (the app's Predict next day): the fixed week is the last completed
// expiry week, the rolling day is the latest day after it; every earlier run of the same number of
// trading days is scored with the app's scoreWeek (the three lines' gaps and shapes), the day at the
// same position (±1) is scored against the rolling day, combined = week × day, top 3 vote.
// Walk-forward: a prediction only uses matches whose next day is known before the fixed week starts.
//
// Feature sets (score = average of the parts used):
//   GIFT        — GIFT NIFTY lines (what the app uses today)
//   NIFTY       — NIFTY 50 lines, same scoring
//   GIFT+NIFTY  — both
//   VIX, GIFT+VIX, GIFT+NIFTY+VIX — the same lines on the INDIA VIX chart (data/vix.db)
// Days = trading days present in all (NSE holidays dropped), so every set sees the same days.
// Target = the next NSE session of NIFTY 50: up/down from the 09:15 open to the 15:30 close, and close to close.

import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { computeHMASeries, computeSMASeries } from '../strategy/indicators.js';
import { SIMILARITY, dayProfiles, stretchOf, scoreWeek, weekdaysBetween } from '../similarity.js';
import { expiryDates } from '../expiries.js';

const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const live = new URL('../data/live.db', import.meta.url).pathname;
const DB = arg('db') || (existsSync(live) ? live : new URL('../data/goodbuck.db', import.meta.url).pathname);
const TOP = Number(arg('top') || 3), IST = 330 * 60000, DAY = 86400000;
const db = new DatabaseSync(DB, { readOnly: true });
const vixDb = new DatabaseSync(arg('vix') || new URL('../data/vix.db', import.meta.url).pathname, { readOnly: true });
const load = (token) => (token === 264969 ? vixDb : db).prepare("SELECT ts, open, high, low, close FROM candles WHERE instrument_token = ? AND interval = '15minute' ORDER BY ts").all(token);
const iso = (d) => d.toISOString().slice(0, 10);

function profiles(token, minHours) {
  const bars = load(token);
  const cfg = { ...SIMILARITY, minHoursPerDay: minHours };
  const days = dayProfiles(bars, computeHMASeries(bars, 50), computeHMASeries(bars, 130), computeSMASeries(bars, 50), cfg);
  return { bars, days, cfg, lastTs: bars.at(-1).ts };
}
const G = profiles(291849, SIMILARITY.minHoursPerDay); // GIFT NIFTY: ~20 h a day
const N = profiles(256265, 6);                         // NIFTY 50: 09:15-15:30
const V = profiles(264969, 6);                         // INDIA VIX: 09:15-15:30
const vSet = new Set(V.days.map((d) => d.day));
const both = new Set(N.days.map((d) => d.day).filter((d) => vSet.has(d)));
const lastComplete = Math.min(G.lastTs, N.lastTs);
const gDays = G.days.filter((d) => both.has(d.day) && d.start + DAY <= lastComplete + 15 * 60000);
const nByDay = new Map(N.days.map((d) => [d.day, d]));
const nDays = gDays.map((d) => nByDay.get(d.day));
const vByDay = new Map(V.days.map((d) => [d.day, d]));
const vDays = gDays.map((d) => vByDay.get(d.day));
const days = gDays.map((d) => d.day);

// NIFTY 50 NSE session per day: open (09:15) and close (15:30).
const sess = new Map();
for (const b of N.bars) {
  const k = iso(new Date(b.ts + IST)), o = sess.get(k);
  if (!o) sess.set(k, { open: b.open, close: b.close }); else o.close = b.close;
}

const SETS = { GIFT: ['g'], NIFTY: ['n'], 'GIFT+NIFTY': ['g', 'n'], VIX: ['v'], 'GIFT+VIX': ['g', 'v'], 'GIFT+NIFTY+VIX': ['g', 'n', 'v'] };
const src = { g: { days: gDays, cfg: G.cfg }, n: { days: nDays, cfg: N.cfg }, v: { days: vDays, cfg: V.cfg } };
const cache = new Map();
const stretch = (s, j, n) => { const k = `${s}:${j}:${n}`; if (!cache.has(k)) cache.set(k, stretchOf(src[s].days, j, n, src[s].cfg)); return cache.get(k); };
const score = (parts, a, b, n, perDayHours) => {
  let sum = 0, cnt = 0;
  for (const s of parts) {
    const c = { ...src[s].cfg, minBuckets: n * perDayHours[s] };
    const r = scoreWeek(stretch(s, a, n), stretch(s, b, n), n * 24 - 1, c);
    if (!r) return null;
    sum += r.score; cnt += 1;
  }
  return sum / cnt;
};
const HOURS = { g: SIMILARITY.minHoursPerDay, n: 6, v: 6 };

const expiries = expiryDates(days[0], iso(new Date(lastComplete + 10 * DAY)));
const weeks = [];
for (let k = 1; k < expiries.length; k++) {
  const idx = days.map((d, i) => (d > expiries[k - 1] && d <= expiries[k] ? i : -1)).filter((i) => i >= 0);
  if (idx.length < 2 || days[idx.at(-1)] !== expiries[k]) continue;
  weeks.push({ first: idx[0], last: idx.at(-1), n: idx.length, nextExpiry: expiries[k + 1] });
}

const outcome = (i) => {
  const d = sess.get(days[i]), p = sess.get(days[i - 1]);
  return { oc: d.close - d.open, cc: d.close - p.close };
};

const results = {};
for (const [name, parts] of Object.entries(SETS)) {
  const rows = [];
  for (const w of weeks) {
    if (w.first < 60) continue;
    const ws = [];
    for (let j = 0; j + w.n - 1 < w.first; j++) {
      const e = j + w.n - 1;
      if (weekdaysBetween(days[j], days[e]) !== w.n) continue;
      const s = score(parts, w.first, j, w.n, HOURS);
      if (s != null) ws.push({ j, e, s });
    }
    if (ws.length < 30) continue;
    for (let k = 0; ; k++) {
      const d = w.last + k, t = d + 1;
      if (t >= days.length || (w.nextExpiry && days[t] > w.nextExpiry)) break;
      const cands = [];
      for (const { j, e, s } of ws) {
        let best = null;
        for (const o of [k - 1, k, k + 1]) {
          const c = e + o;
          if (o < 0 || c + 1 >= w.first) continue;
          const ds = score(parts, d, c, 1, HOURS);
          if (ds != null && (!best || ds > best.ds)) best = { c, ds };
        }
        if (best) cands.push({ j, c: best.c, comb: (s * best.ds) / 100 });
      }
      cands.sort((a, b) => b.comb - a.comb);
      const top = [];
      for (const m of cands) { if (top.length >= TOP) break; if (top.every((x) => Math.abs(x.j - m.j) >= w.n)) top.push(m); }
      if (top.length < TOP) continue;
      const vOC = top.filter((m) => outcome(m.c + 1).oc > 0).length, vCC = top.filter((m) => outcome(m.c + 1).cc > 0).length;
      rows.push({ day: days[t], vOC, vCC, act: outcome(t), comb: top[0].comb });
    }
  }
  results[name] = rows;
}

const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '-');
const rows0 = results.GIFT;
console.log(`DB ${DB}\n${days[0]} → ${days.at(-1)}: ${days.length} trading days in both GIFT and NIFTY 50; target = next NSE session of NIFTY 50\n`);
console.log('| Features | Predictions | Open→close right | …when 3/3 agree | Close→close right | …when 3/3 agree |');
console.log('|---|---|---|---|---|---|');
for (const [name, rows] of Object.entries(results)) {
  const hit = (key, v) => rows.filter((r) => (r.act[key] > 0) === (r[v] >= 2)).length;
  const strong = (v) => rows.filter((r) => r[v] === 0 || r[v] === 3);
  const hs = (key, v) => strong(v).filter((r) => (r.act[key] > 0) === (r[v] === 3)).length;
  console.log(`| ${name} | ${rows.length} | ${pct(hit('oc', 'vOC'), rows.length)} | ${pct(hs('oc', 'vOC'), strong('vOC').length)} (n=${strong('vOC').length}) | ${pct(hit('cc', 'vCC'), rows.length)} | ${pct(hs('cc', 'vCC'), strong('vCC').length)} (n=${strong('vCC').length}) |`);
}
const upOC = rows0.filter((r) => r.act.oc > 0).length, upCC = rows0.filter((r) => r.act.cc > 0).length;
console.log(`| Baseline: always "up" | ${rows0.length} | ${pct(upOC, rows0.length)} | | ${pct(upCC, rows0.length)} | |`);
// Split halves: is any edge stable?
console.log('\nOpen→close accuracy by half of the period (stable edge = similar in both):');
for (const [name, rows] of Object.entries(results)) {
  const mid = Math.floor(rows.length / 2);
  const acc = (rs) => pct(rs.filter((r) => (r.act.oc > 0) === (r.vOC >= 2)).length, rs.length);
  console.log(`  ${name.padEnd(11)} first half ${acc(rows.slice(0, mid))} · second half ${acc(rows.slice(mid))}`);
}
