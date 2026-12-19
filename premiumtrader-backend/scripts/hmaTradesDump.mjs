// Dump the app engine's trades (Strat1, session 09:30, NIFTY 50 execution) for each HMA fast/slow pair to a JSON file,
// for hma_option_study.py. Usage: node scripts/hmaTradesDump.mjs trades.json   (reads data/live.db)
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { normalizeConfig } from '../strategy/config.js';
import { runStrategy } from '../strategy/backtest.js';
const db = new DatabaseSync(new URL('../data/live.db', import.meta.url).pathname, { readOnly: true });
const load = (token) => db.prepare("SELECT ts, open, high, low, close FROM candles WHERE instrument_token = ? AND interval = '15minute' ORDER BY ts").all(token)
  .map((r) => ({ time: r.ts, open: r.open, high: r.high, low: r.low, close: r.close, volume: 0 }));
const gift = load(291849), nifty = load(256265);
const S1 = JSON.parse(db.prepare("SELECT config FROM strategies WHERE name = 'Strat1'").get().config);
const day = (ts) => new Date(ts + 330 * 60000).toISOString().slice(0, 10);
const from = day(gift[0].time + 30 * 86400000), to = day(Math.min(gift.at(-1).time, nifty.at(-1).time));
const out = {};
for (const [f, s] of [[34, 89], [40, 100], [50, 100], [50, 130], [50, 200], [60, 150], [70, 180], [100, 260]]) {
  const m = { ...S1, instrumentMode: 'index', execution: 'nifty50', trend: { ...S1.trend, fastPeriod: f, slowPeriod: s },
    session: { ...S1.session, start: '09:30' }, risk: { ...S1.risk, lots: 1, lotSize: 1 } };
  const { config, errors } = normalizeConfig(m); if (errors.length) throw new Error(JSON.stringify(errors));
  const { trades } = runStrategy({ candles: gift, from, to, config, executionCandles: nifty });
  out[`${f}/${s}`] = trades.map((t) => ({ side: t.side, entryTs: t.entryTs, exitTs: t.exitTs ?? t.entryTs, exitReason: t.exitReason, pts: t.rawPoints }));
}
writeFileSync(process.argv[2], JSON.stringify(out));
