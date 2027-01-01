import React, { useEffect, useState } from 'react';
import { OptionsService } from '../../services/StrategyService';

const IST = 'Asia/Kolkata';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY = 86400000;
const fmt = (ms, opts) => new Intl.DateTimeFormat('en-IN', { timeZone: IST, ...opts }).format(new Date(ms));
// A stretch runs 06:00 → 06:00 IST, so its last day is the one before its end.
const wd = (day) => WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()];
const fmtPart = (v) => (v == null ? '—' : v);
const fmtDays = (days) => days.map(wd).join(' · ');
const fmtRange = (start, end, year = true) => `${fmt(start, { weekday: 'short', day: '2-digit', month: 'short' })} – ${fmt(end - DAY + 1, { weekday: 'short', day: '2-digit', month: 'short', ...(year ? { year: 'numeric' } : {}) })}`;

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

  const choose = (r) => { saveRange(r); setRange(r); if (r) setDraft(r); };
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
          {o?.status === 'ok' && (
            <div className="gb-sim-opt-section">
              <div className="gb-sim-opt-banner">
                <div>
                  <span className="gb-h2">Strike-Agnostic Dual-Option + GIFT Radar</span>
                  <span className="gb-muted gb-sim-opt-meta">
                    Active Exp {o.currentMeta.expiry} · {o.currentMeta.ceLabel} (SMA50 ₹{o.currentMeta.ceAnchorSma50}) &amp; {o.currentMeta.peLabel} (SMA50 ₹{o.currentMeta.peAnchorSma50}) · {o.tradingDays} NSE day{o.tradingDays === 1 ? '' : 's'} vs {o.cyclesCompared} weekly cycles
                  </span>
                </div>
              </div>
              <p className="gb-muted gb-sim-help">
                Compares <b>50-OTM CE</b> (35%) + <b>50-OTM PE</b> (35%) option chart structure (HMA 50, HMA 130, SMA 50 &amp; ribbon gaps normalized as % vs initial Option SMA 50) + <b>GIFT NIFTY</b> (30%), aligned by cycle day across any strike or index level. Dashed 0% line = initial Option SMA 50 (below 0% = seller decay zone).
              </p>
              <div className="gb-sim-grid">
                {o.matches.map((m, i) => {
                  const dayLabels = o.days.map((d, k) => `${wd(d)}/${wd(m.days[k])}`);
                  return (
                    <article key={m.expiry} className="gb-card gb-sim-card" aria-label={`Option Match ${i + 1}: Expiry ${m.expiry}, score ${m.score}`}>
                      <div className="gb-sim-head">
                        <div>
                          <div className="gb-sim-week">Exp {m.expiry} · {fmtRange(m.weekStart, m.weekEnd)}</div>
                          <div className="gb-muted">Matched 50-OTM: <b>{m.ceStrike} CE</b> (SMA50 ₹{m.ceAnchorSma50}) · <b>{m.peStrike} PE</b> (SMA50 ₹{m.peAnchorSma50})</div>
                          <div className="gb-muted">
                            CE Structure {fmtPart(m.ceScore)} · PE Structure {fmtPart(m.peScore)}{m.giftScore != null ? ` · GIFT ${m.giftScore}` : ''}
                          </div>
                        </div>
                        <div className="gb-sim-score"><b>{m.score}</b><span className="gb-muted">/100</span></div>
                      </div>
                      <div className="gb-sim-opt-pair">
                        <div>
                          <div className="gb-sim-opt-sub">50-OTM Call ({o.currentMeta.ceStrike} CE vs {m.ceStrike} CE · % vs SMA 50)</div>
                          <MiniPath past={m.cePath} current={o.currentCe} labels={dayLabels} label={`${m.expiry} 50-OTM CE`} height={98} />
                        </div>
                        <div>
                          <div className="gb-sim-opt-sub">50-OTM Put ({o.currentMeta.peStrike} PE vs {m.peStrike} PE · % vs SMA 50)</div>
                          <MiniPath past={m.pePath} current={o.currentPe} labels={dayLabels} label={`${m.expiry} 50-OTM PE`} height={98} />
                        </div>
                      </div>
                      {m.outcome && (
                        <div className="gb-sim-outcome">
                          <span className="gb-sim-outcome-badge">{m.outcome.favored}</span>
                          <span className="gb-muted">{m.outcome.summary}</span>
                        </div>
                      )}
                      <div className="gb-sim-legend">
                        <span><i style={{ background: '#0A84FF' }} />Your option (% vs SMA50)</span>
                        <span><i style={{ background: '#A1A1A6' }} />Matched cycle</span>
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
