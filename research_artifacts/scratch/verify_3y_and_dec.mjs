import { DatabaseSync } from 'node:sqlite';
import { runStrategy } from '/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/strategy/backtest.js';
import { DEFAULT_CROSS_CONFIG } from '/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/strategy/config.js';
import { computeHMASeries, computeSMASeries } from '/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/strategy/indicators.js';

const db = new DatabaseSync('/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db', { readOnly: true });

function loadCandles(token) {
  const rows = db.prepare("SELECT ts, open, high, low, close, volume FROM candles WHERE instrument_token=? AND interval='15minute' ORDER BY ts").all(token);
  return rows.map((r) => [new Date(r.ts).toISOString(), r.open, r.high, r.low, r.close, r.volume]);
}

const giftCandles = loadCandles(291849);
const niftyCandles = loadCandles(256265);

const config = {
  ...DEFAULT_CROSS_CONFIG,
  exits: { targetR: 2, targetMode: 'weekly-fib', afterStop: 'flip', trailAtTarget: false },
  holding: 'expiry',
  risk: { lots: 1, lotSize: 1, minStop: 100, maxStop: 0, sizingMode: 'flat' },
  execution: 'nifty50',
  instrumentMode: 'spread',
  spread: { width: 300, credit: 75 },
  filters: { skipShortBetweenLines: false, skipLongBetweenLines: false },
};

const res = runStrategy({
  candles: giftCandles,
  executionCandles: niftyCandles,
  from: '2023-12-15',
  to: '2026-12-08',
  config,
});

const nObjs = db.prepare("SELECT ts, open, high, low, close FROM candles WHERE instrument_token=256265 AND interval='15minute' ORDER BY ts").all();
const nH50 = computeHMASeries(nObjs, 50);
const nH130 = computeHMASeries(nObjs, 130);
const nS50 = computeSMASeries(nObjs, 50);
const findNiftyAt = (ts) => {
  let lo = 0, hi = nObjs.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (nObjs[mid].ts <= ts) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best >= 0 ? { c: nObjs[best].close, h50: nH50[best], h130: nH130[best], s50: nS50[best] } : null;
};

console.log(`Total 3Y trades: ${res.trades.length}`);
console.log('\n--- Recent Aug 27 – Dec 08 2026 trades ---');
for (const t of res.trades.filter((x) => x.entryTs >= Date.parse('2026-08-26T00:00:00Z'))) {
  const istIn = new Date(t.entryTs + 19800000).toISOString().slice(0, 16).replace('T', ' ');
  const istOut = new Date(t.exitTs + 19800000).toISOString().slice(0, 16).replace('T', ' ');
  const short50 = t.side === 'short' ? Math.round((t.entryPrice + 50) / 50) * 50 : Math.round((t.entryPrice - 50) / 50) * 50;
  const intr = t.side === 'short' ? Math.min(300, Math.max(0, t.exitPrice - short50)) : Math.min(300, Math.max(0, short50 - t.exitPrice));
  const pts50 = Math.round((75 - intr) * 100) / 100;
  console.log(`${istIn} -> ${istOut} | ${t.side.padEnd(5)} | ${(t.setup||'').padEnd(18)} | ${t.exitReason.padEnd(6)} | 50OTM=${short50}${t.side==='short'?'CE':'PE'} | pts75c=${pts50} | raw=${t.rawPoints} | pos=${t.overlay?.entryPosition}`);
}

const evalTrades = res.trades.map((t) => {
  const shortK = t.side === 'short' ? Math.round((t.entryPrice + 50) / 50) * 50 : Math.round((t.entryPrice - 50) / 50) * 50;
  const intr = t.side === 'short' ? Math.min(300, Math.max(0, t.exitPrice - shortK)) : Math.min(300, Math.max(0, shortK - t.exitPrice));
  const pts50 = Math.round((75 - intr) * 100) / 100;
  const ni = findNiftyAt(t.entryTs);
  const gSmaUp = t.overlay?.atEntry != null && t.overlay?.slowAtEntry != null ? t.overlay.atEntry < t.overlay.slowAtEntry : null;
  const gAligned = gSmaUp != null && ((t.side === 'long' && gSmaUp) || (t.side === 'short' && !gSmaUp));
  const gShortBtw = t.side === 'short' && t.overlay?.entryPosition === 'between';
  const nHmaAligned = ni && ni.h50 != null && ni.h130 != null && ((t.side === 'long' && ni.h50 > ni.h130) || (t.side === 'short' && ni.h50 < ni.h130));
  const istIn = new Date(t.entryTs + 19800000).toISOString().slice(0, 16).replace('T', ' ');
  const is0915 = istIn.endsWith('09:15');
  return { ...t, pts50, gAligned, gShortBtw, nHmaAligned, is0915 };
});

function summarize(label, list) {
  const n = list.length;
  const w = list.filter((x) => x.pts50 > 0);
  const l = list.filter((x) => x.pts50 <= 0);
  const net = list.reduce((a, b) => a + b.pts50, 0);
  const gp = w.reduce((a, b) => a + b.pts50, 0);
  const gl = Math.abs(l.reduce((a, b) => a + b.pts50, 0));
  let peak = 0, eq = 0, dd = 0;
  for (const x of list) { eq += x.pts50; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  console.log(`${label.padEnd(48)} | n=${String(n).padStart(3)} | W=${String(w.length).padStart(3)} (${(n?100*w.length/n:0).toFixed(1)}%) | Net=${net.toFixed(1).padStart(7)} | PF=${(gl>0?gp/gl:99).toFixed(2).padStart(5)} | DD=${dd.toFixed(1).padStart(5)} | Ret/DD=${(dd>0?net/dd:99).toFixed(1)}x`);
}

console.log('\n--- 3-Year 50-OTM 300w/75c Validation (2023-12-15 to 2026-12-08) ---');
summarize('Baseline (All signals)', evalTrades);
summarize('Skip Short-Between (SMA50 between)', evalTrades.filter((x) => !x.gShortBtw));
summarize('GIFT SMA50 Aligned (up=SMA50<HMA130)', evalTrades.filter((x) => x.gAligned));
summarize('Skip 09:15 Gap Entries', evalTrades.filter((x) => !x.is0915));
summarize('NIFTY HMA50/130 Aligned', evalTrades.filter((x) => x.nHmaAligned));
summarize('GIFT Aligned OR NIFTY HMA50/130 Aligned', evalTrades.filter((x) => x.gAligned || x.nHmaAligned));
summarize('Skip Short-Between + Skip Counter 09:15', evalTrades.filter((x) => !x.gShortBtw && !(x.is0915 && !x.gAligned && !x.nHmaAligned)));
