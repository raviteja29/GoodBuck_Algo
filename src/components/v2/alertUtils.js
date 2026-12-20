// Constants and formatting shared by the Triggers screen.

export const GIFT = { kind: 'instrument', token: 291849, symbol: 'GIFTNIFTY', exchange: 'NSEIX', label: 'GIFT NIFTY' };
export const NIFTY = { kind: 'instrument', token: 256265, symbol: 'NIFTY 50', exchange: 'NSE', label: 'NIFTY 50' };
export const TIMEFRAMES = [['minute', '1 min'], ['3minute', '3 min'], ['5minute', '5 min'], ['10minute', '10 min'], ['15minute', '15 min'], ['30minute', '30 min'], ['60minute', '1 hour']];
export const WATCH = [['price', 'Price'], ['line', 'Moving average'], ['cross', 'Two averages'], ['strategy', 'Strategy']];
export const OPS = [['>', 'crosses above'], ['<', 'crosses below'], ['=', 'touches']];

export const fmt = (v) => (Number.isFinite(v) ? v.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '—');
export const when = (ms) => {
  if (!ms) return '—';
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit', ...(sameDay ? {} : { day: 'numeric', month: 'short' }),
  }).format(d);
};
export const whenSec = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(ms));
export const lineName = (l) => `${l.type.toUpperCase()} ${l.period}`;
export const targetName = (t) => (t.kind === 'option' ? `${t.underlying} ${t.strike} ${t.type} (nearest expiry)` : t.label || (t.symbol === 'GIFTNIFTY' ? 'GIFT NIFTY' : t.symbol));
export const fmtExpiry = (d) => (d ? new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`)) : '');
