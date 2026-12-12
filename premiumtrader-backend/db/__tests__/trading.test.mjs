import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../index.js';
import { saveKiteSession } from '../../kiteSession.js';
import { createStrategy } from '../../strategies.js';
import { DEFAULT_CROSS_CONFIG } from '../../strategy/config.js';
import {
  planSpread, createTrader, saveStrategyPrefs, saveTradingSettings, listPositions, kiteBroker, tradingRouter, spreadPnl, NIFTY_TOKEN,
} from '../../trading.js';
import { actionSignature } from '../../push.js';

const NOW = Date.parse('2026-12-10T10:00:00+05:30'); // a Thursday
const EXP1 = '2026-12-15';
const EXP2 = '2026-12-22';
const instruments = [];
let tok = 1000;
for (const expiry of [EXP1, EXP2]) {
  for (let k = 25000; k <= 27000; k += 50) {
    for (const t of ['CE', 'PE']) {
      instruments.push({ exchange: 'NFO', name: 'NIFTY', instrument_type: t, strike: k, expiry, lot_size: 65, instrument_token: tok += 1, tradingsymbol: `NIFTY${expiry.replace(/-/g, '')}${k}${t}` });
    }
  }
}

test('plan: nearest-50 short strike from NIFTY 50, wing 300 away, buy leg listed first, this week\'s expiry (next week on expiry day)', () => {
  const p = planSpread({ side: 'short', niftyLtp: 26041, width: 300, lots: 2, instruments, now: NOW });
  assert.equal(p.optionType, 'CE');
  assert.equal(p.shortStrike, 26050);
  assert.equal(p.longStrike, 26350);
  assert.equal(p.expiry, EXP1);
  assert.equal(p.qty, 130);
  assert.deepEqual(p.legs.map((l) => [l.role, l.strike]), [['buy', 26350], ['sell', 26050]]);
  const l = planSpread({ side: 'long', niftyLtp: 26024, instruments, now: NOW });
  assert.deepEqual([l.optionType, l.shortStrike, l.longStrike], ['PE', 26000, 25700]);
  const onExpiry = planSpread({ side: 'long', niftyLtp: 26024, instruments, now: Date.parse(`${EXP1}T10:00:00+05:30`) });
  assert.equal(onExpiry.expiry, EXP2);
});

function setup({ mode = 'auto', failSell = 0, prices = {} } = {}) {
  const db = openDb(':memory:');
  saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, NOW);
  const s = createStrategy(db, { name: 'Strat T', config: DEFAULT_CROSS_CONFIG, status: 'active' });
  saveStrategyPrefs(db, s.id, { mode, lots: 1 }, NOW - 3600e3);
  const fills = [];
  const sent = [];
  let sellFails = failSell;
  const price = (leg) => prices[leg.symbol] ?? (leg.role === 'sell' ? 100 : 30);
  const broker = {
    paper: true,
    async fill(leg, txn) {
      if (txn === 'SELL' && leg.role === 'sell' && sellFails > 0) { sellFails -= 1; throw new Error('margin'); }
      fills.push(`${txn} ${leg.symbol}`);
      return { orderId: `o${fills.length}`, price: price(leg), qty: leg.qty, txn };
    },
  };
  const clock = { now: NOW };
  const trader = createTrader(db, {
    kiteFor: () => ({}), loadInstruments: async () => instruments, quote: (t) => (t === NIFTY_TOKEN ? { ltp: 26041, ts: clock.now } : {}),
    telegram: { send: async (text, o) => { sent.push({ text, buttons: o?.buttons }); } },
    brokerFor: () => broker, now: () => clock.now, log: { warn() {} },
  });
  return { db, s, trader, fills, sent, clock, prices };
}

const trade = (side = 'short', entryTs = NOW - 15 * 60000) => ({ side, entryTs, entry: 25980, stop: 26100, target: 25700 });

test('auto: a new strategy trade opens the spread — buy leg first, then sell; the trade ending closes it — sold leg bought back first', async () => {
  const { db, s, trader, fills, sent, prices } = setup();
  await trader.reconcile(s, [trade()]);
  let [p] = listPositions(db);
  assert.equal(p.status, 'open');
  assert.equal(p.mode, 'paper');
  assert.deepEqual(fills, ['BUY NIFTY2026121526350CE', 'SELL NIFTY2026121526050CE']);
  assert.match(sent.at(-1).text, /Sell 26050 CE \/ Buy 26350 CE/);
  assert.match(sent.at(-1).text, /Credit 70 pts/);

  await trader.reconcile(s, [trade()]); // same trade again: nothing new
  assert.equal(listPositions(db).length, 1);
  assert.equal(fills.length, 2);

  prices.NIFTY2026121526050CE = 60; // sold at 100, bought back at 60
  prices.NIFTY2026121526350CE = 10; // bought at 30, sold at 10
  await trader.reconcile(s, [], { exitReason: 'target' });
  [p] = listPositions(db);
  assert.equal(p.status, 'closed');
  assert.equal(p.exitReason, 'target');
  assert.deepEqual(fills.slice(2), ['BUY NIFTY2026121526050CE', 'SELL NIFTY2026121526350CE']);
  assert.equal(p.pnl, (100 - 60) * 65 + (10 - 30) * 65);
  assert.match(sent.at(-1).text, /closed \(target\)/);

  await trader.reconcile(s, [trade()]); // a closed trade is never re-opened
  assert.equal(listPositions(db).filter((x) => x.status === 'open').length, 0);
});

test('flip: the old spread closes and the opposite one opens', async () => {
  const { db, s, trader } = setup();
  await trader.reconcile(s, [trade('short', NOW - 30 * 60000)]);
  await trader.reconcile(s, [trade('long', NOW - 15 * 60000)], { exitReason: 'stop' });
  const ps = listPositions(db);
  assert.deepEqual(ps.map((p) => [p.side, p.status, p.optionType]).sort(), [['long', 'open', 'PE'], ['short', 'closed', 'CE']]);
});

test('a trade already running when trading was switched on is not taken', async () => {
  const { db, s, trader } = setup();
  await trader.reconcile(s, [trade('short', NOW - 5 * 3600e3)]);
  assert.equal(listPositions(db).length, 0);
});

test('confirm: asks with a button; Place opens it; Skip and expiry do not', async () => {
  const { db, s, trader, fills, sent } = setup({ mode: 'confirm' });
  await trader.reconcile(s, [trade()]);
  let [p] = listPositions(db);
  assert.equal(p.status, 'awaiting');
  assert.equal(fills.length, 0);
  assert.deepEqual(sent.at(-1).buttons[0].map((b) => b.callback_data), [`tr:${p.id}:open`, `tr:${p.id}:skip`]);
  assert.match(sent.at(-1).text, /Sell 26050 CE \/ Buy 26350 CE/);
  const r = await trader.act(`tr:${p.id}:open`);
  assert.equal(r.message, 'Spread placed');
  assert.equal(fills.length, 2);
  // Exit in confirm mode: asks to close, closes on the button.
  await trader.reconcile(s, [], { exitReason: 'stop' });
  [p] = listPositions(db);
  assert.equal(p.status, 'open');
  assert.ok(p.exitRequestedAt);
  assert.equal(sent.at(-1).buttons[0][0].callback_data, `tr:${p.id}:close`);
  await trader.act(`trade:${p.id}:close`);
  assert.equal(listPositions(db)[0].status, 'closed');

  // A question for a trade the strategy no longer has expires.
  await trader.reconcile(s, [trade('long', NOW)]);
  const q = listPositions(db).find((x) => x.status === 'awaiting');
  await trader.reconcile(s, []);
  assert.equal(listPositions(db).find((x) => x.id === q.id).status, 'expired');
  assert.equal((await trader.act(`tr:${q.id}:open`)).message, 'Already expired');
});

test('sell leg failing 3 times leaves the bought leg open and alerts', async () => {
  const { db, s, trader, sent } = setup({ failSell: 3 });
  await trader.reconcile(s, [trade()]);
  const [p] = listPositions(db);
  assert.equal(p.status, 'partial');
  assert.match(p.error, /margin/);
  assert.match(sent.at(-1).text, /sell leg NOT placed/);
  const ok = setup({ failSell: 2 }); // 2 failures then success
  await ok.trader.reconcile(ok.s, [trade()]);
  assert.equal(listPositions(ok.db)[0].status, 'open');
});

test('limits: Stop new trades, max lots, daily loss, no Kite login', async () => {
  const a = setup();
  saveTradingSettings(a.db, { stopped: true });
  await a.trader.reconcile(a.s, [trade()]);
  assert.equal(listPositions(a.db)[0]?.status ?? listPositions(a.db, { since: 0 })[0].status, 'skipped');
  assert.match(a.sent.at(-1).text, /stopped/);

  const b = setup();
  saveTradingSettings(b.db, { maxLots: 1 });
  await b.trader.reconcile(b.s, [trade('short', NOW - 15 * 60000)]);
  const s2 = createStrategy(b.db, { name: 'Second', config: DEFAULT_CROSS_CONFIG, status: 'active' });
  saveStrategyPrefs(b.db, s2.id, { mode: 'auto' }, NOW - 3600e3);
  await b.trader.reconcile(s2, [trade('long', NOW - 15 * 60000)]);
  assert.match(listPositions(b.db).find((p) => p.strategyId === s2.id).error, /Max lots 1/);

  const c = setup();
  saveTradingSettings(c.db, { dailyLossLimit: 1000 });
  c.db.prepare(`INSERT INTO trade_positions (id, strategy_id, mode, side, signal_ts, status, lots, qty, legs, pnl, closed_at, created_at, updated_at)
    VALUES ('x', ?, 'paper', 'short', 1, 'closed', 1, 65, '[]', -1500, ?, ?, ?)`).run(c.s.id, NOW - 3600e3, NOW, NOW);
  await c.trader.reconcile(c.s, [trade()]);
  assert.match(listPositions(c.db).find((p) => p.id !== 'x').error, /Daily loss limit/);
});

test('alerts mode trades nothing', async () => {
  const { db, s, trader } = setup({ mode: 'alerts' });
  await trader.reconcile(s, [trade()]);
  assert.equal(listPositions(db).length, 0);
});

test('Kite broker: LIMIT at LTP + buffer, re-priced, never past the max chase; cancelled if not filled', async () => {
  const calls = [];
  let status = 'OPEN';
  const kc = {
    placeOrder: async (v, p) => { calls.push(['place', p.transaction_type, p.price, p.product, p.order_type]); return { order_id: 'A' }; },
    modifyOrder: async (v, id, p) => { calls.push(['modify', p.price]); if (calls.filter((c) => c[0] === 'modify').length === 2) status = 'COMPLETE'; },
    cancelOrder: async () => { calls.push(['cancel']); },
    getOrderHistory: async () => [{ status, average_price: 101, filled_quantity: status === 'COMPLETE' ? 65 : 0 }],
  };
  const ltps = [100, 103, 110];
  const b = kiteBroker({ kc, ltp: async (legs) => ({ [legs[0].token]: ltps.shift() ?? 110 }), settings: { bufferPct: 0.5, maxChasePct: 1 }, tag: 'GoodBuck', wait: async () => {}, waitMs: 2000 });
  const f = await b.fill({ token: 1, symbol: 'X', qty: 65 }, 'BUY');
  assert.deepEqual(calls, [['place', 'BUY', 100.5, 'NRML', 'LIMIT'], ['modify', 101], ['modify', 101]]);
  assert.deepEqual([f.price, f.qty], [101, 65]);

  status = 'OPEN';
  calls.length = 0;
  const never = { ...kc, modifyOrder: async (v, id, p) => { calls.push(['modify', p.price]); } };
  const b2 = kiteBroker({ kc: never, ltp: async (legs) => ({ [legs[0].token]: 100 }), settings: { bufferPct: 0.5, maxChasePct: 1 }, tag: 'GoodBuck', wait: async () => {}, waitMs: 1000 });
  await assert.rejects(b2.fill({ token: 1, symbol: 'X', qty: 65 }, 'SELL'), /not filled/);
  assert.deepEqual(calls[0], ['place', 'SELL', 99.5, 'NRML', 'LIMIT']);
  assert.deepEqual(calls.at(-1), ['cancel']);
});

test('P&L of a spread from its legs', () => {
  const legs = [
    { role: 'buy', token: 1, qty: 65, entry: { price: 30, qty: 65 } },
    { role: 'sell', token: 2, qty: 65, entry: { price: 100, qty: 65 } },
  ];
  assert.equal(spreadPnl(legs, { 1: 20, 2: 70 }), (20 - 30) * 65 + (100 - 70) * 65);
  assert.equal(spreadPnl(legs, { 1: 20 }), null);
});

test('notification button needs the right signature', async () => {
  const { db, s, trader } = setup({ mode: 'confirm' });
  await trader.reconcile(s, [trade()]);
  const [p] = listPositions(db);
  const router = tradingRouter(db, { verifyToken: null, trader });
  const call = (body) => new Promise((resolve) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(d) { resolve({ status: this.statusCode, d }); } };
    router.handle({ method: 'POST', url: '/act', body, headers: { 'content-type': 'application/json' }, _body: true }, res, () => resolve({ status: 404 }));
  });
  const op = `trade:${p.id}:skip`;
  assert.equal((await call({ op, sig: 'bad' })).status, 403);
  const ok = await call({ op, sig: actionSignature(db, op) });
  assert.equal(ok.d.message, 'Skipped');
});
