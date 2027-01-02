// Client for /api/strategies (saved strategy configs).

const authHeaders = () => {
  const token = localStorage.getItem('access_token');
  return token ? { Authorization: `Bearer ${token}` } : {};
};

export class ApiError extends Error {
  constructor(message, status, errors = []) {
    super(message);
    this.status = status;
    this.errors = errors; // [{ field, message }]
  }
}

async function request(method, path = '', body, base = '/api/strategies') {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || `Request failed (${res.status})`, res.status, data.errors || []);
  return data;
}

const StrategyService = {
  meta: () => request('GET', '/meta'),
  list: () => request('GET'),
  get: (id) => request('GET', `/${encodeURIComponent(id)}`),
  create: (strategy) => request('POST', '', strategy),
  update: (id, patch) => request('PUT', `/${encodeURIComponent(id)}`, patch),
  duplicate: (id) => request('POST', `/${encodeURIComponent(id)}/duplicate`),
  remove: (id) => request('DELETE', `/${encodeURIComponent(id)}`),
  session: async () => {
    const res = await fetch('/api/session');
    return res.ok ? res.json() : { loggedIn: false };
  },
};

const bt = (method, path, body) => request(method, path, body, '/api/backtests');

export const BacktestService = {
  run: (strategyId, from, to) => bt('POST', '', { strategyId, from, to }),
  list: (strategyId, limit = 20) => bt('GET', `?strategyId=${encodeURIComponent(strategyId)}&limit=${limit}`),
  get: (id) => bt('GET', `/${encodeURIComponent(id)}`),
  remove: (id) => bt('DELETE', `/${encodeURIComponent(id)}`),
  chart: (id, at, { before, after } = {}) => {
    const q = new URLSearchParams();
    if (at) q.set('at', at);
    if (before) q.set('before', before);
    if (after) q.set('after', after);
    return bt('GET', `/${encodeURIComponent(id)}/chart${q.size ? `?${q}` : ''}`);
  },
  /** Download the trades CSV (needs the auth header, so fetch + blob rather than a plain link). */
  downloadCsv: async (id) => {
    const res = await fetch(`/api/backtests/${encodeURIComponent(id)}/trades.csv`, { headers: authHeaders() });
    if (!res.ok) throw new ApiError(`Export failed (${res.status})`, res.status);
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || 'trades.csv';
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
};

export const timeframeLabel = (tf) => (tf === 'minute' ? '1m' : String(tf).replace('minute', 'm'));

const lineName = (type, period) => `${String(type || 'hma').toUpperCase()} ${period}`;

const SIDE_TEXT = { long: 'long', short: 'short' };

/** The config in plain words — shown beside the builder so the rules are never ambiguous. */
const TARGET_WORDS = (exits) => (exits.targetMode === 'weekly-fib' ? 'weekly Fib target' : `target ${exits.targetR}× the risk`);
const STOP_WORDS = { exit: 'exit at the stop', 'red-candle': 'red-candle confirm after the stop', flip: 'flip on the stop', 'reverse-touch': 'reverse on the next touch after the stop' };

/** Shorts with their own settings: one sentence listing them. */
function describeShortSide(config) {
  const s = config.short;
  if (!s || config.trade?.short === false) return '';
  const parts = [
    `${lineName(s.trend.fastType, s.trend.fastPeriod)} crossing below ${lineName(s.trend.slowType, s.trend.slowPeriod)}`,
    TARGET_WORDS(s.exits),
    STOP_WORDS[s.exits.afterStop] || s.exits.afterStop,
    s.reentry ? 're-entry on' : 'no re-entry',
    s.risk?.minStop > 0 ? `min SL ${s.risk.minStop}` : '',
    s.risk?.maxStop > 0 ? `max SL ${s.risk.maxStop}` : '',
  ].filter(Boolean);
  return `Shorts use their own settings: ${parts.join(', ')}. Everything above about lines, target, stop and re-entry then applies to longs.`;
}

export function describeInWords(config, setupCatalogue = []) {
  if (!config) return '';
  if (config.type === 'price-action-hma') {
    const tf = timeframeLabel(config.timeframe);
    const f = lineName(config.trend.fastType, config.trend.fastPeriod);
    const sl = lineName(config.trend.slowType, config.trend.slowPeriod);
    const ma = lineName(config.overlay?.type || 'sma', config.overlay?.period || 50);
    const fams = [];
    const ps = config.paSetups || [];
    if (ps.includes('trend-pullback')) fams.push(`Simplified ${f} Value Pullbacks (+0.15×ATR zone)`);
    if (ps.includes('bos-breakout')) fams.push(`Tight 6-Bar Box (<=1.5×ATR) ${config.fractalBars || 3}-bar Swing / PDH-PDL BOS Breakouts`);
    if (ps.includes('liquidity-sweep')) fams.push('Wyckoff Liquidity Sweeps & Reclaims (<=0.5×ATR poke)');
    if (ps.includes('dual-opt-sma50')) fams.push('Dual-ATM Option SMA 50 Resistance/Support Mirror');
    if (ps.includes('opt-long-sl-break')) fams.push('Sold-Option Long Stretch-Low SL Breakdown (GIFT HMA 50 + Opposite ATM SMA 50 Mirror)');
    if (ps.includes('chop-condor')) fams.push('Dual-Theta-Chop Hedged Iron Condors');
    const guards = [
      config.pillars?.chopFilter !== false ? 'dead-chop squeeze filter' : '',
      config.pillars?.roomToRunGuard ? '>=0.50R weekly room-to-run guard' : '',
      config.pillars?.climaxCap !== false ? 'ATR anti-waterfall stretch cap' : '',
    ].filter(Boolean);
    const modeWords = {
      index: 'executed directly on Index / Futures points.',
      'credit-spread': `executed as pure 2-leg Zerodha-compliant ${config.spread?.width || 300}-pt hedged Credit Spreads (50-OTM short leg <= 1.03×Option SMA 50 with E1 3-line Option Bull-Stack Veto & Master HLM-D Prev-Week Option Fib lifecycle: <=PrevWk High ceiling, 16-bar unbroken PrevWk Low support cut, F5 2-bar >PrevWk Mid + rising Option HMA 50 reversal exit, and 2-step post-spike rubber-band snapback take-profit; ~${config.spread?.credit ?? 85} pts base credit, zero Condor exposure margin).`,
      'condor-adjusted': `executed as ${config.spread?.width || 300}-pt hedged Credit Spreads that dynamically add an opposing 300w wing (converting into a zero-extra-margin Iron Condor) on +0.85R favorable moves.`,
      'ironfly-defend': `executed as ${config.spread?.width || 300}-pt hedged Credit Spreads that defend challenged (-0.55R) positions by converting into a centered Iron Fly to double theta credit.`,
      'adaptive-hedged': 'routed adaptively by DTE & velocity: 200-pt Debit Spreads on DTE>=4 momentum setups and 300-pt Hedged Credit Spreads on value/sweep & DTE 1-3 setups.',
    }[config.instrumentMode] || '';
    const flipWords = config.exits?.afterStop === 'flip'
      ? `On a mid-session (${config.session.start}–${config.session.entryCutoff || '14:45'} IST, DTE ≥ 1) structural stop where ${f} and ${ma} confirm a genuine trend reversal, Guarded Close & Flip closes the tested leg and flips once into the new trend with a 0.70× anti-whipsaw leash.`
      : '';
    return [
      `On the ${tf} ${config.instrument.symbol || ''} continuous chart (${f}, ${sl} & ${ma} compass), scan closed bars between ${config.session.start} and ${config.session.entryCutoff || '14:45'} IST for: ${fams.join(', ')}.`,
      `Risk is anchored to the local Price-Action swing (${config.risk?.minStop ?? 115}–${config.risk?.maxStop ?? 240} pts)${config.instrumentMode !== 'index' ? `, entering within the active DTE ≤ ${config.maxDte ?? 5}d weekly time-decay window` : ''}, with target ${config.exits?.targetR ?? 2.2}× risk.`,
      guards.length ? `Active price-action guards: ${guards.join(', ')}.` : '',
      flipWords,
      config.execution === 'nifty50' ? 'Signals map onto NIFTY 50 Spot strikes;' : '',
      modeWords,
    ].filter(Boolean).join(' ');
  }
  if (config.type === 'hma-cross-pullback') {
    const tf = timeframeLabel(config.timeframe);
    const f = lineName(config.trend.fastType, config.trend.fastPeriod);
    const sl = lineName(config.trend.slowType, config.trend.slowPeriod);
    return [
      `On the ${tf} ${config.instrument.symbol || ''} chart: when ${f} crosses below ${sl}, wait for price to rise back to ${f} while ${f} is sloping down (its value at the last close below the close before) and go short the moment it touches.`,
      'The stop is the highest price of the previous stretch (since the previous cross);',
      config.risk?.minStop > 0 ? `entries with stop tighter than ${config.risk.minStop} pts are skipped;` : '',
      config.risk?.maxStop > 0 ? `entries with stop further than ${config.risk.maxStop} pts are skipped;` : '',
      config.filters?.skipShortBetweenLines ? `short entries when ${lineName(config.overlay?.type || 'sma', config.overlay?.period || 50)} sits between ${f} and ${sl} are skipped;` : '',
      config.exits.targetMode === 'weekly-fib'
        ? 'targets use the prior expiry week H/M/L (Shorts in Mid–High target Mid if SL ≥ High else Low; Longs in Low–Mid require SL ≤ Low for Mid, and in Mid–High target 1.68 Fib).'
        : `the target is ${config.exits.targetR}× the risk.`,
      config.exits.trailAtTarget ? 'When the target is hit, stop moves to breakeven and the trade holds to expiry.' : '',
      config.exits.afterStop === 'red-candle'
        ? 'If the stop is breached the trade is held: it exits only if price passes the high of the first red candle after the breach, otherwise it runs to the target, and an opposite cross no longer reverses it.'
        : config.exits.afterStop === 'flip'
          ? 'If the stop is breached the trade exits and immediately flips once into the breakout direction with stop at the original entry and target at targetR × risk.'
          : config.exits.afterStop === 'reverse-touch'
            ? 'An open trade is not reversed; once its stop is hit, the opposite trade is taken when HMA 50 has crossed HMA 130 and price touches HMA 50 (a touch made before the stop counts as the level).'
            : '',
      config.reentry ? 'After a target, short again each time price returns to that first touch price, until the stop is breached or the next cross.' : 'One trade per cross.',
      config.positions === 'both'
        ? 'Longs are the mirror image; a long and a short can be open together, each with its own stop and target.'
        : 'Longs are the mirror image, and an opposite entry closes the open trade and reverses.',
      config.filters?.skipLongBetweenLines ? `Long entries when ${lineName(config.overlay?.type || 'sma', config.overlay?.period || 50)} sits between ${f} and ${sl} are skipped.` : '',
      describeShortSide(config),
      config.trade?.long === false ? 'Longs are switched off: only shorts are traded.' : config.trade?.short === false ? 'Shorts are switched off: only longs are traded (no short flips either).' : '',
      `Touch points come from the whole chart (night session included), but trades are only placed between ${config.session.start} and ${config.session.end || '15:30'}; a touch outside those hours is traded when price returns to it.`,
      config.holding === 'intraday'
        ? `Everything is closed at ${config.session.exitTime}.`
        : config.holding === 'expiry'
          ? 'Trades are carried across sessions and closed at the weekly expiry 15:30 close.'
          : 'Trades are held overnight until stop, target or reversal.',
      config.execution === 'nifty50' ? 'Signals from GIFT NIFTY are executed at matching NIFTY 50 prices and strikes;' : '',
      config.risk?.sizingMode === 'two-tier' ? '2-tier sizing applies (0.5× when SL > 250 or Short with SMA 50 between lines, 1.5× on 200–250 SL);' : '',
      config.instrumentMode === 'credit-spread'
        ? `executed as ${config.spread?.width || 300}-pt wide credit spreads (~${config.spread?.credit ?? 95} pts credit).`
        : config.instrumentMode === 'regime-switched'
          ? `regime-switched execution: ${config.spread?.width || 300}-pt credit spreads on choppy/wide weeks (SL > 250 or Short between lines), Index/Futures on clean weeks.`
          : '',
    ].filter(Boolean).join(' ');
  }
  const tf = timeframeLabel(config.timeframe);
  const chosen = setupCatalogue.filter((s) => config.setups.includes(s.key));
  const longs = chosen.filter((s) => s.side === 'long').map((s) => s.name.split(' ')[0]);
  const shorts = chosen.filter((s) => s.side === 'short').map((s) => s.name.split(' ')[0]);
  const list = (arr) => (arr.length === 3 ? 'any level' : arr.join(' or ') || 'no level');
  const parts = [
    `Each Wednesday, take the previous week's high, mid and low on ${config.instrument.symbol || 'the instrument'}.`,
    `The following week, when a ${tf} bar touches a level between ${config.session.start} and ${config.session.end}:`,
    longs.length ? `go ${SIDE_TEXT.long} at ${list(longs)} if ${lineName(config.trend.fastType, config.trend.fastPeriod)} and ${lineName(config.trend.slowType, config.trend.slowPeriod)} are both rising` : null,
    shorts.length ? `${longs.length ? 'otherwise ' : ''}go ${SIDE_TEXT.short} at ${list(shorts)}${longs.length ? '' : ' unless both lines are rising'}` : null,
  ].filter(Boolean);
  return `${parts[0]} ${parts[1]} ${parts.slice(2).join('; ')}. Stop at the far end of the box, target the near end, and exit by ${config.session.exitTime} on expiry day.`;
}

export default StrategyService;

const op = (path) => request('GET', path, undefined, '/api/options');

export const OptionsService = {
  levels: (weeks = 8) => op(`/levels?weeks=${weeks}`),
  chart: (token, minutes) => op(`/chart?token=${encodeURIComponent(token)}&minutes=${minutes}`),
  contractChart: (expiry, strike, type, minutes = 15) => op(`/contract-chart?expiry=${encodeURIComponent(expiry)}&strike=${encodeURIComponent(strike)}&type=${encodeURIComponent(type)}&minutes=${minutes}`),
  nextDay: () => op('/next-day'),
  nextDayRows: () => op('/next-day?rows=1'),
  nextDayTrades: () => op('/next-day?trades=1'),
  similar: (from, to) => op(`/similar${from && to ? `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` : ''}`),
  funnel: (expiry, stage) => {
    const q = new URLSearchParams();
    if (expiry) q.set('expiry', expiry);
    if (stage != null) q.set('stage', String(stage));
    return op(`/funnel${q.size ? `?${q}` : ''}`);
  },
  health: async () => {
    const res = await fetch('/api/health');
    return res.ok ? res.json() : null;
  },
};

const live = (path) => request('GET', path, undefined, '/api/live');

/** Phase 3: the live engine (strategies switched On), its signals and the live price. */
export const LiveService = {
  status: () => live('/status'),
  signals: (from) => live(`/signals${from ? `?from=${from}` : ''}`),
  quote: (token) => live(`/quote?token=${encodeURIComponent(token)}`),
  // Trading (PR D): 300W spreads from live signals.
  trading: () => request('GET', '/state', undefined, '/api/trading'),
  saveTradingSettings: (patch) => request('PUT', '/settings', patch, '/api/trading'),
  saveStrategyTrading: (id, patch) => request('PUT', `/strategies/${encodeURIComponent(id)}`, patch, '/api/trading'),
  positionAction: (id, what) => request('POST', `/positions/${encodeURIComponent(id)}/${what}`, undefined, '/api/trading'),
  // Triggers: what a spread trigger would trade now, and exit rules on an open spread.
  preview: ({ kind, bias, lots }) => request('GET', `/preview?kind=${kind}&bias=${bias}&lots=${lots}`, undefined, '/api/trading'),
  history: (days = 30) => request('GET', `/history?days=${days}`, undefined, '/api/trading'),
  setExits: (id, exits) => request('PUT', `/positions/${encodeURIComponent(id)}/exits`, { exits }, '/api/trading'),
};
