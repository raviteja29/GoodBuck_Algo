import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../index.js';
import { lastWeekWindow, rangeWindow, dayProfiles, stretchOf, scoreWeek, similarWeeks, similarOptionWeeks, progressiveExpiryFunnel, optionSimilarityStatus, ensureIndexHistory } from '../../similarity.js';

const IST = (y, m, d, hh, mm) => Date.UTC(y, m - 1, d, hh, mm) - 330 * 60000;

test('the window is the last 7 complete days (06:00 → 06:00 IST)', () => {
  // Wed 25 Nov: Wed 18 06:00 → Wed 25 06:00 (Wed 18 – Tue 24, Tue night included)
  assert.deepEqual(lastWeekWindow(IST(2026, 11, 25, 10, 0)), { start: IST(2026, 11, 18, 6, 0), end: IST(2026, 11, 25, 6, 0) });
  // Thu 26 Nov: Thu 19 – Wed 25
  assert.equal(lastWeekWindow(IST(2026, 11, 26, 9, 0)).start, IST(2026, 11, 19, 6, 0));
  // Thu 26 at 02:00 the Wed night session is still running: still Wed 18 – Tue 24
  assert.equal(lastWeekWindow(IST(2026, 11, 26, 2, 0)).start, IST(2026, 11, 18, 6, 0));
});

test('a chosen range: complete days only, 1–14 days, 06:00 → 06:00 IST', () => {
  const now = IST(2026, 11, 25, 10, 0);
  assert.deepEqual(rangeWindow({ from: '2026-11-18', to: '2026-11-24', now }), { start: IST(2026, 11, 18, 6, 0), end: IST(2026, 11, 25, 6, 0), from: '2026-11-18', to: '2026-11-24', lastDay: '2026-11-24' });
  assert.equal(rangeWindow({ now }).from, '2026-11-18'); // default: last 7 complete days
  assert.match(rangeWindow({ from: '2026-11-18', to: '2026-11-25', now }).error, /complete days/);
  assert.match(rangeWindow({ from: '2026-11-01', to: '2026-11-20', now }).error, /at most 14/);
  assert.match(rangeWindow({ from: '2026-11-20', to: '2026-11-19', now }).error, /on or after/);
  assert.equal(rangeWindow({ from: '2026-11-23', to: '2026-11-23', now }).end - IST(2026, 11, 23, 6, 0), 86400000);
});

test('identical shapes score higher than opposite ones; levels do not matter', () => {
  const mk = (base, sign) => {
    const bars = [];
    for (let h = 0; h < 40; h++) { const p = base * (1 + sign * 0.001 * Math.sin(h / 4) * h / 10); bars.push({ ts: IST(2026, 11, 18, 7, 0) + h * 3600e3, open: p, high: p, low: p, close: p }); }
    return stretchOf(dayProfiles(bars, bars.map((x) => x.close * 1.002), bars.map((x) => x.close * 0.998), bars.map((x) => x.close)), 0, 2);
  };
  const cur = mk(25000, 1), same = mk(20000, 1), opposite = mk(25000, -1);
  const a = scoreWeek(cur, same, 60), b = scoreWeek(cur, opposite, 60);
  assert.ok(a.score > b.score);
  assert.equal(a.parts.shape, 100);
});

test('matches any run of the same number of trading days, whatever weekday it starts on', () => {
  const db = openDb(':memory:');
  const ins = db.prepare(`INSERT INTO candles VALUES (291849, '15minute', ?, ?, ?, ?, ?, 0, NULL)`);
  const now = IST(2026, 11, 26, 16, 0);     // Thu 26 Nov
  // Trading days (weekdays) for 30 weeks up to Wed 25 Nov, bars 07:00–23:45.
  const days = [];
  for (let d = IST(2026, 11, 25, 6, 0); days.length < 150; d -= 86400000) {
    const w = new Date(d + 330 * 60000).getUTCDay();
    if (w !== 0 && w !== 6) days.unshift(d);
  }
  const win = days.length - 5;               // the range: Thu 19 – Wed 25 = 5 trading days
  const twin = 62;                           // a run of 5 starting on another weekday
  const twinDay = new Date(days[twin] + 330 * 60000).getUTCDay();
  assert.notEqual(twinDay, 4, 'twin does not start on a Thursday');
  const shape = (k, h) => ((k % 7) + 1) * Math.sin((k * 24 + h) / (2.3 + (k % 5) * 1.7)) * 20;
  days.forEach((d0, k) => {
    for (let m = 60; m < 24 * 60 - 360; m += 15) {
      const t = d0 + m * 60000; const h = m / 60;
      const inWin = k >= win, inTwin = k >= twin && k < twin + 5;
      const off = inWin ? k - win : k - twin;
      const p = 25000 + k * 3 + ((inWin || inTwin) ? 120 * Math.sin((off * 24 + h) / 5) : shape(k, h));
      ins.run(t, p, p + 5, p - 5, p);
    }
  });
  const r = similarWeeks(db, { now, from: '2026-11-19', to: '2026-11-25' });
  assert.equal(r.status, 'ok');
  assert.equal(r.tradingDays, 5);
  assert.equal(r.matches.length, 3);
  assert.equal(r.matches[0].weekStart, days[twin]);
  assert.equal(r.matches[0].days.length, 5);
  assert.ok(r.matches[0].score >= r.matches[1].score);
  // The top matches don't overlap each other or the range.
  const idx = r.matches.map((m) => days.indexOf(m.weekStart));
  assert.ok(idx.every((a, i) => idx.every((b, k) => i === k || Math.abs(a - b) >= 5)));
  assert.ok(idx.every((a) => a + 5 <= win));
  const two = similarWeeks(db, { now, from: '2026-11-24', to: '2026-11-25' });
  assert.equal(two.lowConfidence, true);
  assert.deepEqual(optionSimilarityStatus(db), { status: 'collecting', weeksSaved: 0, weeksNeeded: 8 });
});

test('trading days: weekday full sessions only; runs never skip a holiday', async () => {
  const { weekdaysBetween } = await import('../../similarity.js');
  assert.equal(weekdaysBetween('2026-11-18', '2026-11-24'), 5); // Wed → Tue
  assert.equal(weekdaysBetween('2026-09-28', '2026-10-05'), 6); // Mon → Mon: with Fri 2 Oct a holiday this run is skipped
  const bar = (day, hh) => { const p = 25000 + hh; return { ts: Date.parse(`${day}T${String(hh).padStart(2, '0')}:30:00+05:30`), open: p, high: p, low: p, close: p }; };
  const bars = [];
  for (let hh = 7; hh < 23; hh++) bars.push(bar('2026-11-06', hh));   // Fri: full session
  for (let hh = 14; hh < 16; hh++) bars.push(bar('2026-11-08', hh));  // Sun: special session
  for (let hh = 7; hh < 23; hh++) bars.push(bar('2026-11-09', hh));   // Mon
  const days = dayProfiles(bars, bars.map(() => null), bars.map(() => null));
  assert.deepEqual(days.map((d) => d.day), ['2026-11-06', '2026-11-09']);
});

test('same price path but different HMA 50 / HMA 130 / SMA 50 lines scores lower', () => {
  const mk = (lineSign) => {
    const buckets = [];
    for (let k = 0; k < 40; k++) {
      const pct = Math.sin(k / 5);
      const f = lineSign * k * 0.02, s = lineSign * k * 0.01, m = lineSign * k * 0.015;
      buckets[k] = { pct, f, s, m, gap50_130: f - s, gap50_sma: f - m, gap130_sma: s - m };
    }
    return { buckets };
  };
  const cur = mk(1);
  const same = scoreWeek(cur, mk(1), 39);
  const flipped = scoreWeek(cur, mk(-1), 39);
  assert.equal(same.score, 100);
  assert.equal(flipped.parts.shape, 100); // price is identical
  assert.ok(flipped.score < same.score - 20, `${flipped.score} vs ${same.score}`);
  assert.ok(['hma50', 'hma130', 'sma50', 'gap50_130', 'gap50_sma', 'gap130_sma'].every((k) => k in flipped.parts));
});

test('daily history: GIFT NIFTY and NIFTY 50 15m, 3 years, once a day each; one failing does not stop the other', async () => {
  const db = openDb(':memory:');
  const now = IST(2026, 12, 8, 10, 0);
  const calls = [];
  const fetchOk = async (token, interval, f, t) => { calls.push({ token, interval, f, t }); return []; };
  const r1 = await ensureIndexHistory(db, fetchOk, { now });
  assert.deepEqual(r1.map((r) => r.name), ['GIFT NIFTY', 'NIFTY 50']);
  assert.deepEqual([...new Set(calls.map((c) => c.token))], [291849, 256265]);
  // GIFT NIFTY's 15m candles are built from 1-minute data (clock grid); NIFTY 50 uses Kite's 15m.
  assert.ok(calls.every((c) => c.interval === (c.token === 291849 ? 'minute' : '15minute')));
  assert.equal(calls[0].f.slice(0, 10), '2023-12-09'); // 3 × 365 days back
  // Same day again: nothing fetched.
  calls.length = 0;
  assert.ok((await ensureIndexHistory(db, fetchOk, { now })).every((r) => r.requests === 0));
  assert.equal(calls.length, 0);
  // Next day: GIFT fails, NIFTY 50 still updates.
  const next = now + 86400000;
  const fetchMixed = async (token) => { if (token === 291849) throw new Error('boom'); return []; };
  const r3 = await ensureIndexHistory(db, fetchMixed, { now: next });
  assert.equal(r3[0].error, 'boom');
  assert.ok(!r3[1].error && r3[1].requests > 0);
});

test('similarOptionWeeks matches strike-agnostic 50-OTM CE/PE option structures across different index levels and computes spread outcomes', () => {
  const db = openDb(':memory:');
  const insContract = db.prepare("INSERT INTO option_contracts VALUES (?, ?, 'NIFTY', ?, ?, ?, 65, 0)");
  const insCandle = db.prepare("INSERT INTO candles VALUES (?, '15minute', ?, ?, ?, ?, ?, 100, 1000)");

  // Build 10 Tuesday-expiry weekly cycles ending 2026-11-24 (Wed..Tue = 5 trading days each).
  // Cycle 9 (current target: 2026-11-18 .. 2026-11-24) trades around NIFTY 26000 (50-OTM = 26050 CE / 25950 PE, ~₹160 base).
  // Cycle 3 (historical twin) trades around NIFTY 22000 (50-OTM = 22050 CE / 21950 PE, ~₹80 base) with the EXACT same normalized decay/surge shape!
  // Other cycles have distinct/opposite option shapes.
  const baseTue = Date.parse('2026-11-24T00:00:00Z');
  let nextTok = 5000;
  for (let w = 0; w < 10; w += 1) {
    const tueMs = baseTue - (9 - w) * 7 * 86400000;
    const exp = new Date(tueMs).toISOString().slice(0, 10);
    const atm = w === 9 ? 26000 : (w === 3 ? 22000 : 23000 + w * 200);
    const basePrem = w === 9 ? 160 : (w === 3 ? 80 : 110 + w * 5);
    const ceTok = nextTok++;
    const peTok = nextTok++;
    const ceHedgeTok = nextTok++;
    const peHedgeTok = nextTok++;
    insContract.run(ceTok, `NIFTY_${exp}_${atm + 50}CE`, exp, atm + 50, 'CE');
    insContract.run(peTok, `NIFTY_${exp}_${atm - 50}PE`, exp, atm - 50, 'PE');
    insContract.run(ceHedgeTok, `NIFTY_${exp}_${atm + 350}CE`, exp, atm + 350, 'CE');
    insContract.run(peHedgeTok, `NIFTY_${exp}_${atm - 350}PE`, exp, atm - 350, 'PE');

    // Collect 8 prior weekdays up to `exp` (3 warmup days + 5 cycle days Wed..Tue) so SMA 50 & HMA 50 are warm!
    const wkDays = [];
    for (let d = tueMs; wkDays.length < 8; d -= 86400000) {
      const dow = new Date(d).getUTCDay();
      if (dow >= 1 && dow <= 5) wkDays.unshift(d);
    }

    let step = 0;
    wkDays.forEach((dMs, dIdx) => {
      const ymd = new Date(dMs).toISOString().slice(0, 10);
      const [yy, mm, dd] = ymd.split('-').map(Number);
      // NIFTY 50 spot morning bar on cycle days
      if (dIdx >= 3) {
        insCandle.run(256265, IST(yy, mm, dd, 9, 15), atm, atm + 10, atm - 10, atm);
      }
      for (let m = 9 * 60 + 15; m <= 15 * 60 + 15; m += 15) {
        const hh = Math.floor(m / 60);
        const mn = m % 60;
        const ts = IST(yy, mm, dd, hh, mn);
        const isTwin = w === 9 || w === 3;
        // Warmup (dIdx < 3) sits around 1.0 * basePrem; during cycle (dIdx >= 3):
        // Twin weeks: 50-OTM PE decays smoothly from 1.0 -> 0.15 (Bull Put wins!), while 50-OTM CE expands 1.0 -> 1.85.
        // Non-twin weeks: opposite or oscillatory paths (PE spikes, CE decays).
        const prog = dIdx < 3 ? 0 : (step - 75) / 125;
        let ceMult;
        let peMult;
        if (isTwin) {
          peMult = dIdx < 3 ? 1.0 : Math.max(0.12, 1.0 - 0.85 * prog + 0.04 * Math.sin(prog * 8));
          ceMult = dIdx < 3 ? 1.0 : 1.0 + 0.85 * prog + 0.05 * Math.cos(prog * 6);
        } else {
          peMult = dIdx < 3 ? 1.0 : 1.0 + (0.6 + 0.1 * (w % 3)) * prog + 0.15 * Math.sin(prog * (w + 3));
          ceMult = dIdx < 3 ? 1.0 : Math.max(0.15, 1.0 - (0.5 + 0.08 * (w % 4)) * prog);
        }
        const ceP = Math.max(2, basePrem * ceMult);
        const peP = Math.max(2, basePrem * peMult);
        insCandle.run(ceTok, ts, ceP, ceP * 1.02, ceP * 0.98, ceP);
        insCandle.run(peTok, ts, peP, peP * 1.02, peP * 0.98, peP);
        insCandle.run(ceHedgeTok, ts, Math.max(1, ceP * 0.18), Math.max(1, ceP * 0.2), Math.max(1, ceP * 0.16), Math.max(1, ceP * 0.18));
        insCandle.run(peHedgeTok, ts, Math.max(1, peP * 0.18), Math.max(1, peP * 0.2), Math.max(1, peP * 0.16), Math.max(1, peP * 0.18));
        step += 1;
      }
    });
  }

  const now = IST(2026, 11, 25, 10, 0);
  const res = similarOptionWeeks(db, { now, from: '2026-11-18', to: '2026-11-24' });
  assert.equal(res.status, 'ok');
  assert.equal(res.currentMeta.atm, 26000);
  assert.equal(res.currentMeta.ceStrike, 26050);
  assert.equal(res.currentMeta.peStrike, 25950);
  assert.equal(res.matches.length, 3);

  // Top match MUST be Cycle 3 (ATM 22000, 22050 CE / 21950 PE at half the rupee price!) proving strike-agnosticism!
  const best = res.matches[0];
  assert.equal(best.atm, 22000);
  assert.equal(best.ceStrike, 22050);
  assert.equal(best.peStrike, 21950);
  assert.ok(best.score >= 90, `expected twin strike-agnostic score >= 90, got ${best.score}`);
  assert.ok(best.score > res.matches[1].score + 15, `expected twin (${best.score}) to beat runner-up (${res.matches[1].score}) by >15 pts`);
  assert.ok(best.outcome && best.outcome.bullPut.pts > 0 && best.outcome.bullPut.decayPct >= 75);
  assert.equal(best.outcome.favored, 'Bull Put (Sell PE)');
  // Per-side CE / PE match lists with real-rupee [k, close, hma50, hma130, sma50] series
  assert.equal(res.ceMatches[0].strike, 22050);
  assert.equal(res.peMatches[0].strike, 21950);
  assert.ok(res.currentCeSeries.length >= 30 && res.ceMatches[0].series.length >= 30);
  assert.ok(res.ceMatches[0].series.some((pt) => pt[2] != null && pt[4] != null), 'series carries HMA 50 & SMA 50');

  // Progressive Expiry Funnel: Stage 0 (pre-week) -> Stage 2 (2 days completed, 3 remaining -> forward cone!)
  const f0 = progressiveExpiryFunnel(db, { expiry: '2026-11-24', stage: 0, now });
  assert.equal(f0.status, 'ok');
  assert.equal(f0.activeStage, 0);
  assert.ok(f0.stages.length >= 5);
  assert.ok(f0.ceSurvivors.length > 0 && f0.peSurvivors.length > 0);

  const f2 = progressiveExpiryFunnel(db, { expiry: '2026-11-24', stage: 2, now });
  assert.equal(f2.status, 'ok');
  assert.equal(f2.activeStage, 2);
  assert.equal(f2.completedDays.length, 2);
  assert.ok(f2.remainingDays.length >= 2);
  assert.ok(f2.ceCone.length > 3 && f2.peCone.length > 3, 'projects forward rupee cones across remaining days');
  // Cycle 3 (ATM 22000) shares the identical live option trajectory, so it survives into top survivors!
  assert.ok(f2.peSurvivors.some((s) => s.atm === 22000), 'strike-agnostic twin survives progressive intersection');
  assert.ok(f2.verdict && f2.verdict.bullPut.total > 0);
});
