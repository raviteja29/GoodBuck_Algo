import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import StrategyService, { BacktestService } from '../../services/StrategyService';
import TradeChart from './TradeChart';
import SideReport from './SideReport';

const IST = 'Asia/Kolkata';
const fmtDateTime = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: IST, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms));
const fmtDate = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: IST, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(ms));
const fmtMonth = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: IST, month: 'short', year: '2-digit' }).format(new Date(ms));
const todayIST = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const monthsAgo = (ymd, n) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 10); };

const signed = (v, digits = 0) => {
  if (!Number.isFinite(v)) return '—';
  const s = Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${s}`;
};
// Fixed 2 decimals so prices line up in columns.
const price = (v) => (Number.isFinite(v) ? v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—');
const POSITION_LABEL = { 'above-both': 'Above both', between: 'Between', 'below-both': 'Below both' };
const pct = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—');
const tone = (v) => (v > 0 ? 'gb-pos' : v < 0 ? 'gb-neg' : '');

const EXIT_LABELS = {
  target: 'Target', stop: 'Stop', breakeven: 'Breakeven', 'stop loss': 'Stop', expiry: 'Expiry', reversal: 'Reversal',
  'intraday exit': 'Day close', 'end of test': 'Still open', 'red candle': 'Red candle',
  'expiry exit': 'Expiry',
};
const exitLabel = (reason) => EXIT_LABELS[reason] || 'Reversal';
// Weekly Levels names are "Mid Rising Long" -> "Mid · Rising Long"; Cross Pullback names already have a separator.
const setupLabel = (name = '') => (name.includes('·') ? name : name.replace(/^(\w+) /, '$1 · '));

function tradingWeekKey(ms) {
  // Group into Wed -> Tue trading weeks (IST) to align with weekly expiry cycles.
  const ist = new Date(ms + 330 * 60000);
  const dow = ist.getUTCDay(); // 0=Sun..3=Wed..6=Sat
  const back = (dow - 3 + 7) % 7;
  const wed = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - back));
  const tue = new Date(wed.getTime() + 6 * 86400000);
  const key = wed.toISOString().slice(0, 10);
  const fmt = (d) => new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(d);
  return { key, label: `${fmt(wed)} – ${fmt(tue)} ${tue.getUTCFullYear()}` };
}

function groupTradesByWeek(trades = []) {
  const map = new Map();
  for (const t of trades) {
    const { key, label } = tradingWeekKey(t.entryTs);
    let g = map.get(key);
    if (!g) {
      g = { key, label, trades: [], wins: 0, losses: 0, net: 0 };
      map.set(key, g);
    }
    g.trades.push(t);
    if (t.points > 0) g.wins += 1;
    else if (t.points < 0) g.losses += 1;
    g.net += t.points;
  }
  return [...map.values()];
}

function computeStressStats(trades = []) {
  if (!trades.length) return null;
  const total = trades.reduce((a, t) => a + t.points, 0);
  const byBest = [...trades].sort((a, b) => b.points - a.points);
  const byWorst = [...trades].sort((a, b) => a.points - b.points);
  const top1 = byBest[0]?.points ?? 0;
  const top3 = byBest.slice(0, 3).reduce((a, t) => a + Math.max(0, t.points), 0);
  const top5 = byBest.slice(0, 5).reduce((a, t) => a + Math.max(0, t.points), 0);
  const worst1 = byWorst[0]?.points ?? 0;
  const worst3 = byWorst.slice(0, 3).reduce((a, t) => a + Math.min(0, t.points), 0);
  let maxLossStreak = 0;
  let curStreak = 0;
  let curStreakPts = 0;
  let worstStreakPts = 0;
  for (const t of trades) {
    if (t.points < 0) {
      curStreak += 1;
      curStreakPts += t.points;
      if (curStreak > maxLossStreak) maxLossStreak = curStreak;
      if (curStreakPts < worstStreakPts) worstStreakPts = curStreakPts;
    } else {
      curStreak = 0;
      curStreakPts = 0;
    }
  }
  return {
    total,
    top1,
    top3,
    top5,
    exTop3: total - top3,
    exTop5: total - top5,
    top3Share: total > 0 ? top3 / total : null,
    top5Share: total > 0 ? top5 / total : null,
    worst1,
    worst3,
    maxLossStreak,
    worstStreakPts,
  };
}

function computeSpreadRisk(trades = [], width = 100, credit = 30) {
  const spreadTrades = trades.filter((t) => t.shortStrike != null);
  if (!spreadTrades.length || width <= 0) return null;
  let netPts = 0;
  let maxCreditCount = 0;
  let maxLossCount = 0;
  let peak = 0;
  let maxDd = 0;
  const maxLossPerTrade = credit - width;
  for (const t of spreadTrades) {
    const intrinsic = t.side === 'short'
      ? Math.min(width, Math.max(0, t.exitPrice - t.shortStrike))
      : Math.min(width, Math.max(0, t.shortStrike - t.exitPrice));
    const pnl = credit - intrinsic;
    netPts += pnl;
    if (intrinsic === 0) maxCreditCount += 1;
    if (intrinsic >= width) maxLossCount += 1;
    if (netPts > peak) peak = netPts;
    if (peak - netPts > maxDd) maxDd = peak - netPts;
  }
  return {
    count: spreadTrades.length,
    netPts,
    maxDd,
    maxCreditCount,
    maxLossCount,
    maxLossPerTrade,
    worthlessRate: maxCreditCount / spreadTrades.length,
    maxLossRate: maxLossCount / spreadTrades.length,
  };
}

const PERIODS = [
  { id: '3m', label: 'Last 3 months', months: 3 },
  { id: '6m', label: 'Last 6 months', months: 6 },
  { id: '12m', label: 'Last 12 months', months: 12 },
  { id: '24m', label: 'Last 2 years', months: 24 },
  { id: 'custom', label: 'Custom…' },
];

/** Cumulative points after each trade. One series, zero baseline, crosshair + tooltip on hover. */
function EquityChart({ equity }) {
  const wrap = useRef(null);
  const [hover, setHover] = useState(null);
  const W = 1000, H = 240, PAD = 12;

  const geo = useMemo(() => {
    if (!equity?.length) return null;
    const pts = [{ ts: equity[0].ts, equity: 0 }, ...equity];
    const ys = pts.map((p) => p.equity);
    const min = Math.min(0, ...ys), max = Math.max(0, ...ys);
    const span = max - min || 1;
    const x = (i) => (i / (pts.length - 1)) * W;
    const y = (v) => PAD + (1 - (v - min) / span) * (H - 2 * PAD);
    const line = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.equity).toFixed(1)}`).join(' ');
    return { pts, min, max, x, y, line, zeroY: y(0) };
  }, [equity]);

  if (!geo) return <div className="gb-chart-empty">No trades in this period.</div>;

  const onMove = (e) => {
    const r = wrap.current.getBoundingClientRect();
    const i = Math.round(((e.clientX - r.left) / r.width) * (geo.pts.length - 1));
    setHover(Math.max(1, Math.min(geo.pts.length - 1, i)));
  };

  const last = geo.pts[geo.pts.length - 1];
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => geo.pts[Math.round(f * (geo.pts.length - 1))]);
  const h = hover != null ? geo.pts[hover] : null;
  const hx = hover != null ? (geo.x(hover) / W) * 100 : 0;

  return (
    <div className="gb-chart">
      <div className="gb-chart-plot">
        <div className="gb-chart-y" aria-hidden="true">
          <span style={{ top: `${(geo.y(geo.max) / H) * 100}%` }}>{signed(geo.max)}</span>
          {geo.min < 0 && geo.max > 0 && Math.min(geo.zeroY - geo.y(geo.max), geo.y(geo.min) - geo.zeroY) > H * 0.1 && (
            <span style={{ top: `${(geo.zeroY / H) * 100}%` }}>0</span>
          )}
          <span style={{ top: `${(geo.y(geo.min) / H) * 100}%` }}>{signed(geo.min)}</span>
        </div>
        <div
          className="gb-chart-area"
          ref={wrap}
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
        >
          <svg
            role="img"
            aria-label={`Equity curve over ${equity.length} trades, ending at ${signed(last.equity)} points. Lowest ${signed(geo.min)}, highest ${signed(geo.max)}.`}
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
          >
            <line x1="0" x2={W} y1={geo.zeroY} y2={geo.zeroY} stroke="#48484A" strokeWidth="1" strokeDasharray="4 6" vectorEffect="non-scaling-stroke" />
            <polygon points={`0,${geo.zeroY} ${geo.line} ${W},${geo.zeroY}`} fill="#0A84FF" fillOpacity="0.10" />
            <polyline points={geo.line} fill="none" stroke="#0A84FF" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          </svg>
          {h && (
            <>
              <span className="gb-crosshair" style={{ left: `${hx}%` }} />
              <span className="gb-chart-dot" style={{ left: `${hx}%`, top: `${(geo.y(h.equity) / H) * 100}%` }} />
              <div className={`gb-tooltip${hx > 70 ? ' left' : ''}`} style={{ left: `${hx}%` }} role="status">
                <b>{signed(h.equity, 1)} pts</b>
                <span>after trade {hover} · {fmtDate(h.ts)}</span>
              </div>
            </>
          )}
        </div>
      </div>
      <div className="gb-chart-x" aria-hidden="true">
        {ticks.map((t, i) => <span key={i}>{fmtMonth(t.ts)}</span>)}
      </div>
    </div>
  );
}

const BacktestPage = ({ initialStrategyId, autoRun = false, onAutoRunStarted, onEditStrategy }) => {
  const [strategies, setStrategies] = useState(null);
  const [strategyId, setStrategyId] = useState(initialStrategyId || '');
  const [period, setPeriod] = useState('12m');
  const [custom, setCustom] = useState({ from: monthsAgo(todayIST(), 12), to: todayIST() });
  const [running, setRunning] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [history, setHistory] = useState([]);
  const [showAll, setShowAll] = useState(false);
  const [openWeeks, setOpenWeeks] = useState({});
  const [selected, setSelected] = useState(null);
  const [spreadWidth, setSpreadWidth] = useState(100);
  const [spreadCredit, setSpreadCredit] = useState(30); // entryTs of the trade shown on the chart

  useEffect(() => {
    StrategyService.list()
      .then((list) => {
        setStrategies(list);
        setStrategyId((id) => (id && list.some((s) => s.id === id) ? id : list[0]?.id || ''));
      })
      .catch((e) => { setError(e.message); setStrategies([]); });
  }, []);

  const strategy = strategies?.find((s) => s.id === strategyId) || null;

  const loadHistory = useCallback(async (id, openLatest) => {
    if (!id) return;
    try {
      const list = await BacktestService.list(id);
      setHistory(list);
      const latest = list.find((b) => b.status === 'done');
      if (openLatest) setResult(latest ? await BacktestService.get(latest.id) : null);
    } catch (e) { setError(e.message); }
  }, []);

  useEffect(() => { setResult(null); setShowAll(false); setSelected(null); loadHistory(strategyId, true); }, [strategyId, loadHistory]);

  const range = useMemo(() => {
    if (period === 'custom') return custom;
    const to = todayIST();
    return { from: monthsAgo(to, PERIODS.find((p) => p.id === period).months), to };
  }, [period, custom]);

  const run = async () => {
    setRunning(true);
    setError(null);
    try {
      const r = await BacktestService.run(strategyId, range.from, range.to);
      setResult(r);
      setShowAll(false);
      setSelected(null);
      loadHistory(strategyId, false);
    } catch (e) {
      setError(e.message);
    } finally {
      setRunning(false);
    }
  };

  // "Save & Backtest" from the builder lands here with autoRun: start once the strategy is loaded.
  const autoRunDone = useRef(false);
  useEffect(() => {
    if (!autoRun || autoRunDone.current || !strategy || strategy.id !== initialStrategyId) return;
    autoRunDone.current = true;
    onAutoRunStarted?.();
    run();
  });

  const open = async (id) => {
    setError(null);
    try { setResult(await BacktestService.get(id)); setShowAll(false); setSelected(null); } catch (e) { setError(e.message); }
  };

  const remove = async (id) => {
    if (!window.confirm('Delete this backtest run?')) return;
    try {
      await BacktestService.remove(id);
      if (result?.id === id) setResult(null);
      loadHistory(strategyId, false);
    } catch (e) { setError(e.message); }
  };

  const stale = result && strategy && JSON.stringify(result.config) !== JSON.stringify(strategy.config);
  const m = result?.metrics;
  const trades = useMemo(() => (result?.trades ? [...result.trades].reverse() : []), [result]);
  const visible = showAll ? trades : trades.slice(0, 25);
  const selectedTrade = trades.find((t) => t.entryTs === selected) || trades[0] || null;
  const maLabel = result?.trades?.find((t) => t.overlay)?.overlay.label || null;
  const maPos = Boolean(result?.trades?.some((t) => t.overlay?.entryPosition));
  const lineNames = result?.info?.overlaySummary?.[0]?.lines || 'the trend lines';
  const tradeCols = 6 + (maLabel ? 1 : 0);
  const summary = useMemo(() => (result?.summary ? [...result.summary].sort((a, b) => b.points - a.points) : []), [result]);
  const weeks = useMemo(() => groupTradesByWeek(trades), [trades]);
  const visibleWeeks = showAll ? weeks : weeks.slice(0, 15);
  const hasStrikes = useMemo(() => trades.some((t) => t.spreadLegs || t.shortStrike != null), [trades]);
  const isWeekOpen = (key, idx) => (openWeeks[key] != null ? openWeeks[key] : idx === 0);
  const toggleWeek = (key, idx) => setOpenWeeks((prev) => ({ ...prev, [key]: !(prev[key] != null ? prev[key] : idx === 0) }));
  const toggleAllWeeks = (expand) => {
    const next = {};
    visibleWeeks.forEach((w) => { next[w.key] = expand; });
    setOpenWeeks(next);
  };
  const stress = useMemo(() => computeStressStats(result?.trades || []), [result]);
  const spreadRisk = useMemo(
    () => computeSpreadRisk(result?.trades || [], Number(spreadWidth) || 0, Number(spreadCredit) || 0),
    [result, spreadWidth, spreadCredit],
  );

  const subtitle = result
    ? `Same engine as live signals · ${fmtDate(Date.parse(result.from))} – ${fmtDate(Date.parse(result.to))}${result.info.windows ? ` · ${result.info.windows} weeks${result.info.skipped.length ? `, ${result.info.skipped.length} skipped` : ''}` : ''}${result.info.setups != null ? ` · ${result.info.setups} crosses` : ''} · ${(result.info.totalMs / 1000).toFixed(1)} s`
    : 'Same engine as live signals. Candles are cached, so reruns take seconds.';

  return (
    <>
      <div className="gb-page-head">
        <div>
          <h1 className="gb-title">Backtest</h1>
          <p className="gb-subtitle">{subtitle}</p>
        </div>
        <form className="gb-bt-form" onSubmit={(e) => { e.preventDefault(); run(); }}>
          <label className="gb-field">
            <span>Strategy</span>
            <select value={strategyId} onChange={(e) => setStrategyId(e.target.value)} disabled={!strategies?.length || running}>
              {strategies?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
          <label className="gb-field">
            <span>Period</span>
            <select value={period} onChange={(e) => setPeriod(e.target.value)} disabled={running}>
              {PERIODS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          {period === 'custom' && (
            <>
              <label className="gb-field"><span>From</span><input type="date" value={custom.from} max={custom.to} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} /></label>
              <label className="gb-field"><span>To</span><input type="date" value={custom.to} max={todayIST()} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} /></label>
            </>
          )}
          <button type="submit" className="gb-btn gb-btn-primary" disabled={running || !strategyId}>{running ? 'Running…' : 'Run'}</button>
        </form>
      </div>

      {running && (
        <div className="gb-note gb-note-info" role="status">
          <b>Running {strategy?.name}</b>
          <span>The first run for a new instrument or date range downloads candles from Kite, which can take up to a minute for long ranges. After that it's cached.</span>
        </div>
      )}
      {error && <div className="gb-note gb-note-error" role="alert">{error}</div>}
      {stale && (
        <div className="gb-note gb-note-warn">
          <b>The strategy's rules changed after this backtest</b>
          <span>These numbers describe the old rules. Run it again to test the current ones.</span>
        </div>
      )}

      {strategies?.length === 0 && (
        <div className="gb-card gb-empty"><p>Create a strategy first.</p></div>
      )}

      {!result && !running && strategy && (
        <div className="gb-card gb-empty">
          <p>No backtest for {strategy.name} yet.</p>
          <p className="gb-muted">{strategy.summary}</p>
        </div>
      )}

      {result && (
        <>
          <section className="gb-card gb-hero" aria-label="Result">
            <div className="gb-hero-head">
              <div>
                <span className="gb-stat-label">Net result</span>
                <strong className={`gb-hero-value ${tone(m.points)}`}>{signed(m.points)} pts</strong>
              </div>
              <span className="gb-muted">{result.strategyName} · {result.info.candles.toLocaleString('en-IN')} candles</span>
            </div>
            <EquityChart equity={result.equity} />
            <div className="gb-metrics">
              <div><span>Trades</span><b>{m.trades}</b></div>
              <div><span>Win rate</span><b>{pct(m.winRate)}</b></div>
              <div><span>Profit factor</span><b>{m.profitFactor == null ? (m.trades ? '∞' : '—') : m.profitFactor.toFixed(2)}</b></div>
              <div><span>Avg win / loss</span><b>{signed(m.avgWin)} / {signed(m.avgLoss)}</b></div>
              <div><span>Max drawdown</span><b className={m.maxDrawdown ? 'gb-neg' : ''}>{m.maxDrawdown ? signed(-m.maxDrawdown) : '0'}</b></div>
            </div>
          </section>

          <SideReport trades={result.trades} risk={result.config?.risk} />

          {selectedTrade && (
            <section aria-labelledby="tchart" className="gb-section">
              <div className="gb-section-head">
                <h2 id="tchart" className="gb-h2">Trade on the chart</h2>
                <span className="gb-muted">Click a trade below to see it here</span>
              </div>
              <TradeChart backtestId={result.id} trade={selectedTrade} />
            </section>
          )}

          <div className="gb-bt-grid">
            <section aria-labelledby="bysetup" className="gb-section gb-bt-setups">
              <h2 id="bysetup" className="gb-h2">By setup</h2>
              <div className="gb-card gb-table-wrap">
                <table className="gb-table">
                  <thead><tr><th>Setup</th><th>Trades</th><th>Win %</th><th>Net</th></tr></thead>
                  <tbody>
                    {summary.length === 0 && <tr><td colSpan="4" className="gb-muted">No trades</td></tr>}
                    {summary.map((s) => (
                      <tr key={s.setupKey}>
                        <td>{setupLabel(s.setupName)}</td>
                        <td>{s.trades}</td>
                        <td>{(s.winRate * 100).toFixed(1)}</td>
                        <td className={tone(s.points)}>{signed(s.points)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {result.info.overlaySummary?.length > 0 && (
                <>
                  <h2 id="bymaline" className="gb-h2" style={{ marginTop: 16 }}>By {result.info.overlaySummary[0].label} at entry{result.info.overlaySummary[0].lines ? ` vs ${result.info.overlaySummary[0].lines}` : ''}</h2>
                  <div className="gb-card gb-table-wrap">
                    <table className="gb-table" aria-labelledby="bymaline">
                      <thead><tr><th>At entry</th><th>Trades</th><th>Win %</th><th>Net</th></tr></thead>
                      <tbody>
                        {result.info.overlaySummary.map((g) => (
                          <tr key={g.key}>
                            <td>{g.name}</td>
                            <td>{g.trades}</td>
                            <td>{(g.winRate * 100).toFixed(1)}</td>
                            <td className={tone(g.points)}>{signed(g.points)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="gb-muted" style={{ margin: 0 }}>Analysis only — the line doesn't change any trade. Use it to judge whether it would make a good filter.</p>
                </>
              )}
            </section>

            <section aria-labelledby="trades" className="gb-section gb-bt-trades">
              <div className="gb-section-head">
                <h2 id="trades" className="gb-h2">Trades by week</h2>
                <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
                  {weeks.length > 0 && (
                    <button type="button" className="gb-link-btn" onClick={() => toggleAllWeeks(!visibleWeeks.every((w, i) => isWeekOpen(w.key, i)))}>
                      {visibleWeeks.every((w, i) => isWeekOpen(w.key, i)) ? 'Collapse all' : 'Expand all'}
                    </button>
                  )}
                  {trades.length > 0 && <button type="button" className="gb-link-btn" onClick={() => BacktestService.downloadCsv(result.id).catch((e) => setError(e.message))}>Export CSV</button>}
                </div>
              </div>
              {visibleWeeks.length === 0 && (
                <div className="gb-card" style={{ padding: 16 }}><span className="gb-muted">No trades in this period</span></div>
              )}
              <div className="gb-week-list">
                {visibleWeeks.map((w, idx) => {
                  const expanded = isWeekOpen(w.key, idx);
                  return (
                    <div key={w.key} className="gb-card gb-week-card">
                      <button
                        type="button"
                        className="gb-week-head"
                        aria-expanded={expanded}
                        onClick={() => toggleWeek(w.key, idx)}
                      >
                        <span className="gb-week-title">
                          <span className="gb-week-caret">{expanded ? '▾' : '▸'}</span>
                          <strong>{w.label}</strong>
                          <span className="gb-muted">{w.trades.length} trade{w.trades.length === 1 ? '' : 's'} · {w.wins}W / {w.losses}L</span>
                        </span>
                        <b className={tone(w.net)}>{signed(w.net, 1)} pts</b>
                      </button>
                      {expanded && (
                        <div className="gb-table-wrap" style={{ borderTop: '1px solid var(--gb-separator)' }}>
                          <table className="gb-table">
                            <thead>
                              <tr>
                                <th>Entry</th>
                                <th className="gb-l">Setup</th>
                                {hasStrikes && <th className="gb-l">Credit Spread Strikes</th>}
                                <th className="gb-hide-sm">In</th>
                                <th className="gb-hide-sm">Out</th>
                                <th className="gb-l">Exit</th>
                                {maLabel && <th className="gb-hide-sm">{maLabel}</th>}
                                <th>Pts</th>
                              </tr>
                            </thead>
                            <tbody>
                              {w.trades.map((t) => (
                                <tr
                                  key={`${t.entryTs}-${t.setupKey}`}
                                  className={`gb-tr-click${selectedTrade?.entryTs === t.entryTs ? ' sel' : ''}`}
                                  onClick={() => { setSelected(t.entryTs); document.getElementById('tchart')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }}
                                  tabIndex={0}
                                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelected(t.entryTs); } }}
                                  aria-selected={selectedTrade?.entryTs === t.entryTs}
                                >
                                  <td>{fmtDateTime(t.entryTs)}</td>
                                  <td className="gb-l">
                                    {setupLabel(t.setupName)}
                                    {t.sizeMult != null && t.sizeMult !== 1 && <span className="gb-muted"> · {t.sizeMult}×</span>}
                                  </td>
                                  {hasStrikes && (
                                    <td className="gb-l" title={t.stop != null ? `SL ${price(t.stop)}${t.target != null ? ` · Target ${price(t.target)}` : ''}` : ''}>
                                      {t.spreadLegs || (t.shortStrike != null ? `Sell ${t.shortStrike} ${t.side === 'short' ? 'CE' : 'PE'}` : '—')}
                                      {t.instrumentUsed && t.instrumentUsed !== 'Index / Futures' && <span className="gb-muted"> · {t.instrumentUsed}</span>}
                                    </td>
                                  )}
                                  <td className="gb-hide-sm">{price(t.entryPrice)}</td>
                                  <td className="gb-hide-sm">{price(t.exitPrice)}</td>
                                  <td className="gb-l" title={t.legs.length > 1 ? `${t.legs.length} legs (reversed)` : t.exitReason}>
                                    {exitLabel(t.exitReason)}{t.legs.length > 1 && <span className="gb-muted gb-legs"> · {t.legs.length} legs</span>}
                                  </td>
                                  {maLabel && (
                                    <td className="gb-hide-sm gb-ma-cell" title={t.overlay?.entryPosition ? `At entry: ${maLabel} ${price(t.overlay.atEntry)}, ${lineNames.split(' & ')[0]} ${price(t.overlay.fastAtEntry)}, slow line ${price(t.overlay.slowAtEntry)}` : ''}>
                                      {t.overlay ? (
                                        <>
                                          {maPos && <span>{POSITION_LABEL[t.overlay.entryPosition] || '—'}</span>}
                                          <span className="gb-muted">{price(t.overlay.atEntry)}</span>
                                        </>
                                      ) : '—'}
                                    </td>
                                  )}
                                  <td className={tone(t.points)}>{signed(t.points, 1)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              {weeks.length > 15 && (
                <button type="button" className="gb-link-btn" style={{ marginTop: 8 }} onClick={() => setShowAll((v) => !v)}>
                  {showAll ? 'Show latest 15 weeks' : `Show all ${weeks.length} weeks (${trades.length} trades)`}
                </button>
              )}
            </section>
          </div>

          {stress && (
            <section aria-labelledby="stress" className="gb-section">
              <div className="gb-section-head">
                <h2 id="stress" className="gb-h2">Stress test &amp; option P&amp;L risk</h2>
                <span className="gb-muted">Outlier concentration and 1:1 credit-spread payoff at exit</span>
              </div>
              <div className="gb-card" style={{ padding: 16 }}>
                <div className="gb-metrics">
                  <div><span>Top 1 / Top 3 / Top 5 winners</span><b>{signed(stress.top1)} / {signed(stress.top3)} / {signed(stress.top5)}</b></div>
                  <div><span>Top 3 / Top 5 share of net</span><b>{stress.top3Share == null ? '—' : pct(stress.top3Share)} / {stress.top5Share == null ? '—' : pct(stress.top5Share)}</b></div>
                  <div><span>Net ex-Top 3 / ex-Top 5</span><b className={tone(stress.exTop3)}>{signed(stress.exTop3)} / {signed(stress.exTop5)}</b></div>
                  <div><span>Worst 1 / Worst 3 losers</span><b className="gb-neg">{signed(stress.worst1)} / {signed(stress.worst3)}</b></div>
                  <div><span>Max loss streak</span><b className="gb-neg">{stress.maxLossStreak} trades ({signed(stress.worstStreakPts)})</b></div>
                </div>
                {spreadRisk && (
                  <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--gb-border, rgba(255,255,255,0.08))' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', marginBottom: 10 }}>
                      <strong style={{ fontSize: 13 }}>Credit spread check (Sell nearest 50 strike)</strong>
                      <label className="gb-muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        Wing width
                        <input type="number" min="50" max="500" step="50" value={spreadWidth} onChange={(e) => setSpreadWidth(e.target.value)} style={{ width: 68 }} />
                      </label>
                      <label className="gb-muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        Assumed credit
                        <input type="number" min="5" max="200" step="5" value={spreadCredit} onChange={(e) => setSpreadCredit(e.target.value)} style={{ width: 64 }} />
                      </label>
                    </div>
                    <div className="gb-metrics">
                      <div><span>Est. spread net</span><b className={tone(spreadRisk.netPts)}>{signed(spreadRisk.netPts)} pts</b></div>
                      <div><span>Spread max drawdown</span><b className={spreadRisk.maxDd ? 'gb-neg' : ''}>{spreadRisk.maxDd ? signed(-spreadRisk.maxDd) : '0'} pts</b></div>
                      <div><span>Worthless (full credit)</span><b>{spreadRisk.maxCreditCount}/{spreadRisk.count} ({pct(spreadRisk.worthlessRate)})</b></div>
                      <div><span>Max-loss hits</span><b className={spreadRisk.maxLossCount ? 'gb-neg' : ''}>{spreadRisk.maxLossCount}/{spreadRisk.count} ({pct(spreadRisk.maxLossRate)})</b></div>
                      <div><span>Max risk / trade</span><b className="gb-neg">{signed(spreadRisk.maxLossPerTrade)} pts</b></div>
                    </div>
                    <p className="gb-muted" style={{ margin: '8px 0 0', fontSize: 12 }}>
                      Assumes 1:1 GIFT NIFTY = NIFTY at trade exit against <code>shortStrike</code>; mid-week stop exits use intrinsic value at exit rather than live option theta/IV.
                    </p>
                  </div>
                )}
              </div>
            </section>
          )}

          {result.info.skipped.length > 0 && (
            <details className="gb-details">
              <summary>{result.info.skipped.length} week{result.info.skipped.length === 1 ? '' : 's'} skipped (no data)</summary>
              <ul>
                {result.info.skipped.map((s) => <li key={s.baseStart}>Base week from {s.baseStart}, expiry {s.expiryDate}: {s.reason}</li>)}
              </ul>
            </details>
          )}
        </>
      )}

      {history.length > 0 && (
        <section aria-labelledby="runs" className="gb-section">
          <div className="gb-section-head">
            <h2 id="runs" className="gb-h2">Earlier runs</h2>
            {strategy && <button type="button" className="gb-link-btn" onClick={() => onEditStrategy(strategy.id)}>Edit strategy</button>}
          </div>
          <div className="gb-list">
            {history.map((b, i) => (
              <React.Fragment key={b.id}>
                {i > 0 && <div className="gb-sep" />}
                <div className={`gb-run${result?.id === b.id ? ' current' : ''}`}>
                  <button type="button" className="gb-run-main" onClick={() => open(b.id)} disabled={b.status !== 'done'}>
                    <span>{b.from} → {b.to}</span>
                    <span className="gb-muted">
                      {b.status === 'done'
                        ? `${b.metrics.trades} trades · ${pct(b.metrics.winRate)} · run ${fmtDateTime(b.createdAt)}`
                        : b.status === 'failed' ? `Failed: ${b.error}` : 'Running…'}
                    </span>
                  </button>
                  {b.status === 'done' && <b className={tone(b.metrics.points)}>{signed(b.metrics.points)} pts</b>}
                  <button type="button" className="gb-link-btn gb-run-delete" onClick={() => remove(b.id)} aria-label={`Delete run ${b.from} to ${b.to}`}>Delete</button>
                </div>
              </React.Fragment>
            ))}
          </div>
        </section>
      )}
    </>
  );
};

export default BacktestPage;
