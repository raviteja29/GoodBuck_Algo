// server.js

import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { KiteConnect } from 'kiteconnect';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { KiteTicker } = require('kiteconnect');
import fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import { openDb, schemaVersion, DEFAULT_DB_PATH } from './db/index.js';
import { saveKiteSession, loadKiteSession, clearKiteSession, publicSessionInfo } from './kiteSession.js';
import { strategiesRouter, seedDefaultStrategy, seedCrossPullbackStrategies, seedRedCandleStrategy, seedPriceActionStrategy } from './strategies.js';
import { backtestsRouter } from './backtests.js';
import { getCachedOptionStore } from './optionStore.js';
import { runOptionsArchive, archiveDue, archiveStatus } from './optionsArchive.js';
import { optionsRouter } from './options.js';
import { ensureIndexHistory } from './similarity.js';
import { alertsRouter, createAlertEngine, telegramHooks } from './alerts.js';
import { createTelegram, publicTelegramConfig, saveTelegramConfig } from './telegram.js';
import { createPush } from './push.js';
import { createPriceFeed } from './priceFeed.js';
import { createLiveEngine, liveRouter } from './live.js';
import { createTrader, tradingRouter } from './trading.js';
import { HttpsProxyAgent } from 'https-proxy-agent';

// ES module __dirname equivalent
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// In-memory cache for used request_tokens
const usedTokens = new Set();
// Quote cache and ticker state
const quoteCache = new Map(); // instrument_token -> tick with cacheTs
const subscribedTokens = new Set();
let ticker = null;
let tickerAccessToken = null;

function initTickerIfPossible(accessToken) {
  if (!accessToken) return;
  if (ticker && tickerAccessToken === accessToken) return; // already initialized
  tickerAccessToken = accessToken;
  if (ticker) { try { ticker.disconnect(); } catch (_) { } ticker = null; }
  try {
    console.log('[TICKER] Initializing');
    ticker = new KiteTicker({
      api_key: process.env.KITE_API_KEY,
      access_token: accessToken,
      reconnect: true,
      reconnect_max_delay: 60,
      reconnect_max_tries: 30,
      max_retry: 30,
      debug: false,
      ws_options: { rejectUnauthorized: false }
    });
    ticker.on('connect', () => {
      console.log('[TICKER] Connected');
      if (subscribedTokens.size) {
        const arr = Array.from(subscribedTokens);
        try { ticker.subscribe(arr); ticker.setMode(ticker.MODE_FULL, arr); } catch (e) { console.error('[TICKER] resubscribe failed', e.message); }
      }
    });
    ticker.on('ticks', (ticks = []) => {
      if (!Array.isArray(ticks) || !ticks.length) return;
      const now = Date.now();
      ticks.forEach(t => { if (t && t.instrument_token) quoteCache.set(t.instrument_token, { ...t, cacheTs: now }); });
      if (wss && wss.clients && wss.clients.size) {
        const msg = JSON.stringify({ type: 'ticks', data: ticks });
        let sent = 0; wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) { try { c.send(msg); sent++; } catch (_) { } } });
      }
    });
    ticker.on('error', e => console.error('[TICKER] Error', e.message));
    ticker.on('disconnect', r => console.warn('[TICKER] Disconnected', r));
    ticker.connect();
  } catch (e) {
    console.error('[TICKER] Init failed', e.message);
  }
}

// Load .env from parent directory (root of project)
dotenv.config({ path: path.join(__dirname, '..', '.env') });

console.log('Using API Key:', process.env.KITE_API_KEY);
console.log('Using API Secret:', process.env.KITE_API_SECRET ? '***secret redacted***' : 'MISSING');
// Breeze key sanity check removed

const app = express();

// SQLite store (strategies, backtests, candles, signals, snapshots, Kite session)
const db = openDb();
console.log(`[DB] Ready (schema v${schemaVersion(db)}) at ${process.env.DB_PATH || DEFAULT_DB_PATH}${process.env.DB_PATH ? '' : ' - not persistent on Render; set DB_PATH to a disk path'}`);
const seeded = seedDefaultStrategy(db);
if (seeded) console.log(`[STRATEGIES] Saved the default strategy "${seeded.name}"`);
for (const s of seedCrossPullbackStrategies(db)) console.log(`[STRATEGIES] Saved "${s.name}"`);
for (const s of seedRedCandleStrategy(db)) console.log(`[STRATEGIES] Saved "${s.name}"`);
for (const s of seedPriceActionStrategy(db)) console.log(`[STRATEGIES] Saved "${s.name}"`);

// In-memory instrument cache (15 min TTL)
// Instrument cache + performance instrumentation
let instrumentCache = { data: null, timestamp: 0, warmed: false };
let instrumentLoadPromise = null; // prevent concurrent duplicate loads
const INSTRUMENT_TTL_MS = 60 * 60 * 1000; // 1 hour (trading session scope)

async function loadInstruments(force = false, reason = 'api-call') {
  const now = Date.now();
  // Serve fresh cache
  if (!force && instrumentCache.data && (now - instrumentCache.timestamp) < INSTRUMENT_TTL_MS) {
    return instrumentCache.data;
  }
  // Reuse in-flight promise if any
  if (instrumentLoadPromise && !force) {
    return instrumentLoadPromise;
  }
  const start = Date.now();
  console.log(`[INSTRUMENTS] Loading start (reason=${reason}) force=${force} …`);
  const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
  if (globalLastAccessToken) kc.setAccessToken(globalLastAccessToken);
  instrumentLoadPromise = kc.getInstruments()
    .then(list => {
      const duration = Date.now() - start;
      instrumentCache = { data: list, timestamp: Date.now(), warmed: true };
      console.log(`[INSTRUMENTS] Loaded ${list.length} instruments in ${duration} ms (reason=${reason})`);
      return list;
    })
    .catch(e => {
      const duration = Date.now() - start;
      console.error(`[INSTRUMENTS] Load failed after ${duration} ms: ${e.message}`);
      if (instrumentCache.data) {
        console.warn('[INSTRUMENTS] Serving stale cache');
        return instrumentCache.data;
      }
      throw e;
    })
    .finally(() => {
      instrumentLoadPromise = null;
    });
  return instrumentLoadPromise;
}

// Track last provided access token to reuse for instrument fetch caching
let globalLastAccessToken = null;

// 1) Enable CORS with explicit origin and credentials
app.use(cors({
  origin: process.env.NODE_ENV === 'production'
    ? ['https://139-59-20-244.sslip.io', 'https://goodbuck-algo.onrender.com']
    : 'http://localhost:5173',
  credentials: true
}));

// 2) Enable JSON body parsing (this **must** come before your routes)
app.use(express.json());

// Confirms a browser token with Kite before it replaces the saved session.
const verifyToken = async (token) => {
  const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
  kc.setAccessToken(token);
  const profile = await kc.getProfile();
  globalLastAccessToken = token;
  initTickerIfPossible(token);
  return profile;
};
const kiteFor = (token) => {
  const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
  kc.setAccessToken(token);
  return kc;
};

const activeDbPath = path.resolve(process.env.DB_PATH || DEFAULT_DB_PATH);
const archiveCandidates = [
  process.env.ARCHIVE_DB_PATH ? path.resolve(process.env.ARCHIVE_DB_PATH) : null,
  path.join(path.dirname(activeDbPath), 'render.db'),
  path.resolve(__dirname, 'data', 'render.db'),
].filter(Boolean);
let archiveDb = null;
let archiveDbSummary = { attached: false, contracts: 0, weeklyExpiries: 0 };
for (const candidatePath of [...new Set(archiveCandidates)]) {
  if (candidatePath === activeDbPath || !fs.existsSync(candidatePath)) continue;
  try {
    archiveDb = new DatabaseSync(candidatePath, { readOnly: true });
    const store = getCachedOptionStore(db, { archiveDb });
    archiveDbSummary = {
      attached: true,
      contracts: store.contractCount,
      weeklyExpiries: (store.weeklyExpiries || store.expiries).length,
    };
    console.log(`[DB] Attached read-only 3-year 15m option archive at ${candidatePath} (${archiveDbSummary.contracts} contracts, ${archiveDbSummary.weeklyExpiries} weekly expiries)`);
    break;
  } catch (e) {
    console.warn(`[DB] Optional archiveDb (${candidatePath}) skipped: ${e.message}`);
  }
}

// Saved strategies (Phase 1) and server-side backtests (Phase 2)
app.use('/api/strategies', strategiesRouter(db, { verifyToken }));
app.use('/api/backtests', backtestsRouter(db, { verifyToken, kiteFor, archiveDb }));
app.use('/api/options', optionsRouter(db, { verifyToken, dbPath: process.env.DB_PATH || DEFAULT_DB_PATH, archiveDb }));

// Crossover alerts -> Telegram (checked on the server, so the app can be closed)
let trader = null;
const telegram = createTelegram(db, { ...telegramHooks(db), onTradeAction: async (data) => (await trader.act(data)).message });
const push = createPush(db);
const alertInstruments = () => loadInstruments(false, 'alerts');
// Live LTP for price alerts (our own socket; KiteTicker is shared with the browser's charts).
let alertEngine = null;
let liveEngine = null;
const priceFeed = createPriceFeed({
  WebSocketImpl: WebSocket, apiKey: process.env.KITE_API_KEY,
  onPrice: (t, p, n) => { alertEngine?.onPrice(t, p, n); liveEngine?.onPrice(t, p, n); trader?.onPrice(t, p, n); },
});
alertEngine = createAlertEngine(db, { kiteFor, loadInstruments: alertInstruments, telegram, push, feed: priceFeed, onTrade: (row, action, ts) => trader?.openTrigger(row, action, ts) });
// Phase 3: strategies switched On run live (same Cross Pullback code as the backtest).
// Phase 3 (D): trade the live signals as NIFTY 300W spreads (paper until switched to live).
// Kite takes orders only from a registered static IP (since 1 Apr 2026): KITE_ORDER_PROXY
// (an https proxy with a fixed IP) carries the order calls; quotes and data go direct.
const kiteOrdersFor = (token, { orders = false } = {}) => {
  const kc = kiteFor(token);
  if (orders && process.env.KITE_ORDER_PROXY) {
    kc.requestInstance.defaults.httpsAgent = new HttpsProxyAgent(process.env.KITE_ORDER_PROXY);
    kc.requestInstance.defaults.proxy = false;
  }
  return kc;
};
trader = createTrader(db, { kiteFor: kiteOrdersFor, loadInstruments: alertInstruments, quote: (t) => liveEngine?.quote(t), telegram, push });
liveEngine = createLiveEngine(db, { kiteFor, feed: priceFeed, telegram, push, trader });
app.use('/api/trading', tradingRouter(db, { verifyToken, trader, quote: (t) => liveEngine?.quote(t) }));
app.use('/api/live', liveRouter(db, { verifyToken, engine: liveEngine }));
app.use('/api/alerts', alertsRouter(db, { verifyToken, engine: alertEngine, telegram, push, loadInstruments: alertInstruments, telegramApi: { publicTelegramConfig, saveTelegramConfig } }));

// 3) Define routes after json parser
app.post('/api/generate_session', async (req, res) => {
  const { request_token } = req.body;

  if (!request_token) {
    console.error('No request_token in request body');
    return res.status(400).json({ error: 'request_token required' });
  }
  if (usedTokens.has(request_token)) {
    console.error('Duplicate request_token rejected');
    return res.status(400).json({ error: 'request_token already used' });
  }
  usedTokens.add(request_token);

  try {
    const kc = new KiteConnect({
      api_key: process.env.KITE_API_KEY,
      timeout: 30000, // 30 second timeout
      retry: {
        count: 3,     // Retry 3 times
        delay: 1000   // 1 second between retries
      }
    });

    console.log('Attempting to generate session with KiteConnect...');
    try {
      const sessionData = await kc.generateSession(request_token, process.env.KITE_API_SECRET);
      console.log('Session generated successfully:', {
        user_id: sessionData.user_id,
        user_name: sessionData.user_name,
        login_time: new Date().toISOString()
      });
      globalLastAccessToken = sessionData.access_token;
      try { saveKiteSession(db, sessionData); } catch (e) { console.error('[SESSION] Could not persist session:', e.message); }
      setTimeout(() => maybeArchiveOptions('login', true), 5000);
      initTickerIfPossible(globalLastAccessToken);
      return res.json(sessionData);
    } catch (apiErr) {
      console.error('KiteConnect API Error:', apiErr);
      return res.status(400).json({
        error: apiErr.message,
        error_type: apiErr.error_type,
        data: apiErr.data
      });
    }
  } catch (err) {
    console.error('Session generation error:', err);
    return res.status(500).json({
      error: err.message,
      details: 'Error initializing KiteConnect or processing session'
    });
  }
});

// Removed Breeze login stubs and endpoints


// Helper to get access token from header or query
function getAccessToken(req) {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.replace('Bearer ', '');
  }
  return req.query.access_token;
}

function normalizeHistoricalPayload(data) {
  const source = Array.isArray(data) ? data : (Array.isArray(data?.candles) ? data.candles : []);
  const candles = source
    .map(candle => {
      if (Array.isArray(candle)) {
        const rawTime = candle[0];
        const epoch = typeof rawTime === 'number'
          ? rawTime
          : Math.floor(new Date(rawTime).getTime() / 1000);
        return [epoch, candle[1], candle[2], candle[3], candle[4], candle[5]];
      }

      if (candle && typeof candle === 'object') {
        const epoch = Math.floor(new Date(candle.date || candle.timestamp).getTime() / 1000);
        return [epoch, candle.open, candle.high, candle.low, candle.close, candle.volume];
      }

      return null;
    })
    .filter(Boolean)
    .filter(candle => Number.isFinite(candle[0]));

  return { candles, rawCount: source.length };
}

async function getInstrumentByTokenFromCache(token) {
  const tokenString = String(token);
  const list = await loadInstruments(false, 'token-lookup');
  return list.find(inst => String(inst.instrument_token) === tokenString);
}

async function getQuotesByInstrumentTokens(kiteClient, tokens) {
  const tokenList = tokens.map(token => parseInt(String(token), 10)).filter(token => !Number.isNaN(token));
  const instruments = await Promise.all(tokenList.map(async token => ({
    token,
    instrument: await getInstrumentByTokenFromCache(token)
  })));
  const symbolByToken = new Map();
  const kiteSymbols = instruments
    .filter(({ instrument }) => !!instrument)
    .map(({ token, instrument }) => {
      const symbol = `${instrument.exchange}:${instrument.tradingsymbol}`;
      symbolByToken.set(symbol, token);
      return symbol;
    });

  if (!kiteSymbols.length) return {};

  const kiteQuotes = await kiteClient.getQuote(kiteSymbols);
  const quotesByToken = {};
  Object.entries(kiteQuotes || {}).forEach(([symbol, quote]) => {
    const token = symbolByToken.get(symbol);
    if (token != null) {
      quotesByToken[token] = quote;
    }
  });
  return quotesByToken;
}

// Proxy route for user profile
app.get('/api/profile', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    console.log('[PROFILE] Received request for /api/profile');
    console.log('[PROFILE] Authorization header:', req.headers['authorization']);
    if (!access_token) {
      console.warn('[PROFILE] No access token provided, returning 401');
      return res.status(401).json({ error: 'Access token required' });
    }
    const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
    kc.setAccessToken(access_token); globalLastAccessToken = access_token; initTickerIfPossible(access_token);
    try {
      const profile = await kc.getProfile();
      console.log('[PROFILE] Successfully fetched profile:', profile);
      res.json(profile);
    } catch (apiErr) {
      console.error('[PROFILE] Error fetching profile from KiteConnect:', apiErr);
      res.status(500).json({ error: apiErr.message });
    }
  } catch (err) {
    console.error('[PROFILE] Route error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Proxy route for margins
app.get('/api/margins', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    console.log('[MARGINS] Received request for /api/margins');
    console.log('[MARGINS] Authorization header:', req.headers['authorization']);
    if (!access_token) {
      console.warn('[MARGINS] No access token provided, returning 401');
      return res.status(401).json({ error: 'Access token required' });
    }
    const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
    kc.setAccessToken(access_token); globalLastAccessToken = access_token; initTickerIfPossible(access_token);
    try {
      console.log('[MARGINS] Sending request to KiteConnect getMargins API...');
      console.log('[MARGINS] Request headers:', {
        api_key: process.env.KITE_API_KEY,
        access_token
      });
      const margins = await kc.getMargins();
      console.log('[MARGINS] Successfully fetched margins:', margins);
      res.json(margins);
    } catch (apiErr) {
      console.error('[MARGINS] Error fetching margins from KiteConnect:', {
        message: apiErr.message,
        error_type: apiErr.error_type,
        data: apiErr.data,
        stack: apiErr.stack
      });
      console.log('[MARGINS] Request details:', {
        api_key: process.env.KITE_API_KEY,
        access_token
      });
      res.status(500).json({
        error: apiErr.message,
        error_type: apiErr.error_type,
        data: apiErr.data
      });
    }
  } catch (err) {
    console.error('[MARGINS] Route error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Proxy route for positions
app.get('/api/positions', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    if (!access_token) {
      return res.status(401).json({ error: 'Access token required' });
    }
    const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
    kc.setAccessToken(access_token); globalLastAccessToken = access_token; initTickerIfPossible(access_token);
    const positions = await kc.getPositions();
    res.json(positions);
  } catch (err) {
    console.error('Positions fetch error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Proxy route for holdings (GET all holdings)
app.get('/api/holdings', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    if (!access_token) {
      return res.status(401).json({ error: 'Access token required' });
    }
    const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
    kc.setAccessToken(access_token); globalLastAccessToken = access_token; initTickerIfPossible(access_token);
    const holdings = await kc.getHoldings();
    res.json(holdings);
  } catch (err) {
    console.error('Holdings fetch error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Proxy route for orders (GET all orders)
app.get('/api/orders', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    if (!access_token) {
      return res.status(401).json({ error: 'Access token required' });
    }
    const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
    kc.setAccessToken(access_token); globalLastAccessToken = access_token;
    const orders = await kc.getOrders();
    res.json(orders);
  } catch (err) {
    console.error('Orders fetch error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Proxy route for placing an order (POST)
app.post('/api/orders', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    if (!access_token) {
      return res.status(401).json({ error: 'Access token required' });
    }
    const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
    kc.setAccessToken(access_token);
    const orderParams = req.body;
    const order = await kc.placeOrder('regular', orderParams);
    res.json(order);
  } catch (err) {
    console.error('Order place error:', err);
    const message = err.message || 'Order placement failed';
    const isIpConfigError = /No IPs configured|allowed IPs/i.test(message);
    res.status(isIpConfigError ? 403 : 500).json({
      error: message,
      error_type: err.error_type,
      broker_setup_required: isIpConfigError,
      resolution: isIpConfigError
        ? 'Configure allowed IPs for this Kite app. If deployed on Render, use a static outbound IP or run orders from an allowed machine/IP.'
        : undefined
    });
  }
});

// Proxy route for historical data - following Kite Connect API specification
// Route: /instruments/historical/:instrument_token/:interval
app.get('/api/historical/:instrumentToken/:interval', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    if (!access_token) {
      console.error('[HISTORICAL] No access token provided');
      return res.status(401).json({ error: 'Access token required' });
    }

    // URI parameters (as per Kite Connect documentation)
    const { instrumentToken, interval } = req.params;

    // Request parameters (as per Kite Connect documentation)
    const { from, to, continuous, oi } = req.query;

    console.log('[HISTORICAL] URI params:', { instrumentToken, interval });
    console.log('[HISTORICAL] Query params:', { from, to, continuous, oi });

    if (!instrumentToken || !interval || !from || !to) {
      console.error('[HISTORICAL] Missing required parameters');
      return res.status(400).json({
        error: 'Missing required parameters. instrumentToken and interval are required in URI, from and to are required in query'
      });
    }

    // Validate interval parameter against allowed values
    const allowedIntervals = ['minute', 'day', '3minute', '5minute', '10minute', '15minute', '30minute', '60minute'];
    if (!allowedIntervals.includes(interval)) {
      console.error('[HISTORICAL] Invalid interval:', interval);
      return res.status(400).json({
        error: `Invalid interval. Allowed values: ${allowedIntervals.join(', ')}`
      });
    }

    // Validate date format - accept both YYYY-MM-DD and YYYY-MM-DD HH:MM:SS
    const dateOnlyRegex = /^\d{4}-\d{2}-\d{2}$/;
    const dateTimeRegex = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

    const isFromDateValid = dateOnlyRegex.test(from) || dateTimeRegex.test(from);
    const isToDateValid = dateOnlyRegex.test(to) || dateTimeRegex.test(to);

    if (!isFromDateValid || !isToDateValid) {
      return res.status(400).json({ error: 'Invalid date format. Use YYYY-MM-DD or YYYY-MM-DD HH:MM:SS' });
    }

    // Convert dates to datetime format expected by Kite API (yyyy-mm-dd hh:mm:ss)
    let fromDateTime, toDateTime;

    // Check if input is already in datetime format
    if (from.includes(' ')) {
      fromDateTime = from;
      toDateTime = to;
    } else {
      // Convert from YYYY-MM-DD format to market hours
      fromDateTime = `${from} 09:15:00`; // Market opening time
      toDateTime = `${to} 15:30:00`; // Market closing time
    }

    console.log(`[HISTORICAL] Converted to datetime format: ${fromDateTime} to ${toDateTime}`);
    console.log(`[HISTORICAL] Additional params: continuous=${continuous}, oi=${oi}`);

    const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
    kc.setAccessToken(access_token); globalLastAccessToken = access_token; initTickerIfPossible(access_token);

    try {
      const params = { from: fromDateTime, to: toDateTime };
      if (continuous !== undefined && continuous !== null) {
        params.continuous = continuous === '1' || continuous === 'true';
      }
      if (oi !== undefined && oi !== null) {
        params.oi = oi === '1' || oi === 'true';
      }
      const data = await kc.getHistoricalData(instrumentToken, interval, params.from, params.to, params.continuous, params.oi);
      const normalized = normalizeHistoricalPayload(data);
      res.json({
        ...normalized,
        interval,
        instrumentToken,
        from: params.from,
        to: params.to
      });
    } catch (apiErr) {
      console.error('[HISTORICAL] Error from KiteConnect:', apiErr);
      res.status(500).json({ error: apiErr.message, details: apiErr });
    }
  } catch (err) {
    console.error('[HISTORICAL] Route error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Search instruments (substring match on tradingsymbol or name)
app.get('/api/instruments/search', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    if (access_token) { globalLastAccessToken = access_token; }
    const { query, name } = req.query;
    const q = (query || name || '').trim();
    if (!q) return res.status(400).json({ error: 'query parameter required' });
    const list = await loadInstruments(false, 'search');
    const lower = q.toLowerCase();
    const filtered = list.filter(i => {
      if (!i || !i.tradingsymbol) return false;
      const ts = i.tradingsymbol.toLowerCase();
      const nameField = (i.name || '').toLowerCase();
      return ts.includes(lower) || nameField.includes(lower);
    });
    res.json(filtered.slice(0, 200));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Exact symbol fetch (mirrors expectation from frontend TradingService.getInstrumentsBySymbol)
app.get('/api/instruments/symbol', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    if (access_token) { globalLastAccessToken = access_token; }
    const { symbol } = req.query;
    if (!symbol) return res.status(400).json({ error: 'symbol parameter required' });
    const upper = symbol.toUpperCase();
    const list = await loadInstruments(false, 'symbol');
    const matches = list.filter(i => i.tradingsymbol === upper);
    const enriched = matches.map(i => ({
      instrument_token: i.instrument_token,
      exchange_token: i.exchange_token,
      tradingsymbol: i.tradingsymbol,
      name: i.name,
      last_price: 0,
      expiry: i.expiry || null,
      strike: i.strike || null,
      tick_size: i.tick_size,
      lot_size: i.lot_size || i.lotsize,
      instrument_type: i.instrument_type,
      segment: i.segment,
      exchange: i.exchange
    }));
    res.json(enriched);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Backward compatibility route for existing frontend code using query parameters
app.get('/api/historical', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    if (!access_token) {
      console.error('[HISTORICAL-COMPAT] No access token provided');
      return res.status(401).json({ error: 'Access token required' });
    }

    const { instrumentToken, fromDate, toDate, interval, continuous, oi } = req.query;

    console.log('[HISTORICAL-COMPAT] Legacy route accessed');
    console.log('[HISTORICAL-COMPAT] Query params:', { instrumentToken, fromDate, toDate, interval, continuous, oi });

    if (!instrumentToken || !interval || !fromDate || !toDate) {
      console.error('[HISTORICAL-COMPAT] Missing required query parameters');
      return res.status(400).json({ error: 'Missing required query parameters: instrumentToken, interval, fromDate, toDate' });
    }

    // Validate interval parameter against allowed values
    const allowedIntervals = ['minute', 'day', '3minute', '5minute', '10minute', '15minute', '30minute', '60minute'];
    if (!allowedIntervals.includes(interval)) {
      console.error('[HISTORICAL-COMPAT] Invalid interval:', interval);
      return res.status(400).json({
        error: `Invalid interval. Allowed values: ${allowedIntervals.join(', ')}`
      });
    }

    // Validate date format - accept both YYYY-MM-DD and YYYY-MM-DD HH:MM:SS
    const dateOnlyRegex = /^\d{4}-\d{2}-\d{2}$/;
    const dateTimeRegex = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

    const isFromDateValid = dateOnlyRegex.test(fromDate) || dateTimeRegex.test(fromDate);
    const isToDateValid = dateOnlyRegex.test(toDate) || dateTimeRegex.test(toDate);

    if (!isFromDateValid || !isToDateValid) {
      return res.status(400).json({ error: 'Invalid date format. Use YYYY-MM-DD or YYYY-MM-DD HH:MM:SS' });
    }

    // Convert dates to datetime format expected by Kite API (yyyy-mm-dd hh:mm:ss)
    let fromDateTime, toDateTime;

    // Check if input is already in datetime format
    if (fromDate.includes(' ')) {
      fromDateTime = fromDate;
      toDateTime = toDate;
    } else {
      // Convert from YYYY-MM-DD format to market hours
      fromDateTime = `${fromDate} 09:15:00`; // Market opening time
      toDateTime = `${toDate} 15:30:00`; // Market closing time
    }

    console.log(`[HISTORICAL-COMPAT] Converted to datetime format: ${fromDateTime} to ${toDateTime}`);
    console.log(`[HISTORICAL-COMPAT] Additional params: continuous=${continuous}, oi=${oi}`);

    const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
    kc.setAccessToken(access_token);

    try {
      // Prepare parameters for getHistoricalData method
      const params = {
        from: fromDateTime,
        to: toDateTime
      };

      // Add continuous parameter if provided (for futures contracts)
      if (continuous !== undefined && continuous !== null) {
        params.continuous = continuous === '1' || continuous === 'true';
        console.log(`[HISTORICAL-COMPAT] Continuous data requested: ${params.continuous}`);
      }

      // Add OI parameter if provided (for Open Interest data)
      if (oi !== undefined && oi !== null) {
        params.oi = oi === '1' || oi === 'true';
        console.log(`[HISTORICAL-COMPAT] OI data requested: ${params.oi}`);
      }

      console.log(`[HISTORICAL-COMPAT] Calling getHistoricalData with params:`, params);

      // Call KiteConnect method with all parameters
      const data = await kc.getHistoricalData(instrumentToken, interval, params.from, params.to, params.continuous, params.oi);
      const normalized = normalizeHistoricalPayload(data);

      console.log('[HISTORICAL-COMPAT] Data fetched:', {
        hasData: !!data,
        isDirectArray: Array.isArray(data),
        candlesCount: normalized.candles.length,
        sampleCandle: normalized.candles[0] || null,
        includesOI: params.oi && normalized.candles[0] ? normalized.candles[0].length === 7 : false
      });

      res.json({
        ...normalized,
        interval,
        instrumentToken,
        from: params.from,
        to: params.to
      });
    } catch (apiErr) {
      console.error('[HISTORICAL-COMPAT] Error from KiteConnect:', apiErr);
      res.status(500).json({ error: apiErr.message, details: apiErr });
    }
  } catch (err) {
    console.error('[HISTORICAL-COMPAT] Route error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Historical high/low endpoint  
app.get('/api/instruments/historical-high-low', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    if (!access_token) {
      console.error('[HISTORICAL-HIGH-LOW] No access token provided');
      return res.status(401).json({ error: 'Access token required' });
    }

    const { instrumentToken, fromDate, toDate } = req.query;
    console.log('[HISTORICAL-HIGH-LOW] Query params:', { instrumentToken, fromDate, toDate });

    if (!instrumentToken) {
      return res.status(400).json({ error: 'instrumentToken parameter is required' });
    }

    if (!fromDate || !toDate) {
      return res.status(400).json({ error: 'fromDate and toDate parameters are required' });
    }

    // Validate date format - accept both YYYY-MM-DD and YYYY-MM-DD HH:MM:SS
    const dateOnlyRegex = /^\d{4}-\d{2}-\d{2}$/;
    const dateTimeRegex = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

    const isFromDateValid = dateOnlyRegex.test(fromDate) || dateTimeRegex.test(fromDate);
    const isToDateValid = dateOnlyRegex.test(toDate) || dateTimeRegex.test(toDate);

    if (!isFromDateValid || !isToDateValid) {
      return res.status(400).json({ error: 'Invalid date format. Use YYYY-MM-DD or YYYY-MM-DD HH:MM:SS' });
    }

    console.log(`[HISTORICAL-HIGH-LOW] Date validation passed for ${fromDate} to ${toDate}`);

    // Convert to datetime format expected by Kite API if needed
    let fromDateTime, toDateTime;

    // Check if dates already include time, otherwise add market hours
    if (fromDate.includes(' ')) {
      fromDateTime = fromDate;
    } else {
      fromDateTime = `${fromDate} 09:15:00`; // Market opening time
    }

    if (toDate.includes(' ')) {
      toDateTime = toDate;
    } else {
      toDateTime = `${toDate} 15:30:00`; // Market closing time
    }

    console.log(`[HISTORICAL-HIGH-LOW] Converted to datetime format: ${fromDateTime} to ${toDateTime}`);

    const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
    kc.setAccessToken(access_token);

    try {
      console.log(`[HISTORICAL-HIGH-LOW] Fetching historical data for token ${instrumentToken} from ${fromDateTime} to ${toDateTime}`);
      console.log(`[HISTORICAL-HIGH-LOW] KiteConnect instance created with API key: ${process.env.KITE_API_KEY ? 'Present' : 'Missing'}`);
      console.log(`[HISTORICAL-HIGH-LOW] Access token set: ${access_token ? 'Present' : 'Missing'}`);

      // Instead of using 'day' interval, use 'minute' interval to get intraday data
      // Then calculate OHLC for each day from 9:15 AM to 3:30 PM
      console.log(`[HISTORICAL-HIGH-LOW] Fetching minute-level data to calculate daily OHLC from market hours`);

      const historicalData = await kc.getHistoricalData(instrumentToken, 'minute', fromDateTime, toDateTime);

      console.log(`[HISTORICAL-HIGH-LOW] Raw minute-level data received:`, {
        hasData: !!historicalData,
        hasCandles: !!(historicalData && historicalData.candles),
        candlesLength: historicalData && historicalData.candles ? historicalData.candles.length : 0,
        sampleCandle: historicalData && historicalData.candles && historicalData.candles[0] ? historicalData.candles[0] : null,
        requestedRange: `${fromDateTime} to ${toDateTime}`,
        instrumentToken: instrumentToken,
        dataType: Array.isArray(historicalData) ? 'direct_array' : 'candles_object'
      });

      // Handle both formats: candles array or direct array of objects
      let dataArray = null;
      if (historicalData && historicalData.candles && Array.isArray(historicalData.candles)) {
        dataArray = historicalData.candles;
      } else if (historicalData && Array.isArray(historicalData)) {
        dataArray = historicalData;
      }

      if (!dataArray || dataArray.length === 0) {
        console.warn(`[HISTORICAL-HIGH-LOW] No data available for the requested range ${fromDateTime} to ${toDateTime}`);

        // Provide more specific error message based on the date range
        const startDate = new Date(fromDate);
        const endDate = new Date(toDate);
        const today = new Date();

        // Check if trying to access future dates
        if (startDate > today || endDate > today) {
          throw new Error(`Cannot fetch data for future dates. Please select dates from the past.`);
        }

        // Check if the range is only weekends
        let hasWeekdays = false;
        for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
          const dayOfWeek = d.getDay();
          if (dayOfWeek !== 0 && dayOfWeek !== 6) { // Not Sunday (0) or Saturday (6)
            hasWeekdays = true;
            break;
          }
        }

        if (!hasWeekdays) {
          throw new Error(`The selected date range (${fromDate} to ${toDate}) contains only weekends. Please select a range that includes weekdays.`);
        }

        // Generic message for other cases (holidays, etc.)
        throw new Error(`No trading data available for the selected date range (${fromDate} to ${toDate}). This could be due to market holidays. Please try a different date range.`);
      }

      // Calculate daily OHLC from minute-level data for market hours (9:15 AM to 3:30 PM)
      let overallHigh = Number.MIN_SAFE_INTEGER;
      let overallLow = Number.MAX_SAFE_INTEGER;

      console.log(`[HISTORICAL-HIGH-LOW] Processing ${dataArray.length} minute-level data points for date range ${fromDate} to ${toDate}:`);

      // Group minute data by date to calculate daily OHLC
      const dailyData = {};

      dataArray.forEach((dataPoint, index) => {
        let timestamp, open, high, low, close, volume;

        // Handle both formats: array format [timestamp, open, high, low, close, volume] or object format
        if (Array.isArray(dataPoint)) {
          timestamp = dataPoint[0];
          open = dataPoint[1];
          high = dataPoint[2];
          low = dataPoint[3];
          close = dataPoint[4];
          volume = dataPoint[5];
        } else if (typeof dataPoint === 'object' && dataPoint !== null) {
          timestamp = dataPoint.date || dataPoint.timestamp;
          open = dataPoint.open;
          high = dataPoint.high;
          low = dataPoint.low;
          close = dataPoint.close;
          volume = dataPoint.volume;
        }

        const date = new Date(timestamp).toISOString().split('T')[0];
        const time = new Date(timestamp).toTimeString().split(' ')[0];

        // Initialize daily data if not exists
        if (!dailyData[date]) {
          dailyData[date] = {
            date: date,
            open: null,
            high: Number.MIN_SAFE_INTEGER,
            low: Number.MAX_SAFE_INTEGER,
            close: null,
            minuteCount: 0,
            firstTime: null,
            lastTime: null
          };
        }

        // Set open price (first minute of the day)
        if (dailyData[date].open === null || !dailyData[date].firstTime || time < dailyData[date].firstTime) {
          dailyData[date].open = open;
          dailyData[date].firstTime = time;
        }

        // Set close price (last minute of the day)
        if (dailyData[date].close === null || !dailyData[date].lastTime || time > dailyData[date].lastTime) {
          dailyData[date].close = close;
          dailyData[date].lastTime = time;
        }

        // Update high and low
        if (high > dailyData[date].high) {
          dailyData[date].high = high;
        }
        if (low < dailyData[date].low) {
          dailyData[date].low = low;
        }

        dailyData[date].minuteCount++;

        // Update overall high and low
        if (high > overallHigh) {
          overallHigh = high;
        }
        if (low < overallLow) {
          overallLow = low;
        }
      });

      // Log each day's OHLC calculated from minute data
      const sortedDates = Object.keys(dailyData).sort();
      sortedDates.forEach((date, index) => {
        const dayData = dailyData[date];
        console.log(`[HISTORICAL-HIGH-LOW] Day ${index + 1} (${date}): Open=${dayData.open}, High=${dayData.high}, Low=${dayData.low}, Close=${dayData.close}, Minutes=${dayData.minuteCount}, TimeRange=${dayData.firstTime}-${dayData.lastTime}`);
      });

      console.log(`[HISTORICAL-HIGH-LOW] Analysis complete - Overall High: ${overallHigh}, Overall Low: ${overallLow} across ${sortedDates.length} trading days`);

      const result = {
        high: overallHigh,
        low: overallLow,
        dataPoints: sortedDates.length,
        minuteDataPoints: dataArray.length,
        dailyBreakdown: dailyData,
        dateRange: {
          from: fromDate,
          to: toDate
        }
      };

      res.json(result);
    } catch (apiErr) {
      console.error('[HISTORICAL-HIGH-LOW] Error from KiteConnect:', apiErr);
      res.status(500).json({ error: apiErr.message, details: apiErr });
    }
  } catch (err) {
    console.error('[HISTORICAL-HIGH-LOW] Route error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Add quotes endpoint for multiple instruments
app.get('/api/quotes', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    console.log(`[QUOTES] Access token exists: ${!!access_token}`);

    if (!access_token) {
      return res.status(401).json({ error: 'Access token required' });
    }

    const { tokens } = req.query;
    if (!tokens) {
      return res.status(400).json({ error: 'Tokens parameter is required' });
    }

    const tokenArray = tokens.split(',').map(t => parseInt(t, 10));
    console.log(`[QUOTES] Fetching quotes for tokens: ${tokenArray.join(',')}`);

    const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
    kc.setAccessToken(access_token);

    console.log(`[QUOTES] Using API Key: ${process.env.KITE_API_KEY ? 'Present' : 'Missing'}`);
    console.log(`[QUOTES] Access token length: ${access_token ? access_token.length : 0}`);

    try {
      console.log(`[QUOTES] Resolving ${tokenArray.length} tokens to Kite symbols`);
      const quotes = await getQuotesByInstrumentTokens(kc, tokenArray);
      console.log('[QUOTES] Successfully fetched quotes:', Object.keys(quotes).length, 'quotes');
      res.json(quotes);
    } catch (kiteError) {
      console.error('[QUOTES] Kite API error details:');
      console.error('Error message:', kiteError.message);
      console.error('Error status:', kiteError.status);
      console.error('Error code:', kiteError.code);
      console.error('Full error:', kiteError);

      // If permission error, try alternative approach with individual calls
      if (kiteError.error_type === 'PermissionException') {
        console.log('[QUOTES] Permission error detected. Trying individual quote fetches...');
        try {
          const individualQuotes = {};
          for (const token of tokenArray) {
            try {
              console.log(`[QUOTES] Fetching individual quote for token: ${token}`);
              const singleQuote = await getQuotesByInstrumentTokens(kc, [token]);
              if (singleQuote[token]) individualQuotes[token] = singleQuote[token];
            } catch (individualError) {
              console.error(`[QUOTES] Failed to fetch individual quote for ${token}:`, individualError.message);
            }
          }

          if (Object.keys(individualQuotes).length > 0) {
            console.log('[QUOTES] Successfully fetched some individual quotes');
            return res.json(individualQuotes);
          }
        } catch (individualError) {
          console.error('[QUOTES] Individual quote approach also failed:', individualError.message);
        }
      }

      // Check if it's an authentication error
      if (kiteError.message && (kiteError.message.includes('token') || kiteError.message.includes('auth'))) {
        console.error('[QUOTES] Authentication error - token may be expired');
        return res.status(401).json({ error: 'Authentication failed. Please login again.' });
      }

      // For other errors, return the actual error instead of mock data
      console.error('[QUOTES] Kite API error - returning error response');
      return res.status(500).json({
        error: 'Market data temporarily unavailable',
        details: kiteError.message,
        error_type: kiteError.error_type
      });
    }
  } catch (err) {
    console.error('[QUOTES] Route error:', err.message || err);
    console.error('[QUOTES] Stack trace:', err.stack);

    // Return proper error response instead of mock data
    res.status(500).json({
      error: 'Market data service temporarily unavailable',
      details: err.message
    });
  }
});

// Single token quote (cache-first) endpoint
app.get('/api/quote', async (req, res) => {
  try {
    const access_token = getAccessToken(req);
    if (!access_token) return res.status(401).json({ error: 'Access token required' });
    initTickerIfPossible(access_token);
    const { token } = req.query;
    if (!token) return res.status(400).json({ error: 'token parameter required' });
    const instrumentToken = parseInt(String(token), 10);
    if (Number.isNaN(instrumentToken)) return res.status(400).json({ error: 'token must be numeric' });
    const freshWindow = 5000; // 5s
    const cached = quoteCache.get(instrumentToken);
    if (cached && (Date.now() - cached.cacheTs) < freshWindow) {
      return res.json({ source: 'cache', quote: cached });
    }
    const instrument = await getInstrumentByTokenFromCache(instrumentToken);
    if (!instrument) {
      return res.status(404).json({ error: `Instrument not found for token ${instrumentToken}` });
    }

    const kiteSymbol = `${instrument.exchange}:${instrument.tradingsymbol}`;
    const kc = new KiteConnect({ api_key: process.env.KITE_API_KEY });
    kc.setAccessToken(access_token);
    try {
      const q = await kc.getQuote([kiteSymbol]);
      const data = q[kiteSymbol] || q[instrument.tradingsymbol] || q[instrumentToken];
      if (data) quoteCache.set(instrumentToken, { ...data, cacheTs: Date.now() });
      return res.json({ source: 'api', symbol: kiteSymbol, quote: data || null });
    } catch (e) {
      if (cached) return res.json({ source: 'stale-cache', quote: cached, warning: e.message });
      return res.status(500).json({ error: e.message });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Add search endpoint for instruments
// (Removed duplicate /api/instruments/search route that bypassed cache)

// Proxy route for instrument details
// (Removed duplicate /api/instruments/details route doing full reload each call)

// Lightweight instrument meta detail via cache (replacement) – returns token + name if present
app.get('/api/instruments/details', async (req, res) => {
  try {
    const { name } = req.query;
    if (!name) return res.status(400).json({ error: 'name parameter required' });
    const list = await loadInstruments(false, 'details');
    const searchName = name.toUpperCase().replace(/\s+/g, '');
    let inst = list.find(i => i.tradingsymbol && i.tradingsymbol.toUpperCase() === searchName);
    if (!inst) {
      if (searchName === 'NIFTY50' || searchName === 'NIFTY') {
        inst = list.find(i => i.tradingsymbol === 'NIFTY' && i.exchange === 'NSE');
      } else if (searchName === 'BANKNIFTY') {
        inst = list.find(i => i.tradingsymbol === 'BANKNIFTY' && i.exchange === 'NSE');
      }
    }
    if (!inst) {
      inst = list.find(i => i.tradingsymbol && i.tradingsymbol.toUpperCase().includes(searchName));
    }
    if (!inst) return res.status(404).json({ error: 'Instrument not found' });
    return res.json({
      name: inst.tradingsymbol,
      token: inst.instrument_token,
      exchange: inst.exchange,
      segment: inst.segment,
      instrument_type: inst.instrument_type,
      expiry: inst.expiry || null,
      strike: inst.strike || null
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Health: one call to see if the server, store, Kite session and feed are OK
app.get('/api/health', (req, res) => {
  const session = loadKiteSession(db);
  res.json({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    db: { schema: schemaVersion(db) },
    kite: publicSessionInfo(session),
    ticker: { initialized: !!ticker, connected: !!(ticker && ticker.connected), subscribed: subscribedTokens.size },
    optionsArchive: { running: optionsArchiveRunning, ...archiveStatus(db) },
    optionArchive3y: archiveDbSummary,
  });
});

// Public client config. The Kite API key is not a secret (it appears in the
// login URL); serving it at runtime means the frontend build doesn't need it.
app.get('/api/config', (req, res) => {
  res.json({ kiteApiKey: process.env.KITE_API_KEY || null });
});

// Server-side session status (token never returned)
app.get('/api/session', (req, res) => {
  res.json(publicSessionInfo(loadKiteSession(db)));
});

// Logout: drop the persisted session and stop the feed
app.post('/api/logout', (req, res) => {
  const saved = loadKiteSession(db);
  if (saved && getAccessToken(req) !== saved.access_token) {
    return res.status(401).json({ error: 'Not the active session' });
  }
  clearKiteSession(db);
  globalLastAccessToken = null;
  if (ticker) { try { ticker.disconnect(); } catch (_) { } ticker = null; tickerAccessToken = null; }
  res.json({ ok: true });
});

// Ticker status endpoint
app.get('/api/ticker/status', (req, res) => {
  const now = Date.now();
  const sample = [];
  // Provide up to 5 recent cached quotes for transparency
  for (const [token, q] of quoteCache.entries()) {
    sample.push({ token, last_price: q.last_price, cacheAgeMs: now - q.cacheTs });
    if (sample.length >= 5) break;
  }
  res.json({
    initialized: !!ticker,
    connected: !!(ticker && ticker.connected),
    subscribedTokenCount: subscribedTokens.size,
    subscribedTokens: Array.from(subscribedTokens).slice(0, 50), // cap list size
    quoteCacheSize: quoteCache.size,
    quoteCacheSample: sample
  });
});

// Create HTTP server
const port = process.env.PORT || 5000;
const server = createServer(app);

/**
 * Order webhook endpoint - receives real-time order updates from Zerodha
 * Format documented at: https://kite.trade/docs/connect/v3/postbacks/
 */
app.post('/api/webhook/orders', (req, res) => {
  console.log('Order webhook received');

  try {
    // Check for Kite API version header
    const kiteVersion = req.headers['x-kite-version'];
    if (kiteVersion) {
      console.log(`Kite API Version: ${kiteVersion}`);
    }

    // Verify the request is from Zerodha using checksum validation
    // when X-Kite-Signature header is present
    const signature = req.headers['x-kite-signature'];
    if (signature) {
      const apiSecret = process.env.KITE_API_SECRET;
      if (!apiSecret) {
        console.error('Cannot verify webhook: KITE_API_SECRET not configured');
        return res.status(500).json({ status: 'error', message: 'Server configuration error' });
      }

      // Create checksum from request body using API secret
      const body = JSON.stringify(req.body);
      const calculatedSignature = crypto
        .createHmac('sha256', apiSecret)
        .update(body)
        .digest('hex');

      // Compare the calculated signature with the one provided by Zerodha
      if (signature !== calculatedSignature) {
        console.error('Webhook signature verification failed');
        return res.status(403).json({ status: 'error', message: 'Invalid signature' });
      }

      console.log('Webhook signature verified successfully');
    } else {
      console.warn('No X-Kite-Signature header found - webhook verification skipped');
    }

    // The postback payload is an array of order objects according to Zerodha docs
    const orderUpdates = req.body;

    // Validate the data structure
    if (!Array.isArray(orderUpdates)) {
      console.error('Invalid order webhook data received - expected array:', orderUpdates);
      return res.status(400).json({ status: 'error', message: 'Invalid data format, expected array' });
    }

    if (orderUpdates.length === 0) {
      console.log('Empty order updates array received');
      return res.status(200).json({ status: 'success', message: 'No updates to process' });
    }

    console.log(`Processing ${orderUpdates.length} order updates`);

    // Process each order update
    orderUpdates.forEach(orderData => {
      // Validate essential fields according to Zerodha docs
      if (!orderData || !orderData.order_id) {
        console.error('Invalid order data in webhook:', orderData);
        return; // Skip this item but continue processing others
      }

      console.log(`Broadcasting order update for order_id: ${orderData.order_id}`);

      // Process the order update (broadcast to connected clients via WebSocket)
      if (wss && wss.clients) {
        const orderUpdateMessage = JSON.stringify({
          type: 'order_update',
          data: orderData
        });

        wss.clients.forEach(client => {
          if (client.readyState === WebSocket.OPEN) {
            client.send(orderUpdateMessage);
          }
        });
      }
    });

    // Return success to acknowledge receipt
    return res.status(200).json({ status: 'success' });
  } catch (error) {
    console.error('Error processing order webhook:', error);
    return res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

// Serve static files from the React app build directory
app.use(express.static(path.join(__dirname, '../dist')));

// Catch-all handler: send back React's index.html file for any non-API routes
app.use((req, res, next) => {
  // Don't serve index.html for API routes or WebSocket
  if (req.path.startsWith('/api/') || req.path.startsWith('/ws')) {
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  // For all other routes, serve the React app
  res.sendFile(path.join(__dirname, '../dist/index.html'));
});

// Initialize WebSocket server with path
const wss = new WebSocketServer({
  server,
  path: '/ws',
  perMessageDeflate: false,
  verifyClient: async ({ req }, done) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      console.log('WebSocket connection attempt from:', req.socket.remoteAddress);

      const token = url.searchParams.get('token');
      console.log('Token present:', !!token);

      if (!token) {
        console.log('WebSocket connection rejected: No token provided');
        return done(false, 401, 'Unauthorized');
      }

      // Expect token in format api_key:access_token
      const [apiKey, accessToken] = token.split(':');
      console.log('API key present:', !!apiKey);
      console.log('Access token present:', !!accessToken);

      if (!apiKey || !accessToken) {
        console.log('WebSocket connection rejected: Malformed public token');
        return done(false, 401, 'Unauthorized');
      }
      const kc = new KiteConnect({ api_key: apiKey });
      kc.setAccessToken(accessToken);

      try {
        console.log('Attempting to validate token with Kite API...');
        // Use a simple method like getProfile to check if the token is valid
        const profile = await kc.getProfile();
        console.log('WebSocket authentication successful for user:', profile.user_id);
        done(true);
      } catch (error) {
        console.log('WebSocket authentication failed:', error.message);
        console.log('Error type:', error.error_type || 'Unknown');

        if (error.message && error.message.includes('Insufficient permission')) {
          console.log('This appears to be a permission error. Check that the API key has appropriate permissions.');
        }

        if (error.message && error.message.includes('Invalid access token')) {
          console.log('The access token appears to be invalid or expired.');
        }

        done(false, 401, 'Unauthorized');
      }
    } catch (error) {
      console.error('Error during WebSocket authentication:', error);
      done(false, 500, 'Internal Server Error');
    }
  }
});

// Store connected clients and their subscribed tokens
const clients = new Map();

// Ping interval to keep connections alive (30 seconds)
const pingInterval = 30000;

// Send ping to all connected clients
function sendPing() {
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.ping();
      client.send(JSON.stringify({ type: 'ping' }));
    }
  });
}

// Start ping interval
const pingTimer = setInterval(sendPing, pingInterval);

// Clean up on server close
wss.on('close', () => {
  clearInterval(pingTimer);
});

// Log WebSocket server status
console.log('WebSocket server initialized');

wss.on('connection', (ws, req) => {
  // Generate unique ID for client
  const clientId = uuidv4();
  console.log(`New WebSocket client connected [ID: ${clientId}] from:`, req.socket.remoteAddress);

  // Get token from URL
  const url = new URL(req.url, `http://${req.headers.host}`);
  const token = url.searchParams.get('token');

  // Extract access token from the public token format (api_key:access_token)
  const [, accessToken] = token.split(':');

  // Store client info
  clients.set(clientId, {
    ws,
    token: accessToken, // Store only the access token
    subscribedTokens: new Set(),
    lastPong: Date.now(),
    kiteClient: new KiteConnect({ api_key: process.env.KITE_API_KEY })
  });

  // Initialize Kite client for this connection
  const clientInfo = clients.get(clientId);
  clientInfo.kiteClient.setAccessToken(accessToken);
  initTickerIfPossible(accessToken);

  // Send immediate confirmation
  try {
    ws.send(JSON.stringify({
      type: 'connection',
      status: 'connected',
      message: 'Successfully connected to WebSocket server',
      clientId
    }));
  } catch (error) {
    console.error('Error sending connection confirmation:', error);
  }

  // Handle incoming messages
  ws.on('message', async (message) => {
    try {
      const data = JSON.parse(message);
      const clientInfo = clients.get(clientId);

      switch (data.type) {
        case 'subscribe':
          if (Array.isArray(data.tokens)) {
            const numericTokens = data.tokens
              .map(token => parseInt(String(token), 10))
              .filter(token => Number.isFinite(token));

            if (!numericTokens.length) {
              ws.send(JSON.stringify({ type: 'error', message: 'No valid numeric instrument tokens provided' }));
              break;
            }

            clientInfo.subscribedTokens = new Set([...clientInfo.subscribedTokens, ...numericTokens]);
            console.log(`Client ${clientId} subscribed to tokens:`, numericTokens);

            // Get and send initial quotes for subscribed tokens
            try {
              const quotes = await getQuotesByInstrumentTokens(clientInfo.kiteClient, numericTokens);
              ws.send(JSON.stringify({
                type: 'quotes',
                data: quotes
              }));
            } catch (error) {
              console.error('Error fetching initial quotes:', error);
            }
            // Track & subscribe ticker
            numericTokens.forEach(t => subscribedTokens.add(t));
            if (ticker && ticker.connected) {
              try { ticker.subscribe(numericTokens); ticker.setMode(ticker.MODE_FULL, numericTokens); } catch (e) { console.error('[TICKER] subscribe error', e.message); }
            }
          }
          break;

        case 'unsubscribe':
          if (Array.isArray(data.tokens)) {
            const numericTokens = data.tokens
              .map(token => parseInt(String(token), 10))
              .filter(token => Number.isFinite(token));
            numericTokens.forEach(token => clientInfo.subscribedTokens.delete(token));
            console.log(`Client ${clientId} unsubscribed from tokens:`, numericTokens);
            numericTokens.forEach(t => subscribedTokens.delete(t));
          }
          break;

        case 'pong':
          clientInfo.lastPong = Date.now();
          break;

        default:
          console.log('Unknown message type:', data.type);
      }
    } catch (error) {
      console.error('Error handling WebSocket message:', error);
    }
  });

  // Handle pong messages for keep-alive
  ws.on('pong', () => {
    const clientInfo = clients.get(clientId);
    if (clientInfo) {
      clientInfo.lastPong = Date.now();
    }
  });

  // Handle client disconnect
  ws.on('close', () => {
    console.log(`Client disconnected [ID: ${clientId}]`);
    clients.delete(clientId);
  });

  ws.on('error', (error) => {
    console.error(`WebSocket error for client ${clientId}:`, error);
  });
});

// Options archive: every 15 minutes while logged in (just after each candle
// closes), save and refresh the NIFTY CE/PE contracts at each Cross Pullback level.
let optionsArchiveRunning = false;
async function maybeArchiveOptions(reason, force = false) {
  if (optionsArchiveRunning || (!force && !archiveDue(db))) return;
  const session = loadKiteSession(db);
  if (!session) return;
  optionsArchiveRunning = true;
  try {
    const kc = kiteFor(session.access_token);
    const fetchHistorical = (token, interval, f, t) => kc.getHistoricalData(token, interval, f, t, false, true);
    const instruments = await loadInstruments(false, 'options-archive');
    // Up to 3 years of 15m GIFT NIFTY and NIFTY 50 (once a day, only missing days).
    try {
      const results = await ensureIndexHistory(db, (token, interval, f, t) => kc.getHistoricalData(token, interval, f, t, false, false));
      for (const h of results) {
        if (h.error) console.warn(`[HISTORY] ${h.name} history failed:`, h.error);
        else if (h.requests) console.log(`[HISTORY] ${h.name} history updated (${h.requests} requests)`);
      }
    } catch (e) { console.warn('[HISTORY] Index history failed:', e.message); }
    const r = await runOptionsArchive(db, fetchHistorical, instruments, { log: (m) => console.warn(m) });
    if (r.requests || r.failed) console.log(`[OPTIONS] ${reason}: ${r.contracts} contracts for ${r.levels} levels since ${r.since}, ${r.requests} requests, ${r.failed} failed, ${r.missing} not available (${r.tookSec}s)`);
  } catch (e) {
    console.error('[OPTIONS] Archive run failed:', e.message);
  } finally {
    optionsArchiveRunning = false;
  }
}
setInterval(() => maybeArchiveOptions('schedule'), 60 * 1000).unref();

// Start the server
server.listen(port, '0.0.0.0', () => {
  console.log(`Backend server running on port ${port}`);
  // Resume today's Kite session if one was saved before a restart
  const saved = loadKiteSession(db);
  if (saved) {
    globalLastAccessToken = saved.access_token;
    initTickerIfPossible(saved.access_token);
    console.log(`[SESSION] Resumed Kite session for ${saved.user_id}, valid until ${new Date(saved.expires_at).toISOString()}`);
  } else {
    console.log('[SESSION] No valid Kite session saved — log in from the app');
  }
  console.log(`WebSocket server running on port ${port}`);
  // Warm instrument cache in background (non-blocking)
  loadInstruments(false, 'warm-start').catch(e => console.warn('[INSTRUMENTS] Warm load failed:', e.message));
  setTimeout(() => maybeArchiveOptions('startup'), 30 * 1000);
  alertEngine.start();
  liveEngine.start();
  telegram.start();
});
