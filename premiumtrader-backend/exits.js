// Exit rules for an open spread (stop loss and target), checked on every tick.
//
// A position has a list of rules. Each rule is a stop loss or a target with one
// or two conditions; with two, BOTH must be true (AND). The first rule that is
// met closes the spread (sold leg bought back first, then the bought leg sold).
//
// Conditions:
//   spread  the spread's value per unit, as it was opened:
//             credit: sell-leg price − buy-leg price (what it costs to close)
//             debit:  buy-leg price − sell-leg price (what it sells for)
//   price   any instrument's last price: NIFTY 50, GIFT NIFTY, an option…
//   pnl     the spread's P&L in ₹
//   pnlPct  P&L as % of the margin Kite blocked for the spread
//   op '>=' or '<='

export const EXIT_KINDS = ['sl', 'target'];
export const CONDITION_TYPES = ['spread', 'price', 'pnl', 'pnlPct'];
const OPS = ['>=', '<='];
const MAX_RULES = 6;
const MAX_CONDITIONS = 2;

const r2 = (v) => Math.round(v * 100) / 100;
const num = (v) => (Number.isFinite(v) ? v.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '-');
const rupees = (v) => `₹${Math.round(v).toLocaleString('en-IN')}`;

/** Check and clean exit rules. Returns { errors, value }. */
export function validateExits(input) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  const list = Array.isArray(input) ? input : [];
  if (list.length > MAX_RULES) err('exits', `At most ${MAX_RULES} exit rules`);
  const value = list.slice(0, MAX_RULES).map((r, i) => {
    const f = `exits.${i}`;
    if (!EXIT_KINDS.includes(r?.kind)) err(`${f}.kind`, 'Pick stop loss or target');
    const conds = Array.isArray(r?.all) ? r.all : [];
    if (!conds.length || conds.length > MAX_CONDITIONS) err(`${f}.all`, 'One or two conditions');
    const all = conds.slice(0, MAX_CONDITIONS).map((c, j) => {
      const g = `${f}.all.${j}`;
      if (!CONDITION_TYPES.includes(c?.type)) { err(`${g}.type`, 'Pick spread value, instrument price, P&L ₹ or P&L %'); return null; }
      if (!OPS.includes(c.op)) err(`${g}.op`, 'Pick ≥ or ≤');
      const v = c.value === '' || c.value == null ? NaN : Number(c.value);
      if (!Number.isFinite(v)) err(`${g}.value`, 'Enter a number');
      else if ((c.type === 'spread' || c.type === 'price') && !(v > 0)) err(`${g}.value`, 'Enter a price above 0');
      const out = { type: c.type, op: c.op, value: v };
      if (c.type === 'price') {
        const token = Number(c.token);
        if (!Number.isInteger(token) || token <= 0) err(`${g}.token`, 'Pick an instrument');
        out.token = token;
        out.label = String(c.label || c.symbol || token).slice(0, 60);
      }
      return out;
    }).filter(Boolean);
    return { kind: r?.kind, all };
  });
  return { errors, value };
}

/** Spread value per unit at the given prices (see top), or null. */
export function spreadValue(pos, prices) {
  const buy = pos.legs.find((l) => l.role === 'buy');
  const sell = pos.legs.find((l) => l.role === 'sell');
  const b = prices[buy?.token];
  const s = prices[sell?.token];
  if (!Number.isFinite(b) || !Number.isFinite(s)) return null;
  return r2(pos.kind === 'debit' ? b - s : s - b);
}

/** P&L (₹) of the open legs at the given prices, or null. */
export function openPnl(pos, prices) {
  let total = 0;
  for (const l of pos.legs) {
    if (!l.entry) continue;
    const p = l.exit?.price ?? prices[l.token];
    if (!Number.isFinite(p)) return null;
    total += (l.role === 'buy' ? p - l.entry.price : l.entry.price - p) * l.entry.qty;
  }
  return r2(total);
}

/** Where the position stands now: spread value, P&L ₹ and % of margin. */
export function positionNow(pos, prices) {
  const value = spreadValue(pos, prices);
  const pnl = openPnl(pos, prices);
  const pnlPct = pnl != null && pos.margin > 0 ? r2((pnl / pos.margin) * 100) : null;
  return { value, pnl, pnlPct };
}

const COND_TEXT = {
  spread: (c) => `spread ${c.op === '>=' ? '≥' : '≤'} ${num(c.value)}`,
  price: (c) => `${c.label} ${c.op === '>=' ? '≥' : '≤'} ${num(c.value)}`,
  pnl: (c) => `P&L ${c.op === '>=' ? '≥' : '≤'} ${c.value < 0 ? '−' : ''}${rupees(Math.abs(c.value))}`,
  pnlPct: (c) => `P&L ${c.op === '>=' ? '≥' : '≤'} ${num(c.value)}%`,
};
export const ruleText = (r) => `${r.kind === 'sl' ? 'SL' : 'Target'}: ${r.all.map((c) => COND_TEXT[c.type](c)).join(' and ')}`;

/** The current number a condition looks at, or null when a price is missing. */
function conditionNow(c, now, prices) {
  if (c.type === 'spread') return now.value;
  if (c.type === 'pnl') return now.pnl;
  if (c.type === 'pnlPct') return now.pnlPct;
  const p = prices[c.token];
  return Number.isFinite(p) ? p : null;
}

/**
 * The first rule that is met now, or null.
 * @param pos     position { kind, legs, margin, exits }
 * @param prices  token → last price (legs and any instruments the rules watch)
 */
export function checkExits(pos, prices) {
  const now = positionNow(pos, prices);
  for (const r of pos.exits || []) {
    const met = r.all.length > 0 && r.all.every((c) => {
      const v = conditionNow(c, now, prices);
      return v != null && (c.op === '>=' ? v >= c.value : v <= c.value);
    });
    if (met) return { rule: r, text: ruleText(r), now };
  }
  return null;
}

/** Instruments the rules watch (beyond the legs). */
export const exitTokens = (exits) => (exits || []).flatMap((r) => r.all.filter((c) => c.type === 'price').map((c) => c.token));
