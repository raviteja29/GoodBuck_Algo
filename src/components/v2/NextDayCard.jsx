import React, { useEffect, useState } from 'react';
import { OptionsService } from '../../services/StrategyService';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDay = (d, year = false) => {
  if (!d) return '—';
  const x = new Date(`${d}T00:00:00Z`);
  return `${WEEKDAYS[x.getUTCDay()]} ${x.getUTCDate()} ${MONTHS[x.getUTCMonth()]}${year ? ` ${String(x.getUTCFullYear()).slice(2)}` : ''}`;
};
const n0 = (v) => (v == null ? '—' : Math.round(v).toLocaleString('en-IN'));
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '—');
const signed = (v, suffix = '') => (v == null ? '—' : `${v > 0 ? '+' : ''}${v}${suffix}`);
const touchedList = (t) => (t ? ['High', 'Mid', 'Low'].filter((k) => t[k]).join(', ') || 'none' : '—');
const Dir = ({ dir }) => <b className={dir === 'up' ? 'gb-pos' : 'gb-neg'}>{dir === 'up' ? '▲ Up' : '▼ Down'}</b>;

function LevelTable({ rows, title, caption }) {
  return (
    <div className="gb-card gb-nd-block">
      <div className="gb-nd-sub">{title}</div>
      <p className="gb-muted gb-nd-note">{caption}</p>
      <div className="gb-table-wrap">
        <table className="gb-table">
          <thead>
            <tr>
              <th>Predicted</th><th>Cases</th><th>Direction right</th>
              <th>High touched</th><th>Closed above High</th><th>Closed on predicted side of Mid</th>
              <th>Low touched</th><th>Closed below Low</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.label} className={r.dir ? '' : 'gb-nd-base'}>
                <td>{r.label}</td>
                <td>{r.n}</td>
                <td>{r.dir ? pct(r.dirRight, r.n) : `${pct(r.up, r.n)} up`}</td>
                <td>{pct(r.highTouch, r.n)}</td>
                <td>{pct(r.highBreak, r.n)}</td>
                <td>{r.dir ? pct(r.midSide, r.n) : `${pct(r.midSide, r.n)} above`}</td>
                <td>{pct(r.lowTouch, r.n)}</td>
                <td>{pct(r.lowBreak, r.n)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const zoneShort = { 'above High': '>H', 'Mid–High': 'M–H', 'Low–Mid': 'L–M', 'below Low': '<L' };

function toCsv(rows) {
  const head = ['Predicted day', 'Fixed week from', 'Expiry', 'Rolling day', 'Position', 'High', 'Mid', 'Low', 'Predicted', 'Vote', 'Predicted touches', 'Predicted close',
    'Prev 15:30 close', '09:15 open', 'Pts 09:15→15:30', 'Best move in predicted direction', 'Pts from prev close', 'Range pts', 'Touched', 'Closed', 'Right',
    'Expiry day', 'Pts to expiry', 'Touched till expiry', 'Expiry closed', 'Right at expiry',
    ...[1, 2, 3].flatMap((i) => [`Match ${i} week`, `Match ${i} week score`, `Match ${i} day`, `Match ${i} day score`, `Match ${i} combined`, `Match ${i} next day %`])];
  const q = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const lines = rows.map((r) => [
    r.day, r.week[0], r.week[1], r.rolling, `+${r.pos}`, ...r.levels, r.dir, `${r.agree}/${r.of}`, r.predTouch || 'none', r.predZone,
    r.rollClose, r.open, r.chg, r.best, r.prevChg, r.range, r.touched || 'none', r.zone, r.right ? 'yes' : 'no',
    r.expiry?.day, r.expiry?.chg, r.expiry ? r.expiry.touched || 'none' : '', r.expiry?.zone, r.expiry ? (r.expiry.right ? 'yes' : 'no') : '',
    ...[0, 1, 2].flatMap((i) => { const m = r.matches[i]; return m ? [`${m.week[0]} → ${m.week[1]}`, m.wScore, `${m.day} (+${m.pos})`, m.dScore, m.combined, m.chgPct] : ['', '', '', '', '', '']; }),
  ].map(q).join(','));
  return [head.map(q).join(','), ...lines].join('\n');
}

function download(rows) {
  const url = URL.createObjectURL(new Blob([toCsv(rows)], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url; a.download = `next-day-predictions-${rows[0]?.day || 'all'}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Every walk-forward prediction, newest first; filters; tap a row for its 3 matches. */
function PredictionList({ total }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [dir, setDir] = useState('all');
  const [result, setResult] = useState('all');
  const [vote, setVote] = useState('all');
  const [shown, setShown] = useState(50);
  const [expanded, setExpanded] = useState(null);

  useEffect(() => {
    if (!open || rows) return;
    OptionsService.nextDayRows().then((d) => setRows(d.rows || [])).catch((e) => setError(e.message));
  }, [open, rows]);

  const list = (rows || []).filter((r) => (dir === 'all' || r.dir === dir)
    && (result === 'all' || (result === 'right') === r.right)
    && (vote === 'all' || `${r.agree}` === vote));
  const rightN = list.filter((r) => r.right).length;
  const sel = (value, set, opts, label) => (
    <label>{label} <select className="gb-opt-select" value={value} onChange={(e) => { set(e.target.value); setShown(50); }}>
      {opts.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
    </select></label>
  );

  return (
    <div className="gb-card gb-nd-block">
      <button type="button" className="gb-nd-toggle" aria-expanded={open} onClick={() => setOpen((x) => !x)}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> All predictions ({total})
      </button>
      {open && (
        <>
          {error && <p className="gb-nd-note" role="alert">{error}</p>}
          {!rows && !error && <p className="gb-muted gb-nd-note">Loading predictions…</p>}
          {rows && (
            <>
              <div className="gb-nd-filters">
                {sel(dir, setDir, [['all', 'All'], ['up', 'Up'], ['down', 'Down']], 'Predicted')}
                {sel(vote, setVote, [['all', 'All'], ['3', '3 of 3'], ['2', '2 of 3']], 'Vote')}
                {sel(result, setResult, [['all', 'All'], ['right', 'Right'], ['wrong', 'Wrong']], 'Result')}
                <span className="gb-muted">{list.length} shown · {pct(rightN, list.length)} right</span>
                <button type="button" className="gb-btn gb-btn-secondary gb-cc-small" onClick={() => download(list)} disabled={!list.length}>Download CSV</button>
              </div>
              <div className="gb-table-wrap">
                <table className="gb-table">
                  <thead>
                    <tr>
                      <th className="gb-l">Day</th><th>Predicted</th><th>09:15→15:30</th><th>Best move</th><th className="gb-hide-sm">Range</th>
                      <th className="gb-hide-sm">Touched</th><th className="gb-hide-sm">Closed</th><th className="gb-hide-sm">Till expiry</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.slice(0, shown).map((r) => {
                      const isOpen = expanded === r.day;
                      return (
                        <React.Fragment key={r.day}>
                          <tr className="gb-nd-row" onClick={() => setExpanded(isOpen ? null : r.day)} aria-expanded={isOpen}>
                            <td className="gb-l">{fmtDay(r.day, true)} <span className="gb-muted">{isOpen ? '▾' : '▸'}</span></td>
                            <td><Dir dir={r.dir} /> <span className="gb-muted">{r.agree}/{r.of}</span></td>
                            <td className={r.chg > 0 ? 'gb-pos' : 'gb-neg'}>{signed(Math.round(r.chg))} {r.right ? '✓' : '✗'}</td>
                            <td>{r.best == null ? '—' : `${r.dir === 'up' ? '▲' : '▼'} ${n0(r.best)}`}</td>
                            <td className="gb-hide-sm">{n0(r.range)}</td>
                            <td className="gb-hide-sm">{r.touched || '—'}</td>
                            <td className="gb-hide-sm">{zoneShort[r.zone] || r.zone}</td>
                            <td className="gb-hide-sm">{r.expiry ? `${signed(Math.round(r.expiry.chg))} ${r.expiry.right ? '✓' : '✗'} · ${zoneShort[r.expiry.zone]}` : '—'}</td>
                          </tr>
                          {isOpen && (
                            <tr className="gb-nd-detail">
                              <td colSpan={8} className="gb-l">
                                <div>Week {fmtDay(r.week[0])} → {fmtDay(r.week[1])} (H {n0(r.levels[0])} · M {n0(r.levels[1])} · L {n0(r.levels[2])}) + {fmtDay(r.rolling)} (+{r.pos}) · prev 15:30 close {n0(r.rollClose)} · 09:15 open {n0(r.open)} · from prev close {signed(Math.round(r.prevChg))} pts</div>
                                <div className="gb-muted">Predicted touches {r.predTouch || 'none'} · close {r.predZone} | Actual range {n0(r.range)} · touched {r.touched || 'none'} · closed {r.zone}{r.expiry ? ` | Expiry ${fmtDay(r.expiry.day)}: ${signed(Math.round(r.expiry.chg))} pts, touched ${r.expiry.touched || 'none'}, closed ${r.expiry.zone}` : ''}</div>
                                {r.matches.map((m, i) => (
                                  <div key={i}>#{i + 1} {fmtDay(m.week[0], true)} → {fmtDay(m.week[1])} ({m.wScore}) · day {fmtDay(m.day)} +{m.pos} ({m.dScore}) · combined {m.combined} → {fmtDay(m.next)} <span className={m.chgPct > 0 ? 'gb-pos' : 'gb-neg'}>{signed(m.chgPct, '%')}</span></div>
                                ))}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {shown < list.length && (
                <button type="button" className="gb-btn gb-btn-secondary gb-cc-small gb-nd-more" onClick={() => setShown((x) => x + 100)}>Show more ({list.length - shown} left)</button>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

/** "Predict next day": similar week (fixed expiry week) × rolling similar day → the next session, with its walk-forward backtest. */
const rupees = (v) => (v == null ? '—' : `${v < 0 ? '−' : ''}₹${Math.abs(v).toLocaleString('en-IN')}`);
const ptsCls = (v) => (v > 0 ? 'gb-pos' : v < 0 ? 'gb-neg' : '');
const fmtAt = (ms) => {
  if (!ms) return '—';
  const d = new Date(ms + 330 * 60000);
  return `${fmtDay(d.toISOString().slice(0, 10))} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};
const monthName = (m) => (m ? `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(2, 4)}` : '—');

function StatsTable({ rows, first = 'Trades' }) {
  return (
    <div className="gb-table-wrap">
      <table className="gb-table">
        <thead>
          <tr>
            <th className="gb-l">{first}</th><th>Trades</th><th>Win %</th><th>SL hit</th><th>Target hit</th>
            <th>Avg risk</th><th>Avg pts</th><th>Avg R</th><th>Total pts</th><th>Total ₹</th>
            <th>Max drawdown</th><th className="gb-hide-sm">Worst trade · gaps past SL</th><th className="gb-hide-sm">Losing streak</th><th className="gb-hide-sm">Worst month</th><th className="gb-hide-sm">Days held · carried</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((g) => (
            <tr key={g.label} className={/all\)|Both|any/.test(g.label) ? 'gb-nd-base' : ''}>
              <td className="gb-l">{g.label}</td>
              <td>{g.n}</td>
              {g.n ? (
                <>
                  <td>{pct(g.wins, g.n)}</td>
                  <td>{pct(g.sl, g.n)}</td>
                  <td>{pct(g.target, g.n)}</td>
                  <td>{n0(g.avgRisk)} <span className="gb-muted">(max {n0(g.maxRisk)})</span></td>
                  <td className={ptsCls(g.avgPts)}>{signed(Math.round(g.avgPts))}</td>
                  <td className={ptsCls(g.avgR)}>{signed(g.avgR)}</td>
                  <td className={ptsCls(g.totalPts)}>{signed(Math.round(g.totalPts))}</td>
                  <td className={ptsCls(g.totalRs)}>{rupees(g.totalRs)}</td>
                  <td className="gb-neg">−{n0(g.maxDdPts)} pts · {rupees(-g.maxDdRs)}</td>
                  <td className="gb-hide-sm"><span className={ptsCls(g.worstPts)}>{signed(Math.round(g.worstPts))}</span> · {g.gapLosses}</td>
                  <td className="gb-hide-sm">{g.worstStreak}</td>
                  <td className="gb-hide-sm">{g.worstMonth ? `${monthName(g.worstMonth.month)} ${signed(Math.round(g.worstMonth.pts))}` : '—'}</td>
                  <td className="gb-hide-sm">{g.avgDays} · {pct(g.carried, g.n)}</td>
                </>
              ) : <td colSpan={13} className="gb-muted">No trades</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function tradesCsv(list) {
  const head = ['Day', 'Side', 'Type', 'Vote', 'Touch time', 'Entry time', 'Entry', 'SL', 'Risk pts', 'Entry zone', 'High', 'Mid', 'Low', 'Runs to expiry', 'Exit time', 'Exit', 'Exit reason', 'Pts', 'R', 'Lot', '₹', 'Carried'];
  const q = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const at = (ms) => { const d = new Date(ms + 330 * 60000); return d.toISOString().slice(0, 16).replace('T', ' '); };
  return [head.map(q).join(','), ...list.map((t) => [
    t.day, t.side, t.kind, `${t.agree}/${t.of}`, at(t.touchAt), at(t.entryAt), t.entry, t.sl, t.risk, t.zone, ...t.levels, t.expiry, at(t.exitAt), t.exit, t.reason,
    t.pts, Math.round((t.pts / t.risk) * 100) / 100, t.lot, t.rs, t.carried ? 'yes' : 'no',
  ].map(q).join(','))].join('\n');
}

/** Prediction + HMA 50/130 trend trades: compare exits, by entry zone, and the trades. */
function LevelTradesSection({ T }) {
  const [exitKey, setExitKey] = useState('mid');
  const [lists, setLists] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(false);
  const [side, setSide] = useState('all');
  const [shown, setShown] = useState(50);
  const S = T.strategies.find((s) => s.key === exitKey) || T.strategies[0];

  useEffect(() => {
    if (!open || lists) return;
    OptionsService.nextDayTrades().then((d) => setLists(d.trades || {})).catch((e) => setError(e.message));
  }, [open, lists]);

  const list = ((lists && lists[S.key]) || []).filter((t) => side === 'all' || t.side === side);
  const save = () => {
    const url = URL.createObjectURL(new Blob([tradesCsv(list)], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url; a.download = `trend-trades-${S.key}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const lots = T.lots.map(([d, l]) => `${l} from ${fmtDay(d, true)}`).join(' · ');
  const compare = T.strategies.map((s) => ({ ...s.groups.find((g) => g.label === 'Both sides'), label: s.label }));

  return (
    <div className="gb-card gb-nd-block">
      <div className="gb-nd-sub">Prediction + HMA trend trades · exits at the week levels</div>
      <p className="gb-muted gb-nd-note">
        Short (long is the mirror): HMA 50 crosses below HMA 130; the first touch of HMA 50 while it slopes down, at any hour, marks the level and fixes the SL
        (highest high since HMA 50 last turned up; no setup if more than {T.maxRisk} pts away). Entry at the level on a 09:15–15:30 candle: at once if the touch was in session,
        otherwise when price comes back to it. Re-entries at the level until the SL is hit or the next cross. Only when the entry day&apos;s prediction agrees.
        One short and one long can be open together, each with its own SL. Exits are checked only on 09:15–15:30 candles; otherwise the trade carries on, until expiry at most
        (entered on expiry day → the next expiry). A gap past the SL overnight exits at the 09:15 open, so a loss can be bigger than the risk ("gaps past SL"). Levels = the fixed week&apos;s High / Mid / Low.
        R = points ÷ risk. ₹ = points × lot (futures-equivalent, before costs; lot {lots}).
      </p>

      <div className="gb-nd-sub">All exits compared · both sides</div>
      <StatsTable rows={compare} first="Exit" />

      <div className="gb-nd-filters">
        <label>Exit <select className="gb-opt-select" value={S.key} onChange={(e) => { setExitKey(e.target.value); setShown(50); }}>
          {T.strategies.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
        </select></label>
      </div>
      <div className="gb-nd-sub">{S.label} · by prediction vote</div>
      <StatsTable rows={S.groups} />
      <div className="gb-nd-sub">{S.label} · without the prediction filter (same days)</div>
      <p className="gb-muted gb-nd-note">The same trend trades taken whatever the prediction said. If these rows match the ones above, the prediction adds nothing.</p>
      <StatsTable rows={S.baseline} />
      <div className="gb-nd-sub">{S.label} · by where the entry was against the week levels</div>
      <StatsTable rows={S.zones} first="Entry" />

      <button type="button" className="gb-nd-toggle" aria-expanded={open} onClick={() => setOpen((x) => !x)}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> Trades · {S.label}
      </button>
      {open && (
        <>
          {error && <p className="gb-nd-note" role="alert">{error}</p>}
          {!lists && !error && <p className="gb-muted gb-nd-note">Loading trades…</p>}
          {lists && (
            <>
              <div className="gb-nd-filters">
                <label>Side <select className="gb-opt-select" value={side} onChange={(e) => { setSide(e.target.value); setShown(50); }}>
                  <option value="all">Both</option><option value="short">Short</option><option value="long">Long</option>
                </select></label>
                <span className="gb-muted">{list.length} trades</span>
                <button type="button" className="gb-btn gb-btn-secondary gb-cc-small" onClick={save} disabled={!list.length}>Download CSV</button>
              </div>
              <div className="gb-table-wrap">
                <table className="gb-table">
                  <thead>
                    <tr>
                      <th className="gb-l">Entry</th><th>Side</th><th>Type</th><th>Vote</th><th>Price</th><th>SL · risk</th><th className="gb-hide-sm">Zone</th>
                      <th>Exit</th><th>Reason</th><th>Pts</th><th>₹</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.slice(0, shown).map((t) => (
                      <tr key={`${t.entryAt}-${t.side}`}>
                        <td className="gb-l">{fmtAt(t.entryAt)}</td>
                        <td className={t.side === 'short' ? 'gb-neg' : 'gb-pos'}>{t.side === 'short' ? 'Short' : 'Long'}</td>
                        <td title={t.kind === 'touch' ? '' : `Touched ${fmtAt(t.touchAt)}`}>{t.kind === 'touch' ? 'Touch' : t.kind === 'level' ? `Level (${fmtAt(t.touchAt)})` : 'Re-entry'}</td>
                        <td>{t.agree}/{t.of}</td>
                        <td>{n0(t.entry)}</td>
                        <td>{n0(t.sl)} · {n0(t.risk)}</td>
                        <td className="gb-hide-sm">{t.zone}</td>
                        <td>{fmtAt(t.exitAt)}</td>
                        <td>{t.reason}</td>
                        <td className={ptsCls(t.pts)}>{signed(Math.round(t.pts))}</td>
                        <td className={ptsCls(t.rs)}>{rupees(t.rs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {list.length > shown && <button type="button" className="gb-btn gb-btn-secondary gb-cc-small gb-nd-more" onClick={() => setShown((x) => x + 100)}>Show more</button>}
            </>
          )}
        </>
      )}
    </div>
  );
}

export default function NextDayCard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(true);

  useEffect(() => {
    let alive = true, timer = null;
    const load = () => OptionsService.nextDay()
      .then((d) => {
        if (!alive) return;
        setData(d); setError(null);
        // While the server is (re)computing, check back shortly.
        timer = setTimeout(load, d.status === 'computing' ? 10000 : 15 * 60000);
      })
      .catch((e) => { if (alive) { setError(e.message); timer = setTimeout(load, 60000); } });
    load();
    return () => { alive = false; clearTimeout(timer); };
  }, []);

  const v = data?.status === 'ok' ? data : data?.previous?.status === 'ok' ? data.previous : null;
  const L = v?.latest, P = L?.prediction, B = v?.backtest;

  return (
    <section className="gb-section" aria-labelledby="gb-nd-title">
      <button type="button" className="gb-opt-week" aria-expanded={open} aria-controls="gb-nd-body" onClick={() => setOpen((x) => !x)}>
        <span className="gb-opt-chev" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span id="gb-nd-title" className="gb-h2">Predict next day</span>
        <span className="gb-muted gb-opt-week-meta">
          {L ? `Week ${fmtDay(L.week.from)} → ${fmtDay(L.week.expiry)} + ${fmtDay(L.rollingDay)} → ${fmtDay(L.predicting)}` : 'similar week × rolling day'}
        </span>
      </button>
      {open && (
        <div id="gb-nd-body" className="gb-sim">
          {error && <div className="gb-card gb-opt-msg" role="alert">{error}</div>}
          {data?.status === 'computing' && (
            <div className="gb-card gb-opt-msg">{v ? 'Updating with the latest day… (showing the previous result)' : 'Running the 3-year backtest… this takes up to a minute.'}</div>
          )}
          {data?.status === 'error' && <div className="gb-card gb-opt-msg" role="alert">Backtest failed: {data.error}</div>}
          {data?.status === 'no-data' && <div className="gb-card gb-opt-msg">No GIFT NIFTY history yet. It downloads on the next save after you log in.</div>}
          {!data && !error && <div className="gb-card gb-opt-msg">Loading…</div>}

          {v && !L && <div className="gb-card gb-opt-msg">No prediction yet: a complete expiry week and enough history are needed.</div>}

          {L && P && (
            <>
              <p className="gb-muted gb-sim-help">
                Fixed week = the last expiry week ({fmtDay(L.week.from)} → {fmtDay(L.week.expiry)}), rolling day = the latest complete day ({fmtDay(L.rollingDay)}, {L.position} day{L.position === 1 ? '' : 's'} after expiry).
                Every earlier run of the same trading days is scored like Similar weeks; the day at the same position after it (±1) is scored against {fmtDay(L.rollingDay)}.
                Combined = week × day. The top 3 vote on the next session (09:15–15:30). Analysis only — it doesn't change any trade.
              </p>
              <div className="gb-card gb-nd-block">
                <div className="gb-nd-head">
                  <div>
                    <div className="gb-muted">Prediction for {fmtDay(L.predicting)}</div>
                    <div className="gb-nd-dir"><Dir dir={P.dir} /> <span className="gb-muted">({P.agree} of {P.of} agree)</span></div>
                  </div>
                  <div className="gb-nd-levels">
                    <span>High <b>{n0(L.week.levels.High)}</b></span>
                    <span>Mid <b>{n0(L.week.levels.Mid)}</b></span>
                    <span>Low <b>{n0(L.week.levels.Low)}</b></span>
                  </div>
                </div>
                <div className="gb-nd-facts">
                  <span>Range ~<b>{n0(P.range)}</b> pts</span>
                  <span>Up to ~<b>{n0(P.upTo)}</b> · down to ~<b>{n0(P.downTo)}</b> <span className="gb-muted">(from {n0(L.close)})</span></span>
                  <span>Touch votes: High {P.touch.High}/3 · Mid {P.touch.Mid}/3 · Low {P.touch.Low}/3</span>
                  <span>Close: {P.zone}</span>
                </div>
                <div className="gb-table-wrap">
                  <table className="gb-table">
                    <thead>
                      <tr><th>#</th><th className="gb-l">Similar week</th><th>Week</th><th className="gb-l">Similar day</th><th>Day</th><th>Combined</th><th className="gb-l">Next day did</th><th className="gb-hide-sm">Range</th><th className="gb-l gb-hide-sm">Touched (own H/M/L)</th><th className="gb-l gb-hide-sm">Closed</th></tr>
                    </thead>
                    <tbody>
                      {P.matches.map((m, i) => (
                        <tr key={m.weekFrom}>
                          <td>{i + 1}</td>
                          <td className="gb-l">{fmtDay(m.weekFrom, true)} → {fmtDay(m.weekTo)}</td>
                          <td>{m.weekScore}</td>
                          <td className="gb-l">{fmtDay(m.day)} <span className="gb-muted">(+{m.position})</span></td>
                          <td>{m.dayScore}</td>
                          <td><b>{m.combined}</b></td>
                          <td className={`gb-l ${m.next.chgPct > 0 ? 'gb-pos' : 'gb-neg'}`}>{fmtDay(m.next.day)} {signed(m.next.chgPct, '%')}</td>
                          <td className="gb-hide-sm">{m.next.rangePct}%</td>
                          <td className="gb-l gb-hide-sm">{touchedList(m.next.touched)}</td>
                          <td className="gb-l gb-hide-sm">{m.next.zone}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {v?.thisWeek?.length > 0 && (
            <div className="gb-card gb-nd-block">
              <div className="gb-nd-sub">This week so far</div>
              <div className="gb-table-wrap">
                <table className="gb-table">
                  <thead><tr><th>Day</th><th>Predicted</th><th>09:15→15:30</th><th className="gb-hide-sm">Touched</th><th className="gb-hide-sm">Closed</th></tr></thead>
                  <tbody>
                    {v.thisWeek.map((r) => {
                      const right = (r.actual.chg > 0) === (r.prediction.dir === 'up');
                      return (
                        <tr key={r.day}>
                          <td>{fmtDay(r.day)}</td>
                          <td><Dir dir={r.prediction.dir} /> <span className="gb-muted">{r.prediction.agree}/{r.prediction.of}</span></td>
                          <td className={r.actual.chg > 0 ? 'gb-pos' : 'gb-neg'}>{signed(Math.round(r.actual.chg))} pts {right ? '✓' : '✗'}</td>
                          <td className="gb-hide-sm">{touchedList(r.actual.touched)}</td>
                          <td className="gb-hide-sm">{r.actual.zone}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {B && (
            <>
              <div className="gb-card gb-nd-block">
                <div className="gb-nd-sub">Backtest · {B.predictions} predictions ({fmtDay(B.firstDay || v.history.from, true)} → {fmtDay(B.lastDay || v.history.to, true)}, walk-forward)</div>
                <div className="gb-nd-facts">
                  <span>Direction right <b>{pct(B.dirRight, B.predictions)}</b></span>
                  <span className="gb-muted">vs always "up" {pct(B.upDays, B.predictions)} · always "down" {pct(B.predictions - B.upDays, B.predictions)}</span>
                </div>
                <p className="gb-muted gb-nd-note">Right = the 09:15 open → 15:30 close moved the predicted way (the overnight move before 09:15 is not counted). Best move = how far price went the predicted way after 09:15. Each prediction only used data from before its week. If a predicted row looks like "All days", the direction adds nothing there.</p>
              </div>
              <PredictionList total={B.predictions} />
              <LevelTable rows={B.next} title="Key levels · next day (09:15–15:30)" caption="The fixed week's High / Mid / Low on the predicted session. Direction = 09:15 open → 15:30 close." />
              <LevelTable rows={B.expiry} title="Key levels · until expiry" caption="From the predicted day's 09:15 to the expiry's 15:30 close (all GIFT hours in between count for touches)." />
              {B.levelTrades && <LevelTradesSection T={B.levelTrades} />}
              <div className="gb-card gb-nd-block">
                <div className="gb-nd-sub">Cross Pullback first touch of HMA 50 · 09:15–15:00</div>
                <p className="gb-muted gb-nd-note">Entry at the touch, exit at the stop or the 15:30 close. "Agrees" = short on a predicted Down day, long on a predicted Up day. Only days with a prediction.</p>
                <div className="gb-table-wrap">
                  <table className="gb-table">
                    <thead><tr><th>Touch</th><th>Trades</th><th>Win %</th><th>SL hit</th><th>Avg pts</th><th className="gb-hide-sm">Median max fav</th><th className="gb-hide-sm">Median max adv</th></tr></thead>
                    <tbody>
                      {B.touches.map((t) => (
                        <tr key={t.label} className={t.label.endsWith('all') || t.label.startsWith('All') ? 'gb-nd-base' : ''}>
                          <td>{t.label}</td>
                          <td>{t.n}</td>
                          <td>{pct(t.wins, t.n)}</td>
                          <td>{pct(t.sl, t.n)}</td>
                          <td className={t.avgPts > 0 ? 'gb-pos' : t.avgPts < 0 ? 'gb-neg' : ''}>{signed(t.avgPts)}</td>
                          <td className="gb-hide-sm">{n0(t.medMfe)}</td>
                          <td className="gb-hide-sm">{n0(t.medMae)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
