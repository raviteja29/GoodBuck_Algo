import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setMeta } from '../index.js';
import { saveKiteSession } from '../../kiteSession.js';
import {
  validateAlert, findCrosses, resolveOption, completedCandles, lookbackDays,
  createAlertEngine, telegramHooks, setAlertState,
} from '../../alerts.js';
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
