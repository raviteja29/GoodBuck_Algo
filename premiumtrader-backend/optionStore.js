// Unified 15m Option-Bar Store for real-option backtesting & strike-agnostic similarity.
//
// Reads historical 15m option candles seamlessly from BOTH:
//  1) `gocharting_option_bars` (3-year 2.63M-bar NIFTY weekly option archive in render.db), and
//  2) `option_contracts` + `candles` (Kite 15m option candles archived live by GoodBuck).
//
// Pure Node built-in dependencies (`node:sqlite` handles passed in by caller).

import { computeHMASeries, computeSMASeries } from './strategy/indicators.js';

const IST_MS = 330 * 60000;
const DAY_MS = 86400000;
const W_REV = Object.freeze({
  1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9,
  O: 10, N: 11, D: 12,
});
const MON_SET = new Set(['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']);

export const tsToIst = (ts) => new Date(ts + IST_MS).toISOString().slice(0, 16).replace('T', ' ');
export const istToTs = (ist) => Date.parse(`${ist.slice(0, 10)}T${ist.slice(11, 16)}:00+05:30`);
const dayAdd = (ymd, deltaDays) => new Date(Date.parse(`${ymd}T00:00:00Z`) + deltaDays * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);

function hasTable(db, name) {
  if (!db) return false;
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    return false;
  }
}

function parseGochartingSymbol(sym, maxIst) {
  const s = String(sym || '').replace(/^NSE:NIFTY/, '');
  const m1 = s.match(/^(\d{2})([1-9OND])(\d{2})(\d{4,5})(CE|PE)$/);
  if (m1) {
    const yy = 2000 + Number(m1[1]);
    const mm = W_REV[m1[2]];
    const dd = Number(m1[3]);
    if (mm && dd >= 1 && dd <= 31) {
      const dt = new Date(Date.UTC(yy, mm - 1, dd));
      if (dt.getUTCFullYear() === yy && dt.getUTCMonth() === mm - 1 && dt.getUTCDate() === dd) {
        const expiry = `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
        return { expiry, strike: Number(m1[4]), type: m1[5] };
      }
    }
  }
  const m2 = s.match(/^(\d{2})([A-Z]{3})(\d{4,5})(CE|PE)$/);
  if (m2 && MON_SET.has(m2[2]) && maxIst) {
    return { expiry: String(maxIst).slice(0, 10), strike: Number(m2[3]), type: m2[4] };
  }
  return null;
}

function buildIndicators(ists, opens, highs, lows, closes, sym) {
  const barObjs = closes.map((close) => ({ close }));
  const h50 = computeHMASeries(barObjs, 50);
  const h130 = computeHMASeries(barObjs, 130);
  const s50 = computeSMASeries(barObjs, 50);
  const idx = new Map();
  for (let i = 0; i < ists.length; i += 1) idx.set(ists[i], i);
  return { sym, ist: ists, idx, o: opens, h: highs, l: lows, c: closes, h50, h130, s50 };
}

/**
 * Create a unified option-bar store backed by `db` (and optional read-only `archiveDb`).
 */
export function createOptionStore(db, { archiveDb = null } = {}) {
  const dbs = [db, archiveDb].filter(Boolean);
  // key: `${expiry}|${strike}|${type}` -> { source: 'gc'|'kite', dbRef, sym, token? }
  const byKey = new Map();
  const expSet = new Set();
  const trueExpSet = new Set();

  // Pass 1: Load 3-year GoCharting 15m option archive first across all DB handles so full
  // DTE 6-12 multi-week warmup bars are never shadowed by partial recent Kite snapshots.
  for (const d of dbs) {
    if (hasTable(d, 'gocharting_option_bars')) {
      const rows = d.prepare(
        "SELECT symbol, MIN(ist) AS mn, MAX(ist) AS mx, COUNT(*) AS cnt FROM gocharting_option_bars WHERE symbol LIKE 'NSE:NIFTY%' GROUP BY symbol",
      ).all();
      // Find true monthly expiry date per YYMMM (max `mx` across all strikes of that month)
      const monMaxDate = new Map();
      for (const r of rows) {
        if (!r.mx || r.cnt < 5) continue;
        const s = String(r.symbol || '').replace(/^NSE:NIFTY/, '');
        const m2 = s.match(/^(\d{2})([A-Z]{3})(\d{4,5})(CE|PE)$/);
        if (m2 && MON_SET.has(m2[2])) {
          const mk = `${m2[1]}${m2[2]}`;
          const dStr = String(r.mx).slice(0, 10);
          if (!monMaxDate.has(mk) || dStr > monMaxDate.get(mk)) monMaxDate.set(mk, dStr);
        }
      }
      for (const r of rows) {
        if (!r.mn || !r.mx || r.cnt < 5) continue;
        const parsed = parseGochartingSymbol(r.symbol, r.mx);
        if (!parsed) continue;
        const s = String(r.symbol || '').replace(/^NSE:NIFTY/, '');
        const m2 = s.match(/^(\d{2})([A-Z]{3})(\d{4,5})(CE|PE)$/);
        const isTrueMonthly = m2 && MON_SET.has(m2[2]) ? parsed.expiry === monMaxDate.get(`${m2[1]}${m2[2]}`) : true;
        const k = `${parsed.expiry}|${parsed.strike}|${parsed.type}`;
        if (!byKey.has(k)) {
          byKey.set(k, { source: 'gc', dbRef: d, sym: r.symbol, expiry: parsed.expiry, strike: parsed.strike, type: parsed.type });
          expSet.add(parsed.expiry);
          if (isTrueMonthly) trueExpSet.add(parsed.expiry);
        }
      }
    }
  }

  // Pass 2: Load live Kite 15m option_contracts (extends seamlessly to 2027+ expiries beyond GoCharting archive).
  const hasGc = expSet.size > 0;
  const maxGcExp = hasGc ? [...expSet].sort().at(-1) : '';
  for (const d of dbs) {
    if (hasTable(d, 'option_contracts') && hasTable(d, 'candles')) {
      const rows = d.prepare(
        "SELECT oc.instrument_token AS token, oc.tradingsymbol AS sym, oc.expiry AS expiry, oc.strike AS strike, oc.type AS type "
        + "FROM option_contracts oc WHERE oc.underlying = 'NIFTY' AND EXISTS ("
        + "SELECT 1 FROM candles c WHERE c.instrument_token = oc.instrument_token AND c.interval = '15minute')",
      ).all();
      for (const r of rows) {
        const exp = String(r.expiry).slice(0, 10);
        if (hasGc && exp <= maxGcExp && !expSet.has(exp)) continue;
        const k = `${exp}|${Number(r.strike)}|${r.type}`;
        if (!byKey.has(k)) {
          byKey.set(k, { source: 'kite', dbRef: d, sym: `NFO:${r.sym}`, token: Number(r.token), expiry: exp, strike: Number(r.strike), type: r.type });
          expSet.add(exp);
          trueExpSet.add(exp);
        }
      }
    }
  }

  const expiries = [...expSet].sort();
  const weeklyExpiries = [...trueExpSet].sort();
  const prevExpWin = new Map();
  for (let i = 0; i < expiries.length; i += 1) {
    const cur = expiries[i];
    if (i >= 2) prevExpWin.set(cur, [expiries[i - 2], expiries[i - 1]]);
    else if (i === 1) prevExpWin.set(cur, [dayAdd(expiries[0], -7), expiries[0]]);
    else prevExpWin.set(cur, [dayAdd(cur, -14), dayAdd(cur, -7)]);
  }

  // Bounded LRU caches (~20 MB peak JS heap) so 1 GB RAM cloud droplets stay rock-solid
  // across full 3-year (158-week) backtests and similarity scans.
  const MAX_CACHED_CONTRACTS = 80;
  const rawCache = new Map();
  const strict15Cache = new Map();
  const fibCache = new Map();

  function lruHas(map, key) {
    return map.has(key);
  }
  function lruGet(map, key) {
    const val = map.get(key);
    map.delete(key);
    map.set(key, val);
    return val;
  }
  function lruSet(map, key, val) {
    if (map.has(key)) map.delete(key);
    else if (map.size >= MAX_CACHED_CONTRACTS) map.delete(map.keys().next().value);
    map.set(key, val);
  }

  function loadRawRows(meta) {
    if (meta.source === 'gc') {
      return meta.dbRef.prepare(
        'SELECT ist, open, high, low, close FROM gocharting_option_bars WHERE symbol = ? ORDER BY ts_ms',
      ).all(meta.sym).map((r) => ({
        ist: String(r.ist),
        o: Number(r.open ?? r.close),
        h: Number(r.high ?? r.close),
        l: Number(r.low ?? r.close),
        c: Number(r.close),
      }));
    }
    return meta.dbRef.prepare(
      "SELECT ts, open, high, low, close FROM candles WHERE instrument_token = ? AND interval = '15minute' ORDER BY ts",
    ).all(meta.token).map((r) => ({
      ist: tsToIst(Number(r.ts)),
      o: Number(r.open ?? r.close),
      h: Number(r.high ?? r.close),
      l: Number(r.low ?? r.close),
      c: Number(r.close),
    }));
  }

  function loadContract(meta) {
    const ck = `${meta.source}:${meta.sym}`;
    if (lruHas(rawCache, ck)) return lruGet(rawCache, ck);
    const rows = loadRawRows(meta).filter((r) => !r.ist.endsWith('15:30') && Number.isFinite(r.c));
    if (!rows.length) {
      lruSet(rawCache, ck, null);
      return null;
    }
    const built = buildIndicators(
      rows.map((r) => r.ist),
      rows.map((r) => r.o),
      rows.map((r) => r.h),
      rows.map((r) => r.l),
      rows.map((r) => r.c),
      meta.sym,
    );
    lruSet(rawCache, ck, built);
    return built;
  }

  function loadStrict15m(meta) {
    const ck = `${meta.source}:${meta.sym}`;
    if (lruHas(strict15Cache, ck)) return lruGet(strict15Cache, ck);
    const rows = loadRawRows(meta);
    const buckets = new Map();
    const order = [];
    for (const r of rows) {
      const hm = r.ist.slice(11, 16);
      if (r.ist.endsWith('15:30') || hm < '09:15' || hm > '15:29' || !Number.isFinite(r.c)) continue;
      const hh = Number(hm.slice(0, 2));
      const mm = Number(hm.slice(3, 5));
      const bKey = `${r.ist.slice(0, 11)}${String(hh).padStart(2, '0')}:${String(Math.floor(mm / 15) * 15).padStart(2, '0')}`;
      const cur = buckets.get(bKey);
      if (!cur) {
        buckets.set(bKey, [r.o, r.h, r.l, r.c]);
        order.push(bKey);
      } else {
        cur[1] = Math.max(cur[1], r.h);
        cur[2] = Math.min(cur[2], r.l);
        cur[3] = r.c;
      }
    }
    if (!order.length) {
      lruSet(strict15Cache, ck, null);
      return null;
    }
    const built = buildIndicators(
      order,
      order.map((k) => buckets.get(k)[0]),
      order.map((k) => buckets.get(k)[1]),
      order.map((k) => buckets.get(k)[2]),
      order.map((k) => buckets.get(k)[3]),
      meta.sym,
    );
    lruSet(strict15Cache, ck, built);
    return built;
  }

  function getContract(expiry, strike, type) {
    const meta = byKey.get(`${expiry}|${strike}|${type}`);
    return meta ? loadContract(meta) : null;
  }

  function getStrict15mContract(expiry, strike, type) {
    let meta = byKey.get(`${expiry}|${strike}|${type}`);
    if (!meta) {
      for (const d of [50, -50]) {
        meta = byKey.get(`${expiry}|${strike + d}|${type}`);
        if (meta) break;
      }
    }
    return meta ? loadStrict15m(meta) : null;
  }

  function barAt(contract, ist, allowPrevSameDay = true) {
    if (!contract) return null;
    let i = contract.idx.get(ist);
    if (i === undefined && allowPrevSameDay) {
      const d = ist.slice(0, 10);
      const hm = ist.slice(11, 16);
      const ists = contract.ist;
      for (let k = ists.length - 1; k >= 0; k -= 1) {
        if (ists[k] <= ist) {
          const kd = ists[k].slice(0, 10);
          if (kd === d || (hm >= '09:15' && daysBetween(kd, d) <= 2)) i = k;
          break;
        }
      }
    }
    if (i === undefined) return null;
    return {
      i,
      ist: contract.ist[i],
      o: contract.o[i],
      h: contract.h[i],
      l: contract.l[i],
      c: contract.c[i],
      prevC: i >= 1 ? contract.c[i - 1] : null,
      h50: contract.h50[i],
      h130: contract.h130[i],
      s50: contract.s50[i],
      h50Prev: i >= 1 ? contract.h50[i - 1] : null,
    };
  }

  function resolveLiquidLeg(expiry, strike, type, ist) {
    const c = getContract(expiry, strike, type);
    if (c) return { contract: c, strike, bar: barAt(c, ist) };
    for (const delta of [-50, 50, -100, 100]) {
      const ks = strike + delta;
      const c2 = getContract(expiry, ks, type);
      if (c2) return { contract: c2, strike: ks, bar: barAt(c2, ist) };
    }
    return { contract: null, strike, bar: null };
  }

  function nearestExpiry(dayStr, minDte = 1, maxDte = 5) {
    for (const exp of expiries) {
      const dte = daysBetween(dayStr, exp);
      if (dte >= minDte && dte <= maxDte) return { expiry: exp, dte };
    }
    return null;
  }

  function prevWeekFib(contract, expiry) {
    if (!contract || !prevExpWin.has(expiry)) return null;
    const fk = `${contract.sym}|${expiry}`;
    if (fibCache.has(fk)) return fibCache.get(fk);
    const [wAfter, wUpto] = prevExpWin.get(expiry);
    let high = -Infinity;
    let low = Infinity;
    let count = 0;
    for (let i = 0; i < contract.ist.length; i += 1) {
      const d = contract.ist[i].slice(0, 10);
      if (d > wAfter && d <= wUpto) {
        high = Math.max(high, contract.h[i]);
        low = Math.min(low, contract.l[i]);
        count += 1;
      }
    }
    const res = count >= 5 && Number.isFinite(high) && Number.isFinite(low)
      ? { high, mid: 0.5 * (high + low), low }
      : null;
    fibCache.set(fk, res);
    return res;
  }

  function passesE1DecayGate(bar, prevFib = null) {
    if (!bar || !Number.isFinite(bar.s50) || bar.c > bar.s50 * 1.03) return false;
    if (Number.isFinite(bar.h50) && Number.isFinite(bar.h130)) {
      const rising = Number.isFinite(bar.h50Prev) && bar.h50 > bar.h50Prev;
      if (bar.h50 > bar.h130 && bar.h130 >= bar.s50 * 0.98 && rising) return false;
    }
    if (prevFib && Number.isFinite(prevFib.high) && bar.c > prevFib.high) return false;
    return true;
  }

  function strikesForExpiry(expiry, type = null) {
    const out = new Set();
    const prefix = `${expiry}|`;
    for (const [k, meta] of byKey.entries()) {
      if (!k.startsWith(prefix)) continue;
      if (type && meta.type !== type) continue;
      out.add(meta.strike);
    }
    return [...out].sort((a, b) => a - b);
  }

  return {
    expiries,
    weeklyExpiries,
    prevExpWin,
    contractCount: byKey.size,
    hasOptionHistory: () => byKey.size > 0,
    strikesForExpiry,
    nearestExpiry,
    getContract,
    getStrict15mContract,
    barAt,
    resolveLiquidLeg,
    prevWeekFib,
    passesE1DecayGate,
  };
}

const storeCache = new WeakMap();

/**
 * Cached wrapper around `createOptionStore` (refreshed after `ttlMs`) so repeated
 * similarity or backtest calls reuse parsed symbol metadata and warmed-up contracts.
 */
export function getCachedOptionStore(db, { archiveDb = null, ttlMs = 60000 } = {}) {
  if (!db) return createOptionStore(db, { archiveDb });
  const now = Date.now();
  const hit = storeCache.get(db);
  if (hit && hit.archiveDb === archiveDb && now - hit.createdAt < ttlMs) return hit.store;
  const store = createOptionStore(db, { archiveDb });
  storeCache.set(db, { archiveDb, createdAt: now, store });
  return store;
}
