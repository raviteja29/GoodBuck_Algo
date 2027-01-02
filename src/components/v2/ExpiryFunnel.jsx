import React, { useEffect, useState } from 'react';
import { OptionsService } from '../../services/StrategyService';
import CandleChart from './CandleChart';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const wd = (day) => WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()];
const shortDay = (day) => `${wd(day)} ${day.slice(8, 10)}`;
const fmtExp = (ymd) => (ymd
  ? new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(`${ymd}T00:00:00Z`))
  : '—');
const fmtRs = (v) => (Number.isFinite(v) ? `₹${Math.round(v * 10) / 10}` : '—');
const fmtRupeesSigned = (v) => {
  if (!Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : '−'}₹${Math.abs(Math.round(v)).toLocaleString('en-IN')}`;
};
const fmtPtsSigned = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : '−'}${Math.abs(Math.round(v * 10) / 10)} pts` : '—');

const OPT_CANDLE_INDICATORS = [
  { key: 'hma50', label: 'HMA 50', color: '#FFD60A' },
  { key: 'hma130', label: 'HMA 130', color: '#E5E5EA' },
  { key: 'sma50', label: 'SMA 50', color: '#0A84FF' },
];

/**
 * Full-week Option Chart:
 * - Left of `splitDayIdx`: live Price (green) + Yellow HMA 50 + White HMA 130 + Blue SMA 50
 * - Right of `splitDayIdx`: shaded Forward Projection Cone (20%-80% survivor range) + dashed Median Expiry Path
 */
function ForwardConeChart({ series = [], cone = [], fullDays = [], activeStage = 0, label }) {
  const n = Math.max(1, fullDays.length);
  const W = 440, H = 148, P = 8, AXIS = 17, RIGHT = 44;
  const plotW = W - RIGHT;

  const vals = [];
  for (const pt of series) {
    for (let c = 1; c <= 4; c += 1) if (Number.isFinite(pt[c])) vals.push(pt[c]);
  }
  for (const c of cone) {
    if (Number.isFinite(c[1])) vals.push(c[1]);
    if (Number.isFinite(c[2])) vals.push(c[2]);
    if (Number.isFinite(c[3])) vals.push(c[3]);
  }
  const lo = vals.length ? Math.min(0, ...vals) : 0;
  const hi = vals.length ? Math.max(10, ...vals) : 100;
  const pad = (hi - lo) * 0.1 || 5;
  const y = (v) => P + ((hi + pad - v) / (hi - lo + 2 * pad)) * (H - AXIS - 2 * P);
  const x = (slot) => Math.min(plotW, Math.max(0, (slot / (n * 24)) * plotW));

  const lineSegments = (colIdx) => {
    const pts = series.filter((p) => Number.isFinite(p[colIdx]));
    return pts.reduce((out, p, i) => {
      if (!i || p[0] - pts[i - 1][0] > 6) out.push([]);
      out[out.length - 1].push(`${x(p[0]).toFixed(1)},${y(p[colIdx]).toFixed(1)}`);
      return out;
    }, []).map((seg) => seg.join(' '));
  };

  let conePolygon = null;
  let coneMedian = null;
  const endProj = cone.length > 1 ? cone.at(-1) : null;
  if (cone.length > 1) {
    const upper = cone.map((c) => `${x(c[0]).toFixed(1)},${y(c[3]).toFixed(1)}`);
    const lower = [...cone].reverse().map((c) => `${x(c[0]).toFixed(1)},${y(c[2]).toFixed(1)}`);
    conePolygon = [...upper, ...lower].join(' ');
    coneMedian = cone.map((c) => `${x(c[0]).toFixed(1)},${y(c[1]).toFixed(1)}`).join(' ');
  }

  const splitX = activeStage > 0 && activeStage < n ? x(activeStage * 24) : null;

  return (
    <svg className="gb-sim-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
      {fullDays.map((d, i) => {
        const isFuture = i >= activeStage;
        return (
          <g key={d}>
            {isFuture && (
              <rect
                x={x(i * 24)}
                y={0}
                width={plotW / n}
                height={H - AXIS}
                fill="rgba(100, 210, 255, 0.035)"
              />
            )}
            <line x1={x(i * 24)} x2={x(i * 24)} y1={0} y2={H - AXIS} stroke="var(--gb-separator)" strokeWidth="1" />
            <text
              x={x(i * 24 + 12)}
              y={H - 3}
              textAnchor="middle"
              fontSize={n > 5 ? 8.5 : 10}
              fill={isFuture ? '#64D2FF' : 'var(--gb-text-3)'}
            >
              {shortDay(d)}
            </text>
          </g>
        );
      })}

      {conePolygon && <polygon points={conePolygon} fill="rgba(100, 210, 255, 0.16)" stroke="none" />}
      {coneMedian && (
        <polyline
          points={coneMedian}
          fill="none"
          stroke="#64D2FF"
          strokeWidth="2.2"
          strokeDasharray="5 4"
        />
      )}

      {lineSegments(1).map((pts, i) => <polyline key={`px${i}`} points={pts} fill="none" stroke="#30D158" strokeOpacity="0.88" strokeWidth="1.7" />)}
      {lineSegments(4).map((pts, i) => <polyline key={`s50_${i}`} points={pts} fill="none" stroke="#0A84FF" strokeWidth="1.8" />)}
      {lineSegments(3).map((pts, i) => <polyline key={`h130_${i}`} points={pts} fill="none" stroke="#E5E5EA" strokeWidth="1.8" />)}
      {lineSegments(2).map((pts, i) => <polyline key={`h50_${i}`} points={pts} fill="none" stroke="#FFD60A" strokeWidth="2.1" />)}

      {splitX != null && (
        <g>
          <line x1={splitX} x2={splitX} y1={0} y2={H - AXIS} stroke="#64D2FF" strokeWidth="1.4" strokeDasharray="3 3" />
          <text x={Math.min(plotW - 28, splitX + 4)} y={12} fontSize="8.5" fontWeight="600" fill="#64D2FF">
            PROJECTED →
          </text>
        </g>
      )}

      <line x1={plotW} x2={plotW} y1={0} y2={H - AXIS} stroke="var(--gb-separator)" strokeWidth="1" />
      <text x={plotW + 4} y={P + 8} fontSize="9.5" fill="var(--gb-text-3)">₹{Math.round(hi)}</text>
      <text x={plotW + 4} y={H - AXIS - 3} fontSize="9.5" fill="var(--gb-text-3)">₹{Math.max(0, Math.round(lo))}</text>
      {endProj && (
        <text
          x={plotW + 4}
          y={Math.min(H - AXIS - 14, Math.max(P + 18, y(endProj[1]) + 3))}
          fontSize="9.5"
          fontWeight="700"
          fill="#64D2FF"
        >
          ₹{Math.round(endProj[1])}
        </text>
      )}
    </svg>
  );
}

/** Historical Survivor Full-Week Chart (shows matched stage on the left + actual remaining path to expiry on the right). */
function SurvivorWeekMini({ fullSeries = [], fullDays = [], matchedDaysCount = 0, label }) {
  const n = Math.max(1, fullDays.length);
  const W = 320, H = 108, P = 6, AXIS = 15, RIGHT = 38;
  const plotW = W - RIGHT;
  const vals = [];
  for (const pt of fullSeries) {
    for (let c = 1; c <= 4; c += 1) if (Number.isFinite(pt[c])) vals.push(pt[c]);
  }
  const lo = vals.length ? Math.min(0, ...vals) : 0;
  const hi = vals.length ? Math.max(10, ...vals) : 100;
  const pad = (hi - lo) * 0.1 || 5;
  const y = (v) => P + ((hi + pad - v) / (hi - lo + 2 * pad)) * (H - AXIS - 2 * P);
  const x = (slot) => Math.min(plotW, Math.max(0, (slot / (n * 24)) * plotW));

  const lineSegments = (colIdx) => {
    const pts = fullSeries.filter((p) => Number.isFinite(p[colIdx]));
    return pts.reduce((out, p, i) => {
      if (!i || p[0] - pts[i - 1][0] > 6) out.push([]);
      out[out.length - 1].push(`${x(p[0]).toFixed(1)},${y(p[colIdx]).toFixed(1)}`);
      return out;
    }, []).map((seg) => seg.join(' '));
  };

  const splitX = matchedDaysCount > 0 && matchedDaysCount < n ? x(matchedDaysCount * 24) : null;

  return (
    <svg className="gb-sim-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
      {fullDays.map((d, i) => {
        const isAfter = matchedDaysCount > 0 && i >= matchedDaysCount;
        return (
          <g key={d}>
            {isAfter && (
              <rect x={x(i * 24)} y={0} width={plotW / n} height={H - AXIS} fill="rgba(255, 214, 10, 0.045)" />
            )}
            <line x1={x(i * 24)} x2={x(i * 24)} y1={0} y2={H - AXIS} stroke="var(--gb-separator)" strokeWidth="1" />
            <text x={x(i * 24 + 12)} y={H - 3} textAnchor="middle" fontSize={n > 5 ? 8 : 9} fill="var(--gb-text-3)">
              {shortDay(d)}
            </text>
          </g>
        );
      })}
      {splitX != null && (
        <line x1={splitX} x2={splitX} y1={0} y2={H - AXIS} stroke="#FFD60A" strokeWidth="1.2" strokeDasharray="3 3" />
      )}
      <line x1={plotW} x2={plotW} y1={0} y2={H - AXIS} stroke="var(--gb-separator)" strokeWidth="1" />
      <text x={plotW + 4} y={P + 8} fontSize="9" fill="var(--gb-text-3)">₹{Math.round(hi)}</text>
      <text x={plotW + 4} y={H - AXIS - 3} fontSize="9" fill="var(--gb-text-3)">₹{Math.max(0, Math.round(lo))}</text>

      {lineSegments(1).map((pts, i) => <polyline key={`px${i}`} points={pts} fill="none" stroke="#30D158" strokeOpacity="0.82" strokeWidth="1.5" />)}
      {lineSegments(4).map((pts, i) => <polyline key={`sma${i}`} points={pts} fill="none" stroke="#0A84FF" strokeWidth="1.7" />)}
      {lineSegments(3).map((pts, i) => <polyline key={`h130_${i}`} points={pts} fill="none" stroke="#E5E5EA" strokeWidth="1.7" />)}
      {lineSegments(2).map((pts, i) => <polyline key={`h50_${i}`} points={pts} fill="none" stroke="#FFD60A" strokeWidth="2" />)}
    </svg>
  );
}

function FunnelCandleCompare({ curContract, matchContract, onClose }) {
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
          <b>15m Option Candlestick Comparison (HMA 50 · HMA 130 · SMA 50)</b>
          <span className="gb-muted gb-sim-opt-meta">
            YOURS: NIFTY {curContract.strike} {curContract.type} (Exp {fmtExp(curContract.expiry)}) vs SURVIVOR: NIFTY {matchContract.strike} {matchContract.type} (Exp {fmtExp(matchContract.expiry)})
          </span>
        </div>
        <button type="button" className="gb-btn gb-btn-secondary gb-cc-small" onClick={onClose}>Close charts</button>
      </div>
      {pair.loading && <div className="gb-opt-msg">Loading 15m option candles…</div>}
      {pair.error && <div className="gb-opt-msg" role="alert">{pair.error}</div>}
      {!pair.loading && pair.cur && pair.match && (
        <div className="gb-sim-drawer-grid">
          <div className="gb-sim-drawer-pane">
            <div className="gb-sim-contract-tag">
              <span className="gb-sim-pill is-yours">YOUR OPTION</span>
              <b>NIFTY {curContract.strike} {curContract.type}</b>
              <span className="gb-muted">Exp {fmtExp(curContract.expiry)} · {curContract.symbol}</span>
            </div>
            <CandleChart
              bars={pair.cur.bars}
              minutes={pair.cur.minutes}
              onMinutes={setMinutes}
              minMinutes={15}
              indicators={OPT_CANDLE_INDICATORS}
              focus={focusOf(curContract.days)}
              focusLabel="Cycle so far"
              title={`NIFTY ${curContract.strike} ${curContract.type}`}
              showVolume={false}
              height={350}
            />
          </div>
          <div className="gb-sim-drawer-pane">
            <div className="gb-sim-contract-tag">
              <span className="gb-sim-pill is-match">SURVIVING TWIN</span>
              <b>NIFTY {matchContract.strike} {matchContract.type}</b>
              <span className="gb-muted">Exp {fmtExp(matchContract.expiry)} · {matchContract.symbol}</span>
            </div>
            <CandleChart
              bars={pair.match.bars}
              minutes={pair.match.minutes}
              onMinutes={setMinutes}
              minMinutes={15}
              indicators={OPT_CANDLE_INDICATORS}
              focus={focusOf(matchContract.fullDays)}
              focusLabel="Full week → Expiry"
              title={`NIFTY ${matchContract.strike} ${matchContract.type}`}
              showVolume={false}
              height={350}
            />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Progressive Expiry Playbook & Analog Funnel:
 * Starts from the Prior Week (`Stage 0`) and refines surviving historical twins day-by-day
 * (`Day 1 -> Day 2 -> Day 3 -> Expiry`) with forward rupee decay cones and spread consensus.
 */
export default function ExpiryFunnel() {
  const [open, setOpen] = useState(true);
  const [expiry, setExpiry] = useState(null); // null = active upcoming expiry
  const [stage, setStage] = useState(null);   // null = latest completed day
  const [optSide, setOptSide] = useState('CE');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [drawerMatch, setDrawerMatch] = useState(null);

  useEffect(() => {
    let alive = true;
    setData((prev) => (prev && prev.expiry === expiry ? prev : null));
    OptionsService.funnel(expiry, stage)
      .then((d) => {
        if (!alive) return;
        setData(d);
        setError(null);
        if (d?.verdict?.favoredSide === 'PE') setOptSide('PE');
        else if (d?.verdict?.favoredSide === 'CE') setOptSide('CE');
      })
      .catch((e) => alive && setError(e.message));
    return () => { alive = false; };
  }, [expiry, stage]);

  const selectExpiry = (nextExp) => {
    setExpiry(nextExp || null);
    setStage(null);
    setDrawerMatch(null);
  };

  const selectStage = (s) => {
    setStage(s);
    setDrawerMatch(null);
  };

  const v = data?.verdict;
  const activeStageObj = data?.stages?.find((s) => s.active);

  return (
    <section className="gb-section" aria-labelledby="gb-funnel-title">
      <button
        type="button"
        className="gb-opt-week"
        aria-expanded={open}
        aria-controls="gb-funnel-body"
        onClick={() => setOpen((x) => !x)}
      >
        <span className="gb-opt-chev" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span id="gb-funnel-title" className="gb-h2">Progressive Expiry Playbook &amp; Funnel</span>
        <span className="gb-muted gb-opt-week-meta">
          {data?.status === 'ok'
            ? `Target Expiry ${fmtExp(data.expiry)} · ${activeStageObj?.label || `Stage ${data.activeStage}`} (${activeStageObj?.weightsLabel || ''})`
            : 'Prior Week ∩ Day-by-Day Option & GIFT Refinement'}
        </span>
      </button>

      {open && (
        <div id="gb-funnel-body" className="gb-sim">
          {error && <div className="gb-card gb-opt-msg" role="alert">{error}</div>}
          {!data && !error && <div className="gb-card gb-opt-msg">Refining progressive expiry funnel…</div>}
          {data && data.status !== 'ok' && (
            <div className="gb-card gb-opt-msg">
              {data.status === 'collecting'
                ? `Collecting weekly option history (${data.weeksSaved}/${data.weeksNeeded} weeks).`
                : 'Not enough completed NSE option sessions yet for this expiry cycle.'}
            </div>
          )}

          {data?.status === 'ok' && (
            <>
              {/* 1) Target Expiry Picker + Progressive Day-by-Day Stepper */}
              <div className="gb-card gb-funnel-bar">
                <label className="gb-funnel-exp-pick">
                  <span>Target Expiry</span>
                  <select
                    className="gb-opt-select"
                    value={data.expiry}
                    onChange={(e) => selectExpiry(e.target.value)}
                  >
                    {(data.availableExpiries || []).map((ex) => (
                      <option key={ex.expiry} value={ex.expiry}>
                        {fmtExp(ex.expiry)}{ex.isUpcoming ? ' (Active)' : ` (${ex.completedDays}d)`}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="gb-funnel-steps" role="tablist" aria-label="Expiry week stages">
                  {data.stages.map((s) => (
                    <button
                      key={s.stage}
                      type="button"
                      role="tab"
                      aria-selected={s.active}
                      disabled={!s.unlocked}
                      className={`gb-funnel-step${s.active ? ' is-active' : ''}${s.unlocked ? ' is-unlocked' : ' is-locked'}`}
                      onClick={() => s.unlocked && selectStage(s.stage)}
                      title={s.unlocked ? `${s.label} · ${s.weightsLabel}` : 'Session not completed yet'}
                    >
                      <span className="gb-funnel-step-lbl">{s.label}</span>
                      <span className="gb-funnel-step-sub">{s.unlocked ? s.weightsLabel : 'Upcoming'}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* 2) Actionable Trader Verdict Banner */}
              {v && (
                <div className={`gb-card gb-funnel-verdict is-${v.conviction}`}>
                  <div className="gb-funnel-verdict-top">
                    <div>
                      <div className="gb-funnel-verdict-kicker">
                        STAGE {data.activeStage} INTERSECTION VERDICT · {data.intersectionSurvivorsInTop5}/{v.totalSurvivors} TOP TWINS SURVIVED FROM PRIOR-WEEK WATCHLIST (EXP {fmtExp(data.priorExpiry)})
                      </div>
                      <div className="gb-funnel-verdict-head">{v.headline}</div>
                      <div className="gb-funnel-verdict-align">{v.liveAlignment}</div>
                    </div>
                  </div>

                  <div className="gb-funnel-metrics">
                    <div className="gb-funnel-metric">
                      <span className="gb-muted">Bear Call (Sell {data.currentMeta.ceStrike} CE / Buy {data.currentMeta.ceStrike + 300} CE)</span>
                      <b>{v.bearCall.wins}/{v.bearCall.total} Survivors Won ({v.bearCall.winPct}%)</b>
                      <span className={v.bearCall.avgPts >= 0 ? 'gb-pos' : 'gb-neg'}>
                        Avg {fmtPtsSigned(v.bearCall.avgPts)} ({fmtRupeesSigned(v.bearCall.avgRupees25Lots)} on 25 lots)
                      </span>
                    </div>
                    <div className="gb-funnel-metric">
                      <span className="gb-muted">Bull Put (Sell {data.currentMeta.peStrike} PE / Buy {data.currentMeta.peStrike - 300} PE)</span>
                      <b>{v.bullPut.wins}/{v.bullPut.total} Survivors Won ({v.bullPut.winPct}%)</b>
                      <span className={v.bullPut.avgPts >= 0 ? 'gb-pos' : 'gb-neg'}>
                        Avg {fmtPtsSigned(v.bullPut.avgPts)} ({fmtRupeesSigned(v.bullPut.avgRupees25Lots)} on 25 lots)
                      </span>
                    </div>
                    <div className="gb-funnel-metric">
                      <span className="gb-muted">NIFTY Move → Expiry ({v.totalSurvivors} Survivors)</span>
                      <b>
                        {v.spotMoveToExpiry
                          ? `Median ${v.spotMoveToExpiry.median >= 0 ? '+' : ''}${v.spotMoveToExpiry.median} pts`
                          : '—'}
                      </b>
                      <span className="gb-muted">
                        {v.spotMoveToExpiry
                          ? `Range ${v.spotMoveToExpiry.min >= 0 ? '+' : ''}${v.spotMoveToExpiry.min} to ${v.spotMoveToExpiry.max >= 0 ? '+' : ''}${v.spotMoveToExpiry.max} index pts`
                          : 'Spot range unavailable'}
                      </span>
                    </div>
                  </div>

                  {data.droppedTwins?.length > 0 && (
                    <div className="gb-funnel-dropped">
                      <span className="gb-funnel-drop-lbl">Eliminated at this stage:</span>
                      {data.droppedTwins.map((d) => (
                        <span key={d.expiry} className="gb-funnel-drop-chip">
                          ✕ Exp {fmtExp(d.expiry)} ({d.reason})
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* 3) Dual Live Option Forward Projection Cone Charts (Call & Put side-by-side) */}
              <div className="gb-funnel-cones">
                <div className="gb-card gb-funnel-cone-card">
                  <div className="gb-sim-opt-sub">
                    <span>
                      <span className="gb-sim-pill is-yours">50-OTM CALL</span>{' '}
                      <b>NIFTY {data.currentMeta.ceStrike} CE</b> · Exp {fmtExp(data.expiry)}
                    </span>
                    <span className="gb-muted">
                      {fmtRs(data.currentMeta.ceStartPrice)} → {fmtRs(data.currentMeta.ceEndPrice)}
                      {data.ceCone?.length > 1 ? ` · Proj Exp ${fmtRs(data.ceCone.at(-1)[1])}` : ''}
                    </span>
                  </div>
                  <ForwardConeChart
                    series={data.currentCeSeries}
                    cone={data.ceCone}
                    fullDays={data.fullDays}
                    activeStage={data.activeStage}
                    label={`Forward cone for NIFTY ${data.currentMeta.ceStrike} CE`}
                  />
                </div>

                <div className="gb-card gb-funnel-cone-card">
                  <div className="gb-sim-opt-sub">
                    <span>
                      <span className="gb-sim-pill is-yours">50-OTM PUT</span>{' '}
                      <b>NIFTY {data.currentMeta.peStrike} PE</b> · Exp {fmtExp(data.expiry)}
                    </span>
                    <span className="gb-muted">
                      {fmtRs(data.currentMeta.peStartPrice)} → {fmtRs(data.currentMeta.peEndPrice)}
                      {data.peCone?.length > 1 ? ` · Proj Exp ${fmtRs(data.peCone.at(-1)[1])}` : ''}
                    </span>
                  </div>
                  <ForwardConeChart
                    series={data.currentPeSeries}
                    cone={data.peCone}
                    fullDays={data.fullDays}
                    activeStage={data.activeStage}
                    label={`Forward cone for NIFTY ${data.currentMeta.peStrike} PE`}
                  />
                </div>
              </div>

              <div className="gb-sim-legend">
                <span><i style={{ background: '#30D158' }} />Actual Price (₹)</span>
                <span><i style={{ background: '#FFD60A' }} />HMA 50</span>
                <span><i style={{ background: '#E5E5EA' }} />HMA 130</span>
                <span><i style={{ background: '#0A84FF' }} />SMA 50</span>
                <span><i style={{ background: '#64D2FF' }} />Projected Median + Cone → Expiry</span>
              </div>

              {/* 4) Surviving Historical Twins Grid (Call or Put toggle + 1-click 15m CandleChart) */}
              <div className="gb-sim-opt-banner">
                <div>
                  <span className="gb-h2">Surviving Historical Twins (Full Week → Expiry Trajectory)</span>
                  <span className="gb-muted gb-sim-opt-meta">
                    Gold dashed line = Stage {data.activeStage} cutoff; shaded right half = what that twin actually did next into Expiry
                  </span>
                </div>
                <div className="gb-segmented" role="radiogroup" aria-label="Survivor option side">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={optSide === 'CE'}
                    onClick={() => { setOptSide('CE'); setDrawerMatch(null); }}
                  >
                    Call Survivors · {data.currentMeta.ceStrike} CE
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={optSide === 'PE'}
                    onClick={() => { setOptSide('PE'); setDrawerMatch(null); }}
                  >
                    Put Survivors · {data.currentMeta.peStrike} PE
                  </button>
                </div>
              </div>

              {drawerMatch && (
                <FunnelCandleCompare
                  curContract={{
                    expiry: data.expiry,
                    strike: optSide === 'CE' ? data.currentMeta.ceStrike : data.currentMeta.peStrike,
                    type: optSide,
                    symbol: optSide === 'CE' ? data.currentMeta.ceSymbol : data.currentMeta.peSymbol,
                    days: data.completedDays.length ? data.completedDays : data.priorDays,
                  }}
                  matchContract={drawerMatch}
                  onClose={() => setDrawerMatch(null)}
                />
              )}

              <div className="gb-sim-grid">
                {((optSide === 'CE' ? data.ceSurvivors : data.peSurvivors) || []).map((m, i) => {
                  const isOpen = drawerMatch?.expiry === m.expiry && drawerMatch?.type === m.type;
                  const sp = m.spreadOutcome;
                  return (
                    <article key={`${m.expiry}-${m.type}`} className="gb-card gb-sim-card">
                      <div className="gb-sim-head">
                        <div className="gb-sim-compare-list">
                          <div>
                            <span className={`gb-funnel-surv-badge ${m.isIntersection ? 'is-survived' : 'is-shift'}`}>
                              {m.badge}
                            </span>
                          </div>
                          <div className="gb-sim-compare-row">
                            <span className="gb-sim-pill is-match">TWIN #{i + 1}</span>
                            <span><b>NIFTY {m.strike} {m.type}</b> · Exp <b>{fmtExp(m.expiry)}</b></span>
                          </div>
                          <div className="gb-muted gb-sim-small">
                            Prior Wk ({fmtExp(m.priorExpiry)}) Fit: <b>{m.priorScore}</b>
                            {m.liveOptionScore != null ? ` · Live Option Fit: ${m.liveOptionScore}` : ''}
                            {m.liveGiftScore != null ? ` · GIFT: ${m.liveGiftScore}` : ''}
                          </div>
                          <div className="gb-muted gb-sim-small">
                            Symbol: {m.symbol} · Price: {fmtRs(m.startPrice)} → {fmtRs(m.endPrice)} → Exp {fmtRs(m.expiryClose)}
                          </div>
                        </div>
                        <div className="gb-sim-score"><b>{m.score}</b><span className="gb-muted">/100</span></div>
                      </div>

                      <div className="gb-sim-mini-box">
                        <div className="gb-sim-opt-sub">
                          <span>Full Week · <b>{m.strike} {m.type}</b> (Exp {fmtExp(m.expiry)})</span>
                          <span className="gb-muted">Exp close {fmtRs(m.expiryClose)}</span>
                        </div>
                        <SurvivorWeekMini
                          fullSeries={m.fullSeries}
                          fullDays={m.fullDays}
                          matchedDaysCount={data.activeStage}
                          label={`Survivor ${m.strike} ${m.type} full week`}
                        />
                      </div>

                      <div className="gb-sim-outcome">
                        <span className="gb-sim-outcome-badge">
                          By Expiry ({fmtExp(m.expiry)}): {m.strike} {m.type} settled at {fmtRs(m.expiryClose)}
                          {m.spotMove != null ? ` (NIFTY ${m.spotMove >= 0 ? '+' : ''}${m.spotMove} pts)` : ''}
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
                        onClick={() => setDrawerMatch(isOpen ? null : m)}
                      >
                        {isOpen ? 'Hide 15m candle charts' : 'Open 15m candle charts'}
                      </button>
                    </article>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
