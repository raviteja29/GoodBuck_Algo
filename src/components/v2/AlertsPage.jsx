import React, { useCallback, useEffect, useRef, useState } from 'react';
import AlertService, { pushSupported, currentSubscription, enablePush, disablePush } from '../../services/AlertService';
import { Row } from './StrategyBuilder';
import '../../styles/alerts.css';

const GIFT = { kind: 'instrument', token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX', label: 'GIFT NIFTY' };
const TIMEFRAMES = [['minute', '1 min'], ['3minute', '3 min'], ['5minute', '5 min'], ['10minute', '10 min'], ['15minute', '15 min'], ['30minute', '30 min'], ['60minute', '1 hour']];
const WATCH = [['price', 'Price'], ['line', 'Moving average'], ['cross', 'Two averages']];
const OPS = [['>', 'crosses above'], ['<', 'crosses below'], ['=', 'touches']];

const EMPTY = {
  name: '',
  target: GIFT,
  watch: 'price',
  op: '>',
  value: '',
  timeframe: '15minute',
  left: { type: 'hma', period: 50 },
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
const whenSec = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(ms));
const lineName = (l) => `${l.type.toUpperCase()} ${l.period}`;
const targetName = (t) => (t.kind === 'option' ? `${t.underlying} ${t.strike} ${t.type} (nearest expiry)` : t.label || (t.symbol === 'GIFTNIFTY' ? 'GIFT NIFTY' : t.symbol));
const fmtExpiry = (d) => (d ? new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`)) : '');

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
    <span className="gb-al-line">
      <select aria-label={`${label} average type`} value={value.type} onChange={(e) => onChange({ ...value, type: e.target.value })}>
        <option value="hma">HMA</option>
        <option value="sma">SMA</option>
      </select>
      <input
        id={id}
        type="number"
        min="2"
        max="500"
        className="gb-al-num"
        aria-label={`${label} average period`}
        aria-invalid={!!error}
        value={value.period}
        onChange={(e) => onChange({ ...value, period: e.target.value === '' ? '' : Number(e.target.value) })}
      />
    </span>
  );
}

const OpSelect = ({ value, onChange }) => (
  <select aria-label="Condition" value={value} onChange={(e) => onChange(e.target.value)}>
    {OPS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
  </select>
);

// ---------- instrument search (like Kite: "nifty 26500 ce", "banknifty dec fut") ----------

function InstrumentSearch({ value, onChange, error }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState([]);
  const [state, setState] = useState('idle');
  const [active, setActive] = useState(-1);
  const wrap = useRef(null);

  useEffect(() => {
    const q = query.trim();
    if (!open || q.length < 2) { setResults([]); return undefined; }
    setState('loading');
    const t = setTimeout(async () => {
      try { setResults(await AlertService.searchInstruments(q)); setState('idle'); setActive(-1); } catch (e) { setState(e.message); }
    }, 200);
    return () => clearTimeout(t);
  }, [query, open]);

  useEffect(() => {
    const onDoc = (e) => { if (wrap.current && !wrap.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const choose = (i) => {
    onChange({ kind: 'instrument', token: i.token, symbol: i.symbol, exchange: i.exchange, label: i.label, ...(i.expiry ? { expiry: i.expiry } : {}) });
    setQuery('');
    setOpen(false);
  };
  const onKeyDown = (e) => {
    if (e.key === 'Escape') { setOpen(false); return; }
    if (!open || !results.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, results.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter' && results.length) { e.preventDefault(); choose(results[Math.max(active, 0)]); }
  };
  const hint = [value.exchange, value.expiry ? `expires ${fmtExpiry(value.expiry)}` : null].filter(Boolean).join(' · ');

  return (
    <Row label="Instrument" hint={hint || 'Index, option of any expiry, future or stock'} error={error} htmlFor="al-inst">
      <div className="gb-combo" ref={wrap}>
        <input
          id="al-inst"
          type="search"
          role="combobox"
          aria-expanded={open && query.trim().length >= 2}
          aria-controls="al-inst-list"
          aria-autocomplete="list"
          autoComplete="off"
          spellCheck="false"
          value={open ? query : targetName(value)}
          placeholder="e.g. nifty 26500 ce"
          onFocus={() => { setOpen(true); setQuery(''); }}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onKeyDown={onKeyDown}
        />
        {open && query.trim().length >= 2 && (
          <ul id="al-inst-list" role="listbox" className="gb-combo-list">
            {state === 'loading' && !results.length && <li className="gb-muted">Searching…</li>}
            {state !== 'loading' && state !== 'idle' && <li className="gb-muted">{state}</li>}
            {state === 'idle' && !results.length && <li className="gb-muted">No matches. Try “nifty 26500 ce” or “banknifty dec fut”.</li>}
            {results.map((i, idx) => (
              <li key={i.token}>
                <button type="button" role="option" aria-selected={idx === active} onClick={() => choose(i)}>
                  <span>{i.label}</span>
                  <span className="gb-muted">{i.expiry ? `${fmtExpiry(i.expiry)} · ` : ''}{i.exchange}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Row>
  );
}

// ---------- desktop notifications ----------

function DesktopCard() {
  const supported = pushSupported();
  const [on, setOn] = useState(null);
  const [devices, setDevices] = useState(0);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!supported) return;
    try {
      const sub = await currentSubscription();
      const s = await AlertService.pushStatus(sub?.endpoint);
      setOn(!!sub && s.thisDevice); setDevices(s.devices);
    } catch (e) { setMsg({ error: e.message }); }
  }, [supported]);
  useEffect(() => { load(); }, [load]);

  const run = async (fn, ok) => {
    setBusy(true); setMsg(null);
    try { await fn(); if (ok) setMsg({ ok }); await load(); } catch (e) { setMsg({ error: e.message }); } finally { setBusy(false); }
  };

  return (
    <section className="gb-form-group" aria-labelledby="dn-h">
      <h2 id="dn-h">Desktop notifications</h2>
      <div className="gb-rows">
        <Row
          label={!supported ? 'Not available' : on ? 'On for this computer' : 'Off for this computer'}
          hint={!supported ? 'This browser can’t show notifications' : `Pop-ups even when the GoodBuck tab is closed, as long as the browser is open${devices ? ` · ${devices} device${devices > 1 ? 's' : ''} on` : ''}`}
        >
          {supported && on !== null && (
            <div className="gb-al-actions">
              {on && <button type="button" className="gb-pill" disabled={busy} onClick={() => run(AlertService.testPush, 'Test sent. Look for the pop-up.')}>Send test</button>}
              {on
                ? <button type="button" className="gb-pill" disabled={busy} onClick={() => run(disablePush)}>Turn off</button>
                : <button type="button" className="gb-btn gb-btn-primary" disabled={busy} onClick={() => run(enablePush, 'Turned on. Alerts will pop up on this computer.')}>Turn on</button>}
            </div>
          )}
        </Row>
      </div>
      {msg?.error && <div className="gb-note gb-note-error" role="alert">{msg.error}</div>}
      {msg?.ok && <div className="gb-note gb-note-info" role="status">{msg.ok}</div>}
    </section>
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
  const w = a.watch;

  const save = async () => {
    setBusy(true); setError(null);
    try {
      const body = { ...a, value: a.value === '' ? '' : Number(a.value) };
      const saved = a.id ? await AlertService.update(a.id, body) : await AlertService.create(body);
      onSaved(saved);
    } catch (e) {
      setError(e.message);
      setErrors(Object.fromEntries((e.errors || []).map((x) => [x.field, x.message])));
    } finally { setBusy(false); }
  };

  const valueInput = (
    <input
      type="number"
      step="any"
      min="0"
      className="gb-al-value"
      aria-label="Price"
      aria-invalid={!!errors.value}
      placeholder="26500"
      value={a.value}
      onChange={(e) => set('value', e.target.value)}
    />
  );
  const condErr = errors.value || errors.op || errors['left.period'] || errors['right.period'] || errors['left.type'] || errors['right.type'];
  const opWord = OPS.find(([k]) => k === a.op)?.[1];
  const tf = TIMEFRAMES.find(([k]) => k === a.timeframe)?.[1];

  return (
    <section className="gb-form-group gb-al-editor" aria-labelledby="al-edit-h">
      <h2 id="al-edit-h">{a.id ? 'Edit alert' : 'New alert'}</h2>
      <div className="gb-rows">
        <InstrumentSearch value={a.target} onChange={(t) => set('target', t)} error={errors['target.token'] || errors.target} />
        <Row label="Alert on" error={errors.watch}>
          <Segmented label="Alert on" options={WATCH} value={w} onChange={(v) => set('watch', v)} />
        </Row>
        <Row label="When" error={condErr}>
          <span className="gb-al-cond">
            {w === 'price' && <><span className="gb-row-value">Price</span><OpSelect value={a.op} onChange={(v) => set('op', v)} />{valueInput}</>}
            {w === 'line' && <><LineInput id="al-left" label="Average" value={a.left} onChange={(v) => set('left', v)} error={errors['left.period']} /><OpSelect value={a.op} onChange={(v) => set('op', v)} />{valueInput}</>}
            {w === 'cross' && <><LineInput id="al-left" label="First" value={a.left} onChange={(v) => set('left', v)} error={errors['left.period']} /><OpSelect value={a.op} onChange={(v) => set('op', v)} /><LineInput id="al-right" label="Second" value={a.right} onChange={(v) => set('right', v)} error={errors['right.period']} /></>}
          </span>
        </Row>
        {w !== 'price' && (
          <Row label="Candles" hint="Checked when each candle closes" error={errors.timeframe} htmlFor="al-tf">
            <select id="al-tf" value={a.timeframe} onChange={(e) => set('timeframe', e.target.value)}>
              {TIMEFRAMES.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </Row>
        )}
      </div>

      <details className="gb-details gb-al-more">
        <summary>More options</summary>
        <div className="gb-rows">
          <Row label="Remind me every" hint="Keeps sending until you turn it off" error={errors.repeatMin} htmlFor="al-rep">
            <span className="gb-al-actions">
              <input id="al-rep" type="number" min="1" max="120" className="gb-al-num" value={a.repeatMin} onChange={(e) => set('repeatMin', e.target.value === '' ? '' : Number(e.target.value))} />
              <span className="gb-row-value">min</span>
            </span>
          </Row>
          <Row label="Name" hint="Optional; we'll name it for you" htmlFor="al-name">
            <input id="al-name" type="text" value={a.name} placeholder="e.g. GIFT breakout" onChange={(e) => set('name', e.target.value)} />
          </Row>
        </div>
      </details>

      <p className="gb-al-preview">
        Alert when <b>{targetName(a.target)}</b>{' '}
        {w === 'price' && <>price {opWord} <b>{a.value === '' ? '…' : fmt(Number(a.value))}</b>, the moment it happens (live price).</>}
        {w === 'line' && <>{tf} <b>{lineName(a.left)}</b> {opWord} <b>{a.value === '' ? '…' : fmt(Number(a.value))}</b>.</>}
        {w === 'cross' && <>{tf} <b>{lineName(a.left)}</b> {opWord} <b>{lineName(a.right)}</b>.</>}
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
  const rel = (x, y) => (x > y ? 'above' : x < y ? 'below' : 'at');
  let now = null;
  if (s && a.watch === 'price') now = `Live price ${fmt(s.close)} · ${whenSec(s.ts)}`;
  else if (s && a.watch === 'line' && s.left != null) now = `${lineName(c.left)} ${fmt(s.left)} is ${rel(s.left, c.value)} ${fmt(c.value)} · candle ${when(s.ts)}`;
  else if (s && s.left != null) now = `${lineName(c.left)} ${fmt(s.left)} is ${rel(s.left, s.right)} ${lineName(c.right)} ${fmt(s.right)} · candle ${when(s.ts)}`;

  return (
    <div className={`gb-al-row${a.state === 'ringing' ? ' is-ringing' : ''}`}>
      <div className="gb-strat-main">
        <div className="gb-strat-name">
          <span className="gb-al-name">{a.name}</span>
          <span className={`gb-badge ${STATE[a.state].cls}`}>{STATE[a.state].label}</span>
        </div>
        <span className="gb-strat-meta">{a.target}{a.timeframeLabel ? ` · ${a.timeframeLabel}` : ''} · {a.rule}</span>
        {a.state === 'ringing' && a.fired && (
          <span className="gb-al-fired">
            {a.firedText} at {a.watch === 'price' ? whenSec(a.fired.ts) : when(a.fired.ts)} · {a.watch === 'price' ? 'LTP' : 'close'} {fmt(a.fired.close)} · sent {a.sentCount}×
            {a.nextReminderAt ? `, next at ${when(a.nextReminderAt)}` : ''}
          </span>
        )}
        {a.state !== 'ringing' && now && <span className="gb-strat-meta">{now}</span>}
        {a.error && a.state !== 'off' && <span className="gb-al-error">{a.error}</span>}
        {err && <span className="gb-al-error" role="alert">{err}</span>}
      </div>
      <div className="gb-strat-actions">
        {a.state === 'ringing' && (
          <button type="button" className="gb-btn gb-btn-primary" disabled={busy} onClick={() => run(() => AlertService.turnOff(a.id))}>Turn off</button>
        )}
        {a.state === 'armed' && a.watch !== 'price' && <button type="button" className="gb-pill" disabled={busy} onClick={() => run(() => AlertService.checkNow(a.id))}>{busy ? 'Checking…' : 'Check now'}</button>}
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
          <p className="gb-subtitle">Price alerts fire on the live price the moment it’s hit; moving-average alerts when a candle closes. Sent to Telegram and as desktop pop-ups, from the server, so the app can be closed.</p>
        </div>
        {!editing && (
          <button type="button" className="gb-btn gb-btn-primary" onClick={() => setEditing({ ...EMPTY })}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
            New alert
          </button>
        )}
      </div>

      {ringing > 0 && (
        <div className="gb-note gb-note-warn" role="status"><b>{ringing} alert{ringing > 1 ? 's are' : ' is'} ringing</b><span>Turn it off here, on the pop-up, or with the button under the Telegram message.</span></div>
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
              <p>No alerts yet. Try GIFT NIFTY price crosses above 26500.</p>
              <button type="button" className="gb-btn gb-btn-primary" onClick={() => setEditing({ ...EMPTY })}>Create your first alert</button>
            </div>
          )}
          {alerts?.map((a, i) => (
            <React.Fragment key={a.id}>
              {i > 0 && <div className="gb-sep" />}
              <AlertRow
                a={a}
                onChange={replace}
                onEdit={(x) => setEditing({ ...EMPTY, id: x.id, name: x.name, ...x.config, watch: x.watch, value: x.config.value ?? '' })}
                onDelete={remove}
              />
            </React.Fragment>
          ))}
        </div>
      </section>

      <section aria-labelledby="al-where" className="gb-section">
        <div className="gb-section-head"><h2 id="al-where" className="gb-h2">Where alerts go</h2></div>
        <DesktopCard />
        <TelegramCard />
      </section>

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
