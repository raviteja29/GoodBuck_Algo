import React, { useCallback, useEffect, useState } from 'react';
import AlertService from '../../services/AlertService';
import { LiveService } from '../../services/StrategyService';
import { Row } from './StrategyBuilder';
import { Segmented, InstrumentSearch, LineInput, OpSelect } from './AlertParts';
import { GIFT, TIMEFRAMES, WATCH, OPS, fmt, when, whenSec, lineName, targetName } from './alertUtils';
import ExitRules from './ExitRules';
import { cleanExits } from './exitRuleUtils';
import '../../styles/alerts.css';
import '../../styles/live.css';
import '../../styles/triggers.css';

// Triggers: when a price (or average) reaches a level, either notify or place a
// 300W NIFTY credit/debit spread automatically, then manage it with exit rules.

const EMPTY = {
  name: '', target: GIFT, watch: 'price', op: '>', value: '', timeframe: '15minute',
  left: { type: 'hma', period: 50 }, right: { type: 'hma', period: 130 }, repeatMin: 5,
  action: { type: 'notify' }, strategy: 'defA80', riskBudget: 50000,
};
const SPREAD_DEFAULT = { type: 'spread', kind: 'credit', bias: 'bullish', lots: 1, exits: [] };
const STATE = {
  armed: { label: 'Watching', cls: 'gb-badge-active' },
  ringing: { label: 'Ringing', cls: 'gb-badge-ringing' },
  off: { label: 'Off', cls: 'gb-badge-paused' },
};
const OPEN = ['planned', 'opening', 'open', 'partial', 'closing'];
const STATUS = { planned: 'Placing…', opening: 'Placing…', open: 'Open', partial: 'Buy leg only', closing: 'Closing…', closed: 'Closed', failed: 'Failed', skipped: 'Not placed', expired: 'Expired', awaiting: 'Waiting for you' };

const rupees = (v) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}₹${Math.abs(Math.round(v)).toLocaleString('en-IN')}` : '—');
const signCls = (v) => (v > 0 ? 'gb-pos' : v < 0 ? 'gb-neg' : '');
const spreadName = (p) => (p.shortStrike
  ? (p.kind === 'debit' ? `Buy ${p.longStrike} ${p.optionType} / Sell ${p.shortStrike} ${p.optionType}` : `Sell ${p.shortStrike} ${p.optionType} / Buy ${p.longStrike} ${p.optionType}`)
  : '300W spread');
const STRATEGY_RULES = [
  'GIFT NIFTY 15m: HMA 50 crosses HMA 130; the first pullback to HMA 50 locks a level; buy when GIFT touches that level again in NSE hours with HMA 130 on the right side of SMA 50.',
  'Buys the ATM CE (long) or PE (short) of the nearest expiry 1-12 days out, only if its 15m lines pass Pattern A or B (never in theta chop). GIFT stop 100-350 points.',
  'Exit: option −50% · opposite option breaks its previous high · after +60% a close below its 15m HMA 50 · GIFT HMA 50 crosses back · expiry day 15:15.',
  'Backtest 2024-26 at ₹50k risk: 80 trades, PF 2.35, +₹9.9L, max drawdown ₹1.8L. Alerts only: no orders are placed.',
];
const SIDE = { long: 'Long', short: 'Short' };
const POS_STATUS = { open: 'Open', exiting: 'Exit at the open', closed: 'Closed' };

function StrategyState({ s }) {
  if (!s) return null;
  const open = (s.positions || []).filter((p) => p.status !== 'closed');
  const last = (s.positions || []).find((p) => p.status === 'closed');
  return (
    <>
      <span className="gb-strat-meta">
        GIFT {fmt(s.close)} · trend {s.trend === 'up' ? 'up' : s.trend === 'down' ? 'down' : '—'} · {when(s.ts)}
        {s.setup && <> · {SIDE[s.setup.side]} setup since {when(s.setup.since)}{s.setup.level != null ? <>, level {fmt(s.setup.level)}</> : ', waiting for the pullback'}{s.setup.signalled ? ' (signalled)' : ''}</>}
      </span>
      {open.map((p) => (
        <span key={p.id} className="gb-al-fired">{POS_STATUS[p.status]}: {p.contract} · bought ₹{fmt(p.entry)} × {p.lots} lot{p.lots > 1 ? 's' : ''} · SL ₹{fmt(p.optionStop)}</span>
      ))}
      {s.lastSignal?.skipped && <span className="gb-strat-meta">Last signal {when(s.lastSignal.ts)} skipped: {s.lastSignal.skipped}</span>}
      {last && <span className="gb-strat-meta">Last closed: {last.contract} <b className={signCls(last.pnl)}>{rupees(last.pnl)}</b></span>}
    </>
  );
}

const actionLabel = (a) => (a?.type === 'spread' ? `${a.bias === 'bullish' ? 'Bullish' : 'Bearish'} ${a.kind} spread · 300W · ${a.lots} lot${a.lots > 1 ? 's' : ''}` : 'Notify');

// ---------- live preview of the spread a trigger would place ----------

function useSpreadPreview({ kind, bias, lots }, on = true) {
  const [p, setP] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    if (!on) return undefined;
    let dead = false;
    const load = () => LiveService.preview({ kind, bias, lots: Number(lots) || 1 })
      .then((r) => { if (!dead) { setP(r); setErr(null); } })
      .catch((e) => { if (!dead) setErr(e.message); });
    load();
    const t = setInterval(load, 3000);
    return () => { dead = true; clearInterval(t); };
  }, [kind, bias, lots, on]);
  return { p, err };
}

function SpreadPreview({ action }) {
  const { p, err } = useSpreadPreview(action);
  if (err && !p) return <div className="gb-note gb-note-info" role="status">Live preview not available: {err}</div>;
  if (!p) return <p className="gb-muted gb-tr-pad">Loading the live preview…</p>;
  const m = p.metrics;
  const [buy, sell] = p.legs;
  return (
    <div className="gb-tr-preview" aria-live="polite">
      <div className="gb-tr-preview-head">
        <b>If it triggered now:</b> {spreadName(p)} · {p.expiry} · {p.lots} lot{p.lots > 1 ? 's' : ''} ({p.qty}) <span className="gb-muted">· NIFTY {fmt(p.niftyLtp)}</span>
      </div>
      <dl className="gb-tr-metrics">
        <div><dt>1. Buy</dt><dd>{buy.symbol} @ {fmt(p.prices[buy.token])}</dd></div>
        <div><dt>2. Sell</dt><dd>{sell.symbol} @ {fmt(p.prices[sell.token])}</dd></div>
        <div><dt>{p.kind === 'debit' ? 'Debit' : 'Credit'}</dt><dd>{m ? fmt(m.net) : '—'} pts</dd></div>
        <div><dt>Max profit</dt><dd className="gb-pos">{m ? rupees(m.maxProfitRs) : '—'}</dd></div>
        <div><dt>Max loss</dt><dd className="gb-neg">{m ? rupees(-m.maxLossRs) : '—'}</dd></div>
        <div><dt>Breakeven</dt><dd>{m ? fmt(m.breakeven) : '—'}</dd></div>
        <div><dt>R:R</dt><dd><b>{m?.rr != null ? `1 : ${fmt(m.rr)}` : '—'}</b></dd></div>
      </dl>
      <p className="gb-muted gb-live-small">Updates every 3 s. Strikes are fixed only when it triggers: ATM from NIFTY 50 at that moment, 300 wide.</p>
    </div>
  );
}

function PreviewLine({ action }) {
  const { p, err } = useSpreadPreview(action);
  if (err && !p) return <span className="gb-muted gb-live-small">Preview: {err}</span>;
  if (!p?.metrics) return null;
  const m = p.metrics;
  return (
    <span className="gb-strat-meta">
      Now: {spreadName(p)} · {p.kind === 'debit' ? 'debit' : 'credit'} {fmt(m.net)} · max profit {rupees(m.maxProfitRs)} · max loss {rupees(-m.maxLossRs)} · <b>R:R 1 : {fmt(m.rr)}</b>
    </span>
  );
}

// ---------- editor ----------

function TriggerEditor({ initial, onCancel, onSaved }) {
  const [a, setA] = useState(initial);
  const [errors, setErrors] = useState({});
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (k, v) => { setA((x) => ({ ...x, [k]: v })); setErrors((e) => ({ ...e, [k]: undefined })); };
  const setAction = (patch) => setA((x) => ({ ...x, action: { ...x.action, ...patch } }));
  const w = a.watch;
  const strategy = w === 'strategy';
  const spread = !strategy && a.action.type === 'spread';

  const save = async () => {
    if (spread && !window.confirm(`When this triggers, a ${actionLabel(a.action)} is placed AUTOMATICALLY (buy leg first, then sell).\n\nPaper or real follows your trading setting. Save?`)) return;
    setBusy(true); setError(null);
    try {
      const action = spread ? { ...a.action, lots: Number(a.action.lots), exits: cleanExits(a.action.exits || []) } : { type: 'notify' };
      const body = strategy
        ? { name: a.name, watch: 'strategy', strategy: a.strategy || 'defA80', riskBudget: a.riskBudget === '' ? '' : Number(a.riskBudget) }
        : { ...a, value: a.value === '' ? '' : Number(a.value), action };
      const saved = a.id ? await AlertService.update(a.id, body) : await AlertService.create(body);
      onSaved(saved);
    } catch (e) {
      setError(e.message);
      setErrors(Object.fromEntries((e.errors || []).map((x) => [x.field.replace(/^action\./, ''), x.message])));
    } finally { setBusy(false); }
  };

  const valueInput = (
    <input type="number" step="any" min="0" className="gb-al-value" aria-label="Price" aria-invalid={!!errors.value} placeholder="26500" value={a.value} onChange={(e) => set('value', e.target.value)} />
  );
  const condErr = errors.value || errors.op || errors['left.period'] || errors['right.period'];
  const opWord = OPS.find(([k]) => k === a.op)?.[1];
  const tf = TIMEFRAMES.find(([k]) => k === a.timeframe)?.[1];

  return (
    <section className="gb-form-group gb-al-editor" aria-labelledby="tr-edit-h">
      <h2 id="tr-edit-h">{a.id ? 'Edit trigger' : 'New trigger'}</h2>
      <h3 className="gb-tr-step">1. When</h3>
      <div className="gb-rows">
        {!strategy && <InstrumentSearch value={a.target} onChange={(t) => set('target', t)} error={errors['target.token'] || errors.target} hint="GIFT NIFTY, NIFTY 50, an option…" />}
        <Row label="Watch" error={errors.watch}>
          <Segmented label="Watch" options={WATCH} value={w} onChange={(v) => set('watch', v)} />
        </Row>
        {strategy && (
          <>
            <Row label="Strategy" hint="GIFT NIFTY 15m, checked as each candle closes" error={errors.strategy}>
              <span className="gb-row-value">Definition A · 80-trade rules (naked option buy)</span>
            </Row>
            <Row label="Risk a trade" hint="Lots = this ÷ (max(½ GIFT stop, ½ premium) × lot size)" error={errors.riskBudget} htmlFor="tr-risk">
              <span className="gb-al-actions">
                <span className="gb-row-value">₹</span>
                <input id="tr-risk" type="number" min="1000" max="1000000" step="1000" className="gb-al-value" value={a.riskBudget} onChange={(e) => set('riskBudget', e.target.value === '' ? '' : Number(e.target.value))} />
              </span>
            </Row>
            <ul className="gb-muted gb-tr-pad">{STRATEGY_RULES.map((t) => <li key={t}>{t}</li>)}</ul>
          </>
        )}
        {!strategy && (
        <Row label="Condition" error={condErr}>
          <span className="gb-al-cond">
            {w === 'price' && <><span className="gb-row-value">Price</span><OpSelect value={a.op} onChange={(v) => set('op', v)} />{valueInput}</>}
            {w === 'line' && <><LineInput id="tr-left" label="Average" value={a.left} onChange={(v) => set('left', v)} /><OpSelect value={a.op} onChange={(v) => set('op', v)} />{valueInput}</>}
            {w === 'cross' && <><LineInput id="tr-left" label="First" value={a.left} onChange={(v) => set('left', v)} /><OpSelect value={a.op} onChange={(v) => set('op', v)} /><LineInput id="tr-right" label="Second" value={a.right} onChange={(v) => set('right', v)} /></>}
          </span>
        </Row>
        )}
        {w !== 'price' && !strategy && (
          <Row label="Candles" hint="Checked when each candle closes" htmlFor="tr-tf">
            <select id="tr-tf" value={a.timeframe} onChange={(e) => set('timeframe', e.target.value)}>
              {TIMEFRAMES.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </Row>
        )}
      </div>

      {!strategy && <h3 className="gb-tr-step">2. Then</h3>}
      {!strategy && <div className="gb-rows">
        <Row label="Action" hint={spread ? 'Placed automatically, once; the trigger then turns off' : 'Telegram and desktop pop-up, repeating until you turn it off'}>
          <Segmented label="Action" options={[['notify', 'Notify me'], ['spread', 'Place a spread']]} value={a.action.type}
            onChange={(v) => setA((x) => ({ ...x, action: v === 'spread' ? { ...SPREAD_DEFAULT, ...(x.action.type === 'spread' ? x.action : {}) } : { type: 'notify' } }))} />
        </Row>
        {spread && (
          <>
            <Row label="Spread" error={errors.kind}>
              <Segmented label="Spread" options={[['credit', 'Credit'], ['debit', 'Debit']]} value={a.action.kind} onChange={(v) => setAction({ kind: v })} />
            </Row>
            <Row label="View" error={errors.bias}>
              <Segmented label="View" options={[['bullish', 'Bullish'], ['bearish', 'Bearish']]} value={a.action.bias} onChange={(v) => setAction({ bias: v })} />
            </Row>
            <Row label="Lots" hint="1 lot = 65" error={errors.lots} htmlFor="tr-lots">
              <input id="tr-lots" type="number" min="1" max="100" step="1" className="gb-al-num" value={a.action.lots} onChange={(e) => setAction({ lots: e.target.value === '' ? '' : Number(e.target.value) })} />
            </Row>
          </>
        )}
      </div>}
      {spread && <SpreadPreview action={a.action} />}

      {spread && (
        <>
          <h3 className="gb-tr-step">3. Exit (stop loss and target)</h3>
          <p className="gb-muted gb-tr-pad">Applied the moment the spread is placed. The first rule met closes it: the sold leg is bought back first. You can change them later on the open spread.</p>
          <ExitRules rules={a.action.exits || []} onChange={(exits) => setAction({ exits })} errors={errors} />
        </>
      )}

      <details className="gb-details gb-al-more">
        <summary>More options</summary>
        <div className="gb-rows">
          {!spread && !strategy && (
            <Row label="Remind me every" hint="Keeps sending until you turn it off" htmlFor="tr-rep">
              <span className="gb-al-actions">
                <input id="tr-rep" type="number" min="1" max="120" className="gb-al-num" value={a.repeatMin} onChange={(e) => set('repeatMin', e.target.value === '' ? '' : Number(e.target.value))} />
                <span className="gb-row-value">min</span>
              </span>
            </Row>
          )}
          <Row label="Name" hint="Optional; we'll name it for you" htmlFor="tr-name">
            <input id="tr-name" type="text" value={a.name} placeholder="e.g. NIFTY breakout" onChange={(e) => set('name', e.target.value)} />
          </Row>
        </div>
      </details>

      {strategy ? (
        <p className="gb-al-preview">On <b>GIFT NIFTY 15m</b>, run <b>Definition A</b> → message me to <b>buy</b> (contract, price, lots for ₹{fmt(Number(a.riskBudget) || 0)} risk, stop) and later to <b>exit</b>.</p>
      ) : (
      <p className="gb-al-preview">
        When <b>{targetName(a.target)}</b>{' '}
        {w === 'price' && <>price {opWord} <b>{a.value === '' ? '…' : fmt(Number(a.value))}</b></>}
        {w === 'line' && <>{tf} <b>{lineName(a.left)}</b> {opWord} <b>{a.value === '' ? '…' : fmt(Number(a.value))}</b></>}
        {w === 'cross' && <>{tf} <b>{lineName(a.left)}</b> {opWord} <b>{lineName(a.right)}</b></>}
        {' → '}<b>{actionLabel(a.action)}</b>{spread ? ' (NSE hours only)' : ''}.
      </p>
      )}

      {error && <div className="gb-note gb-note-error" role="alert">{error}</div>}
      <div className="gb-al-actions">
        <button type="button" className="gb-btn gb-btn-primary" disabled={busy} onClick={save}>{a.id ? 'Save changes' : 'Create trigger'}</button>
        <button type="button" className="gb-btn gb-btn-secondary" onClick={onCancel}>Cancel</button>
      </div>
    </section>
  );
}

// ---------- trigger list ----------

function TriggerRow({ a, onChange, onEdit, onDelete }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const run = async (fn) => {
    setBusy(true); setErr(null);
    try { const r = await fn(); if (r) onChange(r); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const spread = a.action?.type === 'spread';
  const s = a.snapshot;
  const traded = spread && a.state === 'off' && a.fired;
  return (
    <div className={`gb-al-row${a.state === 'ringing' ? ' is-ringing' : ''}`}>
      <div className="gb-strat-main">
        <div className="gb-strat-name">
          <span className="gb-al-name">{a.name}</span>
          <span className={`gb-badge ${traded ? 'gb-badge-active' : STATE[a.state].cls}`}>{traded ? 'Triggered' : STATE[a.state].label}</span>
        </div>
        <span className="gb-strat-meta">{a.target}{a.timeframeLabel ? ` · ${a.timeframeLabel}` : ''} · {a.rule} → <b>{a.watch === 'strategy' ? a.actionText : actionLabel(a.action)}</b></span>
        {a.watch === 'strategy' && a.state === 'armed' && <StrategyState s={s} />}
        {spread && a.action.exits?.length > 0 && <span className="gb-strat-meta">Exits: {a.action.exits.length} rule{a.action.exits.length > 1 ? 's' : ''}</span>}
        {a.state === 'armed' && s && a.watch === 'price' && <span className="gb-strat-meta">Live price {fmt(s.close)} · {whenSec(s.ts)}</span>}
        {a.state === 'armed' && spread && <PreviewLine action={a.action} />}
        {traded && <span className="gb-al-fired">{a.firedText} at {whenSec(a.fired.ts)} · spread placed (see Open spreads)</span>}
        {a.state === 'ringing' && a.fired && <span className="gb-al-fired">{a.firedText} at {a.watch === 'price' ? whenSec(a.fired.ts) : when(a.fired.ts)} · sent {a.sentCount}×</span>}
        {a.error && a.state !== 'off' && <span className="gb-al-error">{a.error}</span>}
        {err && <span className="gb-al-error" role="alert">{err}</span>}
      </div>
      <div className="gb-strat-actions">
        {a.state === 'ringing' && <button type="button" className="gb-btn gb-btn-primary" disabled={busy} onClick={() => run(() => AlertService.turnOff(a.id))}>Turn off</button>}
        <button type="button" className="gb-pill" onClick={() => onEdit(a)}>Edit</button>
        <button type="button" className="gb-btn gb-btn-danger" aria-label={`Delete ${a.name}`} onClick={() => onDelete(a)}>Delete</button>
        <label className="gb-switch-label">
          On
          <input type="checkbox" role="switch" checked={a.state !== 'off'} disabled={busy} aria-label={`Trigger ${a.name}`}
            onChange={(e) => {
              if (e.target.checked && spread && !window.confirm(`Arm “${a.name}”? When it triggers, the spread is placed automatically.`)) return;
              run(() => (e.target.checked ? AlertService.turnOn(a.id) : AlertService.turnOff(a.id)));
            }} />
        </label>
      </div>
    </div>
  );
}

// ---------- open spreads ----------

function OpenSpread({ p, name, reload }) {
  const live = p.marks || {};
  const [editing, setEditing] = useState(false);
  const [rules, setRules] = useState(p.exits || []);
  const [errors, setErrors] = useState({});
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const now = p.now || {};
  const saveExits = async () => {
    setBusy(true); setMsg(null);
    try { await LiveService.setExits(p.id, cleanExits(rules)); setEditing(false); setErrors({}); await reload(); } catch (e) {
      setMsg(e.message); setErrors(Object.fromEntries((e.errors || []).map((x) => [x.field, x.message])));
    } finally { setBusy(false); }
  };
  const close = async () => {
    if (!window.confirm(`Close ${spreadName(p)} now?\n\nThe sold leg is bought back first, then the bought leg is sold.${p.mode === 'live' ? '\n\nREAL ORDERS.' : ''}`)) return;
    setBusy(true); setMsg(null);
    try { const r = await LiveService.positionAction(p.id, 'close'); setMsg(r.message); await reload(); } catch (e) { setMsg(e.message); } finally { setBusy(false); }
  };
  const entryNet = (() => {
    const b = p.legs.find((l) => l.role === 'buy')?.entry?.price;
    const s = p.legs.find((l) => l.role === 'sell')?.entry?.price;
    return Number.isFinite(b) && Number.isFinite(s) ? (p.kind === 'debit' ? b - s : s - b) : null;
  })();
  return (
    <div className="gb-card gb-tr-pos">
      <div className="gb-tr-pos-head">
        <div>
          <div className="gb-strat-name"><span className="gb-al-name">{name}</span><span className={`gb-live-stage is-${p.status}`}>{STATUS[p.status] || p.status}</span>{p.mode === 'paper' && <span className="gb-badge gb-badge-paused">Paper</span>}</div>
          <span className="gb-strat-meta">{p.kind === 'debit' ? 'Debit' : 'Credit'} · {spreadName(p)} · {p.expiry || ''} · {p.lots} lot{p.lots > 1 ? 's' : ''}{p.qty ? ` (${p.qty})` : ''}</span>
        </div>
        <div className="gb-tr-pnl">
          <span className={`gb-tr-pnl-big ${signCls(now.pnl)}`}>{rupees(now.pnl)}</span>
          <span className={`gb-live-small ${signCls(now.pnlPct)}`}>{Number.isFinite(now.pnlPct) ? `${now.pnlPct > 0 ? '+' : ''}${fmt(now.pnlPct)}% of margin` : 'margin —'}</span>
        </div>
      </div>
      <dl className="gb-tr-metrics">
        <div><dt>Spread value</dt><dd>{fmt(now.value)} <span className="gb-muted">(entry {fmt(entryNet)})</span></dd></div>
        <div><dt>Margin</dt><dd>{rupees(p.margin)}</dd></div>
        {p.legs.filter((l) => l.entry).map((l) => (
          <div key={l.token}><dt>{l.role === 'buy' ? 'Bought' : 'Sold'}</dt><dd>{l.symbol} @ {fmt(l.entry.price)}{Number.isFinite(live[l.token]) ? ` → ${fmt(live[l.token])}` : ''}</dd></div>
        ))}
      </dl>
      {p.error && <div className="gb-note gb-note-error" role="alert">{p.error}</div>}
      {!editing && (
        <div className="gb-tr-exit-list">
          <b>Exits:</b> {p.exitsText?.length ? p.exitsText.join(' · ') : <span className="gb-muted">none — closes only when you press Close now</span>}
        </div>
      )}
      {editing && (
        <>
          <ExitRules rules={rules} onChange={setRules} errors={errors} />
          <div className="gb-al-actions">
            <button type="button" className="gb-btn gb-btn-primary" disabled={busy} onClick={saveExits}>Save exits</button>
            <button type="button" className="gb-btn gb-btn-secondary" onClick={() => { setEditing(false); setRules(p.exits || []); }}>Cancel</button>
          </div>
        </>
      )}
      {msg && <div className="gb-note gb-note-info" role="status">{msg}</div>}
      {!editing && p.status === 'open' && (
        <div className="gb-al-actions">
          <button type="button" className="gb-pill" onClick={() => { setRules(p.exits || []); setEditing(true); }}>Edit exits</button>
          <button type="button" className="gb-btn gb-btn-danger" disabled={busy} onClick={close}>Close now</button>
        </div>
      )}
      {!editing && p.status === 'partial' && (
        <div className="gb-al-actions"><button type="button" className="gb-btn gb-btn-danger" disabled={busy} onClick={close}>Close the bought leg</button></div>
      )}
    </div>
  );
}

// ---------- page ----------

const TriggersPage = () => {
  const [triggers, setTriggers] = useState(null);
  const [trading, setTrading] = useState(null);
  const [events, setEvents] = useState([]);
  const [editing, setEditing] = useState(null);
  const [error, setError] = useState(null);

  const loadTriggers = useCallback(async () => {
    try {
      const [list, ev] = await Promise.all([AlertService.list(), AlertService.events(25)]);
      setTriggers(list); setEvents(ev); setError(null);
    } catch (e) { setError(e.message); setTriggers((x) => x || []); }
  }, []);
  const loadTrading = useCallback(() => LiveService.trading().then(setTrading).catch((e) => setError(e.message)), []);

  useEffect(() => {
    loadTriggers(); loadTrading();
    const a = setInterval(loadTriggers, 10000);
    const b = setInterval(loadTrading, 2000);
    return () => { clearInterval(a); clearInterval(b); };
  }, [loadTriggers, loadTrading]);

  const remove = async (a) => {
    if (!window.confirm(`Delete “${a.name}”?`)) return;
    try { await AlertService.remove(a.id); loadTriggers(); } catch (e) { setError(e.message); }
  };
  const names = (p) => (p.triggerId ? triggers?.find((t) => t.id === p.triggerId)?.name || 'Trigger' : trading?.strategies?.find((s) => s.id === p.strategyId)?.name || 'Strategy');
  const positions = trading?.positions || [];
  const open = positions.filter((p) => OPEN.includes(p.status));
  const recent = positions.filter((p) => !OPEN.includes(p.status) && p.status !== 'awaiting').slice(0, 10);
  const ringing = triggers?.filter((a) => a.state === 'ringing').length || 0;
  const st = trading?.settings;
  const openPnl = open.reduce((s, p) => s + (Number.isFinite(p.now?.pnl) ? p.now.pnl : 0), 0);

  return (
    <>
      <div className="gb-page-head">
        <div>
          <h1 className="gb-title">Triggers</h1>
          <p className="gb-subtitle">When a price is reached: notify you, or place a 300W NIFTY spread automatically and manage it with a stop loss and target.</p>
        </div>
        {!editing && (
          <button type="button" className="gb-btn gb-btn-primary" onClick={() => setEditing({ ...EMPTY })}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
            New trigger
          </button>
        )}
      </div>

      {st && (
        <div className="gb-card gb-tr-status" role="status">
          <span><span className={`gb-badge ${st.live ? 'gb-badge-ringing' : 'gb-badge-paused'}`}>{st.live ? 'Real orders' : 'Paper'}</span></span>
          <span>Open P&amp;L <b className={signCls(openPnl)}>{rupees(openPnl)}</b></span>
          <span>Today realised <b className={signCls(trading.realisedToday)}>{rupees(trading.realisedToday)}</b></span>
          <span>{trading.openLots} lot{trading.openLots === 1 ? '' : 's'} open</span>
          {st.stopped && <span className="gb-neg"><b>New trades stopped</b></span>}
        </div>
      )}

      {ringing > 0 && <div className="gb-note gb-note-warn" role="status"><b>{ringing} trigger{ringing > 1 ? 's are' : ' is'} ringing</b><span>Turn it off here, on the pop-up, or under the Telegram message.</span></div>}
      {error && <div className="gb-note gb-note-error" role="alert">{error}</div>}

      {editing && <TriggerEditor key={editing.id || 'new'} initial={editing} onCancel={() => setEditing(null)} onSaved={() => { setEditing(null); loadTriggers(); }} />}

      <section aria-labelledby="tr-open" className="gb-section">
        <div className="gb-section-head"><h2 id="tr-open" className="gb-h2">Open spreads</h2><span className="gb-muted">Live P&amp;L, updates every 2 s</span></div>
        {!open.length && <div className="gb-card"><p className="gb-muted gb-live-pad">No open spreads.</p></div>}
        {open.map((p) => <OpenSpread key={p.id} p={p} name={names(p)} reload={loadTrading} />)}
      </section>

      <section aria-labelledby="tr-list" className="gb-section">
        <div className="gb-section-head"><h2 id="tr-list" className="gb-h2">Your triggers</h2></div>
        <div className="gb-list">
          {triggers === null && <div className="gb-empty"><p>Loading…</p></div>}
          {triggers?.length === 0 && (
            <div className="gb-empty">
              <p>No triggers yet. Example: when NIFTY 50 crosses above 26,000, place a bullish credit spread with a stop loss and target.</p>
              <button type="button" className="gb-btn gb-btn-primary" onClick={() => setEditing({ ...EMPTY })}>Create your first trigger</button>
            </div>
          )}
          {triggers?.map((a, i) => (
            <React.Fragment key={a.id}>
              {i > 0 && <div className="gb-sep" />}
              <TriggerRow
                a={a}
                onChange={(row) => setTriggers((list) => list.map((x) => (x.id === row.id ? row : x)))}
                onEdit={(x) => setEditing({ ...EMPTY, id: x.id, name: x.name, ...x.config, watch: x.watch, value: x.config.value ?? '', action: x.config.action || { type: 'notify' } })}
                onDelete={remove}
              />
            </React.Fragment>
          ))}
        </div>
      </section>

      {recent.length > 0 && (
        <section aria-labelledby="tr-recent" className="gb-section">
          <div className="gb-section-head"><h2 id="tr-recent" className="gb-h2">Recent trades</h2><span className="gb-muted">Last 7 days</span></div>
          <div className="gb-card gb-table-wrap">
            <table className="gb-table gb-live-table gb-tr-recent">
              <thead><tr><th scope="col">When</th><th scope="col">From</th><th scope="col">Spread</th><th scope="col">Result</th><th scope="col">P&amp;L</th></tr></thead>
              <tbody>
                {recent.map((p) => (
                  <tr key={p.id}>
                    <td className="gb-live-nowrap">{when(p.closedAt || p.createdAt)}</td>
                    <td>{names(p)}<div className="gb-muted gb-live-small">{p.mode === 'paper' ? 'Paper' : 'Real'}</div></td>
                    <td>{p.kind === 'debit' ? 'Debit' : 'Credit'} · {spreadName(p)}</td>
                    <td><span className={`gb-live-stage is-${p.status}`}>{STATUS[p.status] || p.status}</span><div className="gb-muted gb-live-small">{p.exitReason || p.error || ''}</div></td>
                    <td className={`gb-live-nowrap ${signCls(p.pnl)}`}>{rupees(p.pnl)}{p.margin > 0 && Number.isFinite(p.pnl) ? <div className="gb-live-small">{fmt((p.pnl / p.margin) * 100)}%</div> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <p className="gb-muted gb-live-small">Paper or real orders, limits, Telegram and desktop pop-ups: <a href="#settings">Settings</a>.</p>

      {events.length > 0 && (
        <details className="gb-details gb-section">
          <summary>Recent activity</summary>
          <ul className="gb-list gb-al-events">
            {events.map((e) => <li key={e.id} className={`is-${e.kind}`}><time>{when(e.created_at)}</time><span>{e.message}</span></li>)}
          </ul>
        </details>
      )}
    </>
  );
};

export default TriggersPage;
