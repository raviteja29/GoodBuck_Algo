import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openDb } from '../index.js';
import { saveKiteSession } from '../../kiteSession.js';
import { validateAlert, createAlertEngine, toPublic } from '../../alerts.js';
import { loadPositions } from '../../strategyAlerts.js';

// Real candles around the 30 Oct 2026 14:15 Definition A long (NIFTY 3 Nov 23050 CE).
const F = JSON.parse(fs.readFileSync(new URL('../../strategy/__tests__/fixtures/defA_2026-10-30.json', import.meta.url)));
const IST = (y, m, d, hh, mm) => Date.UTC(y, m - 1, d, hh, mm) - 330 * 60000;
const istDay = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);
const TOKENS = { 291849: F.gift, 256265: F.nifty, 1001: F.ce, 1002: F.pe };

function setup() {
  const db = openDb(':memory:');
  saveKiteSession(db, { access_token: 'tok', user_id: 'U' }, IST(2026, 10, 30, 8, 0));
  const clock = { now: 0 };
  // Like Kite: candles of the asked days that have started by now (the forming one included).
  const kite = {
    getHistoricalData: async (token, interval, from, to) => (TOKENS[token] || [])
      .filter(([t]) => t <= clock.now && istDay(t) >= String(from).slice(0, 10) && istDay(t) <= String(to).slice(0, 10))
      .map(([t, o, h, l, c]) => ({ date: new Date(t), open: o, high: h, low: l, close: c, volume: 0 })),
  };
  const inst = (expiry, strike, type, token) => ({ exchange: 'NFO', name: 'NIFTY', instrument_type: type, strike, expiry, instrument_token: token, tradingsymbol: `NIFTY${token}`, lot_size: 65 });
  const instruments = [inst('2026-11-03', 23050, 'CE', 1001), inst('2026-11-03', 23050, 'PE', 1002), inst('2026-11-10', 23050, 'CE', 2001), inst('2026-11-10', 23050, 'PE', 2002)];
  const sent = [];
  const telegram = { send: async (text, opts = {}) => { sent.push({ text, ...opts }); } };
  const engine = createAlertEngine(db, { kiteFor: () => kite, loadInstruments: async () => instruments, telegram, log: { error() {}, warn() {} }, requestGapMs: 0 });
  const { value } = validateAlert({ watch: 'strategy' });
  db.prepare("INSERT INTO alerts (id, name, config, state, sent_count, created_at, updated_at) VALUES ('s1', ?, ?, 'armed', 0, 0, 0)").run(value.name, JSON.stringify(value.config));
  return { db, engine, sent, clock };
}

test('validation: a strategy trigger watches GIFT 15m, notifies only, ₹50k risk by default', () => {
  const { errors, value } = validateAlert({ watch: 'strategy', target: { kind: 'option', underlying: 'X' }, action: { type: 'spread' } });
  assert.deepEqual(errors, []);
  assert.equal(value.config.target.token, 291849);
  assert.equal(value.config.timeframe, '15minute');
  assert.deepEqual(value.config.action, { type: 'notify' });
  assert.equal(value.config.riskBudget, 50000);
  assert.equal(value.config.strategy, 'defA80');
  assert.equal(value.name, 'GIFT NIFTY 15m: Definition A · 80-trade rules');
  assert.deepEqual(validateAlert({ watch: 'strategy', strategy: 'nope', riskBudget: 10 }).errors.map((e) => e.field).sort(), ['riskBudget', 'strategy']);
});

test('engine: buy message on the 30 Oct signal, exit message on the trail, nothing twice', async () => {
  const { db, engine, sent, clock } = setup();

  // First look (before the signal): only remembers where it is.
  clock.now = IST(2026, 10, 30, 13, 0) + 10000;
  let a = await engine.check('s1', clock.now);
  assert.equal(a.state, 'armed');
  assert.equal(a.error, null);
  assert.equal(sent.length, 0);

  // The 14:15 candle has closed: buy.
  clock.now = IST(2026, 10, 30, 14, 30) + 10000;
  a = await engine.check('s1', clock.now);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /BUY NIFTY 3 Nov 23050 CE/);
  assert.match(sent[0].text, /₹118\.40/);
  assert.match(sent[0].text, /10 lots<\/b> \(650\)/);
  assert.match(sent[0].text, /₹59\.20/);
  assert.equal(a.state, 'armed', 'a strategy never rings');
  const pub = toPublic(a);
  assert.equal(pub.snapshot.positions[0].status, 'open');
  assert.equal(pub.actionText, 'Notify: buy and exit');

  // Same candles again: no repeat.
  await engine.check('s1', clock.now + 60000);
  assert.equal(sent.length, 1);

  // Expiry afternoon: the trail exit (+60%, then a close below HMA 50) has happened.
  clock.now = IST(2026, 11, 3, 15, 35);
  saveKiteSession(db, { access_token: 'tok', user_id: 'U' }, IST(2026, 11, 3, 8, 0)); // Kite logins last a day
  a = await engine.check('s1', clock.now);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /EXIT NIFTY 3 Nov 23050 CE/);
  assert.match(sent[1].text, /closed below its HMA 50/);
  assert.match(sent[1].text, /₹259\.75/);
  assert.match(sent[1].text, /₹91,878/); // (259.75 − 118.40) × 650
  const [p] = loadPositions(db, 's1');
  assert.equal(p.status, 'closed');
  assert.equal(p.exit.reason, 'trail');

  await engine.check('s1', clock.now + 60000);
  assert.equal(sent.length, 2);
});

test('engine: a signal first seen long after its candle is logged, not sent', async () => {
  const { db, engine, sent, clock } = setup();
  clock.now = IST(2026, 10, 30, 13, 0) + 10000;
  await engine.check('s1', clock.now);
  clock.now = IST(2026, 10, 30, 15, 30);
  const a = await engine.check('s1', clock.now);
  assert.equal(sent.length, 0);
  assert.match(JSON.parse(a.snapshot).lastSignal.skipped, /too late/);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE kind = 'skipped'").get().n >= 1);
});
