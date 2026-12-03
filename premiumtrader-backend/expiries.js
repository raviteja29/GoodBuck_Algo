// NIFTY weekly expiry dates (analysis: level study, next-day prediction).
// Thursday until Aug 2025, Tuesday from 1 Sep 2025; a holiday moves it to the previous trading day.

export const TUESDAY_FROM = '2025-09-01';

// NSE holidays that fell on an expiry weekday. 2026 is from the NSE circular; earlier years: please verify.
const EXPIRY_DAY_HOLIDAYS = new Set([
  '2023-06-29', '2024-04-11', '2024-08-15', '2025-04-10', '2025-05-01', // Thursdays
  '2025-10-21', '2026-03-03', '2026-03-31', '2026-04-14', '2026-10-20', '2026-11-10', '2026-11-24', // Tuesdays
]);
// Other weekday holidays (an expiry falling back past one moves again).
const OTHER_HOLIDAYS = new Set(['2026-05-01', '2026-05-28', '2026-06-26', '2026-09-14', '2026-10-02', '2025-10-22']);

const iso = (d) => d.toISOString().slice(0, 10);

/** Expiry days (YYYY-MM-DD) from `fromDay` to `toDay`, inclusive. */
export function expiryDates(fromDay, toDay) {
  const out = [];
  for (let d = new Date(`${fromDay}T00:00:00Z`); iso(d) <= toDay; d.setUTCDate(d.getUTCDate() + 1)) {
    const day = iso(d), wd = d.getUTCDay();
    if (!((day < TUESDAY_FROM && wd === 4) || (day >= TUESDAY_FROM && wd === 2))) continue;
    const e = new Date(d);
    while (EXPIRY_DAY_HOLIDAYS.has(iso(e)) || OTHER_HOLIDAYS.has(iso(e)) || [0, 6].includes(e.getUTCDay())) e.setUTCDate(e.getUTCDate() - 1);
    out.push(iso(e));
  }
  return out;
}
