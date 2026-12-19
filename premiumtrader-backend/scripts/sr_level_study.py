#!/usr/bin/env python3
"""
Which indicator acts as support / resistance on NIFTY option charts (15m) and on the NIFTY 50 / GIFT NIFTY index?

Analysis only (reads render.db, writes nothing). Standard library only.

  python3 premiumtrader-backend/scripts/sr_level_study.py

Method
  * A "support test" is a bar whose close comes down to within `band` of the level after the previous
    3 closes were all above level + band. A resistance test is the mirror image.
  * Outcome over the next `horizon` bars: HOLD if price first moves `k` sigma away from the level on the
    expected side (up for support), BREAK if it first closes `k` sigma through the level, else neither.
    sigma = the instrument's typical 15m move (1.25 x median |log return|).
  * Placebo: the same test on fake levels at 0.94x, 0.97x, 1.03x, 1.06x of the real level. Options drift down
    (theta) and trend, so raw hold rates mean little; the EDGE is hold-rate(real) minus hold-rate(placebo).
  * Option bars: weekday 09:15-15:15 only; the GoCharting 15:30 bar is dropped.
"""

from __future__ import annotations

import importlib.util
import math
import sqlite3
import statistics
from collections import defaultdict
from datetime import datetime, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("audit", HERE / "audit_strategy4_idea_bc.py")
A = importlib.util.module_from_spec(spec)
spec.loader.exec_module(A)

DB = HERE.parent / "data" / "render.db"
PLACEBO = (0.94, 0.97, 1.03, 1.06)


def ema(vals, n):
    out, k, e = [None] * len(vals), 2 / (n + 1), None
    for i, v in enumerate(vals):
        e = v if e is None else e + k * (v - e)
        out[i] = e if i >= n - 1 else None
    return out


def day_levels(ists, closes, highs=None, lows=None, sess=None):
    """Previous session's close / high / low and this session's open, aligned to each bar."""
    sess = sess or [t[:10] for t in ists]
    highs, lows = highs or closes, lows or closes
    pdc, pdh, pdl, dop = [None] * len(ists), [None] * len(ists), [None] * len(ists), [None] * len(ists)
    prev = None
    cur_day, ch, cl, cc, co = None, None, None, None, None
    for i, t in enumerate(ists):
        d = sess[i]
        if d != cur_day:
            if cur_day is not None:
                prev = (cc, ch, cl)
            cur_day, ch, cl, co = d, highs[i], lows[i], closes[i]
        ch, cl, cc = max(ch, highs[i]), min(cl, lows[i]), closes[i]
        if prev:
            pdc[i], pdh[i], pdl[i] = prev
        dop[i] = co if i > 0 and sess[i - 1] == d else None  # open known only after the first bar
    return {"Prev-day close": pdc, "Prev-day high": pdh, "Prev-day low": pdl, "Day open": dop}


def indicator_set(closes, ists, highs=None, lows=None, sess=None):
    lv = {
        "SMA 20": A.compute_sma(closes, 20),
        "SMA 50": A.compute_sma(closes, 50),
        "SMA 100": A.compute_sma(closes, 100),
        "EMA 20": ema(closes, 20),
        "EMA 50": ema(closes, 50),
        "HMA 50": A.compute_hma_option(closes, 50),
        "HMA 130": A.compute_hma_option(closes, 130),
    }
    lv.update(day_levels(ists, closes, highs, lows, sess))
    return lv


def tests(closes, level, sigma, band_s=0.5, k=2.0, horizon=8, mult=1.0, tags=None, sess=None):
    """Yield (kind, outcome, tag) for every support / resistance test against level*mult."""
    n = len(closes)
    for i in range(3, n - 1):
        if sess and sess[i - 3] != sess[i]:
            continue  # the approach must happen inside one session (no overnight-gap touches)
        L = level[i]
        if L is None or L <= 0 or any(level[j] is None or level[j] <= 0 for j in range(i - 3, i)):
            continue  # HMA can go negative on a decaying option
        L *= mult
        prevL = [level[j] * mult for j in range(i - 3, i)]
        c = closes[i]
        lc = math.log(c / L) if c > 0 and L > 0 else None
        if lc is None:
            continue
        band = band_s * sigma
        above = all(closes[j] > 0 and math.log(closes[j] / prevL[j - i + 3]) > band for j in range(i - 3, i))
        below = all(closes[j] > 0 and math.log(closes[j] / prevL[j - i + 3]) < -band for j in range(i - 3, i))
        kind = None
        if above and lc <= band:
            kind = "S"
        elif below and lc >= -band:
            kind = "R"
        if not kind:
            continue
        out = "none"
        for j in range(i + 1, min(n, i + 1 + horizon)):
            if closes[j] <= 0:
                break
            x = math.log(closes[j] / L)
            if kind == "S":
                if x >= k * sigma:
                    out = "hold"; break
                if x <= -k * sigma:
                    out = "break"; break
            else:
                if x <= -k * sigma:
                    out = "hold"; break
                if x >= k * sigma:
                    out = "break"; break
        yield kind, out, (tags[i] if tags else None)


def sigma_of(closes):
    r = [abs(math.log(closes[i] / closes[i - 1])) for i in range(1, len(closes)) if closes[i] > 0 and closes[i - 1] > 0]
    return 1.25 * statistics.median(r) if r else None


class Tally:
    def __init__(self):
        self.d = defaultdict(lambda: [0, 0, 0])  # hold, break, n

    def add(self, key, out):
        t = self.d[key]
        t[2] += 1
        if out == "hold":
            t[0] += 1
        elif out == "break":
            t[1] += 1

    def rate(self, key):
        h, b, n = self.d[key]
        return (h / (h + b) if h + b else float("nan")), h + b, n


def report(title, tally, names, groups):
    print(f"\n=== {title} ===")
    print("hold% = holds / (holds + breaks). EDGE = real minus placebo (pp). z = EDGE / binomial s.e.")
    for g in groups:
        print(f"-- {g} --")
        print(f"{'Level':16s} | {'S tests':>7s} {'S hold%':>7s} {'placebo':>7s} {'EDGE':>6s} {'z':>5s} | "
              f"{'R tests':>7s} {'R hold%':>7s} {'placebo':>7s} {'EDGE':>6s} {'z':>5s}")
        rows = []
        for nm in names:
            cells = []
            for kind in ("S", "R"):
                r, m, _ = tally.rate((g, nm, kind, "real"))
                pr, pm, _ = tally.rate((g, nm, kind, "placebo"))
                edge = (r - pr) * 100 if m and pm else float("nan")
                se = math.sqrt(pr * (1 - pr) / m) * 100 if m and 0 < pr < 1 else float("nan")
                cells.append((m, r * 100, pr * 100, edge, edge / se if se and se == se else float("nan")))
            rows.append((nm, cells))
        rows.sort(key=lambda x: -(x[1][0][3] if x[1][0][3] == x[1][0][3] else -99) - (x[1][1][3] if x[1][1][3] == x[1][1][3] else -99))
        for nm, cells in rows:
            s, r = cells
            print(f"{nm:16s} | {s[0]:7d} {s[1]:7.1f} {s[2]:7.1f} {s[3]:+6.1f} {s[4]:5.1f} | "
                  f"{r[0]:7d} {r[1]:7.1f} {r[2]:7.1f} {r[3]:+6.1f} {r[4]:5.1f}")


def main():
    conn = sqlite3.connect(DB)

    # ---------------- Options ----------------
    raw = defaultdict(list)
    for sym, ist, c in conn.execute("SELECT symbol, ist, close FROM gocharting_option_bars ORDER BY symbol, ts_ms"):
        if A.tradable(ist):
            raw[sym].append((ist, float(c)))
    # Expiry per contract from the trade table (sell / buy / opp symbols)
    expiry = {}
    for row in conn.execute("SELECT sell_symbol, buy_symbol, opp_symbol, expiry_date FROM option_trades_300w"):
        for s in row[:3]:
            if s:
                expiry[s] = row[3]

    tally = Tally()
    names = None
    for sym, seq in raw.items():
        ists = [x[0] for x in seq]
        closes = [x[1] for x in seq]
        if len(closes) < 150:
            continue
        sig = sigma_of(closes)
        sess = [t[:10] for t in ists]
        lv = indicator_set(closes, ists, sess=sess)
        names = list(lv)
        exp = expiry.get(sym)
        tags = []
        for t in ists:
            dte = (datetime.strptime(exp, "%Y-%m-%d") - datetime.strptime(t[:10], "%Y-%m-%d")).days if exp else None
            tags.append("DTE 0-1" if dte is not None and dte <= 1 else ("DTE 2-3" if dte is not None and dte <= 3 else "DTE 4+"))
        year = ists[0][:4]
        for nm, level in lv.items():
            for kind, out, tag in tests(closes, level, sig, tags=tags, sess=sess):
                for g in ("ALL", tag, f"year {year}"):
                    tally.add((g, nm, kind, "real"), out)
            for m in PLACEBO:
                for kind, out, tag in tests(closes, level, sig, mult=m, tags=tags, sess=sess):
                    for g in ("ALL", tag, f"year {year}"):
                        tally.add((g, nm, kind, "placebo"), out)
    print(f"Options: {len(raw)} contracts, 15m closes, weekday 09:15-15:15. Horizon 8 bars (2h), "
          f"test band 0.5 sigma, hold/break at 2 sigma.")
    report("OPTION CHARTS (15m)", tally, names, ["ALL", "DTE 4+", "DTE 2-3", "DTE 0-1", "year 2025", "year 2026"])

    # ---------------- Index ----------------
    for token, label, session in ((256265, "NIFTY 50 INDEX (15m)", True), (291849, "GIFT NIFTY (15m)", False)):
        rows = conn.execute("SELECT ts, high, low, close FROM candles WHERE instrument_token=? AND interval='15minute' ORDER BY ts",
                            (token,)).fetchall()
        ists = [A.ts_to_ist(r[0]) for r in rows]
        keep = [i for i, t in enumerate(ists) if (not session) or A.tradable(t)]
        ists = [ists[i] for i in keep]
        closes = [float(rows[i][3]) for i in keep]
        highs = [float(rows[i][1]) for i in keep]
        lows = [float(rows[i][2]) for i in keep]
        sig = sigma_of(closes)
        # GIFT trades 06:30 to 02:45 next morning: a session is keyed by the IST date 3 hours earlier
        sess = [t[:10] if session else (datetime.strptime(t, "%Y-%m-%d %H:%M") - timedelta(hours=3)).strftime("%Y-%m-%d") for t in ists]
        lv = indicator_set(closes, ists, highs, lows, sess)
        t2 = Tally()
        years = [t[:4] for t in ists]
        for nm, level in lv.items():
            for kind, out, y in tests(closes, level, sig, tags=years, sess=sess):
                for g in ("ALL", f"year {y}"):
                    t2.add((g, nm, kind, "real"), out)
            for m in (0.9985, 0.997, 1.003, 1.0015):  # index placebo: +-0.15% / 0.3% (options use +-3% / 6%)
                for kind, out, y in tests(closes, level, sig, mult=m, tags=years, sess=sess):
                    for g in ("ALL", f"year {y}"):
                        t2.add((g, nm, kind, "placebo"), out)
        print(f"\n{label}: {len(closes)} bars, sigma = {sig * 100:.3f}% per bar")
        report(label, t2, list(lv), ["ALL"] + sorted({f"year {y}" for y in years}))


if __name__ == "__main__":
    main()
