import React, { useCallback, useEffect, useState } from 'react';
import AlertService from '../../services/AlertService';
import { Row, InstrumentPicker } from './StrategyBuilder';
import '../../styles/alerts.css';

const GIFT = { kind: 'instrument', token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX' };
const TIMEFRAMES = [['minute', '1m'], ['3minute', '3m'], ['5minute', '5m'], ['10minute', '10m'], ['15minute', '15m'], ['30minute', '30m'], ['60minute', '60m']];
const UNDERLYINGS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'];
const OPS = [['>', '> crosses above'], ['<', '< crosses below'], ['=', '= crosses either way']];

const EMPTY = {
  name: '',
  target: GIFT,
  timeframe: '15minute',
  left: { type: 'hma', period: 50 },
  op: '>',
  right: { type: 'hma', period: 130 },
  repeatMin: 5,
};

const STATE = {
  armed: { label: 'Watching', cls: 'gb-badge-active' },
  ringing: { label: 'Ringing', cls: 'gb-badge-ringing' },
  off: { label: 'Off', cls: 'gb-badge-paused' },
};

const fmt = (v) => (Number.isFinite(v) ? v.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '—');
const when = (ms) => {
  if (!ms) return '—';
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit', ...(sameDay ? {} : { day: 'numeric', month: 'short' }),
  }).format(d);
};
const lineName = (l) => `${l.type.toUpperCase()} ${l.period}`;

function Segmented({ label, options, value, onChange }) {
  return (
    <div role="radiogroup" aria-label={label} className="gb-segmented">
      {options.map(([key, text]) => (
        <button key={key} type="button" role="radio" aria-checked={value === key} onClick={() => onChange(key)}>{text}</button>
      ))}
    </div>
  );
}

function LineInput({ id, label, value, onChange, error }) {
  return (
    <div className="gb-al-line">
      <Segmented label={`${label} line type`} options={[['hma', 'HMA'], ['sma', 'SMA']]} value={value.type} onChange={(type) => onChange({ ...value, type })} />
      <input
        id={id}
        type="number"
        min="2"
        max="500"
        aria-label={`${label} line period`}
        aria-invalid={!!error}
        value={value.period}
        onChange={(e) => onChange({ ...value, period: e.target.value === '' ? '' : Number(e.target.value) })}
      />
    </div>
  );
}

// ---------- Telegram setup ----------

function TelegramCard() {
  const [cfg, setCfg] = useState(null);
  const [editing, setEditing] = useState(false);
  const [token, setToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => AlertService.telegram().then((c) => { setCfg(c); setChatId(c.chatId || ''); }).catch((e) => setMsg({ error: e.message })), []);
  useEffect(() => { load(); }, [load]);
  // While setting up, keep looking for the /start message so "Use this chat" appears.
  useEffect(() => {
    if (!cfg || (cfg.configured && !editing)) return undefined;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [cfg, editing, load]);

  const run = async (fn, ok) => {
    setBusy(true); setMsg(null);
    try { const r = await fn(); if (r && r.configured !== undefined) setCfg(r); if (ok) setMsg({ ok }); return r; } catch (e) { setMsg({ error: e.message }); return null; } finally { setBusy(false); }
  };

  if (!cfg) return null;
  const setup = !cfg.configured || editing;

  return (
    <section className="gb-form-group" aria-labelledby="tg-h">
      <h2 id="tg-h">Telegram</h2>
      {!setup && (
        <div className="gb-rows">
          <Row label="Connected" hint={`Bot ${cfg.botTokenHint} · chat ${cfg.chatId}${cfg.fromEnv ? ' · set by server env vars' : ''}`}>
            <div className="gb-al-actions">
              <button type="button" className="gb-pill" disabled={busy} onClick={() => run(AlertService.testTelegram, 'Test message sent. Check Telegram.')}>Send test</button>
              {!cfg.fromEnv && <button type="button" className="gb-pill" onClick={() => setEditing(true)}>Change</button>}
            </div>
          </Row>
        </div>
      )}
      {setup && (
        <>
          <p>1. In Telegram, message <b>@BotFather</b>, send <code>/newbot</code> and copy the token. 2. Paste it here and save. 3. Open your new bot, press Start, then choose “Use this chat”.</p>
          <div className="gb-rows">
            <Row label="Bot token" hint={cfg.botTokenSet ? `Saved (${cfg.botTokenHint}). Leave blank to keep it.` : 'Looks like 123456789:ABC…'} htmlFor="tg-token">
              <input id="tg-token" type="text" autoComplete="off" spellCheck="false" value={token} placeholder={cfg.botTokenSet ? 'Saved' : 'Paste bot token'} onChange={(e) => setToken(e.target.value)} />
            </Row>
            <Row
              label="Chat ID"
              hint={cfg.seenChat ? `Last /start came from ${cfg.seenChat.name || 'a chat'} (${cfg.seenChat.id})` : cfg.botTokenSet ? 'Waiting for you to press Start in your bot…' : 'Save the token first'}
              htmlFor="tg-chat"
            >
              <div className="gb-al-actions">
                <input id="tg-chat" type="text" value={chatId} placeholder="e.g. 123456789" onChange={(e) => setChatId(e.target.value)} />
                {cfg.seenChat && cfg.seenChat.id !== chatId && <button type="button" className="gb-pill" onClick={() => setChatId(cfg.seenChat.id)}>Use this chat</button>}
              </div>
            </Row>
          </div>
          <div className="gb-al-actions">
            <button
              type="button"
              className="gb-btn gb-btn-primary"
              disabled={busy}
              onClick={async () => {
                const r = await run(() => AlertService.saveTelegram({ botToken: token, chatId }), 'Saved.');
                if (r) { setToken(''); if (r.configured) setEditing(false); }
              }}
            >Save</button>
            {cfg.configured && <button type="button" className="gb-btn gb-btn-secondary" onClick={() => setEditing(false)}>Cancel</button>}
          </div>
        </>
      )}
      {msg?.error && <div className="gb-note gb-note-error" role="alert">{msg.error}</div>}
      {msg?.ok && <div className="gb-note gb-note-info" role="status">{msg.ok}</div>}
    </section>
  );
}

// ---------- editor ----------

function AlertEditor({ initial, onCancel, onSaved }) {
  const [a, setA] = useState(initial);
  const [errors, setErrors] = useState({});
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (k, v) => { setA((x) => ({ ...x, [k]: v })); setErrors((e) => ({ ...e, [k]: undefined })); };
  const t = a.target;
  const setTarget = (patch) => setA((x) => ({ ...x, target: { ...x.target, ...patch } }));

  const save = async () => {
    setBusy(true); setError(null);
    try {
      const saved = a.id ? await AlertService.update(a.id, a) : await AlertService.create(a);
      onSaved(saved);
    } catch (e) {
      setError(e.message);
      setErrors(Object.fromEntries((e.errors || []).map((x) => [x.field, x.message])));
    } finally { setBusy(false); }
  };

  return (
    <section className="gb-form-group gb-al-editor" aria-labelledby="al-edit-h">
      <h2 id="al-edit-h">{a.id ? 'Edit alert' : 'New alert'}</h2>
      <div className="gb-rows">
        <Row label="Watch" hint={t.kind === 'option' ? 'Nearest expiry; rolls to the next one after expiry day’s close' : 'Any instrument Kite has, e.g. GIFT NIFTY or NIFTY futures'}>
          <Segmented
            label="Watch"
            options={[['instrument', 'Instrument'], ['option', 'Option']]}
            value={t.kind}
            onChange={(kind) => setA((x) => ({ ...x, target: kind === 'option' ? { kind, underlying: 'NIFTY', strike: '', type: 'CE' } : GIFT }))}
          />
        </Row>
        {t.kind === 'instrument' && (
          <>
            <InstrumentPicker value={t} onChange={(v) => setA((x) => ({ ...x, target: { kind: 'instrument', ...v } }))} error={errors['target.token'] || errors.target} />
            {t.token !== GIFT.token && (
              <Row label="Shortcut"><button type="button" className="gb-pill" onClick={() => setA((x) => ({ ...x, target: GIFT }))}>Use GIFT NIFTY</button></Row>
            )}
          </>
        )}
        {t.kind === 'option' && (
          <>
            <Row label="Underlying" error={errors['target.underlying']} htmlFor="al-und">
              <select id="al-und" value={t.underlying} onChange={(e) => setTarget({ underlying: e.target.value })}>
                {UNDERLYINGS.map((u) => <option key={u} value={u}>{u}</option>)}
              </select>
            </Row>
            <Row label="Strike" error={errors['target.strike']} htmlFor="al-strike">
              <input id="al-strike" type="number" step="50" min="0" placeholder="26500" value={t.strike} onChange={(e) => setTarget({ strike: e.target.value === '' ? '' : Number(e.target.value) })} style={{ width: 110 }} />
            </Row>
            <Row label="Type" error={errors['target.type']}>
              <Segmented label="Option type" options={[['CE', 'CE'], ['PE', 'PE']]} value={t.type} onChange={(type) => setTarget({ type })} />
            </Row>
          </>
        )}
        <Row label="Timeframe" hint="Checked when each candle closes" error={errors.timeframe}>
          <Segmented label="Timeframe" options={TIMEFRAMES} value={a.timeframe} onChange={(v) => set('timeframe', v)} />
        </Row>
      </div>

      <div className="gb-rows">
        <Row label="First line" error={errors['left.period'] || errors['left.type']} htmlFor="al-left">
          <LineInput id="al-left" label="First" value={a.left} onChange={(v) => set('left', v)} error={errors['left.period']} />
        </Row>
        <Row label="Condition" hint="Fires once, on the candle where the cross happens" error={errors.op} htmlFor="al-op">
          <select id="al-op" value={a.op} onChange={(e) => set('op', e.target.value)}>
            {OPS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </Row>
        <Row label="Second line" error={errors['right.period'] || errors['right.type']} htmlFor="al-right">
          <LineInput id="al-right" label="Second" value={a.right} onChange={(v) => set('right', v)} error={errors['right.period']} />
        </Row>
        <Row label="Remind me every" hint="Keeps sending until you turn the alert off" error={errors.repeatMin} htmlFor="al-rep">
          <span className="gb-al-actions">
            <input id="al-rep" type="number" min="1" max="120" value={a.repeatMin} onChange={(e) => set('repeatMin', e.target.value === '' ? '' : Number(e.target.value))} />
            <span className="gb-row-value">min</span>
          </span>
        </Row>
        <Row label="Name" hint="Optional; we'll name it for you" htmlFor="al-name">
          <input id="al-name" type="text" value={a.name} placeholder="e.g. GIFT 15m bullish cross" onChange={(e) => set('name', e.target.value)} />
        </Row>
      </div>

      <p className="gb-al-preview">
        Alert when <b>{lineName(a.left)}</b> {OPS.find(([k]) => k === a.op)[1].slice(2)} <b>{lineName(a.right)}</b> on{' '}
        <b>{t.kind === 'option' ? `${t.underlying} ${t.strike || '…'} ${t.type}` : t.symbol === 'GIFTNIFTY' ? 'GIFT NIFTY' : t.symbol}</b>{' '}
        {TIMEFRAMES.find(([k]) => k === a.timeframe)[1]} candles.
      </p>

      {error && <div className="gb-note gb-note-error" role="alert">{error}</div>}
      <div className="gb-al-actions">
        <button type="button" className="gb-btn gb-btn-primary" disabled={busy} onClick={save}>{a.id ? 'Save changes' : 'Create alert'}</button>
        <button type="button" className="gb-btn gb-btn-secondary" onClick={onCancel}>Cancel</button>
      </div>
    </section>
  );
}

// ---------- list ----------

function AlertRow({ a, onChange, onEdit, onDelete }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const run = async (fn) => {
    setBusy(true); setErr(null);
    try { const r = await fn(); if (r) onChange(r); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const s = a.snapshot;
  const c = a.config;
  const relation = s ? (s.left > s.right ? 'above' : s.left < s.right ? 'below' : 'equal to') : null;

  return (
    <div className={`gb-al-row${a.state === 'ringing' ? ' is-ringing' : ''}`}>
      <div className="gb-strat-main">
        <div className="gb-strat-name">
          <span className="gb-al-name">{a.name}</span>
          <span className={`gb-badge ${STATE[a.state].cls}`}>{STATE[a.state].label}</span>
        </div>
        <span className="gb-strat-meta">{a.target} · {a.timeframeLabel} · {a.rule}</span>
        {a.state === 'ringing' && a.fired && (
          <span className="gb-al-fired">
            Crossed {a.fired.direction} at {when(a.fired.ts)} · close {fmt(a.fired.close)} · sent {a.sentCount}×
            {a.nextReminderAt ? `, next at ${when(a.nextReminderAt)}` : ''}
          </span>
        )}
        {a.state !== 'ringing' && s && (
          <span className="gb-strat-meta">
            {lineName(c.left)} {fmt(s.left)} is {relation} {lineName(c.right)} {fmt(s.right)} · candle {when(s.ts)}
          </span>
        )}
        {a.error && a.state !== 'off' && <span className="gb-al-error">{a.error}</span>}
        {err && <span className="gb-al-error" role="alert">{err}</span>}
      </div>
      <div className="gb-strat-actions">
        {a.state === 'ringing' && (
          <button type="button" className="gb-btn gb-btn-primary" disabled={busy} onClick={() => run(() => AlertService.turnOff(a.id))}>Turn off</button>
        )}
        {a.state === 'armed' && <button type="button" className="gb-pill" disabled={busy} onClick={() => run(() => AlertService.checkNow(a.id))}>{busy ? 'Checking…' : 'Check now'}</button>}
        <button type="button" className="gb-pill" onClick={() => onEdit(a)}>Edit</button>
        <button type="button" className="gb-btn gb-btn-danger" aria-label={`Delete ${a.name}`} onClick={() => onDelete(a)}>Delete</button>
        <label className="gb-switch-label">
          On
          <input
            type="checkbox"
            role="switch"
            checked={a.state !== 'off'}
            disabled={busy}
            onChange={(e) => run(() => (e.target.checked ? AlertService.turnOn(a.id) : AlertService.turnOff(a.id)))}
            aria-label={`Alert ${a.name}`}
          />
        </label>
      </div>
    </div>
  );
}

const AlertsPage = () => {
  const [alerts, setAlerts] = useState(null);
  const [events, setEvents] = useState([]);
  const [editing, setEditing] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      const [list, ev] = await Promise.all([AlertService.list(), AlertService.events(25)]);
      setAlerts(list); setEvents(ev); setError(null);
    } catch (e) {
      setError(e.message);
      setAlerts((x) => x || []);
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  const replace = (row) => { setAlerts((list) => list.map((x) => (x.id === row.id ? row : x))); AlertService.events(25).then(setEvents).catch(() => {}); };
  const remove = async (a) => {
    if (!window.confirm(`Delete “${a.name}”?`)) return;
    try { await AlertService.remove(a.id); load(); } catch (e) { setError(e.message); }
  };
  const ringing = alerts?.filter((a) => a.state === 'ringing').length || 0;

  return (
    <>
      <div className="gb-page-head">
        <div>
          <h1 className="gb-title">Alerts</h1>
          <p className="gb-subtitle">Telegram alerts when two moving averages cross. Checked on the server at every candle close, so the app can be closed.</p>
        </div>
        {!editing && (
          <button type="button" className="gb-btn gb-btn-primary" onClick={() => setEditing({ ...EMPTY })}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
            New alert
          </button>
        )}
      </div>

      {ringing > 0 && (
        <div className="gb-note gb-note-warn" role="status"><b>{ringing} alert{ringing > 1 ? 's are' : ' is'} ringing</b><span>Turn it off here or with the button under the Telegram message.</span></div>
      )}

      {editing && (
        <AlertEditor
          key={editing.id || 'new'}
          initial={editing}
          onCancel={() => setEditing(null)}
          onSaved={() => { setEditing(null); load(); }}
        />
      )}

      <section aria-labelledby="al-list" className="gb-section">
        <div className="gb-section-head"><h2 id="al-list" className="gb-h2">Your alerts</h2></div>
        {error && <div className="gb-note gb-note-error" role="alert">{error}</div>}
        <div className="gb-list">
          {alerts === null && <div className="gb-empty"><p>Loading alerts…</p></div>}
          {alerts?.length === 0 && !error && (
            <div className="gb-empty">
              <p>No alerts yet. Try GIFT NIFTY 15m, HMA 50 crosses above HMA 130.</p>
              <button type="button" className="gb-btn gb-btn-primary" onClick={() => setEditing({ ...EMPTY })}>Create your first alert</button>
            </div>
          )}
          {alerts?.map((a, i) => (
            <React.Fragment key={a.id}>
              {i > 0 && <div className="gb-sep" />}
              <AlertRow
                a={a}
                onChange={replace}
                onEdit={(x) => setEditing({ id: x.id, name: x.name, ...x.config })}
                onDelete={remove}
              />
            </React.Fragment>
          ))}
        </div>
      </section>

      <TelegramCard />

      {events.length > 0 && (
        <section aria-labelledby="al-ev" className="gb-section">
          <div className="gb-section-head"><h2 id="al-ev" className="gb-h2">Recent activity</h2></div>
          <ul className="gb-list gb-al-events">
            {events.map((e) => (
              <li key={e.id} className={`is-${e.kind}`}><time>{when(e.created_at)}</time><span>{e.message}</span></li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
};

export default AlertsPage;
