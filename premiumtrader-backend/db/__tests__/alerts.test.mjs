import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setMeta } from '../index.js';
import { saveKiteSession } from '../../kiteSession.js';
import {
  validateAlert, findCrosses, resolveOption, completedCandles, lookbackDays,
  createAlertEngine, telegramHooks, setAlertState, findPriceHits, searchInstruments, alertsRouter,
} from '../../alerts.js';
import { createPush, offSignature, saveSubscription } from '../../push.js';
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

const ohlc = (time, o, h, l, c) => ({ time, open: o, high: h, low: l, close: c, volume: 0 });

test('validation: price and line alerts', () => {
  const gift = { kind: 'instrument', token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' };
  const p = validateAlert({ target: gift, watch: 'price', op: '>', value: '26500', timeframe: '15minute' });
  assert.deepEqual(p.errors, []);
  assert.equal(p.value.name, 'GIFT NIFTY: Price crosses above 26,500');
  assert.deepEqual(p.value.config, { target: gift, watch: 'price', timeframe: 'minute', op: '>', value: 26500, repeatMin: 5 });

  const l = validateAlert({ target: gift, watch: 'line', timeframe: '15minute', left: { type: 'hma', period: 50 }, op: '=', value: 26500 });
  assert.deepEqual(l.errors, []);
  assert.equal(l.value.name, 'GIFT NIFTY 15m: HMA 50 touches 26,500');

  const opt = validateAlert({ target: { kind: 'instrument', token: 5, symbol: 'NIFTY26D1626500CE', exchange: 'NFO', label: 'NIFTY 16 DEC 26500 CE', expiry: '2026-12-16' }, watch: 'price', op: '<', value: 80 });
  assert.equal(opt.value.name, 'NIFTY 16 DEC 26500 CE: Price crosses below 80');
  assert.equal(opt.value.config.target.expiry, '2026-12-16');

  assert.deepEqual(validateAlert({ target: gift, watch: 'price', op: '>', value: '' }).errors.map((e) => e.field), ['value']);
  assert.deepEqual(validateAlert({ target: gift, watch: 'nope', op: '>' }).errors.map((e) => e.field), ['watch']);
});

test('price hits: high/low count, gaps count, touch fires either way', () => {
  const M = 60000;
  const c = [ohlc(0, 100, 100, 100, 100), ohlc(M, 100, 104, 99, 101), ohlc(2 * M, 101, 102, 97, 98), ohlc(3 * M, 110, 111, 109, 110)];
  assert.deepEqual(findPriceHits(c, 103, '>').map((h) => h.ts / M), [1, 3]); // spike to 104, then gap from 98 to 110
  assert.deepEqual(findPriceHits(c, 98, '<').map((h) => h.ts / M), [2]);
  assert.deepEqual(findPriceHits(c, 100, '=').map((h) => [h.ts / M, h.direction]), [[1, 'touch'], [2, 'below'], [3, 'above']]); // the gap from 98 to 110 passes 100
  assert.equal(findPriceHits(c, 103, '>', M).length, 1);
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

test('engine: price alert on 1m candles fires on a spike past the level', async () => {
  const { db, engine, sent, t0, setRows } = setup();
  const M = 60000;
  let rows = [];
  const kite = { getHistoricalData: async () => rows.map((r) => ({ date: new Date(r.time), open: r.open, high: r.high, low: r.low, close: r.close })) };
  void setRows;
  const e2 = createAlertEngine(db, { kiteFor: () => kite, loadInstruments: async () => [], telegram: { send: async (text) => { sent.push({ text }); } }, log: { error() {} } });
  void engine;
  const cfg = validateAlert({ target: { kind: 'instrument', token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' }, watch: 'price', op: '>', value: 26500 }).value.config;
  db.prepare("UPDATE alerts SET config = ? WHERE id = 'a1'").run(JSON.stringify(cfg));
  rows = [ohlc(t0, 26480, 26490, 26470, 26485), ohlc(t0 + M, 26485, 26495, 26480, 26490)];
  let a = await e2.check('a1', t0 + 2 * M + 6000);
  assert.equal(a.state, 'armed');
  rows.push(ohlc(t0 + 2 * M, 26490, 26502, 26488, 26495)); // spikes to 26502, closes below
  a = await e2.check('a1', t0 + 3 * M + 6000);
  assert.equal(a.state, 'ringing');
  assert.match(sent[0].text, /Price crossed above 26,500/);
  assert.match(sent[0].text, /high 26,502/);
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
