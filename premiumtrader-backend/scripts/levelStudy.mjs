// Weekly High / Mid / Low touch study on GIFT NIFTY 15m.
// Analysis only: prints tables, writes nothing, never trades.
//
//   node premiumtrader-backend/scripts/levelStudy.mjs            (uses DB_PATH, e.g. /var/data/goodbuck.db)
//   node premiumtrader-backend/scripts/levelStudy.mjs --db=path  (any SQLite file with the candles table)
//
// Levels: high / low / mid of the base week = the day after one NIFTY weekly expiry
// through the next expiry (all ~21h of GIFT trading, days run 06:00 → 06:00 IST).
// They are traded in the following expiry week, until the expiry close at 15:30.
// A touch = a candle (or gap from the previous close) that crosses the level.
// Then HMA 50 is watched for 8 candles: if it changes direction that is a "turn" signal.

import { DatabaseSync } from 'node:sqlite';
import { computeHMASeries } from '../strategy/indicators.js';

const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const DB = arg('db') || process.env.DB_PATH || new URL('../data/goodbuck.db', import.meta.url).pathname;
const TOKEN = 291849; // GIFT NIFTY
const LOOK = 8;            // a turn must start within 8 candles (2h) of the touch
const WAITS = [1, 4, 8];   // candles the new direction must hold before entry: 15m, 1h, 2h
const GAP = 8;             // a re-touch counts 8+ candles after the previous one, once price has left the level
const IST = 330 * 60000;
const TUESDAY_FROM = '2025-09-01'; // NIFTY weekly expiry moved from Thursday to Tuesday

// NSE holidays that fell on an expiry weekday (Thursday until Aug 2025, Tuesday after).
// Only these move an expiry (to the previous trading day). 2026 is from the NSE circular; earlier years: please verify.
const EXPIRY_DAY_HOLIDAYS = new Set([
  '2023-06-29', '2024-04-11', '2024-08-15', '2025-04-10', '2025-05-01', // Thursdays
  '2025-10-21', '2026-03-03', '2026-03-31', '2026-04-14', '2026-10-20', '2026-11-10', '2026-11-24', // Tuesdays
]);
const OTHER_HOLIDAYS = new Set([ // weekday holidays the day before an expiry-day holiday could fall back onto
  '2026-05-01', '2026-05-28', '2026-06-26', '2026-09-14', '2026-10-02', '2025-10-22',
]);

const db = new DatabaseSync(DB, { readOnly: true });
const bars = db.prepare("SELECT ts, open, high, low, close FROM candles WHERE instrument_token = ? AND interval = '15minute' ORDER BY ts").all(TOKEN);
if (bars.length < 1000) { console.log(`Only ${bars.length} GIFT candles in ${DB}`); process.exit(1); }
const hma = computeHMASeries(bars, 50);
const slope = (i) => (i < 1 || hma[i] == null || hma[i - 1] == null ? 0 : Math.sign(hma[i] - hma[i - 1]));
const MODES = ['all', 'skip', 'carry'];
const istMinute = (ts) => { const d = new Date(ts + IST); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const inSession = (i) => { const d = new Date(bars[i].ts + IST); const m = istMinute(bars[i].ts); return d.getUTCDay() > 0 && d.getUTCDay() < 6 && m >= 555 && m <= 915; }; // 15m candle starting 09:15 … 15:15
const iso = (d) => d.toISOString().slice(0, 10);
const sessDay = (ts) => iso(new Date(ts + IST - 6 * 3600000));
const istMs = (day, hhmm) => Date.parse(`${day}T${hhmm}:00+05:30`);
const fmtDay = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'UTC' });

// Expiries from the first data week to today.
const expiries = [];
for (let d = new Date(`${sessDay(bars[0].ts)}T00:00:00Z`); d.getTime() <= bars.at(-1).ts + 8 * 86400000; d.setUTCDate(d.getUTCDate() + 1)) {
  const day = iso(d);
  const wd = d.getUTCDay();
  if (!((day < TUESDAY_FROM && wd === 4) || (day >= TUESDAY_FROM && wd === 2))) continue;
  const e = new Date(d);
  while (EXPIRY_DAY_HOLIDAYS.has(iso(e)) || OTHER_HOLIDAYS.has(iso(e)) || [0, 6].includes(e.getUTCDay())) e.setUTCDate(e.getUTCDate() - 1);
  expiries.push(iso(e));
}

// atOpen: enter at the open of bar e (market open), else at its close.
function outcome(e, dir, L, endI, atOpen = false) {
  const entry = atOpen ? bars[e].open : bars[e].close, exp = bars[endI].close;
  let dirWin = null;
  for (let j = atOpen ? e : e + 1; j <= endI && dirWin == null; j++) {
    const fav = dir > 0 ? bars[j].high - entry : entry - bars[j].low;
    const adv = dir > 0 ? entry - bars[j].low : bars[j].high - entry;
    if (adv >= 100) dirWin = false; else if (fav >= 100) dirWin = true; // adverse first = worst case
  }
  const past = (exp - L) * dir;
  return { expMove: (exp - entry) * dir, lvl0: past >= 0, lvl100: past >= -100, lvl200: past >= -200, lvl300: past >= -300, dirWin: dirWin === true };
}

const signals = [];   // turn signals at a level
const weeks = [];     // per expiry
const lastBar = bars.at(-1).ts;
for (let k = 1; k + 1 < expiries.length; k++) {
  const baseFrom = expiries[k - 1], baseTo = expiries[k], tradeTo = expiries[k + 1];
  if (sessDay(bars[0].ts) > baseFrom) continue;
  const expiryEnd = istMs(tradeTo, '15:30');
  if (expiryEnd > lastBar) continue;
  const base = bars.filter((b) => { const s = sessDay(b.ts); return s > baseFrom && s <= baseTo; });
  const idx = [];
  bars.forEach((b, i) => { const s = sessDay(b.ts); if (s > baseTo && b.ts < expiryEnd) idx.push(i); });
  if (base.length < 100 || idx.length < 50) continue;
  const high = Math.max(...base.map((b) => b.high)), low = Math.min(...base.map((b) => b.low));
  const levels = { High: high, Mid: (high + low) / 2, Low: low };
  const endI = idx.at(-1);
  const week = { expiry: tradeTo, high, low, range: high - low, touches: { High: 0, Mid: 0, Low: 0 }, sigs: [], close: bars[endI].close };

  // mode 'all': enter on any candle. 'skip': only if the entry candle is in NSE hours.
  // 'carry': a signal outside NSE hours is entered at the next 09:15 open, if HMA 50 never flipped back before then.
  const evalWaits = (t, dir, L, mode) => Object.fromEntries(WAITS.map((w) => {
    let e = t + w - 1;
    if (e >= endI) return [w, null];
    for (let j = t; j <= e; j++) if (slope(j) !== dir) return [w, 'failed'];
    if (mode !== 'all' && !inSession(e)) {
      if (mode === 'skip') return [w, 'off'];
      // The trend must continue without a flip until NSE opens; enter at the 09:15 open.
      let j = e + 1;
      while (j < endI && !inSession(j)) { if (slope(j) !== dir) return [w, 'faded']; j++; }
      if (j >= endI) return [w, 'off'];
      return [w, outcome(j, dir, L, endI, true)];
    }
    return [w, outcome(e, dir, L, endI)];
  }));

  for (const [name, L] of Object.entries(levels)) {
    let nextAllowed = -1, first = true;
    for (const i of idx) {
      if (i < nextAllowed) continue;
      const b = bars[i], prevClose = bars[i - 1].close;
      if (!(Math.min(b.low, prevClose) <= L && Math.max(b.high, prevClose) >= L)) continue;
      week.touches[name]++;
      const s0 = slope(i) || 1;
      let t = null;
      for (let j = i + 1; j <= Math.min(i + LOOK, endI); j++) if (slope(j) && slope(j) !== s0) { t = j; break; }
      if (t != null) {
        const dir = slope(t);
        const sig = `${name} ${dir > 0 ? 'rising' : 'falling'}`;
        signals.push({ sig, first, expiry: tradeTo, inSess: inSession(t), byMode: Object.fromEntries(MODES.map((m) => [m, evalWaits(t, dir, L, m)])) });
        week.sigs.push(`${name[0]}${dir > 0 ? '↑' : '↓'}`);
      }
      first = false;
      nextAllowed = (t ?? i) + GAP;
      while (nextAllowed <= endI && bars[nextAllowed].low <= L && bars[nextAllowed].high >= L) nextAllowed++;
    }
  }
  weeks.push(week);
}

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '-');
const avg = (a) => (a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : '-');
const r = Math.round;
const SIGS = ['High falling', 'High rising', 'Mid falling', 'Mid rising', 'Low rising', 'Low falling'];

console.log(`GIFT NIFTY 15m: ${fmtDay(sessDay(bars[0].ts))} → ${fmtDay(sessDay(lastBar))}, ${bars.length} candles, ${weeks.length} complete expiry weeks`);
console.log(`Expiries moved for holidays: ${expiries.filter((e) => ![2, 4].includes(new Date(`${e}T00:00:00Z`).getUTCDay()) || (e < TUESDAY_FROM ? new Date(`${e}T00:00:00Z`).getUTCDay() !== 4 : new Date(`${e}T00:00:00Z`).getUTCDay() !== 2)).map(fmtDay).join(', ') || 'none'}`);

function waitTable(title, list, mode = 'all') {
  console.log(`\n## ${title}\n`);
  console.log('| Signal | Entry | Turns | Turned back | Not tradable | Trades | Expiry beyond level | Strike 100 beyond | Strike 200 beyond | Strike 300 beyond | +100 before −100 | Avg pts to expiry |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const sig of [...SIGS, 'All']) {
    const g = sig === 'All' ? list : list.filter((s) => s.sig === sig);
    for (const w of WAITS) {
      const outs = g.map((s) => s.byMode[mode][w]);
      const ok = outs.filter((o) => o && typeof o === 'object'), n = ok.length;
      const c = (f) => pct(ok.filter(f).length, n);
      console.log(`| ${w === 1 ? sig : ''} | ${['15 min', '1 hr', '2 hr'][WAITS.indexOf(w)]} | ${w === 1 ? g.length : ''} | ${outs.filter((o) => o === 'failed').length} | ${outs.filter((o) => o === 'off' || o === 'faded').length} | ${n} | ${c((o) => o.lvl0)} | ${c((o) => o.lvl100)} | ${c((o) => o.lvl200)} | ${c((o) => o.lvl300)} | ${c((o) => o.dirWin)} | ${avg(ok.map((o) => o.expMove))} |`);
    }
  }
}
console.log('\n## When the HMA 50 turns happen\n');
console.log('| Signal | Turns | In NSE hours (09:15–15:30) | Outside NSE hours |');
console.log('|---|---|---|---|');
for (const sig of [...SIGS, 'All']) {
  const g = sig === 'All' ? signals : signals.filter((s) => s.sig === sig);
  const n = g.filter((s) => s.inSess).length;
  console.log(`| ${sig} | ${g.length} | ${n} (${pct(n, g.length)}) | ${g.length - n} (${pct(g.length - n, g.length)}) |`);
}
waitTable('A. Every touch, any hour (GIFT 21h, as before)', signals, 'all');
waitTable('B. Every touch, entry only inside NSE hours (outside = skipped)', signals, 'skip');
waitTable('C. Every touch, outside-hours signals entered at the next 09:15 open if HMA 50 kept the same direction overnight', signals, 'carry');
waitTable('B. First touch only, NSE hours only', signals.filter((s) => s.first), 'skip');
waitTable('C. First touch only, entered at the next 09:15 open', signals.filter((s) => s.first), 'carry');

// Touches per expiry: summary
const tot = { High: 0, Mid: 0, Low: 0 };
const touchedWeeks = { High: 0, Mid: 0, Low: 0 };
for (const w of weeks) for (const L of ['High', 'Mid', 'Low']) { tot[L] += w.touches[L]; if (w.touches[L]) touchedWeeks[L]++; }
console.log('\n## How often each level is touched\n');
console.log('| Level | Weeks touched | % of weeks | Total touches | Avg touches per touched week |');
console.log('|---|---|---|---|---|');
for (const L of ['High', 'Mid', 'Low']) console.log(`| ${L} | ${touchedWeeks[L]}/${weeks.length} | ${pct(touchedWeeks[L], weeks.length)} | ${tot[L]} | ${touchedWeeks[L] ? (tot[L] / touchedWeeks[L]).toFixed(1) : '-'} |`);
const none = weeks.filter((w) => !w.touches.High && !w.touches.Mid && !w.touches.Low).length;
console.log(`| None of the three | ${none}/${weeks.length} | ${pct(none, weeks.length)} | | |`);

const zone = (w) => { const m = (w.high + w.low) / 2; return w.close > w.high ? 'above High' : w.close >= m ? 'Mid–High' : w.close >= w.low ? 'Low–Mid' : 'below Low'; };
console.log('\n## Where the expiry closed vs last week\'s range\n');
console.log('| Zone | Weeks | % |');
console.log('|---|---|---|');
for (const z of ['above High', 'Mid–High', 'Low–Mid', 'below Low']) { const n = weeks.filter((w) => zone(w) === z).length; console.log(`| ${z} | ${n} | ${pct(n, weeks.length)} |`); }

console.log('\n## Touches per expiry\n');
console.log('| Expiry | Base range | High | Mid | Low | Touches H / M / L | Turn signals | Expiry close | Closed in |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const w of [...weeks].reverse()) {
  console.log(`| ${fmtDay(w.expiry)} | ${r(w.range)} | ${r(w.high)} | ${r((w.high + w.low) / 2)} | ${r(w.low)} | ${w.touches.High} / ${w.touches.Mid} / ${w.touches.Low} | ${w.sigs.join(' ') || '-'} | ${r(w.close)} | ${zone(w)} |`);
}
