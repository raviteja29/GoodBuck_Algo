import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { openDb, setMeta } from '../index.js';
import { saveKiteSession } from '../../kiteSession.js';
import {
  validateAlert, findCrosses, resolveOption, completedCandles, lookbackDays,
  createAlertEngine, telegramHooks, setAlertState, searchInstruments, alertsRouter,
} from '../../alerts.js';
import { createPush, offSignature, saveSubscription } from '../../push.js';
import { parseBinary, createPriceFeed } from '../../priceFeed.js';
import { createTelegram } from '../../telegram.js';
import { computeTrendSeries } from '../../strategy/indicators.js';

const IST = (y, m, d, hh, mm) => Date.UTC(y, m - 1, d, hh, mm) - 330 * 60000;
const M15 = 15 * 60000;
const bar = (time, close) => ({ time, open: close, high: close, low: close, close, volume: 0 });

test('validation: lines, op, target, default name', () => {
  const ok = validateAlert({
    target: { kind: 'instrument', token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' },
    timeframe: '15minute', left: { type: 'hma', period: 50 }, op: '>', right: { type: 'hma', period: 130 },
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.value.name, 'GIFT NIFTY 15m: HMA 50 crosses above HMA 130');
  assert.equal(ok.value.config.repeatMin, 5);

  const opt = validateAlert({
    target: { kind: 'option', underlying: 'NIFTY', strike: '26500', type: 'CE' },
    timeframe: '5minute', left: { type: 'hma', period: 50 }, op: '<', right: { type: 'sma', period: 200 },
  });
  assert.deepEqual(opt.errors, []);
  assert.equal(opt.value.name, 'NIFTY 26500 CE 5m: HMA 50 crosses below SMA 200');

  const bad = validateAlert({ target: { kind: 'option', underlying: 'X', strike: 0 }, left: { type: 'hma', period: 50 }, right: { type: 'hma', period: 50 }, op: '!' });
  assert.deepEqual(bad.errors.map((e) => e.field).sort(), ['op', 'right.period', 'target.strike', 'target.type', 'target.underlying']);
});

test('crosses: > only upward, < only downward, = both; only after the given candle', () => {
  const closes = [100, 99, 98, 97, 96, 95, 94, 100, 106, 90, 80];
  const candles = closes.map((c, i) => bar(i * M15, c));
  const L = computeTrendSeries(candles, 'sma', 2);
  const R = computeTrendSeries(candles, 'sma', 4);
  const up = findCrosses(candles, L, R, '>');
  const down = findCrosses(candles, L, R, '<');
  assert.deepEqual(up.map((x) => [x.ts / M15, x.direction]), [[7, 'above']]);
  assert.deepEqual(down.map((x) => [x.ts / M15, x.direction]), [[10, 'below']]);
  assert.equal(findCrosses(candles, L, R, '=').length, 2);
  assert.equal(findCrosses(candles, L, R, '>', 7 * M15).length, 0);
});

test('only closed candles count', () => {
  const candles = [bar(0, 1), bar(M15, 2)];
  assert.equal(completedCandles(candles, '15minute', M15 + 60000).length, 1);
  assert.equal(completedCandles(candles, '15minute', 2 * M15 + 6000).length, 2);
});

test('history window covers the slower line', () => {
  assert.ok(lookbackDays({ timeframe: '15minute', left: { type: 'hma', period: 50 }, right: { type: 'sma', period: 200 } }) >= 12);
  assert.ok(lookbackDays({ timeframe: 'minute', left: { type: 'hma', period: 50 }, right: { type: 'hma', period: 130 } }) <= 7);
});

test('options roll to the next expiry after 15:30 IST on expiry day', () => {
  const inst = (expiry, token) => ({ exchange: 'NFO', name: 'NIFTY', instrument_type: 'CE', strike: 26500, expiry, instrument_token: token, tradingsymbol: `N${token}` });
  const list = [inst('2026-12-15', 2), inst('2026-12-08', 1), { ...inst('2026-12-08', 9), instrument_type: 'PE' }];
  const t = { underlying: 'NIFTY', strike: 26500, type: 'CE' };
  assert.equal(resolveOption(list, t, IST(2026, 12, 8, 14, 0)).token, 1);
  assert.equal(resolveOption(list, t, IST(2026, 12, 8, 15, 31)).token, 2);
  assert.equal(resolveOption(list, t, IST(2026, 12, 16, 9, 0)), null);
});

function setup() {
  const db = openDb(':memory:');
  const t0 = IST(2026, 12, 8, 9, 15);
  saveKiteSession(db, { access_token: 'tok', user_id: 'U' }, t0);
  let rows = [];
  const kite = { getHistoricalData: async () => rows.map((r) => ({ date: new Date(r.time), open: r.close, high: r.close, low: r.close, close: r.close })) };
  const sent = [];
  const telegram = { send: async (text, opts = {}) => { sent.push({ text, ...opts }); } };
  const engine = createAlertEngine(db, { kiteFor: () => kite, loadInstruments: async () => [], telegram, log: { error() {}, warn() {} } });
  db.prepare(`INSERT INTO alerts (id, name, config, state, sent_count, created_at, updated_at) VALUES ('a1', 'GIFT test', ?, 'armed', 0, 0, 0)`).run(JSON.stringify({
    target: { kind: 'instrument', token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' },
    timeframe: '15minute', left: { type: 'sma', period: 2 }, op: '>', right: { type: 'sma', period: 4 }, repeatMin: 5,
  }));
  return { db, engine, sent, t0, setRows: (r) => { rows = r; } };
}

test('engine: baseline on arm, fires once on the cross, repeats until turned off', async () => {
  const { db, engine, sent, t0, setRows } = setup();
  const closes = [100, 99, 98, 97, 96, 95, 94];
  setRows(closes.map((c, i) => bar(t0 + i * M15, c)));
  let now = t0 + 7 * M15 + 10000;
  let a = await engine.check('a1', now);
  assert.equal(a.state, 'armed');
  assert.equal(a.last_candle_ts, t0 + 6 * M15);
  assert.equal(sent.length, 0);

  setRows([...closes, 100, 106].map((c, i) => bar(t0 + i * M15, c)));
  now = t0 + 9 * M15 + 10000;
  a = await engine.check('a1', now);
  assert.equal(a.state, 'ringing');
  assert.equal(JSON.parse(a.fired).ts, t0 + 7 * M15);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].alertId, 'a1');
  assert.match(sent[0].text, /SMA 2 crossed above SMA 4/);

  await engine.tick(now + 4 * 60000);
  assert.equal(sent.length, 1, 'not before repeatMin');
  await engine.tick(now + 5 * 60000);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /Reminder 1/);

  assert.match(await telegramHooks(db).onTurnOff('a1'), /Turned off/);
  await engine.tick(now + 20 * 60000);
  assert.equal(sent.length, 2);

  // Back on: re-arms from the next candle, the old cross doesn't fire again.
  setAlertState(db, 'a1', true);
  a = await engine.check('a1', now + 21 * 60000);
  assert.equal(a.state, 'armed');
  assert.equal(sent.length, 2);
  const kinds = db.prepare('SELECT kind FROM alert_events ORDER BY id').all().map((r) => r.kind);
  assert.deepEqual(kinds, ['fired', 'off', 'on']);
});

test('engine: waits for Kite login, says so once a day on Telegram', async () => {
  const { db, engine, sent } = setup();
  const nextDay = IST(2026, 12, 9, 9, 0); // session saved on the 8th died at 06:00 on the 9th
  await engine.tick(nextDay);
  await engine.tick(nextDay + 60000);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].silent, true);
  assert.equal(db.prepare('SELECT error FROM alerts').get().error, 'Waiting for Kite login');
});

test('telegram: "Turn off" button from the right chat turns the alert off', async () => {
  const { db } = setup();
  setMeta(db, 'telegram', { botToken: '1:x', chatId: '42' });
  db.prepare("UPDATE alerts SET state = 'ringing'").run();
  const calls = [];
  const fetchImpl = async (url, { body }) => {
    const method = url.split('/').pop();
    calls.push(method);
    const result = method === 'getUpdates'
      ? [
        { update_id: 1, callback_query: { id: 'c0', data: 'off:a1', message: { message_id: 5, chat: { id: 7 } } } },
        { update_id: 2, callback_query: { id: 'c1', data: 'off:a1', message: { message_id: 5, chat: { id: 42 } } } },
      ]
      : true;
    void body;
    return { json: async () => ({ ok: true, result }) };
  };
  const tg = createTelegram(db, { ...telegramHooks(db), fetchImpl });
  await tg.pollOnce(0);
  assert.equal(db.prepare('SELECT state FROM alerts').get().state, 'off');
  assert.deepEqual(calls, ['getUpdates', 'answerCallbackQuery', 'editMessageReplyMarkup', 'answerCallbackQuery']);
});


test('validation: price and line alerts', () => {
  const gift = { kind: 'instrument', token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' };
  const p = validateAlert({ target: gift, watch: 'price', op: '>', value: '26500', timeframe: '15minute' });
  assert.deepEqual(p.errors, []);
  assert.equal(p.value.name, 'GIFT NIFTY: Price crosses above 26,500');
  assert.deepEqual(p.value.config, { target: gift, watch: 'price', timeframe: 'minute', op: '>', value: 26500, repeatMin: 5, action: { type: 'notify' } });

  const l = validateAlert({ target: gift, watch: 'line', timeframe: '15minute', left: { type: 'hma', period: 50 }, op: '=', value: 26500 });
  assert.deepEqual(l.errors, []);
  assert.equal(l.value.name, 'GIFT NIFTY 15m: HMA 50 touches 26,500');

  const opt = validateAlert({ target: { kind: 'instrument', token: 5, symbol: 'NIFTY26D1626500CE', exchange: 'NFO', label: 'NIFTY 16 DEC 26500 CE', expiry: '2026-12-16' }, watch: 'price', op: '<', value: 80 });
  assert.equal(opt.value.name, 'NIFTY 16 DEC 26500 CE: Price crosses below 80');
  assert.equal(opt.value.config.target.expiry, '2026-12-16');

  assert.deepEqual(validateAlert({ target: gift, watch: 'price', op: '>', value: '' }).errors.map((e) => e.field), ['value']);
  assert.deepEqual(validateAlert({ target: gift, watch: 'nope', op: '>' }).errors.map((e) => e.field), ['watch']);
});

test('search: words in any order like Kite; expired contracts and stray options left out', () => {
  const now = IST(2026, 12, 9, 10, 0);
  const list = [
    { instrument_token: 256265, tradingsymbol: 'NIFTY 50', name: 'NIFTY 50', exchange: 'NSE', segment: 'INDICES', instrument_type: 'EQ' },
    { instrument_token: 260105, tradingsymbol: 'NIFTY BANK', name: 'NIFTY BANK', exchange: 'NSE', segment: 'INDICES', instrument_type: 'EQ' },
    { instrument_token: 291849, tradingsymbol: 'GIFT NIFTY', name: 'GIFT NIFTY', exchange: 'NSEIX', segment: 'NSEIX', instrument_type: 'EQ' },
    { instrument_token: 11, tradingsymbol: 'NIFTY26DECFUT', name: 'NIFTY', exchange: 'NFO', segment: 'NFO-FUT', instrument_type: 'FUT', expiry: new Date('2026-12-29') },
    { instrument_token: 12, tradingsymbol: 'NIFTY26D1626500CE', name: 'NIFTY', exchange: 'NFO', segment: 'NFO-OPT', instrument_type: 'CE', strike: 26500, expiry: new Date('2026-12-16') },
    { instrument_token: 13, tradingsymbol: 'NIFTY26D2326500CE', name: 'NIFTY', exchange: 'NFO', segment: 'NFO-OPT', instrument_type: 'CE', strike: 26500, expiry: new Date('2026-12-23') },
    { instrument_token: 14, tradingsymbol: 'NIFTY26D0226500CE', name: 'NIFTY', exchange: 'NFO', segment: 'NFO-OPT', instrument_type: 'CE', strike: 26500, expiry: new Date('2026-12-02') },
    { instrument_token: 15, tradingsymbol: 'NIFTY26D1626500PE', name: 'NIFTY', exchange: 'NFO', segment: 'NFO-OPT', instrument_type: 'PE', strike: 26500, expiry: new Date('2026-12-16') },
    { instrument_token: 16, tradingsymbol: 'BANKNIFTY26DEC52000CE', name: 'BANKNIFTY', exchange: 'NFO', segment: 'NFO-OPT', instrument_type: 'CE', strike: 52000, expiry: new Date('2026-12-29') },
  ];
  const ce = searchInstruments(list, 'nifty 26500 ce', { now });
  assert.deepEqual(ce.map((x) => x.label), ['NIFTY 16 DEC 26500 CE', 'NIFTY 23 DEC 26500 CE']);
  assert.equal(searchInstruments(list, 'ce 26500 nifty 23', { now })[0].token, 13);
  assert.deepEqual(searchInstruments(list, 'nifty dec fut', { now }).map((x) => x.label), ['NIFTY DEC FUT']);
  const plain = searchInstruments(list, 'nifty', { now }).map((x) => x.label);
  assert.equal(plain[0], 'NIFTY 50');
  assert.ok(!plain.some((l) => l.endsWith('CE') || l.endsWith('PE')), 'no options until a strike or CE/PE is typed');
  assert.equal(searchInstruments(list, 'gift', { now })[0].label, 'GIFT NIFTY');
});

test('engine: an expired contract turns its alert off', async () => {
  const { db, engine } = setup();
  const cfg = validateAlert({ target: { kind: 'instrument', token: 12, symbol: 'X', exchange: 'NFO', label: 'NIFTY 2 DEC 26500 CE', expiry: '2026-12-02' }, watch: 'price', op: '>', value: 80 }).value.config;
  db.prepare("UPDATE alerts SET config = ? WHERE id = 'a1'").run(JSON.stringify(cfg));
  const a = await engine.check('a1', IST(2026, 12, 8, 10, 0));
  assert.equal(a.state, 'off');
});

test('delivery: desktop push alone is enough; dead browsers are forgotten', async () => {
  const db = openDb(':memory:');
  const calls = [];
  const sendNotification = async (sub, payload) => {
    calls.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    if (sub.endpoint.endsWith('/gone')) { const e = new Error('gone'); e.statusCode = 410; throw e; }
  };
  const push = createPush(db, { sendNotification, log: { warn() {} } });
  await assert.rejects(push.send({ title: 't', body: 'b' }), /not turned on/);
  saveSubscription(db, { endpoint: 'https://push.example/ok', keys: { p256dh: 'p', auth: 'a' } });
  saveSubscription(db, { endpoint: 'https://push.example/gone', keys: { p256dh: 'p', auth: 'a' } });
  assert.equal(await push.send({ title: 't', body: 'b', alertId: 'a1' }), 1);
  assert.equal(push.count(), 1);
  assert.equal(calls[0].payload.sig, offSignature(db, 'a1'));

  const telegram = { send: async () => { throw new Error('Telegram is not set up'); } };
  const engine = createAlertEngine(db, { kiteFor: () => ({}), telegram, push, log: { error() {} } });
  assert.deepEqual(await engine.notify('x', { title: 'x', body: 'x' }), { sent: 1, error: null });
  const none = createAlertEngine(db, { kiteFor: () => ({}), telegram, push: null, log: { error() {} } });
  assert.match((await none.notify('x', { title: 'x', body: 'x' })).error, /Nowhere to send/);
});

test('notification "Turn off" button needs the right signature', async () => {
  const { db } = setup();
  db.prepare("UPDATE alerts SET state = 'ringing'").run();
  const router = alertsRouter(db, { verifyToken: null, engine: {}, telegram: {}, telegramApi: {} });
  const call = (body) => new Promise((resolve) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(d) { resolve({ status: this.statusCode, d }); } };
    router.handle({ method: 'POST', url: '/push/off', body, headers: {} }, res, () => resolve({ status: 404 }));
  });
  assert.equal((await call({ id: 'a1', sig: 'bad' })).status, 403);
  assert.equal(db.prepare('SELECT state FROM alerts').get().state, 'ringing');
  assert.equal((await call({ id: 'a1', sig: offSignature(db, 'a1') })).status, 200);
  assert.equal(db.prepare('SELECT state FROM alerts').get().state, 'off');
});

const ltpPacket = (pairs) => {
  const b = Buffer.alloc(2 + pairs.length * 10);
  b.writeInt16BE(pairs.length, 0);
  pairs.forEach(([token, paise], i) => { const o = 2 + i * 10; b.writeInt16BE(8, o); b.writeUInt32BE(token, o + 2); b.writeInt32BE(paise, o + 6); });
  return b;
};

test('live feed: LTP packets parse; heartbeats are ignored', () => {
  assert.deepEqual(parseBinary(ltpPacket([[291849, 2650025], [256265, 2600000]])), [{ token: 291849, ltp: 26500.25 }, { token: 256265, ltp: 26000 }]);
  assert.deepEqual(parseBinary(Buffer.from([0])), []);
});

test('live feed: subscribes in LTP mode, follows the token list, passes prices on', () => {
  const sockets = [];
  class FakeWS {
    constructor(url) { this.url = url; this.sent = []; this.h = {}; sockets.push(this); }
    on(e, f) { this.h[e] = f; }
    send(m) { this.sent.push(JSON.parse(m)); }
    terminate() { this.closed = true; }
  }
  const got = [];
  const feed = createPriceFeed({ WebSocketImpl: FakeWS, apiKey: 'k', onPrice: (t, p) => got.push([t, p]), log: { warn() {} } });
  feed.sync('tok', [291849]);
  assert.match(sockets[0].url, /api_key=k&access_token=tok/);
  sockets[0].h.open();
  assert.deepEqual(sockets[0].sent, [{ a: 'subscribe', v: [291849] }, { a: 'mode', v: ['ltp', [291849]] }]);
  sockets[0].h.message(ltpPacket([[291849, 2650000], [999, 100]]), true);
  assert.deepEqual(got, [[291849, 26500]]); // only tokens we asked for
  feed.sync('tok', [256265]);
  assert.deepEqual(sockets[0].sent.slice(2), [{ a: 'unsubscribe', v: [291849] }, { a: 'subscribe', v: [256265] }, { a: 'mode', v: ['ltp', [256265]] }]);
  feed.sync('tok', []);
  assert.equal(sockets[0].closed, true);
  assert.equal(feed.status().connected, false);
  feed.stop();
});

test('engine: live price alert fires on the first tick past the level, not on the baseline', async () => {
  const { db, sent } = setup();
  const synced = [];
  const feed = { sync: (tok, tokens) => synced.push([tok, tokens]), status: () => ({ connected: true }) };
  const engine = createAlertEngine(db, { kiteFor: () => ({}), telegram: { send: async (text) => { sent.push({ text }); } }, feed, log: { error() {} } });
  const cfg = validateAlert({ target: { kind: 'instrument', token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' }, watch: 'price', op: '>', value: 26500 }).value.config;
  db.prepare("UPDATE alerts SET config = ? WHERE id = 'a1'").run(JSON.stringify(cfg));
  const t = IST(2026, 12, 8, 10, 0);
  await engine.syncLive(t);
  assert.deepEqual(synced.at(-1), ['tok', [291849]]);
  engine.onPrice(291849, 26510, t + 1000); // baseline: already above, doesn't fire
  engine.onPrice(291849, 26490, t + 2000);
  assert.equal(db.prepare('SELECT state FROM alerts').get().state, 'armed');
  engine.onPrice(291849, 26500.5, t + 3000);
  await new Promise((r) => setImmediate(r));
  const row = db.prepare('SELECT * FROM alerts').get();
  assert.equal(row.state, 'ringing');
  assert.deepEqual(JSON.parse(row.fired), { ts: t + 3000, close: 26500.5, prev: 26490, value: 26500, direction: 'above' });
  assert.match(sent[0].text, /Price crossed above 26,500/);
  assert.match(sent[0].text, /LTP 26,500\.50 \(was 26,490\.00\)/);
  engine.onPrice(291849, 26400, t + 4000);
  engine.onPrice(291849, 26600, t + 5000);
  assert.equal(sent.length, 1, 'fires once');

  // Turned off from Telegram: a tick before the next sync must not fire it.
  setAlertState(db, 'a1', true, t + 6000);
  await engine.syncLive(t + 6000);
  engine.onPrice(291849, 26400, t + 7000);
  setAlertState(db, 'a1', false, t + 7500);
  engine.onPrice(291849, 26600, t + 8000);
  assert.equal(db.prepare('SELECT state FROM alerts').get().state, 'off');

  // No Kite login: the feed is told to disconnect and the alert says why.
  await engine.syncLive(IST(2026, 12, 9, 9, 0)); // login from the 8th died at 06:00
  setAlertState(db, 'a1', true, IST(2026, 12, 9, 9, 0));
  await engine.syncLive(IST(2026, 12, 9, 9, 0));
  assert.deepEqual(synced.at(-1), [null, [291849]]);
  assert.equal(db.prepare('SELECT error FROM alerts').get().error, 'Waiting for Kite login');
});

test('trigger: a spread action trades once on the tick, turns itself off (no ringing), and waits for NSE hours', async () => {
  const { db, sent } = setup();
  const trades = [];
  const feed = { sync() {}, status: () => ({ connected: true }) };
  const engine = createAlertEngine(db, { kiteFor: () => ({}), telegram: { send: async (text) => { sent.push({ text }); } }, feed, log: { error() {}, warn() {} }, onTrade: (row, action, ts) => trades.push([row.id, action, ts]) });
  const { value, errors } = validateAlert({ target: { kind: 'instrument', token: 256265, symbol: 'NIFTY 50', exchange: 'NSE' }, watch: 'price', op: '>', value: 26000, action: { type: 'spread', kind: 'credit', bias: 'bullish', lots: 2 } });
  assert.deepEqual(errors, []);
  db.prepare("UPDATE alerts SET config = ? WHERE id = 'a1'").run(JSON.stringify(value.config));

  // Before the open (08:50): the move past the level doesn't trade yet.
  const pre = IST(2026, 12, 8, 8, 50);
  await engine.syncLive(pre);
  engine.onPrice(256265, 25990, pre);
  engine.onPrice(256265, 26020, pre + 60000);
  assert.equal(trades.length, 0);
  // First tick after 09:15: the move counts (was 25,990 at the last in-hours look).
  const open = IST(2026, 12, 8, 9, 15);
  engine.onPrice(256265, 26030, open + 1000);
  engine.onPrice(256265, 25990, open + 2000);
  engine.onPrice(256265, 26050, open + 3000);
  assert.deepEqual(trades, [['a1', { type: 'spread', kind: 'credit', bias: 'bullish', lots: 2 }, open + 1000]]);
  const row = db.prepare('SELECT * FROM alerts').get();
  assert.equal(row.state, 'off');
  assert.equal(sent.length, 0, 'the trader sends the trade message, not the alert');
  assert.match(db.prepare("SELECT message FROM alert_events WHERE kind = 'fired'").get().message, /Bullish credit spread · 300W · 2 lots/);

  const bad = validateAlert({ target: { kind: 'instrument', token: 1 }, watch: 'price', op: '>', value: 1, action: { type: 'spread', kind: 'iron', bias: 'up', lots: 0 } });
  assert.deepEqual(bad.errors.map((e) => e.field), ['action.kind', 'action.bias', 'action.lots']);
});
