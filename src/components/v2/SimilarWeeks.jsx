import React, { useEffect, useState } from 'react';
import { OptionsService } from '../../services/StrategyService';
import CandleChart from './CandleChart';

const IST = 'Asia/Kolkata';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY = 86400000;
const fmt = (ms, opts) => new Intl.DateTimeFormat('en-IN', { timeZone: IST, ...opts }).format(new Date(ms));
// A stretch runs 06:00 → 06:00 IST, so its last day is the one before its end.
const wd = (day) => WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()];
const shortDay = (day) => `${wd(day)} ${day.slice(8, 10)}`;
const fmtExp = (ymd) => (ymd ? new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(`${ymd}T00:00:00Z`)) : '—');
const fmtRs = (v) => (Number.isFinite(v) ? `₹${Math.round(v * 10) / 10}` : '—');
const fmtPart = (v) => (v == null ? '—' : v);
const fmtDays = (days) => days.map(wd).join(' · ');
const fmtRange = (start, end, year = true) => `${fmt(start, { weekday: 'short', day: '2-digit', month: 'short' })} – ${fmt(end - DAY + 1, { weekday: 'short', day: '2-digit', month: 'short', ...(year ? { year: 'numeric' } : {}) })}`;

// Same indicator colors as the user's option chart: Yellow HMA 50, White HMA 130, Blue SMA 50
const OPT_CANDLE_INDICATORS = [
  { key: 'hma50', label: 'HMA 50', color: '#FFD60A' },
  { key: 'hma130', label: 'HMA 130', color: '#E5E5EA' },
  { key: 'sma50', label: 'SMA 50', color: '#0A84FF' },
];

/** Small chart: a matched run of trading days (% from baseline) with the chosen days over it, trading day by trading day. */
function MiniPath({ past, current, labels, label, height = 132 }) {
  const n = labels.length || 1;
  const W = 320, H = height, P = 6, AXIS = 14;
  const all = [...past, ...current].map((p) => p[1]);
  const lo = Math.min(0, ...all), hi = Math.max(0, ...all);
  const pad = (hi - lo) * 0.1 || 0.1;
  const y = (v) => P + ((hi + pad - v) / (hi - lo + 2 * pad)) * (H - AXIS - 2 * P);
  const x = (k) => (k / (n * 24)) * W;
  const days = labels;
  // Break the line over gaps (overnight) instead of drawing a straight bridge.
  const segments = (pts) => pts.reduce((out, p, i) => {
    if (!i || p[0] - pts[i - 1][0] > 6) out.push([]);
    out[out.length - 1].push(`${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`);
    return out;
  }, []).map((seg) => seg.join(' '));
  return (
    <svg className="gb-sim-svg" viewBox={`0 0 ${W} ${H}`} role="img"
      aria-label={`${label}: that stretch in grey, the chosen days in blue, as % moves from baseline`}>
      {days.map((d, i) => (
        <g key={i}>
          <line x1={x(i * 24)} x2={x(i * 24)} y1={0} y2={H - AXIS} stroke="var(--gb-separator)" strokeWidth="1" />
          <text x={x(i * 24 + 12)} y={H - 3} textAnchor="middle" fontSize={n > 6 ? 8 : 10} fill="var(--gb-text-3)">{d}</text>
        </g>
      ))}
      <line x1={0} x2={W} y1={y(0)} y2={y(0)} stroke="var(--gb-separator)" strokeDasharray="3 3" />
      {segments(past).map((p, i) => <polyline key={`p${i}`} points={p} fill="none" stroke="#A1A1A6" strokeWidth="2" />)}
      {segments(current).map((p, i) => <polyline key={`c${i}`} points={p} fill="none" stroke="#0A84FF" strokeWidth="2" />)}
    </svg>
  );
}

/**
 * Simple, clean option mini-chart in real Rupees (₹) with Price + HMA 50 + HMA 130 + SMA 50 laid directly on it.
 * `series` items: `[slotIndex, closeRs, hma50Rs, hma130Rs, sma50Rs]`.
 */
function OptionRibbonMini({ series = [], days = [], label }) {
  const n = days.length || 1;
  const W = 320, H = 104, P = 6, AXIS = 15, RIGHT = 38;
  const plotW = W - RIGHT;
  const vals = [];
  for (const pt of series) {
    for (let idx = 1; idx <= 4; idx += 1) {
      if (Number.isFinite(pt[idx])) vals.push(pt[idx]);
    }
  }
  const lo = vals.length ? Math.min(...vals) : 0;
  const hi = vals.length ? Math.max(...vals) : 100;
  const pad = (hi - lo) * 0.1 || 5;
  const y = (v) => P + ((hi + pad - v) / (hi - lo + 2 * pad)) * (H - AXIS - 2 * P);
  const x = (k) => (k / (n * 24)) * plotW;

  const lineSegments = (colIdx) => {
    const pts = series.filter((p) => Number.isFinite(p[colIdx]));
    return pts.reduce((out, p, i) => {
      if (!i || p[0] - pts[i - 1][0] > 6) out.push([]);
      out[out.length - 1].push(`${x(p[0]).toFixed(1)},${y(p[colIdx]).toFixed(1)}`);
      return out;
    }, []).map((seg) => seg.join(' '));
  };

  return (
    <svg className="gb-sim-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
      {days.map((d, i) => (
        <g key={d}>
          <line x1={x(i * 24)} x2={x(i * 24)} y1={0} y2={H - AXIS} stroke="var(--gb-separator)" strokeWidth="1" />
          <text x={x(i * 24 + 12)} y={H - 3} textAnchor="middle" fontSize={n > 5 ? 8 : 9.5} fill="var(--gb-text-3)">
            {shortDay(d)}
          </text>
        </g>
      ))}
      <line x1={plotW} x2={plotW} y1={0} y2={H - AXIS} stroke="var(--gb-separator)" strokeWidth="1" />
      <text x={plotW + 4} y={P + 8} fontSize="9" fill="var(--gb-text-3)">₹{Math.round(hi)}</text>
      <text x={plotW + 4} y={H - AXIS - 3} fontSize="9" fill="var(--gb-text-3)">₹{Math.round(lo)}</text>

      {/* Price (green) + SMA 50 (blue) + HMA 130 (white) + HMA 50 (yellow) */}
      {lineSegments(1).map((pts, i) => <polyline key={`px${i}`} points={pts} fill="none" stroke="#30D158" strokeOpacity="0.82" strokeWidth="1.5" />)}
      {lineSegments(4).map((pts, i) => <polyline key={`sma${i}`} points={pts} fill="none" stroke="#0A84FF" strokeWidth="1.75" />)}
      {lineSegments(3).map((pts, i) => <polyline key={`h130_${i}`} points={pts} fill="none" stroke="#E5E5EA" strokeWidth="1.75" />)}
      {lineSegments(2).map((pts, i) => <polyline key={`h50_${i}`} points={pts} fill="none" stroke="#FFD60A" strokeWidth="2.1" />)}
    </svg>
  );
}

/** Full side-by-side 15m/30m/1h interactive CandleChart viewer so the user never has to open external expired option charts manually. */
function OptionCandleDrawer({ curContract, matchContract, onClose }) {
  const [minutes, setMinutes] = useState(15);
  const [pair, setPair] = useState({ cur: null, match: null, loading: true, error: null });

  useEffect(() => {
    let alive = true;
    setPair((p) => ({ ...p, loading: true, error: null }));
    Promise.all([
      OptionsService.contractChart(curContract.expiry, curContract.strike, curContract.type, minutes),
      OptionsService.contractChart(matchContract.expiry, matchContract.strike, matchContract.type, minutes),
    ])
      .then(([cur, match]) => alive && setPair({ cur, match, loading: false, error: null }))
      .catch((e) => alive && setPair({ cur: null, match: null, loading: false, error: e.message }));
    return () => { alive = false; };
  }, [curContract.expiry, curContract.strike, curContract.type, matchContract.expiry, matchContract.strike, matchContract.type, minutes]);

  const focusOf = (days) => (days?.length
    ? { from: Date.parse(`${days[0]}T09:00:00+05:30`), to: Date.parse(`${days.at(-1)}T15:45:00+05:30`) }
    : null);

  return (
    <div className="gb-card gb-sim-drawer" role="region" aria-label="15m Option Candlestick Comparison">
      <div className="gb-sim-drawer-head">
        <div>
          <b>Full Option Candlestick Charts (with HMA 50 · HMA 130 · SMA 50)</b>
          <span className="gb-muted gb-sim-opt-meta">
            YOURS: NIFTY {curContract.strike} {curContract.type} (Exp {fmtExp(curContract.expiry)}) vs MATCH: NIFTY {matchContract.strike} {matchContract.type} (Exp {fmtExp(matchContract.expiry)})
          </span>
        </div>
        <button type="button" className="gb-btn gb-btn-secondary gb-cc-small" onClick={onClose}>Close charts</button>
      </div>
      {pair.loading && <div className="gb-opt-msg">Loading 15m option candles…</div>}
      {pair.error && <div className="gb-opt-msg" role="alert">{pair.error}</div>}
      {!pair.loading && pair.cur && pair.match && (
        <div className="gb-sim-drawer-grid">
          <div className="gb-sim-drawer-pane">
            <div className="gb-sim-contract-tag is-yours">
              <span className="gb-sim-pill is-yours">YOUR OPTION</span>
              <b>NIFTY {curContract.strike} {curContract.type}</b>
              <span className="gb-muted">Expiry {fmtExp(curContract.expiry)} · {curContract.symbol}</span>
            </div>
            <CandleChart
              bars={pair.cur.bars}
              minutes={pair.cur.minutes}
              onMinutes={setMinutes}
              minMinutes={15}
              indicators={OPT_CANDLE_INDICATORS}
              focus={focusOf(curContract.days)}
              focusLabel="Matched days"
              title={`NIFTY ${curContract.strike} ${curContract.type} (${fmtExp(curContract.expiry)})`}
              showVolume={false}
              height={360}
            />
          </div>
          <div className="gb-sim-drawer-pane">
            <div className="gb-sim-contract-tag is-match">
              <span className="gb-sim-pill is-match">MATCHED OPTION</span>
              <b>NIFTY {matchContract.strike} {matchContract.type}</b>
              <span className="gb-muted">Expiry {fmtExp(matchContract.expiry)} · {matchContract.symbol}</span>
            </div>
            <CandleChart
              bars={pair.match.bars}
              minutes={pair.match.minutes}
              onMinutes={setMinutes}
              minMinutes={15}
              indicators={OPT_CANDLE_INDICATORS}
              focus={focusOf(matchContract.days)}
              focusLabel="Matched days"
              title={`NIFTY ${matchContract.strike} ${matchContract.type} (${fmtExp(matchContract.expiry)})`}
              showVolume={false}
              height={360}
            />
          </div>
        </div>
      )}
    </div>
  );
}

const RANGE_KEY = 'gb_similar_range';
const readRange = () => {
  try { const r = JSON.parse(localStorage.getItem(RANGE_KEY) || 'null'); return r?.from && r?.to ? r : null; } catch { return null; }
};
const saveRange = (r) => { try { if (r) localStorage.setItem(RANGE_KEY, JSON.stringify(r)); else localStorage.removeItem(RANGE_KEY); } catch { /* storage off */ } };
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const weekdayOf = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();

/** "Similar weeks" panel: a chosen range of GIFT NIFTY days (default: the last 7 complete) vs the past 3 years. */
export default function SimilarWeeks() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(true);
  const [range, setRange] = useState(readRange); // null = last 7 complete days
  const [draft, setDraft] = useState(range || { from: '', to: '' });
  const [optSide, setOptSide] = useState('CE'); // 'CE' or 'PE' — clean single-option view
  const [openChartMatch, setOpenChartMatch] = useState(null);

  useEffect(() => {
    let alive = true;
    const load = () => OptionsService.similar(range?.from, range?.to)
      .then((d) => {
        if (!alive) return;
        setData(d); setError(null);
        if (!range && d.gift?.from) setDraft({ from: d.gift.from, to: d.gift.to });
      })
      .catch((e) => alive && setError(e.message));
    setData(null);
    load();
    const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 15 * 60000);
    return () => { alive = false; clearInterval(t); };
  }, [range]);

  const choose = (r) => { saveRange(r); setRange(r); setOpenChartMatch(null); if (r) setDraft(r); };
  const lastDay = data?.gift?.lastDay;
  // The latest complete Wednesday → Tuesday week.
  const lastWedTue = () => {
    if (!lastDay) return;
    let tue = lastDay;
    while (weekdayOf(tue) !== 2) tue = addDays(tue, -1);
    choose({ from: addDays(tue, -6), to: tue });
  };
  const draftOk = draft.from && draft.to && draft.from <= draft.to && (!lastDay || draft.to <= lastDay);

  const g = data?.gift;
  const o = data?.options;

  return (
    <section className="gb-section" aria-labelledby="gb-sim-title">
      <button type="button" className="gb-opt-week" aria-expanded={open} aria-controls="gb-sim-body" onClick={() => setOpen((v) => !v)}>
        <span className="gb-opt-chev" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span id="gb-sim-title" className="gb-h2">Similar weeks</span>
        <span className="gb-muted gb-opt-week-meta">
          {g?.weekStart ? `GIFT NIFTY · ${fmtRange(g.weekStart, g.weekEnd, false)}${g.status === 'ok' ? ` · ${g.tradingDays} trading days vs ${g.weeksCompared} earlier runs` : ''}` : 'GIFT NIFTY · pick days to compare'}
        </span>
      </button>
      {open && (
        <div id="gb-sim-body" className="gb-sim">
          <form className="gb-card gb-sim-range" onSubmit={(e) => { e.preventDefault(); if (draftOk) choose({ from: draft.from, to: draft.to }); }}>
            <label>From <input type="date" className="gb-opt-select" value={draft.from} max={lastDay} onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))} /></label>
            <label>To <input type="date" className="gb-opt-select" value={draft.to} max={lastDay} onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))} /></label>
            <button type="submit" className="gb-btn gb-btn-primary gb-cc-small" disabled={!draftOk}>Compare</button>
            <span className="gb-sim-quick">
              <button type="button" className="gb-btn gb-btn-secondary gb-cc-small" aria-pressed={!range} onClick={() => choose(null)}>Last 7 days</button>
              <button type="button" className="gb-btn gb-btn-secondary gb-cc-small" onClick={lastWedTue} disabled={!lastDay}>Last Wed–Tue week</button>
            </span>
          </form>
          {error && <div className="gb-card gb-opt-msg" role="alert">{error}</div>}
          {!data && !error && <div className="gb-card gb-opt-msg">Comparing weeks…</div>}
          {g && g.status !== 'ok' && (
            <div className="gb-card gb-opt-msg">
              {g.status === 'no-data' && 'No GIFT NIFTY history yet. It downloads (up to 3 years) on the next save after you log in.'}
              {g.status === 'invalid' && g.error}
              {g.status === 'too-early' && `These days have only ${g.hoursSoFar} hour${g.hoursSoFar === 1 ? '' : 's'} of saved candles; matching needs ${g.hoursNeeded}. Log in so the missing days download.`}
            </div>
          )}
          {g?.status === 'ok' && (
            <>
              <p className="gb-muted gb-sim-help">
                {fmtRange(g.weekStart, g.weekEnd)} = {g.tradingDays} trading day{g.tradingDays === 1 ? '' : 's'} ({fmtDays(g.days)}), matched against every earlier run of {g.tradingDays} trading days in a row, starting on any weekday (weekends don't count).
                A day runs 06:00 → 06:00 IST, night session included; the charts line up trading day by trading day.
                Score uses only the three lines: gaps HMA 50–130, HMA 50–SMA 50 and HMA 130–SMA 50 at 22% each (how close they are)
                + HMA 50, HMA 130 and SMA 50 shapes at 11% each. Price isn't scored. Each part is out of 100 on the card.
              </p>
              {g.lowConfidence && <p className="gb-opt-partial gb-sim-help">Low confidence: with fewer than 3 trading days, many stretches look alike.</p>}
              <div className="gb-sim-grid">
                {g.matches.map((m, i) => (
                  <article key={m.weekStart} className="gb-card gb-sim-card" aria-label={`Match ${i + 1}: ${fmtRange(m.weekStart, m.weekEnd)}, score ${m.score}`}>
                    <div className="gb-sim-head">
                      <div>
                        <div className="gb-sim-week">{fmtRange(m.weekStart, m.weekEnd)}</div>
                        <div className="gb-muted">{fmtDays(m.days)}</div>
                        <div className="gb-muted">Gaps: 50–130 {fmtPart(m.parts.gap50_130)} · 50–SMA {fmtPart(m.parts.gap50_sma)} · 130–SMA {fmtPart(m.parts.gap130_sma)}</div>
                        <div className="gb-muted">HMA 50 {fmtPart(m.parts.hma50)} · HMA 130 {fmtPart(m.parts.hma130)} · SMA 50 {fmtPart(m.parts.sma50)}</div>
                        <div className="gb-muted">Price {m.parts.shape} · Size {m.parts.size} (not scored)</div>
                      </div>
                      <div className="gb-sim-score"><b>{m.score}</b><span className="gb-muted">/100</span></div>
                    </div>
                    <MiniPath past={m.path} current={g.current} labels={g.days.map((d, k) => `${wd(d)}/${wd(m.days[k])}`)} label={fmtRange(m.weekStart, m.weekEnd)} />
                    <div className="gb-sim-legend">
                      <span><i style={{ background: '#0A84FF' }} />Your days</span>
                      <span><i style={{ background: '#A1A1A6' }} />Match</span>
                      <span className="gb-muted">axis: yours / match</span>
                    </div>
                  </article>
                ))}
              </div>
            </>
          )}
          {o && o.status !== 'ok' && (
            <div className="gb-card gb-opt-msg">
              <b>Options similarity</b> · {o.status === 'collecting'
                ? `collecting option history: ${o.weeksSaved} of ${o.weeksNeeded} weeks saved. Matching starts once ${o.weeksNeeded} weeks are saved.`
                : o.status === 'too-early'
                  ? 'not enough complete NSE option candles in this window yet — pick a range with at least one completed NSE trading session.'
                  : o.error || 'waiting for saved NIFTY weekly option history.'}
            </div>
          )}
          {o?.status === 'ok' && (() => {
            const isCe = optSide === 'CE';
            const sideMatches = (isCe ? o.ceMatches : o.peMatches) || [];
            const curStrike = isCe ? o.currentMeta.ceStrike : o.currentMeta.peStrike;
            const curSym = isCe ? o.currentMeta.ceSymbol : o.currentMeta.peSymbol;
            const curStart = isCe ? o.currentMeta.ceStartPrice : o.currentMeta.peStartPrice;
            const curEnd = isCe ? o.currentMeta.ceEndPrice : o.currentMeta.peEndPrice;
            const curSeries = (isCe ? o.currentCeSeries : o.currentPeSeries) || [];
            const curContract = {
              expiry: o.currentMeta.expiry,
              strike: curStrike,
              type: optSide,
              symbol: curSym,
              days: o.days,
            };

            return (
              <div className="gb-sim-opt-section">
                <div className="gb-sim-opt-banner">
                  <div>
                    <span className="gb-h2">Similar Option Charts (HMA 50 · HMA 130 · SMA 50)</span>
                    <span className="gb-muted gb-sim-opt-meta">
                      Compared across {o.cyclesCompared} weekly option cycles (2024–2026), independent of strike level
                    </span>
                  </div>
                  <div className="gb-segmented" role="radiogroup" aria-label="Option type to compare">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={isCe}
                      onClick={() => { setOptSide('CE'); setOpenChartMatch(null); }}
                    >
                      Call · NIFTY {o.currentMeta.ceStrike} CE
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={!isCe}
                      onClick={() => { setOptSide('PE'); setOpenChartMatch(null); }}
                    >
                      Put · NIFTY {o.currentMeta.peStrike} PE
                    </button>
                  </div>
                </div>

                <div className="gb-card gb-sim-yours-bar">
                  <span className="gb-sim-pill is-yours">YOUR OPTION BEING COMPARED</span>
                  <b>NIFTY {curStrike} {optSide}</b>
                  <span>Expiry: <b>{fmtExp(o.currentMeta.expiry)}</b></span>
                  <span>Days: <b>{o.days.map(shortDay).join(' → ')}</b></span>
                  <span>Price: <b>{fmtRs(curStart)} → {fmtRs(curEnd)}</b></span>
                  <span className="gb-muted">({curSym})</span>
                </div>

                <p className="gb-muted gb-sim-help">
                  Same 3-line similarity formula as GIFT NIFTY above: matches the option chart&apos;s <b>HMA 50</b>, <b>HMA 130</b>, and <b>SMA 50</b> shapes and line gaps (80%) + GIFT NIFTY confirmation (20%). Click <b>Open 15m candle charts</b> on any card to inspect both full option charts side by side without hunting for expired strikes.
                </p>

                {openChartMatch && (
                  <OptionCandleDrawer
                    curContract={curContract}
                    matchContract={openChartMatch}
                    onClose={() => setOpenChartMatch(null)}
                  />
                )}

                <div className="gb-sim-grid">
                  {sideMatches.map((m, i) => {
                    const isOpen = openChartMatch?.expiry === m.expiry && openChartMatch?.type === m.type;
                    const parts = m.parts || {};
                    const sp = m.spreadOutcome;
                    return (
                      <article key={`${m.expiry}-${m.type}`} className="gb-card gb-sim-card" aria-label={`Option Match ${i + 1}: NIFTY ${m.strike} ${m.type} Expiry ${m.expiry}, score ${m.score}`}>
                        <div className="gb-sim-head">
                          <div className="gb-sim-compare-list">
                            <div className="gb-sim-compare-row">
                              <span className="gb-sim-pill is-yours">YOURS</span>
                              <span><b>NIFTY {curStrike} {optSide}</b> · Exp <b>{fmtExp(o.currentMeta.expiry)}</b></span>
                            </div>
                            <div className="gb-sim-compare-row">
                              <span className="gb-sim-pill is-match">MATCH</span>
                              <span><b>NIFTY {m.strike} {m.type}</b> · Exp <b>{fmtExp(m.expiry)}</b></span>
                            </div>
                            <div className="gb-muted gb-sim-small">
                              Matched days: {fmtRange(m.weekStart, m.weekEnd)} · Symbol: {m.symbol}
                            </div>
                            <div className="gb-muted gb-sim-small">
                              Gaps: 50–130 {fmtPart(parts.gap50_130)} · 50–SMA {fmtPart(parts.gap50_sma)} · 130–SMA {fmtPart(parts.gap130_sma)}
                            </div>
                            <div className="gb-muted gb-sim-small">
                              HMA 50 {fmtPart(parts.hma50)} · HMA 130 {fmtPart(parts.hma130)} · SMA 50 {fmtPart(parts.sma50)}{m.giftScore != null ? ` · GIFT ${m.giftScore}` : ''}
                            </div>
                          </div>
                          <div className="gb-sim-score"><b>{m.score}</b><span className="gb-muted">/100</span></div>
                        </div>

                        <div className="gb-sim-opt-pair">
                          <div className="gb-sim-mini-box">
                            <div className="gb-sim-opt-sub">
                              <span>YOURS · <b>{curStrike} {optSide}</b> (Exp {fmtExp(o.currentMeta.expiry)})</span>
                              <span className="gb-muted">{fmtRs(curStart)} → {fmtRs(curEnd)}</span>
                            </div>
                            <OptionRibbonMini series={curSeries} days={o.days} label={`Your option ${curStrike} ${optSide}`} />
                          </div>
                          <div className="gb-sim-mini-box">
                            <div className="gb-sim-opt-sub">
                              <span>MATCH · <b>{m.strike} {m.type}</b> (Exp {fmtExp(m.expiry)})</span>
                              <span className="gb-muted">{fmtRs(m.startPrice)} → {fmtRs(m.endPrice)}</span>
                            </div>
                            <OptionRibbonMini series={m.series} days={m.days} label={`Matched option ${m.strike} ${m.type}`} />
                          </div>
                        </div>

                        <div className="gb-sim-legend">
                          <span><i style={{ background: '#30D158' }} />Price (₹)</span>
                          <span><i style={{ background: '#FFD60A' }} />HMA 50</span>
                          <span><i style={{ background: '#E5E5EA' }} />HMA 130</span>
                          <span><i style={{ background: '#0A84FF' }} />SMA 50</span>
                        </div>

                        <div className="gb-sim-outcome">
                          <span className="gb-sim-outcome-badge">
                            By Expiry ({fmtExp(m.expiry)}): {m.strike} {m.type} closed at {fmtRs(m.expiryClose)}
                          </span>
                          {sp && (
                            <span className={sp.pts >= 0 ? 'gb-pos' : 'gb-neg'}>
                              {m.horizonLabel} · {m.spreadName}: <b>{sp.pts >= 0 ? '+' : ''}{sp.pts} pts</b> (credit ₹{sp.credit} → exit ₹{sp.exit})
                            </span>
                          )}
                        </div>

                        <button
                          type="button"
                          className={`gb-btn ${isOpen ? 'gb-btn-primary' : 'gb-btn-secondary'} gb-cc-small`}
                          onClick={() => setOpenChartMatch(isOpen ? null : m)}
                        >
                          {isOpen ? 'Hide 15m candle charts' : 'Open 15m candle charts'}
                        </button>
                      </article>
                    );
                  })}
                </div>
              </div>
            );
          })()}
        </div>
      )}
    </section>
  );
}
