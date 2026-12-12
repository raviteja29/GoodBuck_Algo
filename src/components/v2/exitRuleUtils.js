// Exit rules for a spread (same shape the server checks, exits.js).
import { NIFTY, fmt } from './alertUtils';

export const TYPES = [
  ['spread', 'Spread value'],
  ['price', 'Instrument price'],
  ['pnl', 'P&L ₹'],
  ['pnlPct', 'P&L % of margin'],
];
export const HINT = {
  spread: 'Credit spread: sell − buy price (cost to close). Debit: buy − sell.',
  price: 'NIFTY 50, GIFT NIFTY or any option',
  pnl: 'Loss as a negative number, e.g. −20000',
  pnlPct: 'Of the margin Kite blocks for the spread',
};

export const newCondition = (kind, type = 'pnl') => ({
  type,
  op: type === 'pnl' || type === 'pnlPct' ? (kind === 'sl' ? '<=' : '>=') : '>=',
  value: '',
  ...(type === 'price' ? { token: NIFTY.token, label: NIFTY.label } : {}),
});
export const newRule = (kind) => ({ kind, all: [newCondition(kind)] });

const opText = { '>=': '≥', '<=': '≤' };
const condText = (c) => {
  const v = c.value === '' ? '…' : fmt(Number(c.value));
  const op = opText[c.op];
  if (c.type === 'spread') return `spread ${op} ${v}`;
  if (c.type === 'price') return `${c.label} ${op} ${v}`;
  if (c.type === 'pnl') return `P&L ${op} ₹${v}`;
  return `P&L ${op} ${v}%`;
};
export const ruleSummary = (r) => `${r.kind === 'sl' ? 'SL' : 'Target'}: ${r.all.map(condText).join(' and ')}`;

/** The rules as the server wants them (numbers, not strings). */
export const cleanExits = (rules) => rules.map((r) => ({ kind: r.kind, all: r.all.map((c) => ({ ...c, value: c.value === '' ? '' : Number(c.value) })) }));
