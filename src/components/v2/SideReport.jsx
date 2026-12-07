import React, { useMemo, useRef, useState } from 'react';

// Long / Short / Combined results of one backtest: a table and the cumulative points of each
// over time. Colours: categorical slots 1-3 stepped for the dark surface (validated: CVD ΔE ≥ 12.8,
// contrast ≥ 3:1 on #1C1C1E). Identity is never colour alone: legend + direct end labels + table.
const SERIES = [
  { key: 'total', label: 'Combined', color: '#338ced', width: 2.5 },
  { key: 'long', label: 'Long', color: '#e76624', width: 2 },
  { key: 'short', label: 'Short', color: '#00a888', width: 2 },
];

const IST = 'Asia/Kolkata';
const fmtDate = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: IST, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(ms));
const fmtMonth = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: IST, month: 'short', year: '2-digit' }).format(new Date(ms));
const signed = (v, digits = 0) => {
  if (!Number.isFinite(v)) return '—';
  const s = Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${s}`;
};
const tone = (v) => (v > 0 ? 'gb-pos' : v < 0 ? 'gb-neg' : '');

function stats(trades) {
  let eq = 0, peak = 0, dd = 0, wins = 0;
  for (const t of trades) {
    eq += t.points;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
    if (t.points > 0) wins += 1;
  }
  const n = trades.length;
  return { n, winRate: n ? wins / n : 0, points: eq, avg: n ? eq / n : 0, maxDd: dd };
}

function CumulativeChart({ events }) {
  const wrap = useRef(null);
  const [hover, setHover] = useState(null);
  const W = 1000, H = 240, PAD = 14;

  const geo = useMemo(() => {
    if (events.length < 2) return null;
    const t0 = events[0].ts, t1 = events[events.length - 1].ts;
    const values = events.flatMap((e) => SERIES.map((s) => e[s.key]));
    const min = Math.min(0, ...values), max = Math.max(0, ...values);
    const span = max - min || 1;
    const x = (ts) => ((ts - t0) / (t1 - t0 || 1)) * W;
    const y = (v) => PAD + (1 - (v - min) / span) * (H - 2 * PAD);
    // Step lines: a value holds until the next trade closes.
    const path = (key) => events.map((e, i) => {
      const px = x(e.ts).toFixed(1);
      if (i === 0) return `M${px},${y(e[key]).toFixed(1)}`;
      return `H${px}V${y(e[key]).toFixed(1)}`;
    }).join('');
    return { t0, t1, min, max, x, y, path, zeroY: y(0) };
  }, [events]);

  if (!geo) return null;

  const onMove = (e) => {
    const r = wrap.current.getBoundingClientRect();
    const ts = geo.t0 + ((e.clientX - r.left) / r.width) * (geo.t1 - geo.t0);
    let i = 0;
    while (i < events.length - 1 && events[i + 1].ts <= ts) i += 1;
    setHover(i);
  };

  const last = events[events.length - 1];
  // Direct labels at the right end, nudged apart so they never overlap.
  const ends = SERIES.map((s) => ({ ...s, v: last[s.key], top: geo.y(last[s.key]) })).sort((a, b) => a.top - b.top);
  for (let i = 1; i < ends.length; i += 1) ends[i].top = Math.max(ends[i].top, ends[i - 1].top + 16);
  const h = hover != null ? events[hover] : null;
  const hx = h ? (geo.x(h.ts) / W) * 100 : 0;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => geo.t0 + f * (geo.t1 - geo.t0));

  return (
    <div className="gb-chart">
      <div className="gb-side-legend" aria-hidden="true">
        {SERIES.map((s) => (
          <span key={s.key}><i style={{ background: s.color }} />{s.label}</span>
        ))}
      </div>
      <div className="gb-chart-plot gb-side-plot">
        <div className="gb-chart-y" aria-hidden="true">
          <span style={{ top: `${(geo.y(geo.max) / H) * 100}%` }}>{signed(geo.max)}</span>
          {geo.min < 0 && geo.max > 0 && Math.min(geo.zeroY - geo.y(geo.max), geo.y(geo.min) - geo.zeroY) > H * 0.1 && (
            <span style={{ top: `${(geo.zeroY / H) * 100}%` }}>0</span>
          )}
          <span style={{ top: `${(geo.y(geo.min) / H) * 100}%` }}>{signed(geo.min)}</span>
        </div>
        <div className="gb-chart-area" ref={wrap} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          <svg
            role="img"
            aria-label={`Cumulative points: combined ${signed(last.total)}, long ${signed(last.long)}, short ${signed(last.short)}.`}
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
          >
            <line x1="0" x2={W} y1={geo.zeroY} y2={geo.zeroY} stroke="#48484A" strokeWidth="1" strokeDasharray="4 6" vectorEffect="non-scaling-stroke" />
            {[...SERIES].reverse().map((s) => (
              <path key={s.key} d={geo.path(s.key)} fill="none" stroke={s.color} strokeWidth={s.width} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            ))}
          </svg>
          <div className="gb-side-ends" aria-hidden="true">
            {ends.map((s) => (
              <span key={s.key} style={{ top: `${(s.top / H) * 100}%` }}><i style={{ background: s.color }} />{s.label} {signed(s.v)}</span>
            ))}
          </div>
          {h && (
            <>
              <span className="gb-crosshair" style={{ left: `${hx}%` }} />
              {SERIES.map((s) => (
                <span key={s.key} className="gb-chart-dot" style={{ left: `${hx}%`, top: `${(geo.y(h[s.key]) / H) * 100}%`, background: s.color }} />
              ))}
              <div className={`gb-tooltip${hx > 65 ? ' left' : ''}`} style={{ left: `${hx}%` }} role="status">
                <span>{fmtDate(h.ts)} · after trade {hover + 1}</span>
                {SERIES.map((s) => (
                  <span key={s.key} className="gb-side-tip"><i style={{ background: s.color }} />{s.label} <b>{signed(h[s.key])}</b></span>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
      <div className="gb-chart-x" aria-hidden="true">
        {ticks.map((t, i) => <span key={i}>{fmtMonth(t)}</span>)}
      </div>
    </div>
  );
}

/** Long, short and combined results side by side, with ₹ at the strategy's lots × lot size. */
export default function SideReport({ trades = [], risk }) {
  const perPoint = (Number(risk?.lots) || 1) * (Number(risk?.lotSize) || 1);
  const { rows, events } = useMemo(() => {
    const byExit = [...trades].sort((a, b) => a.exitTs - b.exitTs);
    const long = byExit.filter((t) => t.side === 'long');
    const short = byExit.filter((t) => t.side === 'short');
    const ev = [];
    let l = 0, s = 0;
    for (const t of byExit) {
      if (t.side === 'long') l += t.points; else s += t.points;
      ev.push({ ts: t.exitTs, long: l, short: s, total: l + s });
    }
    if (ev.length) ev.unshift({ ts: byExit[0].entryTs, long: 0, short: 0, total: 0 });
    return {
      rows: [
        { ...SERIES[1], ...stats(long) },
        { ...SERIES[2], ...stats(short) },
        { ...SERIES[0], ...stats(byExit) },
      ],
      events: ev,
    };
  }, [trades]);

  if (!trades.length) return null;

  return (
    <section aria-labelledby="bysideh" className="gb-section">
      <div className="gb-section-head">
        <h2 id="bysideh" className="gb-h2">Long · Short · Combined</h2>
        <span className="gb-muted">Cumulative points as each trade closes · ₹ at {perPoint.toLocaleString('en-IN')} per point</span>
      </div>
      <div className="gb-card" style={{ padding: 16 }}>
        <CumulativeChart events={events} />
        <div className="gb-table-wrap" style={{ marginTop: 12 }}>
          <table className="gb-table">
            <thead>
              <tr><th>Side</th><th>Trades</th><th>Win %</th><th>Net pts</th><th>Avg / trade</th><th>Max drawdown</th><th>Net ₹</th><th>Max DD ₹</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} style={r.key === 'total' ? { fontWeight: 600 } : undefined}>
                  <td><i className="gb-side-swatch" style={{ background: r.color }} aria-hidden="true" />{r.label}</td>
                  <td>{r.n}</td>
                  <td>{r.n ? (r.winRate * 100).toFixed(1) : '—'}</td>
                  <td className={tone(r.points)}>{signed(r.points)}</td>
                  <td className={tone(r.avg)}>{r.n ? signed(r.avg, 1) : '—'}</td>
                  <td className={r.maxDd ? 'gb-neg' : ''}>{r.maxDd ? signed(-r.maxDd) : '0'}</td>
                  <td className={tone(r.points)}>{signed(r.points * perPoint)}</td>
                  <td className={r.maxDd ? 'gb-neg' : ''}>{r.maxDd ? signed(-r.maxDd * perPoint) : '0'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="gb-muted" style={{ margin: '8px 0 0' }}>
          Each side's drawdown is measured on its own; the combined drawdown can be smaller when one side gains while the other loses.
        </p>
      </div>
    </section>
  );
}
