import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../index.js';
import { saveKiteSession } from '../../kiteSession.js';
import { createStrategy } from '../../strategies.js';
import { DEFAULT_CROSS_CONFIG } from '../../strategy/config.js';
import {
  planSpread, createTrader, saveStrategyPrefs, saveTradingSettings, listPositions, kiteBroker, tradingRouter, spreadPnl, spreadMetrics, spreadText, NIFTY_TOKEN,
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

// ---------- triggers (alert trigger orders) ----------

test('plan: the 4 spreads at 300W from NIFTY ATM (sold strike = shortStrike), buy leg listed first', () => {
  const p = (side, kind) => planSpread({ side, kind, niftyLtp: 26041, instruments, now: NOW });
  const view = (x) => [x.kind, x.optionType, x.legs.map((l) => `${l.role} ${l.strike}`).join(', ')];
  assert.deepEqual(view(p('long', 'credit')), ['credit', 'PE', 'buy 25750, sell 26050']);  // bull put
  assert.deepEqual(view(p('short', 'credit')), ['credit', 'CE', 'buy 26350, sell 26050']); // bear call
  assert.deepEqual(view(p('long', 'debit')), ['debit', 'CE', 'buy 26050, sell 26350']);    // bull call
  assert.deepEqual(view(p('short', 'debit')), ['debit', 'PE', 'buy 26050, sell 25750']);   // bear put
});

test('metrics: credit and debit max profit / loss, breakeven, R:R, ₹ for the quantity', () => {
  const c = spreadMetrics({ kind: 'credit', optionType: 'CE', shortStrike: 26050, longStrike: 26350, buyPrice: 30, sellPrice: 100, qty: 65 });
  assert.deepEqual(c, { net: 70, width: 300, maxProfit: 70, maxLoss: 230, breakeven: 26120, rr: 0.3, maxProfitRs: 4550, maxLossRs: 14950 });
  const d = spreadMetrics({ kind: 'debit', optionType: 'PE', shortStrike: 25750, longStrike: 26050, buyPrice: 120, sellPrice: 20, qty: 65 });
  assert.deepEqual(d, { net: 100, width: 300, maxProfit: 200, maxLoss: 100, breakeven: 25950, rr: 2, maxProfitRs: 13000, maxLossRs: 6500 });
  assert.equal(spreadMetrics({ kind: 'credit', optionType: 'CE', shortStrike: 1, longStrike: 2, buyPrice: NaN, sellPrice: 1 }), null);
});

test('trigger: opens its spread automatically — buy leg first — once per firing; the notification shows R:R', async () => {
  const { db, trader, fills, sent } = setup();
  db.prepare("INSERT INTO alerts (id, name, config, state, created_at, updated_at) VALUES ('t1', 'NIFTY 26000 breakout', '{}', 'off', 0, 0)").run();
  const trig = { id: 't1', name: 'NIFTY 26000 breakout' };
  await trader.openTrigger(trig, { kind: 'debit', bias: 'bearish', lots: 2 }, NOW);
  await trader.openTrigger(trig, { kind: 'debit', bias: 'bearish', lots: 2 }, NOW); // same firing again: ignored
  const ps = listPositions(db);
  assert.equal(ps.length, 1);
  const [p] = ps;
  assert.deepEqual([p.status, p.triggerId, p.strategyId, p.kind, p.side, p.lots, p.qty], ['open', 't1', null, 'debit', 'short', 2, 130]);
  assert.deepEqual(fills, ['BUY NIFTY2026121526050PE', 'SELL NIFTY2026121525750PE']);
  assert.match(sent.at(-1).text, /NIFTY 26000 breakout<\/b> · debit spread placed/);
  assert.match(sent.at(-1).text, /Buy 26050 PE \/ Sell 25750 PE/);
  assert.match(sent.at(-1).text, /R:R/);

  // Closing: sold leg bought back first.
  await trader.act(`tr:${p.id}:close`);
  assert.deepEqual(fills.slice(2), ['BUY NIFTY2026121525750PE', 'SELL NIFTY2026121526050PE']);
});

test('trigger: safety limits still apply (Stop new trades)', async () => {
  const { db, trader, fills } = setup();
  saveTradingSettings(db, { stopped: true });
  const p = await trader.openTrigger({ id: 't2', name: 'T2' }, { kind: 'credit', bias: 'bullish', lots: 1 }, NOW);
  assert.equal(p.status, 'skipped');
  assert.match(p.error, /stopped/);
  assert.equal(fills.length, 0);
});

test('preview: strikes, live leg prices and R:R for what a trigger would trade now', async () => {
  const { db } = setup();
  const bySymbol = Object.fromEntries(instruments.map((i) => [i.tradingsymbol, i.instrument_token]));
  const live = { [NIFTY_TOKEN]: 26041, [bySymbol.NIFTY2026121526050PE]: 95, [bySymbol.NIFTY2026121525750PE]: 25 };
  const trader = createTrader(db, { kiteFor: () => ({}), loadInstruments: async () => instruments, quote: (t) => (live[t] ? { ltp: live[t], ts: NOW } : {}), now: () => NOW });
  const v = await trader.previewSpread({ kind: 'credit', bias: 'bullish', lots: 1 });
  assert.equal(spreadText(v), 'Sell 26050 PE / Buy 25750 PE');
  assert.deepEqual([v.metrics.net, v.metrics.maxProfit, v.metrics.maxLoss, v.metrics.rr, v.metrics.breakeven], [70, 70, 230, 0.3, 25980]);
});

// ---------- exit rules (PR 2) ----------

function exitSetup({ margin = 100000, exits } = {}) {
  const db = openDb(':memory:');
  saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, NOW);
  db.prepare("INSERT INTO alerts (id, name, config, state, created_at, updated_at) VALUES ('t1', 'Breakout', '{}', 'off', 0, 0)").run();
  const sym = Object.fromEntries(instruments.map((i) => [i.instrument_token, i.tradingsymbol]));
  const tokenOf = Object.fromEntries(instruments.map((i) => [i.tradingsymbol, i.instrument_token]));
  // Credit bull put at NIFTY 26041: sell 26050 PE @ 100, buy 25750 PE @ 30 → credit 70, qty 65.
  const live = { [NIFTY_TOKEN]: 26041, [tokenOf.NIFTY2026121526050PE]: 100, [tokenOf.NIFTY2026121525750PE]: 30, 291849: 26100 };
  const fills = [];
  const sent = [];
  const clock = { now: NOW };
  const trader = createTrader(db, {
    kiteFor: () => ({ orderBasketMargins: async () => ({ final: { total: margin } }) }),
    loadInstruments: async () => instruments,
    quote: (t) => (live[t] != null ? { ltp: live[t], ts: clock.now } : {}),
    telegram: { send: async (text) => { sent.push(text); } },
    brokerFor: () => ({ paper: true, async fill(leg, txn) { fills.push(`${txn} ${leg.symbol}`); return { orderId: 'o', price: live[tokenOf[leg.symbol]], qty: leg.qty, txn }; } }),
    now: () => clock.now, log: { warn() {}, info() {} },
  });
  const tick = async (token, price) => { live[token] = price; trader.onPrice(token, price, clock.now); await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };
  return { db, trader, live, fills, sent, clock, tick, tokenOf, sym, exits, open: () => trader.openTrigger({ id: 't1', name: 'Breakout' }, { kind: 'credit', bias: 'bullish', lots: 1, exits }, NOW) };
}

test('exits: rules validate (kinds, 1-2 conditions, numbers, instrument) and read as text', async () => {
  const { validateExits, ruleText } = await import('../../exits.js');
  const ok = validateExits([{ kind: 'sl', all: [{ type: 'price', token: 256265, label: 'NIFTY 50', op: '<=', value: '25900' }, { type: 'spread', op: '>=', value: 150 }] }, { kind: 'target', all: [{ type: 'pnlPct', op: '>=', value: 5 }] }]);
  assert.deepEqual(ok.errors, []);
  assert.equal(ruleText(ok.value[0]), 'SL: NIFTY 50 ≤ 25,900 and spread ≥ 150');
  assert.equal(ruleText(ok.value[1]), 'Target: P&L ≥ 5%');
  assert.equal(ruleText({ kind: 'sl', all: [{ type: 'pnl', op: '<=', value: -20000 }] }), 'SL: P&L ≤ −₹20,000');
  const bad = validateExits([{ kind: 'x', all: [] }, { kind: 'sl', all: [{ type: 'price', op: '>', value: 'a' }] }]);
  assert.deepEqual(bad.errors.map((e) => e.field), ['exits.0.kind', 'exits.0.all', 'exits.1.all.0.op', 'exits.1.all.0.value', 'exits.1.all.0.token']);
});

test('exits: spread-value SL closes on the tick — sold leg bought back first; Kite margin and % shown', async () => {
  const x = exitSetup({ exits: [{ kind: 'sl', all: [{ type: 'spread', op: '>=', value: 150 }] }] });
  const p = await x.open();
  assert.equal(p.status, 'open');
  const pos = listPositions(x.db)[0];
  assert.equal(pos.margin, 100000);
  assert.match(x.sent.at(-1), /exits set\nSL: spread ≥ 150\nMargin ₹1,00,000/);
  await x.tick(x.tokenOf.NIFTY2026121526050PE, 170); // 170 − 30 = 140 < 150: holds
  assert.equal(listPositions(x.db)[0].status, 'open');
  await x.tick(x.tokenOf.NIFTY2026121525750PE, 25);  // 170 − 25 = 145
  await x.tick(x.tokenOf.NIFTY2026121526050PE, 180); // 180 − 25 = 155 ≥ 150 → SL
  const done = listPositions(x.db)[0];
  assert.equal(done.status, 'closed');
  assert.equal(done.exitReason, 'SL: spread ≥ 150');
  assert.deepEqual(x.fills.slice(2), ['BUY NIFTY2026121526050PE', 'SELL NIFTY2026121525750PE']);
  assert.equal(done.pnl, (100 - 180) * 65 + (25 - 30) * 65); // −5,525
  assert.match(x.sent.at(-1), /closed \(SL: spread ≥ 150\)/);
  assert.match(x.sent.at(-1), /₹-5,525<\/b> · -5\.52% on margin/);
});

test('exits: two conditions must BOTH be met (NIFTY level AND spread value)', async () => {
  const x = exitSetup({ exits: [{ kind: 'sl', all: [{ type: 'price', token: NIFTY_TOKEN, label: 'NIFTY 50', op: '<=', value: 25950 }, { type: 'spread', op: '>=', value: 120 }] }] });
  await x.open();
  await x.tick(NIFTY_TOKEN, 25940);                   // NIFTY met, spread 70: holds
  await x.tick(x.tokenOf.NIFTY2026121526050PE, 140);  // spread 110: holds
  await x.tick(NIFTY_TOKEN, 25960);                   // spread would be met next, NIFTY no longer
  await x.tick(x.tokenOf.NIFTY2026121526050PE, 160);  // spread 130 but NIFTY 25,960: holds
  assert.equal(listPositions(x.db)[0].status, 'open');
  await x.tick(NIFTY_TOKEN, 25945);                   // both → exit
  assert.equal(listPositions(x.db)[0].status, 'closed');
  assert.equal(listPositions(x.db)[0].exitReason, 'SL: NIFTY 50 ≤ 25,950 and spread ≥ 120');
});

test('exits: target on P&L % of margin, SL on P&L ₹ and on GIFT NIFTY; nothing outside NSE hours', async () => {
  // Target +5% of ₹10,000 margin = +₹500: spread from 70 to 62 → +8 × 65 = ₹520.
  const t = exitSetup({ margin: 10000, exits: [{ kind: 'sl', all: [{ type: 'pnl', op: '<=', value: -3000 }] }, { kind: 'target', all: [{ type: 'pnlPct', op: '>=', value: 5 }] }] });
  await t.open();
  await t.tick(t.tokenOf.NIFTY2026121526050PE, 93); // spread 63 → +455 (4.55%)
  assert.equal(listPositions(t.db)[0].status, 'open');
  await t.tick(t.tokenOf.NIFTY2026121526050PE, 92); // spread 62 → +520 (5.2%)
  assert.equal(listPositions(t.db)[0].exitReason, 'Target: P&L ≥ 5%');

  const g = exitSetup({ exits: [{ kind: 'sl', all: [{ type: 'price', token: 291849, label: 'GIFT NIFTY', op: '<=', value: 26000 }] }] });
  await g.open();
  g.clock.now = Date.parse('2026-12-10T16:00:00+05:30'); // after the close: GIFT ticks, no exit
  await g.tick(291849, 25990);
  assert.equal(listPositions(g.db)[0].status, 'open');
  g.clock.now = Date.parse('2026-12-11T09:15:05+05:30');
  await g.tick(291849, 25980);
  assert.equal(listPositions(g.db)[0].exitReason, 'SL: GIFT NIFTY ≤ 26,000');
});

test('exits: set on an open spread through the API; a closed spread refuses', async () => {
  const x = exitSetup();
  await x.open();
  const [p] = listPositions(x.db);
  const r = x.trader.setExits(p.id, [{ kind: 'target', all: [{ type: 'pnl', op: '>=', value: 1000 }] }]);
  assert.equal(r.exits.length, 1);
  assert.throws(() => x.trader.setExits(p.id, [{ kind: 'sl', all: [] }]), /One or two conditions/);
  await x.tick(x.tokenOf.NIFTY2026121526050PE, 80); // spread 50 → +1,300
  assert.equal(listPositions(x.db)[0].status, 'closed');
  assert.throws(() => x.trader.setExits(p.id, []), /closed/);
});

test('history: spreads with where they came from (trigger or strategy); unanswered questions left out', async () => {
  const { tradeHistory } = await import('../../trading.js');
  const x = exitSetup();
  await x.open();
  x.db.prepare(`INSERT INTO trade_positions (id, strategy_id, mode, side, signal_ts, status, lots, qty, legs, created_at, updated_at)
    VALUES ('q1', NULL, 'paper', 'long', 1, 'awaiting', 1, 0, '[]', ?, ?)`).run(NOW, NOW);
  const h = tradeHistory(x.db, { now: NOW + 1000 });
  assert.equal(h.length, 1);
  assert.deepEqual(h[0].source, { type: 'trigger', name: 'Breakout' });
  assert.equal(tradeHistory(x.db, { days: 1, now: NOW + 2 * 86400000 }).length, 0);
});
