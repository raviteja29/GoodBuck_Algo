import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { LiveService } from '../../services/StrategyService';
import { Segmented } from './AlertParts';
import { fmt } from './alertUtils';
import '../../styles/live.css';
import '../../styles/triggers.css';

// Trades: every spread placed (from triggers and strategies), P&L by day.

const STATUS = { planned: 'Placing…', opening: 'Placing…', open: 'Open', partial: 'Buy leg only', closing: 'Closing…', closed: 'Closed', failed: 'Failed', skipped: 'Not placed' };
const rupees = (v) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}₹${Math.abs(Math.round(v)).toLocaleString('en-IN')}` : '—');
const signCls = (v) => (v > 0 ? 'gb-pos' : v < 0 ? 'gb-neg' : '');
const dayIST = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);
const dayText = (d) => new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
const timeText = (ms) => (ms ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour12: false, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(ms)) : '—');
const spreadName = (p) => (p.shortStrike
  ? (p.kind === 'debit' ? `Buy ${p.longStrike} ${p.optionType} / Sell ${p.shortStrike} ${p.optionType}` : `Sell ${p.shortStrike} ${p.optionType} / Buy ${p.longStrike} ${p.optionType}`)
  : '300W spread');
const entryNet = (p) => {
  const b = p.legs?.find((l) => l.role === 'buy')?.entry?.price;
  const s = p.legs?.find((l) => l.role === 'sell')?.entry?.price;
  return Number.isFinite(b) && Number.isFinite(s) ? (p.kind === 'debit' ? b - s : s - b) : null;
};

const TradesPage = () => {
  const [days, setDays] = useState('30');
  const [mode, setMode] = useState('all');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(() => LiveService.history(Number(days)).then((d) => { setData(d); setError(null); }).catch((e) => setError(e.message)), [days]);
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);

  const rows = useMemo(() => (data?.positions || []).filter((p) => mode === 'all' || p.mode === mode), [data, mode]);
  const closed = rows.filter((p) => p.status === 'closed' && Number.isFinite(p.pnl));
  const total = closed.reduce((s, p) => s + p.pnl, 0);
  const wins = closed.filter((p) => p.pnl > 0).length;
  const pcts = closed.filter((p) => p.margin > 0).map((p) => (p.pnl / p.margin) * 100);
  const byDay = useMemo(() => {
    const m = new Map();
    for (const p of closed) {
      const d = dayIST(p.closedAt || p.createdAt);
      const x = m.get(d) || { day: d, n: 0, pnl: 0, wins: 0 };
      x.n += 1; x.pnl += p.pnl; if (p.pnl > 0) x.wins += 1;
      m.set(d, x);
    }
    return [...m.values()].sort((a, b) => b.day.localeCompare(a.day));
  }, [closed]);

  return (
    <>
      <div className="gb-page-head">
        <div>
          <h1 className="gb-title">Trades</h1>
          <p className="gb-subtitle">Every spread placed by your triggers and strategies, with P&amp;L by day.</p>
        </div>
      </div>

      <div className="gb-tr-filters">
        <Segmented label="Period" options={[['7', '7 days'], ['30', '30 days'], ['90', '90 days']]} value={days} onChange={setDays} />
        <Segmented label="Orders" options={[['all', 'All'], ['paper', 'Paper'], ['live', 'Real']]} value={mode} onChange={setMode} />
      </div>
      {error && <div className="gb-note gb-note-error" role="alert">{error}</div>}

      <div className="gb-card gb-tr-status" role="status">
        <span>P&amp;L <b className={signCls(total)}>{rupees(total)}</b></span>
        <span>{closed.length} closed · {wins} won · {closed.length - wins} lost</span>
        <span>Win rate <b>{closed.length ? `${fmt((wins / closed.length) * 100)}%` : '—'}</b></span>
        <span>Average return <b className={signCls(pcts.length ? pcts.reduce((a, b) => a + b, 0) : 0)}>{pcts.length ? `${fmt(pcts.reduce((a, b) => a + b, 0) / pcts.length)}% of margin` : '—'}</b></span>
      </div>

      <section aria-labelledby="td-day" className="gb-section">
        <div className="gb-section-head"><h2 id="td-day" className="gb-h2">By day</h2></div>
        <div className="gb-card gb-table-wrap">
          {!byDay.length ? <p className="gb-muted gb-live-pad">{data ? 'No closed trades in this period.' : 'Loading…'}</p> : (
            <table className="gb-table gb-live-table gb-tr-recent">
              <thead><tr><th scope="col">Day</th><th scope="col">Trades</th><th scope="col">Won</th><th scope="col">P&amp;L</th></tr></thead>
              <tbody>{byDay.map((d) => <tr key={d.day}><td>{dayText(d.day)}</td><td>{d.n}</td><td>{d.wins}</td><td className={signCls(d.pnl)}>{rupees(d.pnl)}</td></tr>)}</tbody>
            </table>
          )}
        </div>
      </section>

      <section aria-labelledby="td-all" className="gb-section">
        <div className="gb-section-head"><h2 id="td-all" className="gb-h2">All trades</h2><span className="gb-muted">{rows.length}</span></div>
        {rows.length > 0 && (
          <ul className="gb-card gb-list gb-phone-only gb-td-cards">
            {rows.map((p) => (
              <li key={p.id}>
                <div className="gb-td-line"><b>{p.source?.name}</b><b className={signCls(p.pnl)}>{rupees(p.pnl)}{p.margin > 0 && Number.isFinite(p.pnl) ? ` · ${fmt((p.pnl / p.margin) * 100)}%` : ''}</b></div>
                <div>{p.kind === 'debit' ? 'Debit' : 'Credit'} · {spreadName(p)} · {p.lots} lot{p.lots > 1 ? 's' : ''}</div>
                <div className="gb-muted gb-live-small">{timeText(p.openedAt || p.createdAt)} · {p.mode === 'paper' ? 'Paper' : 'Real'} · <span className={`gb-live-stage is-${p.status}`}>{STATUS[p.status] || p.status}</span>{p.exitReason || p.error ? ` · ${p.exitReason || p.error}` : ''}</div>
              </li>
            ))}
          </ul>
        )}
        <div className={`gb-card gb-table-wrap${rows.length ? ' gb-desk-only' : ''}`}>
          {!rows.length ? <p className="gb-muted gb-live-pad">{data ? 'No trades in this period.' : 'Loading…'}</p> : (
            <table className="gb-table gb-live-table gb-tr-recent">
              <thead><tr><th scope="col">Opened</th><th scope="col">From</th><th scope="col">Spread</th><th scope="col" className="gb-phone-hide">Entry</th><th scope="col">Result</th><th scope="col">P&amp;L</th></tr></thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.id}>
                    <td className="gb-live-nowrap">{timeText(p.openedAt || p.createdAt)}{p.closedAt ? <div className="gb-muted gb-live-small">closed {timeText(p.closedAt)}</div> : null}</td>
                    <td>{p.source?.name}<div className="gb-muted gb-live-small">{p.source?.type === 'trigger' ? 'Trigger' : 'Strategy'} · {p.mode === 'paper' ? 'Paper' : 'Real'}</div></td>
                    <td>{p.kind === 'debit' ? 'Debit' : 'Credit'} · {spreadName(p)}<div className="gb-muted gb-live-small">{p.expiry || ''} · {p.lots} lot{p.lots > 1 ? 's' : ''}</div></td>
                    <td className="gb-live-nowrap gb-phone-hide">{Number.isFinite(entryNet(p)) ? `${fmt(entryNet(p))} pts` : '—'}{p.margin ? <div className="gb-muted gb-live-small">margin {rupees(p.margin)}</div> : null}</td>
                    <td><span className={`gb-live-stage is-${p.status}`}>{STATUS[p.status] || p.status}</span><div className="gb-muted gb-live-small">{p.exitReason || p.error || ''}</div></td>
                    <td className={`gb-live-nowrap ${signCls(p.pnl)}`}>{rupees(p.pnl)}{p.margin > 0 && Number.isFinite(p.pnl) ? <div className="gb-live-small">{fmt((p.pnl / p.margin) * 100)}%</div> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </>
  );
};

export default TradesPage;
