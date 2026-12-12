import React from 'react';
import { InstrumentSearch } from './AlertParts';
import { NIFTY, GIFT } from './alertUtils';
import { TYPES, HINT, newCondition, newRule, ruleSummary } from './exitRuleUtils';

// Exit rules for a spread: stop loss / target, each with one or two conditions
// (two = both must be true). Same shape the server checks (exits.js).

function Condition({ c, idx, ruleIdx, kind, onChange, onRemove, errors }) {
  const key = `exits.${ruleIdx}.all.${idx}`;
  const err = errors[`${key}.value`] || errors[`${key}.op`] || errors[`${key}.token`] || errors[`${key}.type`];
  const set = (patch) => onChange({ ...c, ...patch });
  const pickInst = (t) => set({ token: t.token, label: t.label || t.symbol });
  return (
    <div className="gb-tr-cond">
      <div className="gb-tr-cond-row">
        {idx > 0 && <span className="gb-tr-and">and</span>}
        <select aria-label="Exit on" value={c.type} onChange={(e) => onChange(newCondition(kind, e.target.value))}>
          {TYPES.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
        {c.type === 'price' && (
          <span className="gb-segmented gb-tr-quick" role="radiogroup" aria-label="Instrument">
            {[NIFTY, GIFT].map((t) => (
              <button key={t.token} type="button" role="radio" aria-checked={c.token === t.token} onClick={() => pickInst(t)}>{t.label}</button>
            ))}
          </span>
        )}
        <select aria-label="Condition" value={c.op} onChange={(e) => set({ op: e.target.value })}>
          <option value=">=">≥</option>
          <option value="<=">≤</option>
        </select>
        <input type="number" step="any" className="gb-al-value" aria-label="Value" aria-invalid={!!err} placeholder={c.type === 'pnlPct' ? '5' : c.type === 'pnl' ? '-20000' : '150'}
          value={c.value} onChange={(e) => set({ value: e.target.value })} />
        {c.type === 'pnlPct' && <span className="gb-row-value">%</span>}
        {onRemove && <button type="button" className="gb-pill" onClick={onRemove} aria-label="Remove this condition">Remove</button>}
      </div>
      {c.type === 'price' && ![NIFTY.token, GIFT.token].includes(c.token) && <span className="gb-muted gb-live-small">{c.label}</span>}
      {c.type === 'price' && (
        <details className="gb-tr-other">
          <summary>Another instrument (an option…)</summary>
          <div className="gb-rows"><InstrumentSearch id={`ex-${ruleIdx}-${idx}`} label="Instrument" hint="e.g. nifty 26000 pe" value={{ label: c.label, token: c.token }} onChange={pickInst} /></div>
        </details>
      )}
      <span className="gb-muted gb-live-small">{HINT[c.type]}</span>
      {err && <span className="gb-al-error" role="alert">{err}</span>}
    </div>
  );
}

/** Editable list of exit rules. */
export default function ExitRules({ rules, onChange, errors = {} }) {
  const setRule = (i, r) => onChange(rules.map((x, j) => (j === i ? r : x)));
  return (
    <div className="gb-tr-exits">
      {rules.length === 0 && <p className="gb-muted gb-tr-pad">No exit rules: the spread stays open until you close it (or expiry).</p>}
      {rules.map((r, i) => (
        <div key={i} className={`gb-tr-rule is-${r.kind}`}>
          <div className="gb-tr-rule-head">
            <span className="gb-segmented" role="radiogroup" aria-label={`Rule ${i + 1}`}>
              <button type="button" role="radio" aria-checked={r.kind === 'sl'} onClick={() => setRule(i, { ...r, kind: 'sl' })}>Stop loss</button>
              <button type="button" role="radio" aria-checked={r.kind === 'target'} onClick={() => setRule(i, { ...r, kind: 'target' })}>Target</button>
            </span>
            <button type="button" className="gb-pill" onClick={() => onChange(rules.filter((_, j) => j !== i))} aria-label={`Delete rule ${i + 1}`}>Delete rule</button>
          </div>
          {r.all.map((c, k) => (
            <Condition key={k} c={c} idx={k} ruleIdx={i} kind={r.kind} errors={errors}
              onChange={(nc) => setRule(i, { ...r, all: r.all.map((x, m) => (m === k ? nc : x)) })}
              onRemove={r.all.length > 1 ? () => setRule(i, { ...r, all: r.all.filter((_, m) => m !== k) }) : null} />
          ))}
          {r.all.length < 2 && (
            <button type="button" className="gb-pill" onClick={() => setRule(i, { ...r, all: [...r.all, newCondition(r.kind, 'price')] })}>+ Add a second condition (both must be true)</button>
          )}
          <p className="gb-tr-rule-text">{ruleSummary(r)}</p>
        </div>
      ))}
      {rules.length < 6 && (
        <div className="gb-al-actions">
          <button type="button" className="gb-pill" onClick={() => onChange([...rules, newRule('sl')])}>+ Stop loss</button>
          <button type="button" className="gb-pill" onClick={() => onChange([...rules, newRule('target')])}>+ Target</button>
        </div>
      )}
    </div>
  );
}
