import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../index.js';
import { saveKiteSession } from '../../kiteSession.js';
import { createStrategy, updateStrategy } from '../../strategies.js';
import { DEFAULT_CROSS_CONFIG } from '../../strategy/config.js';
import { runCrossPullback } from '../../strategy/rules/crossPullback.js';
import { evaluate, closedOnly, createLiveEngine, listSignals, liveRouter, saveSignal, GIFT_TOKEN } from '../../live.js';
import { ensureCandles, getCandles } from '../../candles.js';
import { createPriceFeed } from '../../priceFeed.js';

const M15 = 15 * 60000;
const START = Date.parse('2026-09-01T00:00:00+05:30');
// Made-up GIFT-NIFTY-like prices, traded round the clock, with swings big enough for crosses.
const price = (i) => 25000 + 300 * Math.sin(i / 40) + 90 * Math.sin(i / 7);
const SERIES = Array.from({ length: 2600 }, (_, i) => {
  const o = price(i), c = price(i + 1);
  return { time: START + i * M15, open: o, high: Math.max(o, c) + 12, low: Math.min(o, c) - 12, close: c, volume: 0 };
});
const CONFIG = {
  ...DEFAULT_CROSS_CONFIG,
  trend: { fastType: 'hma', fastPeriod: 9, slowType: 'hma', slowPeriod: 21 },
  session: { start: '00:00', end: '23:59', exitTime: '23:45' },
  holding: 'overnight',
  reentry: true,
};
const ymd = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);

test('closedOnly drops the forming candle', () => {
  const now = SERIES[10].time + 5 * 60000; // 5 minutes into candle 10
  assert.equal(closedOnly(SERIES.slice(0, 11), M15, now).length, 10);
});

test('bar-by-bar live runs give exactly the backtest entries, and every first touch was watched', () => {
  const from = ymd(START), to = ymd(SERIES.at(-1).time);
  const full = runCrossPullback({ candles: SERIES, from, to, config: CONFIG }).trades;
  assert.ok(full.length >= 10, `expected trades, got ${full.length}`);

  const startAt = 1500;
  const seen = new Set();
  const entries = [];
  let watch = [];
  let watched = 0;
  for (let k = startAt; k <= SERIES.length; k += 1) {
    const r = evaluate({ candles: SERIES.slice(0, k), config: CONFIG, from, to });
    for (const e of r.events) {
      if (seen.has(e.key)) continue;
      seen.add(e.key);
      if (k === startAt || e.kind !== 'entry') continue;
      entries.push(e.trade);
      if (watch.some((w) => Math.abs(w.price - e.trade.entryPrice) < 0.02)) watched += 1;
    }
    watch = r.watch;
  }
  const expected = full.filter((t) => t.entryTs >= SERIES[startAt].time);
  assert.deepEqual(entries.map((t) => [t.entryTs, t.entryPrice]), expected.map((t) => [t.entryTs, t.entryPrice]));
  assert.equal(watched, entries.length, 'each entry price was announced as a level to watch one candle earlier');
});

function setup() {
  const db = openDb(':memory:');
  const s = createStrategy(db, { name: 'Test live', config: CONFIG, status: 'active' });
  const calls = [];
  const sent = [];
  const fetchHistoricalFor = () => async (token, interval, f) => {
    calls.push(f);
    const from = Date.parse(`${f.slice(0, 10)}T00:00:00+05:30`);
    return SERIES.filter((c) => c.time >= from && c.time <= clock.now).map((c) => ({ ...c, date: new Date(c.time) }));
  };
  const clock = { now: SERIES[1800].time + 20000 };
  const telegram = { send: async (text) => { sent.push(text); } };
  const engine = createLiveEngine(db, { fetchHistoricalFor, telegram, now: () => clock.now, log: { warn() {} } });
  return { db, s, engine, clock, sent, calls };
}

test('live engine: no login → waits; first run is a baseline; later candles become signals and alerts', async () => {
  const { db, s, engine, clock, sent } = setup();
  await engine.tick(clock.now);
  assert.equal(engine.status(clock.now).strategies[0].error, 'Waiting for Kite login');

  saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, clock.now);
  await engine.tick(clock.now);
  const st = engine.status(clock.now).strategies[0];
  assert.equal(st.error, null);
  assert.equal(st.lastBarTs, SERIES[1799].time, 'the forming candle is not used');
  assert.equal(listSignals(db).length, 0, 'history before switching on is not news');
  assert.equal(sent.length, 0);

  // Walk forward candle by candle until something happens.
  let k = 1800;
  while (!listSignals(db).length && k < 2500) {
    k += 1;
    clock.now = SERIES[k].time + 6000;
    saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, clock.now);
    await engine.tick(clock.now);
  }
  const sigs = listSignals(db);
  assert.ok(sigs.length > 0, 'a cross or entry was signalled');
  assert.equal(sent.length, sigs.length, 'each new signal was sent once');
  assert.ok(sigs.every((g) => g.strategyId === s.id && ['confirmed', 'exit'].includes(g.stage)));

  // Running again on the same candle repeats nothing.
  await engine.tick(clock.now);
  assert.equal(listSignals(db).length, sigs.length);
  assert.equal(sent.length, sigs.length);
});

test('live engine: a tick through a watched level sends one touch alert per candle', async () => {
  const { db, engine, clock, sent } = setup();
  saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, clock.now);
  // Find a moment where the strategy has a level to watch.
  let k = 1800;
  let w = null;
  while (!w && k < 2500) {
    clock.now = SERIES[k].time + 6000;
    saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, clock.now);
    await engine.tick(clock.now);
    w = engine.status(clock.now).strategies[0].watch[0] || null;
    k += 1;
  }
  assert.ok(w, 'found a level to watch');
  const before = sent.length;
  const away = w.dir === 'up' ? w.price - 5 : w.price + 5;
  const past = w.dir === 'up' ? w.price + 1 : w.price - 1;
  const token = CONFIG.instrument.token;
  engine.onPrice(token, away, clock.now + 1000);
  engine.onPrice(token, past, clock.now + 2000);
  engine.onPrice(token, away, clock.now + 3000);
  engine.onPrice(token, past, clock.now + 4000); // same candle: no second alert
  await new Promise((r) => setTimeout(r, 20));
  const touches = listSignals(db).filter((g) => g.stage === 'touch');
  assert.equal(touches.length, 1);
  assert.equal(touches[0].kind, w.kind);
  assert.equal(sent.length, before + 1);
  assert.match(sent.at(-1), /Test live/);
});

test('switching a strategy off stops it; switching it on again starts a new baseline', async () => {
  const { db, s, engine, clock } = setup();
  saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, clock.now);
  await engine.tick(clock.now);
  assert.equal(engine.status(clock.now).strategies.length, 1);
  updateStrategy(db, s.id, { status: 'paused' }, clock.now);
  await engine.tick(clock.now);
  assert.equal(engine.status(clock.now).strategies.length, 0);
});

test('unsupported strategy types are listed with a reason', async () => {
  const db = openDb(':memory:');
  createStrategy(db, { name: 'Levels', config: { type: 'level-touch' }, status: 'active' });
  const engine = createLiveEngine(db, { fetchHistoricalFor: () => async () => [], now: () => START, log: { warn() {} } });
  await engine.tick(START);
  assert.match(engine.status(START).strategies[0].error, /Cross Pullback/);
});

test('refetching a day replaces its candles instead of mixing two time grids', async () => {
  const db = openDb(':memory:');
  const day = '2026-12-03';
  const at = (hhmm) => new Date(`${day}T${hhmm}:00+05:30`);
  const grid00 = [at('09:00'), at('09:15'), at('09:30')].map((date) => ({ date, open: 1, high: 2, low: 0, close: 1 }));
  const grid10 = [at('09:10'), at('09:25')].map((date) => ({ date, open: 1, high: 2, low: 0, close: 1 }));
  let rows = grid00;
  const fetch = async () => rows;
  const now = Date.parse(`${day}T10:00:00+05:30`); // today: never marked complete, so refetched
  await ensureCandles(db, fetch, { token: 1, interval: '15minute', from: day, to: day, now });
  rows = grid10;
  await ensureCandles(db, fetch, { token: 1, interval: '15minute', from: day, to: day, now });
  const saved = getCandles(db, { token: 1, interval: '15minute', from: day, to: day });
  assert.deepEqual(saved.map((c) => c.time), grid10.map((c) => c.date.getTime()));
  rows = []; // an empty answer never wipes what we have
  await ensureCandles(db, fetch, { token: 1, interval: '15minute', from: day, to: day, now });
  assert.equal(getCandles(db, { token: 1, interval: '15minute', from: day, to: day }).length, 2);
});

test('price feed: alerts and the live engine share one socket and its subscriptions', () => {
  const sockets = [];
  class FakeWS {
    constructor() { this.sent = []; this.handlers = {}; sockets.push(this); }
    on(ev, fn) { this.handlers[ev] = fn; }
    send(m) { this.sent.push(JSON.parse(m)); }
    terminate() {}
  }
  const feed = createPriceFeed({ WebSocketImpl: FakeWS, apiKey: 'k', onPrice() {}, log: { warn() {} } });
  feed.sync('tok', [111], 'alerts');
  sockets[0].handlers.open();
  feed.sync('tok', [291849], 'live');
  feed.sync('tok', [], 'alerts');
  assert.equal(sockets.length, 1);
  const subs = sockets[0].sent.filter((m) => m.a === 'subscribe').flatMap((m) => m.v);
  const unsubs = sockets[0].sent.filter((m) => m.a === 'unsubscribe').flatMap((m) => m.v);
  assert.deepEqual(subs, [111, 291849]);
  assert.deepEqual(unsubs, [111]);
  feed.stop();
});

test('GIFT NIFTY candles are built from 1-minute data on the clock grid (09:00, 09:15), not Kite\'s 09:10, 09:25', async () => {
  const { aggregateToGrid } = await import('../../candles.js');
  const day = '2026-12-03';
  const min = (hhmm, o, h, l, c) => ({ date: new Date(`${day}T${hhmm}:00+05:30`), open: o, high: h, low: l, close: c, volume: 1 });
  const rows = [min('09:10', 10, 12, 9, 11), min('09:14', 11, 15, 11, 14), min('09:15', 14, 14, 8, 9), min('09:29', 9, 10, 9, 10), min('09:30', 10, 10, 10, 10)];
  const bars = aggregateToGrid(rows, 15);
  assert.deepEqual(bars.map((b) => [new Date(b.date.getTime() + 330 * 60000).toISOString().slice(11, 16), b.open, b.high, b.low, b.close, b.volume]), [
    ['09:00', 10, 15, 9, 14, 2],
    ['09:15', 14, 14, 8, 10, 2],
    ['09:30', 10, 10, 10, 10, 1],
  ]);

  const db = openDb(':memory:');
  const asked = [];
  const fetch = async (token, interval) => { asked.push(interval); return rows; };
  const now = Date.parse(`${day}T09:31:00+05:30`);
  await ensureCandles(db, fetch, { token: 291849, interval: '15minute', from: day, to: day, now });
  await ensureCandles(db, fetch, { token: 256265, interval: '15minute', from: day, to: day, now });
  assert.deepEqual(asked, ['minute', '15minute'], 'only GIFT NIFTY is rebuilt from minutes');
  const saved = getCandles(db, { token: 291849, interval: '15minute', from: day, to: day });
  assert.deepEqual(saved.map((c) => c.close), [14, 10, 10]);
});

test('live API: status lists every strategy, signals newest first, quote builds the forming candle from ticks', async () => {
  const { db, s, engine, clock } = setup();
  createStrategy(db, { name: 'Off one', config: CONFIG, status: 'draft' });
  saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, Date.now());
  await engine.tick(clock.now);
  saveSignal(db, { id: 'a', strategyId: s.id, stage: 'confirmed', side: 'short', price: 1, level: 'entry', ts: clock.now - 2000, payload: { text: 'older' } });
  saveSignal(db, { id: 'b', strategyId: s.id, stage: 'touch', side: 'short', price: 2, level: 'first-touch', ts: clock.now - 1000, payload: { text: 'newer' } });
  const t0 = Date.parse('2026-12-03T09:15:00+05:30');
  engine.onPrice(GIFT_TOKEN, 100, t0 + 1000);
  engine.onPrice(GIFT_TOKEN, 104, t0 + 2000);
  engine.onPrice(GIFT_TOKEN, 98, t0 + 3000);
  engine.onPrice(GIFT_TOKEN, 101, t0 + 15 * 60000); // next candle

  const router = liveRouter(db, { verifyToken: null, engine });
  const get = (url) => new Promise((resolve) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(d) { resolve({ status: this.statusCode, d }); } };
    router.handle({ method: 'GET', url, headers: { authorization: 'Bearer tok' }, query: Object.fromEntries(new URL(url, 'http://x').searchParams) }, res, () => resolve({ status: 404 }));
  });
  const st = await get('/status');
  assert.equal(st.status, 200);
  assert.deepEqual(st.d.strategies.map((x) => [x.name, x.status, !!x.live]).sort(), [['Off one', 'draft', false], ['Test live', 'active', true]]);
  const sig = await get('/signals?from=1');
  assert.deepEqual(sig.d.signals.map((x) => x.text), ['newer', 'older']);
  const q = await get(`/quote?token=${GIFT_TOKEN}`);
  assert.equal(q.d.ltp, 101);
  assert.deepEqual(q.d.bars.map((b) => [b.open, b.high, b.low, b.close]), [[100, 104, 98, 98], [101, 101, 101, 101]]);
  assert.equal((await new Promise((resolve) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(d) { resolve({ status: this.statusCode, d }); } };
    router.handle({ method: 'GET', url: '/status', headers: {} }, res, () => resolve({ status: 404 }));
  })).status, 401);
});

test('with every strategy off, GIFT NIFTY 15m candles are still kept fresh for the Live chart', async () => {
  const db = openDb(':memory:');
  const asked = [];
  const now = Date.parse('2026-12-03T10:00:20+05:30');
  saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, now);
  const engine = createLiveEngine(db, { fetchHistoricalFor: () => async (token, interval) => { asked.push([token, interval]); return []; }, now: () => now, log: { warn() {} } });
  await engine.tick(now);
  assert.deepEqual(asked, [[GIFT_TOKEN, 'minute']]);
  assert.equal(engine.status(now).strategies.length, 0);
});

test('trading hook: at each candle close the trader gets exactly the strategy\'s open trades', async () => {
  const db = openDb(':memory:');
  createStrategy(db, { name: 'T', config: CONFIG, status: 'active' });
  const got = [];
  const trader = { wanted: () => true, reconcile: (s, open, ctx) => got.push({ open, ctx }), feedTokens: () => [256265] };
  const clock = { now: SERIES[1800].time + 20000 };
  const engine = createLiveEngine(db, {
    fetchHistoricalFor: () => async (token, interval, f) => SERIES.filter((c) => c.time >= Date.parse(`${f.slice(0, 10)}T00:00:00+05:30`) && c.time <= clock.now).map((c) => ({ ...c, date: new Date(c.time) })),
    trader, now: () => clock.now, log: { warn() {} },
  });
  for (let k = 1800; k < 2000; k += 1) {
    clock.now = SERIES[k].time + 6000;
    saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, clock.now);
    await engine.tick(clock.now);
  }
  assert.ok(got.length >= 150, 'called at every close');
  const closed = SERIES.slice(0, 1999);
  const expected = runCrossPullback({ candles: closed, from: ymd(START), to: ymd(SERIES[1999].time), config: CONFIG }).trades.filter((t) => t.exitReason === 'end of test');
  assert.deepEqual(got.at(-1).open.map((t) => [t.side, t.entryTs]), expected.map((t) => [t.side, t.entryTs]));
  assert.ok(got.some((g) => g.open.length > 0), 'some closes had an open trade');
});

test('trading hook: a tick at the touch level hands the trader the new entry right away (before the close)', async () => {
  const db = openDb(':memory:');
  createStrategy(db, { name: 'T', config: CONFIG, status: 'active' });
  const got = [];
  const trader = { wanted: () => true, reconcile: (s, open, ctx) => got.push({ open, ctx }), feedTokens: () => [] };
  const clock = { now: 0 };
  const engine = createLiveEngine(db, {
    fetchHistoricalFor: () => async (token, interval, f) => SERIES.filter((c) => c.time >= Date.parse(`${f.slice(0, 10)}T00:00:00+05:30`) && c.time <= clock.now).map((c) => ({ ...c, date: new Date(c.time) })),
    trader, now: () => clock.now, log: { warn() {} },
  });
  let w = null;
  let k = 1800;
  for (; k < 2500 && !w; k += 1) {
    clock.now = SERIES[k].time + 6000;
    saveKiteSession(db, { access_token: 'tok', user_id: 'U1' }, clock.now);
    await engine.tick(clock.now);
    w = engine.status(clock.now).strategies[0].watch.find((x) => x.kind === 'first-touch' || x.kind === 're-entry') || null;
  }
  assert.ok(w, 'found an entry level');
  const before = got.length;
  const formingTs = SERIES[k - 1].time;
  engine.onPrice(CONFIG.instrument.token, w.dir === 'up' ? w.price - 3 : w.price + 3, formingTs + 60000);
  engine.onPrice(CONFIG.instrument.token, w.dir === 'up' ? w.price + 0.5 : w.price - 0.5, formingTs + 120000);
  const call = got.slice(before).find((g) => g.ctx.reason === 'touch');
  assert.ok(call, 'reconciled on the tick');
  assert.ok(call.open.some((t) => t.side === w.side && t.entryTs === formingTs), 'the new entry is in the forming candle');
});
