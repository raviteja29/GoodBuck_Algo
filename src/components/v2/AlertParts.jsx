import React, { useEffect, useRef, useState } from 'react';
import AlertService from '../../services/AlertService';
import { Row } from './StrategyBuilder';
import { OPS, targetName, fmtExpiry } from './alertUtils';

// Pieces shared by the Triggers screen: the instrument search (like Kite's),
// condition inputs and a segmented control.

export function Segmented({ label, options, value, onChange }) {
  return (
    <div role="radiogroup" aria-label={label} className="gb-segmented">
      {options.map(([key, text]) => (
        <button key={key} type="button" role="radio" aria-checked={value === key} onClick={() => onChange(key)}>{text}</button>
      ))}
    </div>
  );
}

export function LineInput({ id, label, value, onChange, error }) {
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

export const OpSelect = ({ value, onChange }) => (
  <select aria-label="Condition" value={value} onChange={(e) => onChange(e.target.value)}>
    {OPS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
  </select>
);

// ---------- instrument search (like Kite: "nifty 26500 ce", "banknifty dec fut") ----------

export function InstrumentSearch({ value, onChange, error, id = 'al-inst', label = 'Instrument', hint: hintText = 'Index, option of any expiry, future or stock' }) {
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
    <Row label={label} hint={hint || hintText} error={error} htmlFor={id}>
      <div className="gb-combo" ref={wrap}>
        <input
          id={id}
          type="search"
          role="combobox"
          aria-expanded={open && query.trim().length >= 2}
          aria-controls={`${id}-list`}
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
          <ul id={`${id}-list`} role="listbox" className="gb-combo-list">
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
