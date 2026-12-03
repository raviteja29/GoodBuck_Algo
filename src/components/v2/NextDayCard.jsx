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

/** "Predict next day": similar week (fixed expiry week) × rolling similar day → the next session, with its walk-forward backtest. */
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
                  <thead><tr><th>Day</th><th>Predicted</th><th>Actual</th><th className="gb-hide-sm">Touched</th><th className="gb-hide-sm">Closed</th></tr></thead>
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
                <div className="gb-nd-sub">Backtest · {B.predictions} predictions ({fmtDay(v.history.from, true)} → {fmtDay(v.history.to, true)}, walk-forward)</div>
                <div className="gb-nd-facts">
                  <span>Direction right <b>{pct(B.dirRight, B.predictions)}</b></span>
                  <span className="gb-muted">vs always "up" {pct(B.upDays, B.predictions)} · always "down" {pct(B.predictions - B.upDays, B.predictions)}</span>
                </div>
                <p className="gb-muted gb-nd-note">Each prediction only used data from before its week. If a predicted row looks like "All days", the direction adds nothing there.</p>
              </div>
              <LevelTable rows={B.next} title="Key levels · next day (09:15–15:30)" caption="The fixed week's High / Mid / Low on the predicted session. Closes = the 15:30 close." />
              <LevelTable rows={B.expiry} title="Key levels · until expiry" caption="From the predicted day's 09:15 to the expiry's 15:30 close (all GIFT hours in between count for touches)." />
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
