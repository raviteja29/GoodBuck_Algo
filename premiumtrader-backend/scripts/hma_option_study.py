#!/usr/bin/env python3
"""
Price each HMA fast/slow pair's GIFT signal trades on real option prices instead of NIFTY index points.

Trades come from the app engine (Strat1, session 09:30, NIFTY 50 execution) for every pair, dumped by
  node scripts/hmaTradesDump.mjs trades.json     (same run as signalStudy.mjs Part 4)
Package per trade (as the Strategy #4 audit's base): 3x 300-wide credit spread, sold 50 OTM
(sell = round((NIFTY +/- 50) / 50) x 50, buy = sell +/- 300), on the first weekly expiry after the entry day,
plus 1x "Opp" option buy (sell -/+ 50, other type) when DTE >= 4 with a -35% stop on a 15m close.
Prices = GoCharting 15m closes (data/render.db); entry at the entry bar's close, exit at the last bar at or
before the exit time. Rs = points x NIFTY lot of the entry date, minus 1,100 friction per trade.

  python3 hma_option_study.py trades.json
"""

from __future__ import annotations

import bisect
import datetime as dt
import json
import sqlite3
import sys
from collections import defaultdict
from pathlib import Path

DATA = Path(__file__).resolve().parents[1] / "data"
IST = dt.timezone(dt.timedelta(hours=5, minutes=30))
M1 = "123456789OND"
M3 = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]
FROM, TO = "2024-11-25", "2026-11-30"
FRICTION = 1100.0


def lot_on(d: str) -> int:
    return 65 if d >= "2025-12-31" else 75 if d >= "2024-11-20" else 25


def main() -> None:
    trades_by = json.loads(Path(sys.argv[1]).read_text())
    g = sqlite3.connect(DATA / "render.db")
    bars: dict[str, tuple[list[str], list[float]]] = {}
    tmp: dict[str, list] = defaultdict(list)
    for sym, ist, c in g.execute("SELECT symbol, ist, close FROM gocharting_option_bars ORDER BY symbol, ts_ms"):
        if "09:15" <= ist[11:16] <= "15:15" and dt.date.fromisoformat(ist[:10]).weekday() < 5:
            tmp[sym].append((ist, c))
    for s, seq in tmp.items():
        bars[s] = ([x[0] for x in seq], [x[1] for x in seq])
    q = json.loads((Path(__file__).parent / "trades_300w_queue.json").read_text())
    exps = sorted({e for (e,) in g.execute("SELECT DISTINCT expiry_date FROM option_trades_300w")} | {t["expiry_date"] for t in q})
    k = sqlite3.connect(DATA / "live.db")
    nc = dict(k.execute("SELECT ts, close FROM candles WHERE instrument_token = 256265 AND interval = '15minute'"))
    nts = sorted(nc)

    def name(exp: str, K: int, t: str) -> str | None:
        d = dt.date.fromisoformat(exp)
        w = f"NSE:NIFTY{d.year % 100:02d}{M1[d.month - 1]}{d.day:02d}{K}{t}"
        m = f"NSE:NIFTY{d.year % 100:02d}{M3[d.month - 1]}{K}{t}"
        return w if w in bars else m if m in bars else None

    def close_at(sym: str, ist: str, exact: bool) -> float | None:
        ists, cs = bars[sym]
        i = bisect.bisect_right(ists, ist) - 1
        if i < 0 or (exact and ists[i] != ist) or ists[i][:10] != ist[:10] and exact:
            return None
        return cs[i]

    ist = lambda ms: dt.datetime.fromtimestamp(ms / 1000, IST).strftime("%Y-%m-%d %H:%M")
    print(f"Option-priced GIFT signal, {FROM} -> {TO}: 3x 300w spread (50 OTM) + 1x Opp buy if DTE>=4 (-35% close stop), "
          f"Rs after {FRICTION:,.0f} friction/trade\n")
    hdr = f"{'HMA':8s} | {'trades':>6s} | {'priced':>6s} | {'win%':>4s} | {'net Rs':>11s} | {'avg Rs':>7s} | {'PF':>4s} | {'max DD Rs':>9s} | {'losing half-yrs':>15s} | {'idx pts (same trades)':>21s}"
    print(hdr)
    print("-" * len(hdr))
    for pair, tr in trades_by.items():
        res, skipped = [], 0
        for t in tr:
            e_ist, x_ist = ist(t["entryTs"]), ist(t["exitTs"])
            if not (FROM <= e_ist[:10] <= TO):
                continue
            i = bisect.bisect_right(nts, t["entryTs"]) - 1
            px = nc[nts[i]]
            j = bisect.bisect_right(exps, e_ist[:10])
            if j >= len(exps):
                skipped += 1
                continue
            exp = exps[j]
            short = t["side"] == "short"
            K = int(round((px + 50) / 50) * 50) if short else int(round((px - 50) / 50) * 50)
            ty, oty = ("CE", "PE") if short else ("PE", "CE")
            s_sym, b_sym, o_sym = name(exp, K, ty), name(exp, K + 300 if short else K - 300, ty), name(exp, K + 50 if short else K - 50, oty)
            x_eff = min(x_ist, f"{exp} 15:15")
            if not (s_sym and b_sym):
                skipped += 1
                continue
            se, be = close_at(s_sym, e_ist, True), close_at(b_sym, e_ist, True)
            sx, bx = close_at(s_sym, x_eff, False), close_at(b_sym, x_eff, False)
            if None in (se, be, sx, bx):
                skipped += 1
                continue
            pts = 3 * ((se - be) - (sx - bx))
            dte = (dt.date.fromisoformat(exp) - dt.date.fromisoformat(e_ist[:10])).days
            if dte >= 4:
                if not o_sym or close_at(o_sym, e_ist, True) is None:
                    skipped += 1
                    continue
                oe = close_at(o_sym, e_ist, True)
                ists, cs = bars[o_sym]
                ox = close_at(o_sym, x_eff, False)
                for kk in range(bisect.bisect_right(ists, e_ist), len(ists)):
                    if ists[kk] > x_eff:
                        break
                    if cs[kk] <= oe * 0.65:
                        ox = cs[kk]
                        break
                pts += ox - oe
            rs = pts * lot_on(e_ist[:10]) - FRICTION
            res.append((x_ist, rs, t["pts"], e_ist))
        res.sort()
        eq = pk = dd = 0.0
        for _, rs, _, _ in res:
            eq += rs
            pk = max(pk, eq)
            dd = max(dd, pk - eq)
        gw = sum(r[1] for r in res if r[1] > 0)
        gl = -sum(r[1] for r in res if r[1] <= 0)
        half = defaultdict(float)
        for _, rs, _, e in res:
            half[e[:4] + ("H1" if e[5:7] <= "06" else "H2")] += rs
        n = len(res)
        print(f"{pair:8s} | {n + skipped:6d} | {n:6d} | {100 * sum(r[1] > 0 for r in res) / max(n, 1):4.0f} | {eq:+11,.0f} | "
              f"{eq / max(n, 1):+7,.0f} | {gw / gl if gl else 0:4.2f} | {dd:9,.0f} | {sum(v < 0 for v in half.values()):>3d} of {len(half):<2d}        | "
              f"{sum(r[2] - 10 for r in res):+21,.0f}")
        print(f"{'':8s}   by half-year: " + "  ".join(f"{h} {v / 1000:+.0f}k" for h, v in sorted(half.items())))


if __name__ == "__main__":
    main()
