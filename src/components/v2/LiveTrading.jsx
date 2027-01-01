import React, { useState } from 'react';
import { LiveService } from '../../services/StrategyService';

// Trading on the Live screen: paper / real orders, limits, each strategy's mode,
// and the 300W spreads (questions to confirm, open, recent).

const num = (v) => (Number.isFinite(v) ? v.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '—');
const rupees = (v) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}₹${Math.abs(Math.round(v)).toLocaleString('en-IN')}` : '—');
const fmtWhen = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour12: false, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
const SIDE = { short: 'Short', long: 'Long' };
const STATUS = {
  awaiting: 'Waiting for you', planned: 'Placing…', opening: 'Placing…', open: 'Open', partial: 'Buy leg only',
  closing: 'Closing…', closed: 'Closed', failed: 'Failed', skipped: 'Not placed', expired: 'Expired',
};
const MODE_LABEL = { alerts: 'Alerts only', confirm: 'Confirm', auto: 'Auto' };
const isPkg = (p) => p.plan?.package === 'phase1';
const spread = (p) => (p.shortStrike
  ? `${isPkg(p) ? '3× ' : ''}Sell ${p.shortStrike} ${p.optionType} / Buy ${p.longStrike} ${p.optionType}${isPkg(p) && p.plan?.withOpp ? ` + Opp ${p.plan.oppStrike} ${p.plan.oppType}` : ''}`
  : isPkg(p) ? 'Phase-1 package (strikes set when placed)' : '300W spread (strikes set when placed)');
const PACKAGE_LABEL = { spread: '300W spread', phase1: 'Phase-1 package' };

/** Mode + lots for one strategy (inside its row). */
export function StrategyTradingControls({ s, prefs, onSaved, onError }) {
  const [busy, setBusy] = useState(false);
  const save = async (patch) => {
    if (patch.mode === 'auto' && !window.confirm(`Auto: “${s.name}” will place and close ${prefs.package === 'phase1' ? 'Phase-1 packages (3× 300W spread + Opp buy + Idea B pyramid)' : '300W spreads'} by itself on its signals.\n\nContinue?`)) return;
    setBusy(true);
    try { await LiveService.saveStrategyTrading(s.id, patch); await onSaved(); } catch (e) { onError(e.message); } finally { setBusy(false); }
  };
  if (!prefs) return null;
  return (
    <div className="gb-live-trade-ctl">
      <div className="gb-segmented" role="radiogroup" aria-label={`Trading for ${s.name}`}>
        {Object.entries(MODE_LABEL).map(([m, label]) => (
          <button key={m} type="button" role="radio" aria-checked={prefs.mode === m} disabled={busy} onClick={() => prefs.mode !== m && save({ mode: m })}>{label}</button>
        ))}
      </div>
      <div className="gb-segmented" role="radiogroup" aria-label={`What ${s.name} trades`}>
        {Object.entries(PACKAGE_LABEL).map(([k, label]) => (
          <button key={k} type="button" role="radio" aria-checked={(prefs.package || 'spread') === k} disabled={busy}
            title={k === 'phase1' ? 'Per unit: 3 lots 300W credit spread (sell 50 OTM) + 1 lot Opp buy (expiry ≥ 4 days) + Idea B pyramid. Skips skew ≥ 2.2 and 09:15 entries.' : 'One 300W credit spread per signal'}
            onClick={() => (prefs.package || 'spread') !== k && save({ package: k })}>{label}</button>
        ))}
      </div>
      <label className="gb-live-lots">
        {prefs.package === 'phase1' ? 'Units' : 'Lots'}
        <input type="number" min="1" max="100" step="1" defaultValue={prefs.lots} disabled={busy}
          onBlur={(e) => { const v = Number(e.target.value); if (v !== prefs.lots) save({ lots: v }); }} aria-label={`Lots for ${s.name}`} />
      </label>
    </div>
  );
}

export function TradingSettings({ state, reload, onError }) {
  const st = state.settings;
  const [busy, setBusy] = useState(false);
  const save = async (patch, ask) => {
    if (ask && !window.confirm(ask)) return;
    setBusy(true);
    try { await LiveService.saveTradingSettings(patch); await reload(); } catch (e) { onError(e.message); } finally { setBusy(false); }
  };
  const field = (key, label, hint) => (
    <label className="gb-live-field">
      <span>{label}</span>
      <input type="number" min="0" step="any" defaultValue={st[key]} disabled={busy} onBlur={(e) => { const v = Number(e.target.value); if (v !== st[key]) save({ [key]: v }); }} />
      {hint && <small className="gb-muted">{hint}</small>}
    </label>
  );
  return (
    <div className="gb-card gb-live-settings">
      <div className="gb-live-settings-row">
        <div className="gb-segmented" role="radiogroup" aria-label="Orders">
          <button type="button" role="radio" aria-checked={!st.live} disabled={busy} onClick={() => st.live && save({ live: false })}>Paper</button>
          <button type="button" role="radio" aria-checked={st.live} disabled={busy}
            onClick={() => !st.live && save({ live: true }, 'Switch to REAL orders?\n\nNew spreads will be placed on Kite with real money. Spreads already open stay as they are (paper ones close as paper).')}>Real orders</button>
        </div>
        <button type="button" className={`gb-btn ${st.stopped ? 'gb-btn-primary' : 'gb-btn-danger'}`} disabled={busy}
          onClick={() => save({ stopped: !st.stopped }, st.stopped ? null : 'Stop new trades?\n\nNo new spreads are placed. Open spreads still close on their strategy exits.')}>
          {st.stopped ? 'Resume trading' : 'Stop new trades'}
        </button>
      </div>
      {st.stopped && <div className="gb-note gb-note-warn" role="status"><b>Trading is stopped.</b><span>No new spreads; open ones still close on their exits.</span></div>}
      {st.live && state.orderRoute === 'direct' && (
        <div className="gb-note gb-note-warn" role="status"><b>Real orders need a static IP.</b><span>Kite only accepts API orders from the IP registered in your Kite developer profile, and this server isn't set up as that IP, so Kite will likely reject orders.</span></div>
      )}
      <div className="gb-live-fields">
        {field('maxLots', 'Max lots open', 'All spreads together')}
        {field('dailyLossLimit', 'Daily loss limit (₹)', 'No new spreads after this loss today')}
        {field('bufferPct', 'Limit buffer (%)', 'Limit price = last price ± this')}
        {field('maxChasePct', 'Max chase (%)', 'Never re-price further than this')}
      </div>
      <p className="gb-muted gb-live-small">Today: {rupees(state.realisedToday)} realised · {state.openLots} lot{state.openLots === 1 ? '' : 's'} open · {st.live ? 'real orders' : 'paper (no orders)'}</p>
    </div>
  );
}

function PositionRow({ p, name, onAct, busy }) {
  const pnl = p.status === 'closed' ? p.pnl : p.livePnl;
  const legs = (p.legs || []).filter((l) => l.entry).map((l) => `${l.label || (l.role === 'buy' ? 'B' : 'S')} ${num(l.entry.price)}${l.exit ? ` → ${num(l.exit.price)}` : ''}`).join(' · ');
  const runner = isPkg(p) && p.plan?.p1?.phase === 'runner' && p.status === 'open';
  return (
    <tr className={p.status === 'awaiting' || p.exitRequestedAt ? 'gb-live-ask' : ''}>
      <td className="gb-live-nowrap">{fmtWhen(p.createdAt)}</td>
      <td>{name}<div className="gb-muted gb-live-small">{p.mode === 'paper' ? 'Paper' : 'Real'} · {p.lots} lot{p.lots > 1 ? 's' : ''}{p.qty ? ` (${p.qty})` : ''}</div></td>
      <td>{SIDE[p.side]} · {spread(p)}{p.expiry ? <div className="gb-muted gb-live-small">{p.expiry}{legs ? ` · ${legs}` : ''}</div> : null}</td>
      <td>
        <span className={`gb-live-stage is-${p.status}`}>{STATUS[p.status] || p.status}</span>
        {p.exitRequestedAt && p.status === 'open' && <div className="gb-live-small" style={{ color: 'var(--gb-orange)' }}>Strategy exit: {p.exitReason}</div>}
        {runner && <div className="gb-live-small">Spread closed · Opp runner (floor {num(p.plan.p1.floor)})</div>}
        {p.error && <div className="gb-live-small gb-neg">{p.error}</div>}
      </td>
      <td className={`gb-live-nowrap ${pnl > 0 ? 'gb-pos' : pnl < 0 ? 'gb-neg' : ''}`}>{Number.isFinite(pnl) ? rupees(pnl) : '—'}</td>
      <td className="gb-live-nowrap">
        {p.status === 'awaiting' && (
          <>
            <button type="button" className="gb-btn gb-btn-primary gb-cc-small" disabled={busy} onClick={() => onAct(p, 'open')}>Place spread</button>{' '}
            <button type="button" className="gb-btn gb-btn-secondary gb-cc-small" disabled={busy} onClick={() => onAct(p, 'skip')}>Skip</button>
          </>
        )}
        {['open', 'partial'].includes(p.status) && (
          <button type="button" className={`gb-btn ${p.exitRequestedAt ? 'gb-btn-primary' : 'gb-btn-secondary'} gb-cc-small`} disabled={busy} onClick={() => onAct(p, 'close')}>Close spread</button>
        )}
      </td>
    </tr>
  );
}

export default function LiveTrading({ state, reload, names }) {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState(null);
  if (!state) return null;
  const act = async (p, what) => {
    if (what === 'close' && !window.confirm(`Close ${spread(p)}?\n\nSold leg is bought back first, then the bought leg is sold.`)) return;
    if (what === 'open' && !window.confirm(`Place ${SIDE[p.side].toLowerCase()} ${isPkg(p) ? `Phase-1 package (${p.lots} unit${p.lots > 1 ? 's' : ''})` : `300W spread (${p.lots} lot${p.lots > 1 ? 's' : ''})`}?\n\nBuy leg first, then the sell leg.${state.settings.live ? '\n\nREAL ORDERS.' : '\n\nPaper: no orders.'}`)) return;
    setBusy(p.id); setError(null);
    try { const r = await LiveService.positionAction(p.id, what); setMsg(r.message); await reload(); } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  const positions = state.positions || [];
  return (
    <>
      <section aria-labelledby="lv-trading" className="gb-section">
        <div className="gb-section-head"><h2 id="lv-trading" className="gb-h2">Trading</h2><span className="gb-muted">NIFTY 300W spreads from GIFT NIFTY signals</span></div>
        {error && <div className="gb-note gb-note-error" role="alert">{error}</div>}
        <p className="gb-muted gb-live-small">{state.settings.live ? 'Real orders' : 'Paper (no orders)'}{state.settings.stopped ? ' · new trades stopped' : ''} · today {rupees(state.realisedToday)} · change in <a href="#settings">Settings</a>.</p>
      </section>
      <section aria-labelledby="lv-positions" className="gb-section">
        <div className="gb-section-head"><h2 id="lv-positions" className="gb-h2">Spreads</h2>{msg && <span className="gb-muted" role="status">{msg}</span>}</div>
        <div className="gb-card gb-table-wrap">
          {!positions.length ? (
            <p className="gb-muted gb-live-pad">No spreads yet. Set a running strategy to Confirm or Auto: on its next entry the spread is asked for (Confirm) or placed (Auto) — paper until you switch to real orders.</p>
          ) : (
            <table className="gb-table gb-live-table">
              <thead><tr><th scope="col">When</th><th scope="col">Strategy</th><th scope="col">Spread</th><th scope="col">Status</th><th scope="col">P&amp;L</th><th scope="col"><span className="gb-visually-hidden">Actions</span></th></tr></thead>
              <tbody>{positions.map((p) => <PositionRow key={p.id} p={p} name={names(p.strategyId)} onAct={act} busy={busy === p.id} />)}</tbody>
            </table>
          )}
        </div>
      </section>
    </>
  );
}
