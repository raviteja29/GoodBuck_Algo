import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../index.js';
import { saveKiteSession } from '../../kiteSession.js';
import { createStrategy } from '../../strategies.js';
import { DEFAULT_CROSS_CONFIG } from '../../strategy/config.js';
import { createTrader, saveStrategyPrefs, saveTradingSettings, listPositions, NIFTY_TOKEN } from '../../trading.js';
import {
  PHASE1, planPackage, packageLegs, packageLots, isOpeningBar, optionBars, newState, runnerDecision, onBar, onTick, expiryExitDue, lastClosedBar,
} from '../../phase1.js';

const NOW = Date.parse('2026-12-10T10:00:00+05:30'); // Thursday
const EXP1 = '2026-12-15';
const EXP2 = '2026-12-22';
const instruments = [];
let tok = 5000;
for (const expiry of [EXP1, EXP2]) {
  for (let k = 23000; k <= 27000; k += 50) {
    for (const t of ['CE', 'PE']) {
      instruments.push({ exchange: 'NFO', name: 'NIFTY', instrument_type: t, strike: k, expiry, lot_size: 65, instrument_token: tok += 1, tradingsymbol: `NIFTY${expiry.replace(/-/g, '')}${k}${t}` });
    }
  }
}
const sym = (k, t, e = EXP1) => `NIFTY${e.replace(/-/g, '')}${k}${t}`;
const tokenOf = (s) => instruments.find((i) => i.tradingsymbol === s).instrument_token;

test('strikes: sell 50 OTM, hedge 300 further, Opp 100 ITM of the other type (backtest trades)', () => {
  // Backtest rows: short @ 24702.95 → 24750 CE / 25050 CE / Opp 24800 PE; long @ 23872 → 23800 PE / 23500 PE / Opp 23750 CE
  const s = planPackage({ side: 'short', niftyLtp: 24702.95, instruments, now: NOW });
  assert.deepEqual([s.shortStrike, s.longStrike, s.oppStrike, s.optionType, s.oppType], [24750, 25050, 24800, 'CE', 'PE']);
  const l = planPackage({ side: 'long', niftyLtp: 23872, instruments, now: NOW });
  assert.deepEqual([l.shortStrike, l.longStrike, l.oppStrike, l.optionType, l.oppType], [23800, 23500, 23750, 'PE', 'CE']);
  assert.equal(s.expiry, EXP1);
  assert.equal(s.dte, 5);
  assert.equal(s.withOpp, true);
  const sat = planPackage({ side: 'short', niftyLtp: 24702.95, instruments, now: Date.parse('2026-12-12T10:00:00+05:30') });
  assert.equal(sat.dte, 3);
  assert.equal(sat.withOpp, false); // Opp only when the expiry is ≥ 4 days away
  const onExpiry = planPackage({ side: 'short', niftyLtp: 24702.95, instruments, now: Date.parse(`${EXP1}T10:00:00+05:30`) });
  assert.equal(onExpiry.expiry, EXP2);
});

test('legs: 3 lots hedge + 3 lots sell + 1 lot Opp per unit; lots counted 3 + 1', () => {
  const p = planPackage({ side: 'short', niftyLtp: 24702.95, instruments, now: NOW });
  const legs = packageLegs(p, 2);
  assert.deepEqual(legs.map((l) => [l.group, l.role, l.strike, l.optionType, l.qty, l.lots]), [
    ['hedge', 'buy', 25050, 'CE', 390, 6], ['spread', 'sell', 24750, 'CE', 390, 6], ['opp', 'buy', 24800, 'PE', 130, 2]]);
  assert.equal(packageLots(p, 2), 8);
  assert.equal(packageLots({ withOpp: false }, 1), 3);
});

test('09:15 bar entries are recognised (skipped like the backtest)', () => {
  assert.equal(isOpeningBar(Date.parse('2026-12-10T09:15:00+05:30')), true);
  assert.equal(isOpeningBar(Date.parse('2026-12-10T09:22:00+05:30')), true); // touch inside the 09:15 bar
  assert.equal(isOpeningBar(Date.parse('2026-12-10T09:30:00+05:30')), false);
  assert.equal(lastClosedBar(Date.parse('2026-12-10T10:00:45+05:30')), Date.parse('2026-12-10T09:45:00+05:30'));
  assert.equal(lastClosedBar(Date.parse('2026-12-10T10:00:10+05:30')), Date.parse('2026-12-10T09:30:00+05:30'));
});

/** 15m weekday bars 09:15–15:15 ending at `endTs`, closes from fn(i). */
function series(n, fn, endTs = Date.parse('2026-12-10T09:45:00+05:30')) {
  const out = [];
  let t = endTs;
  while (out.length < n) {
    const ist = new Date(t + 330 * 60000).toISOString();
    const wd = new Date(t + 330 * 60000).getUTCDay();
    const hm = ist.slice(11, 16);
    if (wd >= 1 && wd <= 5 && hm >= '09:15' && hm <= '15:15') out.unshift({ date: new Date(t) });
    t -= 15 * 60000;
  }
  return out.map((b, i) => { const c = fn(i); return { ...b, open: c, high: c, low: c, close: c }; });
}

test('option bars: HMA 130 needs 140 bars (as the backtest); bars after 15:15 are dropped', () => {
  const bars = optionBars(series(160, (i) => 100 + i));
  assert.equal(bars[138].h130, null);
  assert.notEqual(bars[139].h130, null);
  assert.ok(bars.every((b) => b.ist.slice(11) <= '15:15' && b.trad));
  const late = optionBars([{ date: new Date(Date.parse('2026-12-10T15:30:00+05:30')), open: 1, high: 1, low: 1, close: 1 }]);
  assert.equal(late.length, 0);
});

test('runner: only after a target exit with the option above SMA 50 and HMA 50 > HMA 130', () => {
  const up = optionBars(series(200, (i) => 50 + i * 0.5)).at(-1);
  const down = optionBars(series(200, (i) => 200 - i * 0.5)).at(-1);
  const st = newState({ oppEntry: 100, entryTs: NOW, expiry: EXP1, units: 1 });
  assert.equal(runnerDecision(st, { exitReason: 'stop', price: 150, lastBar: up }).keep, false);
  assert.equal(runnerDecision(st, { exitReason: 'target', price: 150, lastBar: down }).keep, false);
  const r = runnerDecision(st, { exitReason: 'target', price: 150, lastBar: up });
  assert.deepEqual([r.keep, r.floor], [true, 127.5]); // 0.85 × price at the target
  assert.equal(runnerDecision(st, { exitReason: 'target', price: 150, lastBar: { close: 150, h50: 1, h130: null, s50: 1 } }).keep, false); // warm-up
});

const bar = (o) => ({ ts: NOW + 15 * 60000, ist: '2026-12-10 10:15', trad: true, h50: 100, h130: 90, s50: 95, ...o });

test('Opp leg: −35% stop while the GIFT trade is open; runner trails below max(HMA 50, floor)', () => {
  const st = newState({ oppEntry: 100, entryTs: NOW, expiry: EXP1, units: 1 });
  assert.deepEqual(onBar(st, bar({ close: 66 }), { oppOpen: true }).actions, []);
  assert.equal(onBar(st, bar({ close: 65 }), { oppOpen: true }).actions[0].type, 'closeOpp');
  assert.equal(onTick(st, 64.9, { oppOpen: true })[0].type, 'closeOpp');
  assert.deepEqual(onTick(st, 66, { oppOpen: true }), []);
  const run = { ...st, phase: 'runner', floor: 127.5 };
  assert.deepEqual(onTick(run, 60, { oppOpen: true }), []); // no fixed stop in the runner phase
  assert.ok(!onBar(run, bar({ close: 130, h50: 125 }), { oppOpen: true }).actions.some((a) => a.type === 'closeOpp'));
  assert.equal(onBar(run, bar({ close: 126, h50: 120 }), { oppOpen: true }).actions[0].type, 'closeOpp'); // below floor
  assert.equal(onBar(run, bar({ close: 130, h50: 131 }), { oppOpen: true }).actions[0].type, 'closeOpp'); // below HMA 50
});

test('Idea B pyramid: after a 25% rally, a pullback into 0.97–1.06 × HMA 50 in an up-trend', () => {
  let st = newState({ oppEntry: 100, entryTs: NOW, expiry: EXP1, units: 1 });
  const add = (s, o) => onBar(s, bar(o), { oppOpen: true }).actions.some((a) => a.type === 'addPyramid');
  assert.equal(add(st, { close: 112, h50: 110 }), false); // no rally yet
  st = onBar(st, bar({ close: 126, h50: 100 }), { oppOpen: true }).state; // rally ≥ 1.25×
  assert.equal(st.rallied, true);
  assert.equal(add(st, { close: 112, h50: 110 }), true);
  assert.equal(add(st, { close: 120, h50: 110 }), false); // above 1.06 × HMA 50
  assert.equal(add(st, { close: 112, h50: 110, s50: 113 }), false); // below SMA 50
  assert.equal(add(st, { close: 112, h50: 110, h130: 111 }), false); // HMA 50 ≤ HMA 130
  assert.equal(add(st, { close: 104, h50: 103, s50: 100 }), false); // not 5% above the Opp entry
  assert.equal(add(st, { close: 112, h50: 110, ist: '2026-12-10 09:15' }), false); // before 09:30
  assert.equal(add(st, { close: 112, h50: 110, ist: '2026-12-10 15:15' }), false); // after 15:00
  assert.equal(add(st, { close: 112, h50: 110, ist: '2026-12-14 10:15' }), false); // expiry 1 day away
  assert.equal(add({ ...st, pyramidDone: true }, { close: 112, h50: 110 }), false); // once per trade
  const withPyr = { ...st, pyramid: { price: 112 }, pyramidDone: true };
  assert.equal(onTick(withPyr, 80.6, { oppOpen: true, pyramidOpen: true })[0].type, 'closePyramid'); // 0.72 × 112 = 80.64
  assert.equal(onBar(withPyr, bar({ close: 94, h50: 110, s50: 95, h130: 96 }), { oppOpen: true, pyramidOpen: true }).actions[0].type, 'closePyramid'); // ≤ min(SMA 50, HMA 130)
  assert.ok(expiryExitDue({ expiry: EXP1 }, Date.parse(`${EXP1}T15:20:00+05:30`)));
  assert.ok(!expiryExitDue({ expiry: EXP1 }, Date.parse(`${EXP1}T15:10:00+05:30`)));
});

// ---------- the trader ----------

function setup({ mode = 'auto', prices = {}, bars = () => [] } = {}) {
  const db = openDb(':memory:');
  saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, NOW);
  saveTradingSettings(db, { maxLots: 10, dailyLossLimit: 40000 });
  const s = createStrategy(db, { name: 'Strat P', config: DEFAULT_CROSS_CONFIG, status: 'active' });
  saveStrategyPrefs(db, s.id, { mode, lots: 1, package: 'phase1' }, NOW - 3600e3);
  const fills = [];
  const sent = [];
  const px = (symbol) => prices[symbol] ?? 50;
  const broker = { paper: true, async fill(leg, txn) { fills.push(`${txn} ${leg.qty} ${leg.symbol}`); return { orderId: `o${fills.length}`, price: px(leg.symbol), qty: leg.qty, txn }; } };
  const clock = { now: NOW };
  const kc = { getLTP: async (keys) => Object.fromEntries(keys.map((k) => [k, { last_price: px(k.slice(4)) }])) };
  const trader = createTrader(db, {
    kiteFor: () => kc, loadInstruments: async () => instruments, quote: (t) => (t === NIFTY_TOKEN ? { ltp: 24702.95, ts: clock.now } : {}),
    telegram: { send: async (text) => { sent.push(text); } }, brokerFor: () => broker, fetchBars: async (token, now) => bars(token, now),
    manageEveryMs: 0, now: () => clock.now, log: { warn() {}, info() {} },
  });
  return { db, s, trader, fills, sent, clock, prices };
}
const trade = (side = 'short', entryTs = NOW - 15 * 60000) => ({ side, entryTs, entry: 24700, stop: 24850, target: 24400 });
const SELL = sym(24750, 'CE');
const HEDGE = sym(25050, 'CE');
const OPP = sym(24800, 'PE');

test('package opens hedge → sell → Opp; skew ≥ 2.2 and 09:15 entries are skipped', async () => {
  const { db, s, trader, fills, sent } = setup({ prices: { [SELL]: 60, [HEDGE]: 10, [OPP]: 100 } });
  await trader.reconcile(s, [trade()]);
  const [p] = listPositions(db);
  assert.equal(p.status, 'open');
  assert.deepEqual(fills, [`BUY 195 ${HEDGE}`, `SELL 195 ${SELL}`, `BUY 65 ${OPP}`]);
  assert.equal(p.plan.p1.oppEntry, 100);
  assert.equal(p.plan.skew, 1.67);
  assert.match(sent.at(-1), /Phase-1 package placed/);

  const hi = setup({ prices: { [SELL]: 40, [OPP]: 100 } }); // skew 2.5
  await hi.trader.reconcile(hi.s, [trade()]);
  const [q] = listPositions(hi.db, { since: 0 });
  assert.equal(q.status, 'skipped');
  assert.match(q.error, /Skew 2\.5/);
  assert.equal(hi.fills.length, 0);

  const early = setup({ prices: { [SELL]: 60, [OPP]: 100 } });
  await early.trader.reconcile(early.s, [trade('short', Date.parse('2026-12-10T09:15:00+05:30'))]);
  assert.match(listPositions(early.db, { since: 0 })[0].error, /09:15/);
});

test('GIFT stop: spread and Opp close together; P&L of every leg', async () => {
  const { db, s, trader, fills, prices } = setup({ prices: { [SELL]: 60, [HEDGE]: 10, [OPP]: 100 } });
  await trader.reconcile(s, [trade()]);
  Object.assign(prices, { [SELL]: 90, [HEDGE]: 20, [OPP]: 80 });
  await trader.reconcile(s, [], { exitReason: 'stop' });
  const [p] = listPositions(db, { since: 0 });
  assert.equal(p.status, 'closed');
  assert.deepEqual(fills.slice(3), [`BUY 195 ${SELL}`, `SELL 195 ${HEDGE}`, `SELL 65 ${OPP}`]);
  assert.equal(p.pnl, (60 - 90) * 195 + (20 - 10) * 195 + (80 - 100) * 65);
});

test('GIFT target in an up-trend: spread closes, Opp runs; a new signal is skipped; the runner exits on the 15m trail', async () => {
  const up = series(200, (i) => 40 + i * 0.6, Date.parse('2026-12-10T10:30:00+05:30')); // last close 159.4
  let feed = up;
  const { db, s, trader, fills, clock, prices } = setup({ prices: { [SELL]: 60, [HEDGE]: 10, [OPP]: 100 }, bars: () => feed });
  await trader.reconcile(s, [trade()]);
  clock.now = Date.parse('2026-12-10T10:46:00+05:30');
  Object.assign(prices, { [SELL]: 20, [HEDGE]: 2, [OPP]: 160 });
  await trader.reconcile(s, [], { exitReason: 'target' });
  let [p] = listPositions(db, { since: 0 });
  assert.equal(p.status, 'open');
  assert.equal(p.plan.p1.phase, 'runner');
  assert.equal(p.plan.p1.floor, 136);
  assert.deepEqual(fills.slice(3), [`BUY 195 ${SELL}`, `SELL 195 ${HEDGE}`]);

  await trader.reconcile(s, [trade('long', clock.now - 60000)]); // new signal while the runner is open
  const skipped = listPositions(db, { since: 0 }).find((x) => x.side === 'long');
  assert.equal(skipped.status, 'skipped');
  assert.match(skipped.error, /still open/);

  // Next bars: one holds, then a close below the floor (136) → Opp sold
  const t0 = Date.parse('2026-12-10T10:45:00+05:30');
  feed = [...up, { date: new Date(t0), open: 150, high: 150, low: 150, close: 150 }, { date: new Date(t0 + 900000), open: 130, high: 130, low: 130, close: 130 }];
  prices[OPP] = 131;
  clock.now = t0 + 2 * 900000 + 60000;
  await trader.manage(clock.now);
  [p] = listPositions(db, { since: 0 }).filter((x) => x.side === 'short');
  assert.equal(p.status, 'closed');
  assert.equal(fills.at(-1), `SELL 65 ${OPP}`);
  assert.equal(p.pnl, (60 - 20) * 195 + (2 - 10) * 195 + (131 - 100) * 65);
});

test('Opp −35% on a tick closes only the Opp leg; the spread stays with the GIFT trade', async () => {
  const { db, s, trader, fills } = setup({ prices: { [SELL]: 60, [HEDGE]: 10, [OPP]: 100 } });
  await trader.reconcile(s, [trade()]);
  trader.onPrice(tokenOf(OPP), 64, NOW);
  await new Promise((r) => setTimeout(r, 20));
  const [p] = listPositions(db);
  assert.equal(p.status, 'open');
  assert.equal(fills.at(-1), `SELL 65 ${OPP}`);
  assert.ok(p.legs.find((l) => l.group === 'opp').exit);
  assert.ok(!p.legs.find((l) => l.group === 'spread').exit);
});

test('Idea B on a 15m close: pyramid bought once, closed on its 0.72× stop', async () => {
  const t0 = Date.parse('2026-12-10T10:30:00+05:30');
  // Up-trend history so indicators are ready; entry 100, then a rally and a pullback near HMA 50.
  const hist = series(200, (i) => 30 + i * 0.5, t0 - 900000);
  const lastHist = optionBars(hist).at(-1);
  let feed = hist;
  const { db, s, trader, fills, clock, prices } = setup({ prices: { [SELL]: 60, [HEDGE]: 10, [OPP]: 100 }, bars: () => feed });
  await trader.reconcile(s, [trade('short', t0 - 30 * 60000)]);
  assert.ok(lastHist.close > 125); // already rallied ≥ 1.25 × 100 on the history
  const pull = Math.round(lastHist.h50 * 1.0 * 100) / 100;
  feed = [...hist, { date: new Date(t0), open: pull, high: pull, low: pull, close: pull }];
  prices[OPP] = pull;
  clock.now = t0 + 900000 + 60000;
  await trader.manage(clock.now);
  let [p] = listPositions(db);
  const pyr = p.legs.find((l) => l.group === 'pyramid');
  assert.ok(pyr?.entry, 'pyramid added');
  assert.equal(fills.at(-1), `BUY 65 ${OPP}`);
  await trader.manage(clock.now); // same bar again: nothing new
  assert.equal(p.legs.filter((l) => l.group === 'pyramid').length, 1);
  trader.onPrice(tokenOf(OPP), pull * 0.7, clock.now);
  await new Promise((r) => setTimeout(r, 20));
  [p] = listPositions(db);
  assert.ok(p.legs.find((l) => l.group === 'pyramid').exit, 'pyramid stopped');
  assert.ok(!p.legs.find((l) => l.group === 'opp').exit, 'Opp leg still open');
  assert.ok(PHASE1.pyramid.floor === 0.72);
});
