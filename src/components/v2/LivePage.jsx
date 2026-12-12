import React, { useCallback, useEffect, useMemo, useState } from 'react';
import StrategyService, { LiveService, OptionsService } from '../../services/StrategyService';
import CandleChart from './CandleChart';
import LiveTrading, { StrategyTradingControls } from './LiveTrading';
import '../../styles/live.css';

// Phase 3 Live screen: strategies switched On run on the server (same rules as the
// backtest); this page shows what they are doing, the signals they sent, and a
// GIFT NIFTY chart whose last candle moves with every live price.

const GIFT = 291849;
const IST = 330 * 60000;
const Q_MS = 15 * 60000;
const SIDE = { short: 'Short', long: 'Long' };
const STAGE = { touch: 'Touch', confirmed: 'Confirmed', exit: 'Exit', system: 'System' };
const num = (v) => (Number.isFinite(v) ? v.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '—');
const pts = (v) => (Number.isFinite(v) ? `${v > 0 ? '+' : ''}${v.toLocaleString('en-IN', { maximumFractionDigits: 1 })} pts` : '');
const fmtTime = (ms, withSec = false) => new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit', ...(withSec ? { second: '2-digit' } : {}),
}).format(new Date(ms));
const fmtWhen = (ms) => new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', hour12: false, weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
}).format(new Date(ms));
const istDay = (ms) => new Date(ms + IST).toISOString().slice(0, 10);

/** Saved candles + the 15m candles built from live ticks → bars whose last one is still forming. */
function mergeLive(bars, quoteBars, minutes) {
  if (!bars?.length) return bars;
  const ms = minutes * 60000;
  const bucket = (t) => Math.floor((t + IST) / ms) * ms - IST;
  const out = bars.slice();
  for (const q of quoteBars || []) {
    const b = bucket(q.ts);
    const last = out[out.length - 1];
    if (b < last.t) continue; // already in the saved candles
    if (b === last.t) out[out.length - 1] = { ...last, h: Math.max(last.h, q.high), l: Math.min(last.l, q.low), c: q.close };
    else out.push({ t: b, o: q.open, h: q.high, l: q.low, c: q.close, v: 0 });
  }
  return out;
}

/** One line describing what a running strategy is doing right now. */
function phaseText(live) {
  if (!live) return null;
  if (live.error) return { tone: live.error === 'Waiting for Kite login' ? 'warn' : 'error', text: live.error };
  const st = live.state;
  if (!st) return { tone: 'muted', text: 'Starting…' };
  if (st.phase === 'no-data') return { tone: 'warn', text: 'No candles yet' };
  if (st.phase === 'in-trade') {
    return {
      tone: 'trade',
      text: st.open.map((t) => `In ${t.side} from ${num(t.entry)} · SL ${num(t.stop)}${Number.isFinite(t.target) ? ` · Target ${num(t.target)}` : ''} · ${pts(t.points)} at last close`).join('  |  '),
    };
  }
  if (st.phase === 'armed') {
    const a = st.armed;
    return { tone: 'armed', text: `${SIDE[a.side]} level ${num(a.touch)} · SL ${num(a.stop)}${Number.isFinite(a.target) ? ` · Target ${num(a.target)}` : ''} · ${a.firstPending ? 'trade when price returns in trading hours' : 're-entry on touch'}` };
  }
  if (st.phase === 'waiting-touch') {
    const p = st.pending;
    const w = live.watch?.find((x) => x.kind === 'first-touch');
    return { tone: 'armed', text: `${SIDE[p.side]} setup since ${fmtWhen(p.crossTs)} · SL ${num(p.stop)} · ${w ? `touch level this candle ${num(w.price)}` : 'waiting for the fast line to slope the right way'}` };
  }
  return { tone: 'muted', text: 'Waiting for the next cross' };
}

const WATCH_STYLE = {
  'first-touch': { color: '#64D2FF', title: 'Touch' },
  'first-entry': { color: '#64D2FF', title: 'Entry' },
  're-entry': { color: '#64D2FF', title: 'Re-entry' },
  stop: { color: '#FF453A', title: 'SL' },
  'red-candle': { color: '#FF9F0A', title: 'Red-candle exit' },
  target: { color: '#30D158', title: 'Target' },
};

function StrategyRow({ s, selected, onSelect, onToggle, busy, prefs, onTradingSaved, onError }) {
  const on = s.status === 'active';
  const phase = on ? phaseText(s.live) : null;
  return (
    <div className={`gb-live-row${selected ? ' is-selected' : ''}`}>
      <div className="gb-live-row-top">
      <button type="button" className="gb-live-main" onClick={() => onSelect(s.id)} aria-pressed={selected} disabled={!on}>
        <span className="gb-live-name">
          <span className={`gb-live-dot${on ? (s.live?.error ? ' is-warn' : ' is-on') : ''}`} aria-hidden="true" />
          {s.name}
        </span>
        <span className="gb-muted gb-live-summary">{s.summary}</span>
        {phase && <span className={`gb-live-phase is-${phase.tone}`}>{phase.text}</span>}
        {!s.supported && <span className="gb-muted gb-live-summary">Live runs support Cross Pullback strategies only.</span>}
      </button>

      <label className="gb-switch-label">
        {on ? 'On' : 'Off'}
        <input
          type="checkbox"
          role="switch"
          checked={on}
          disabled={busy || !s.supported}
          onChange={() => onToggle(s)}
          aria-label={`Run ${s.name} live`}
        />
      </label>
      </div>
      {on && s.supported && <StrategyTradingControls s={s} prefs={prefs} onSaved={onTradingSaved} onError={onError} />}
    </div>
  );
}

export default function LivePage() {
  const [status, setStatus] = useState(null);
  const [signals, setSignals] = useState(null);
  const [quote, setQuote] = useState(null);
  const [chart, setChart] = useState(null);
  const [minutes, setMinutes] = useState(15);
  const [selectedId, setSelectedId] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  const loadStatus = useCallback(() => LiveService.status().then((d) => { setStatus(d); setError(null); }).catch((e) => setError(e.message)), []);
  const [trading, setTrading] = useState(null);
  const loadTrading = useCallback(() => LiveService.trading().then(setTrading).catch(() => {}), []);
  useEffect(() => {
    loadTrading();
    const t = setInterval(() => document.visibilityState === 'visible' && loadTrading(), 3000);
    return () => clearInterval(t);
  }, [loadTrading]);
  const loadSignals = useCallback(() => LiveService.signals(Date.now() - 7 * 86400000).then((d) => setSignals(d.signals)).catch(() => {}), []);

  // Status every 5 s, signals every 10 s, the live price every second, saved candles every minute.
  useEffect(() => {
    const visible = () => document.visibilityState === 'visible';
    loadStatus(); loadSignals();
    const a = setInterval(() => visible() && loadStatus(), 5000);
    const b = setInterval(() => visible() && loadSignals(), 10000);
    return () => { clearInterval(a); clearInterval(b); };
  }, [loadStatus, loadSignals]);
  useEffect(() => {
    let alive = true;
    const load = () => document.visibilityState === 'visible' && LiveService.quote(GIFT).then((q) => alive && setQuote(q)).catch(() => {});
    load();
    const t = setInterval(load, 1000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  useEffect(() => {
    let alive = true;
    const load = () => OptionsService.chart(GIFT, minutes).then((d) => alive && setChart(d)).catch((e) => alive && setError(e.message));
    load();
    const t = setInterval(() => document.visibilityState === 'visible' && load(), 60000);
    return () => { alive = false; clearInterval(t); };
  }, [minutes]);

  const strategies = useMemo(() => status?.strategies || [], [status]);
  const running = strategies.filter((s) => s.status === 'active');
  const selected = running.find((s) => s.id === selectedId) || running[0] || null;

  const toggle = async (s) => {
    const on = s.status !== 'active';
    if (on && !window.confirm(`Run “${s.name}” live?\n\nIt will send touch and confirmed alerts to Telegram and desktop. Trading stays at “Alerts only” until you choose Confirm or Auto.`)) return;
    setBusy(s.id);
    try {
      await StrategyService.update(s.id, { status: on ? 'active' : 'paused' });
      await loadStatus();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  const bars = useMemo(() => mergeLive(chart?.bars, quote?.bars, chart?.minutes || minutes), [chart, quote, minutes]);
  const lines = useMemo(() => (selected?.live?.watch || []).map((w) => ({ price: w.price, ...WATCH_STYLE[w.kind], title: `${WATCH_STYLE[w.kind]?.title || w.kind} ${w.side}` })), [selected]);
  const markers = useMemo(() => (signals || [])
    .filter((g) => g.strategyId === selected?.id && g.stage !== 'touch' && g.kind !== 'cross')
    .map((g) => {
      const entry = g.kind === 'entry';
      const up = entry ? g.side === 'long' : g.side === 'short';
      return { t: entry ? g.entryTs ?? g.ts : g.ts - 15 * 60000, text: entry ? `${SIDE[g.side]} ${num(g.price)}` : `Exit ${num(g.price)}`, color: entry ? '#64D2FF' : '#FF9F0A', position: up ? 'belowBar' : 'aboveBar', shape: entry ? (up ? 'arrowUp' : 'arrowDown') : 'circle' };
    }), [signals, selected]);

  const feed = status?.feed;
  const lastTick = quote?.ts;
  const fresh = lastTick && Date.now() - lastTick < 60000;
  const forming = quote?.bars?.at(-1);
  const today = istDay(Date.now());
  const todays = (signals || []).filter((g) => istDay(g.ts) === today);
  const older = (signals || []).filter((g) => istDay(g.ts) !== today);
  const nameOf = (id) => strategies.find((s) => s.id === id)?.name || 'Deleted strategy';

  return (
    <>
      <div className="gb-page-head">
        <div>
          <h1 className="gb-title">Live</h1>
          <p className="gb-subtitle">Strategies switched On run on the server with the same rules as the backtest. A touch alert goes out on the first live price at a level; the confirmed alert follows when the candle closes. Each strategy can also trade its signals as a NIFTY 300W spread: Confirm asks first, Auto places it.</p>
        </div>
      </div>

      {error && <div className="gb-note gb-note-error" role="alert">{error}</div>}
      {status && !status.loggedIn && <div className="gb-note gb-note-warn" role="status"><b>Kite is not logged in on the server.</b><span>Live prices and strategies resume after you log in with Kite.</span></div>}

      <section className="gb-card gb-live-quote" aria-label="GIFT NIFTY live price">
        <div>
          <div className="gb-stat-label">GIFT NIFTY</div>
          <div className="gb-live-ltp">{num(quote?.ltp)}</div>
        </div>
        <div className="gb-live-meta">
          <span className={`gb-live-dot${fresh ? ' is-on' : feed?.connected ? '' : ' is-warn'}`} aria-hidden="true" />
          {fresh ? `Live · ${fmtTime(lastTick, true)} IST` : feed?.connected ? 'Connected · no trades right now (market closed?)' : (feed?.error || 'Live prices not connected')}
          {forming && <span className="gb-muted"> · this 15m candle O {num(forming.open)} H {num(forming.high)} L {num(forming.low)}</span>}
        </div>
      </section>

      <section aria-labelledby="lv-strats" className="gb-section">
        <div className="gb-section-head"><h2 id="lv-strats" className="gb-h2">Strategies</h2><span className="gb-muted">{running.length} running</span></div>
        <div className="gb-list">
          {status === null && <div className="gb-empty"><p>Loading…</p></div>}
          {status && !strategies.length && <div className="gb-empty"><p>No strategies yet. Create one under Strategies.</p></div>}
          {strategies.map((s, i) => (
            <React.Fragment key={s.id}>
              {i > 0 && <div className="gb-sep" />}
              <StrategyRow s={s} selected={selected?.id === s.id} onSelect={setSelectedId} onToggle={toggle} busy={busy === s.id}
                prefs={trading?.strategies?.find((x) => x.id === s.id)} onTradingSaved={loadTrading} onError={setError} />
            </React.Fragment>
          ))}
        </div>
      </section>

      <LiveTrading state={trading} reload={loadTrading} names={nameOf} />

      <section aria-labelledby="lv-chart" className="gb-section">
        <div className="gb-section-head">
          <h2 id="lv-chart" className="gb-h2">GIFT NIFTY</h2>
          <span className="gb-muted">{selected ? `Levels of ${selected.name}` : 'Switch a strategy on to see its levels'}</span>
        </div>
        <div className="gb-card gb-live-chart">
          {bars?.length ? (
            <CandleChart
              bars={bars}
              minutes={chart.minutes}
              minMinutes={15}
              onMinutes={setMinutes}
              lines={lines}
              markers={markers}
              title="GIFT NIFTY"
              showVolume={false}
              height={460}
            />
          ) : <div className="gb-empty"><p>{chart === null ? 'Loading chart…' : 'No saved GIFT NIFTY candles yet.'}</p></div>}
        </div>
      </section>

      <section aria-labelledby="lv-signals" className="gb-section">
        <div className="gb-section-head"><h2 id="lv-signals" className="gb-h2">Signals</h2><span className="gb-muted">Last 7 days</span></div>
        <div className="gb-card gb-table-wrap">
          {signals === null ? <p className="gb-muted gb-live-pad">Loading…</p> : !signals.length ? (
            <p className="gb-muted gb-live-pad">No signals yet. They appear here, on Telegram and as desktop pop-ups when a running strategy has a setup, touch, entry or exit.</p>
          ) : (
            <table className="gb-table gb-live-table">
              <thead><tr><th scope="col">Time (IST)</th><th scope="col">Strategy</th><th scope="col">Stage</th><th scope="col">What happened</th></tr></thead>
              <tbody>
                {[...todays, ...older].map((g, i) => (
                  <tr key={g.id} className={i === todays.length && todays.length ? 'gb-live-daybreak' : ''}>
                    <td className="gb-live-nowrap">{istDay(g.ts) === today ? fmtTime(g.ts, g.stage === 'touch') : fmtWhen(g.ts)}</td>
                    <td>{g.strategyName || nameOf(g.strategyId)}</td>
                    <td><span className={`gb-live-stage is-${g.stage}`}>{STAGE[g.stage] || g.stage}</span></td>
                    <td>{g.text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </>
  );
}
