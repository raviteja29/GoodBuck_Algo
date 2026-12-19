#!/usr/bin/env python3
"""
Where does the Strategy #4 edge come from, and is there something simpler or more obvious in the data?
Analysis only (reads render.db, writes nothing). Standard library only.

  python3 premiumtrader-backend/scripts/edge_study.py

1. Signal vs option structure: the same entries/exits traded as NIFTY index points (a futures proxy) vs the option package.
2. Credit spread: Fib-target exit vs holding the spread to expiry 15:15.
3. Setup results by entry hour, DTE and weekday.
4. NIFTY opening gap: does the first hour continue or fade the gap?
"""

from __future__ import annotations

import importlib.util
import math
import sqlite3
import statistics
from collections import defaultdict
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("audit", HERE / "audit_strategy4_idea_bc.py")
A = importlib.util.module_from_spec(spec)
spec.loader.exec_module(A)
DB = HERE.parent / "data" / "render.db"


def dd(xs):
    eq = pk = m = 0.0
    for x in xs:
        eq += x
        pk = max(pk, eq)
        m = max(m, pk - eq)
    return m


def line(label, xs):
    if not xs:
        return f"{label:34s} | n= 0"
    w = sum(1 for x in xs if x > 0)
    return f"{label:34s} | n={len(xs):3d} | win {100 * w / len(xs):5.1f}% | total {sum(xs):+10,.0f} | avg {sum(xs) / len(xs):+8,.0f} | max DD {dd(xs):8,.0f}"


def main():
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    gift = A.load_gift_series(conn)
    oi = A.load_option_bars(conn, keep_1530=False)
    rows = A.prepare_rows(conn, gift, None)
    for r in rows:
        r["raw"] = A.raw_rupees(r, oi, 3, 1)
        sgn = 1 if r["side"] == "long" else -1
        r["idx_pts"] = sgn * (r["nifty_exit_px"] - r["nifty_entry_px"])
        r["core"] = not r["is_0915"] and not r["short_btw"]
    core = [r for r in rows if r["core"]]

    # ---------------------------------------------------------------- 1
    print("=== 1. SIGNAL vs OPTION STRUCTURE (same entry / exit times) ===")
    print("Index points = NIFTY spot move in the trade's direction. 'Futures' = those points x quantity.")
    for label, grp in (("All 98 setups", rows), ("Core (09:15 & Short-Between removed)", core)):
        pts = [r["idx_pts"] for r in grp]
        print(f"-- {label} --")
        print(line("Index points (1 unit = 1 point)", pts))
        print(line("Futures, 1 lot", [r["idx_pts"] * r["lot"] for r in grp]))
        # delta-matched: short spread ~0.3 delta x 3 lots, ITM Opp ~0.65 delta x 1 lot when DTE >= 4
        print(line("Futures, delta-matched qty", [r["idx_pts"] * r["lot"] * (0.9 + (0.65 if r["dte"] >= 4 else 0)) for r in grp]))
        print(line("Option package (3x spread + Opp)", [r["raw"] for r in grp]))
        xs, ys = pts, [r["raw"] for r in grp]
        mx, my = statistics.mean(xs), statistics.mean(ys)
        cov = sum((a - mx) * (b - my) for a, b in zip(xs, ys))
        corr = cov / math.sqrt(sum((a - mx) ** 2 for a in xs) * sum((b - my) ** 2 for b in ys))
        beta = cov / sum((a - mx) ** 2 for a in xs)
        print(f"   correlation(package Rs, index points) = {corr:.2f}; package behaves like {beta:,.0f} qty of futures "
              f"(= {beta / 70:.2f} lots); intercept per trade Rs {my - beta * mx:+,.0f}")
        direction_right = sum(1 for p in pts if p > 0)
        print(f"   direction right on {direction_right}/{len(pts)} trades ({100 * direction_right / len(pts):.0f}%)")

    # ---------------------------------------------------------------- 2
    print("\n=== 2. CREDIT SPREAD (3 lots): Fib target exit vs hold to expiry 15:15 ===")
    tgt = [r for r in rows if r["exit_reason"] == "target"]
    cmp_rows = []
    for r in tgt:
        s_exp = A.close_at(oi[r["sell_symbol"]], r["expiry_date"] + " 15:15")
        b_exp = A.close_at(oi[r["buy_symbol"]], r["expiry_date"] + " 15:15")
        if s_exp is None or b_exp is None:
            continue
        held = ((r["sell_entry_c"] - s_exp) - (r["buy_entry_c"] - b_exp)) * 3 * r["lot"]
        actual = r["actual_spread_pnl"] * 3 * r["lot"]
        cmp_rows.append((r, actual, held))
    for label, f in (("All target trades", lambda r: True), ("Core target trades", lambda r: r["core"]),
                     ("  DTE >= 4 at entry", lambda r: r["core"] and r["dte"] >= 4), ("  DTE <= 3 at entry", lambda r: r["core"] and r["dte"] <= 3)):
        sel = [(a, h) for r, a, h in cmp_rows if f(r)]
        print(line(f"{label}: exit at target", [a for a, _ in sel]))
        print(line(f"{label}: hold to expiry", [h for _, h in sel]))
    print("   (Holding has no stop after the target in this test, so its downside is understated.)")

    # ---------------------------------------------------------------- 3
    print("\n=== 3. CORE SETUP RESULTS BY ENTRY CONDITIONS (raw package Rs) ===")
    for title, key in (("Entry hour", lambda r: r["entry_ist"][11:13] + "h"),
                       ("Calendar DTE", lambda r: "0-1" if r["dte"] <= 1 else ("2-3" if r["dte"] <= 3 else ("4-5" if r["dte"] <= 5 else "6+"))),
                       ("Entry weekday", lambda r: datetime.strptime(r["entry_ist"][:10], "%Y-%m-%d").strftime("%a")),
                       ("Side", lambda r: r["side"]),
                       ("Holds over a weekend", lambda r: "yes" if any(
                           datetime.strptime(r["entry_ist"][:10], "%Y-%m-%d").toordinal() < o < datetime.strptime(r["exit_ist"][:10], "%Y-%m-%d").toordinal()
                           and datetime.fromordinal(o).weekday() >= 5 for o in range(
                               datetime.strptime(r["entry_ist"][:10], "%Y-%m-%d").toordinal() + 1,
                               datetime.strptime(r["exit_ist"][:10], "%Y-%m-%d").toordinal())) else "no")):
        print(f"-- {title} --")
        g = defaultdict(list)
        for r in core:
            g[key(r)].append(r["raw"])
        for k in sorted(g):
            print(line(f"  {k}", g[k]))

    # ---------------------------------------------------------------- 4
    print("\n=== 4. NIFTY 50 OPENING GAP: first hour and rest of day (15m candles) ===")
    bars = conn.execute("SELECT ts, open, high, low, close FROM candles WHERE instrument_token=256265 AND interval='15minute' ORDER BY ts").fetchall()
    days = defaultdict(list)
    for ts, o, h, l, c in bars:
        t = A.ts_to_ist(ts)
        if A.tradable(t):
            days[t[:10]].append((t[11:16], o, h, l, c))
    dkeys = sorted(days)
    buckets = defaultdict(list)
    for prev, d in zip(dkeys, dkeys[1:]):
        b = days[d]
        if len(b) < 20 or len(days[prev]) < 20 or b[0][0] != "09:15":
            continue
        pc = days[prev][-1][4]
        op = b[0][1]
        gap = 100 * (op / pc - 1)
        fh = next((x for x in b if x[0] == "10:00"), None)
        if not fh:
            continue
        first_hour = 100 * (fh[4] / op - 1)
        rest = 100 * (b[-1][4] / fh[4] - 1)
        filled = (min(x[3] for x in b) <= pc) if gap > 0 else (max(x[2] for x in b) >= pc)
        k = ("gap down > 0.5%" if gap < -0.5 else "gap down 0.2-0.5%" if gap < -0.2 else "flat +-0.2%" if gap <= 0.2
             else "gap up 0.2-0.5%" if gap <= 0.5 else "gap up > 0.5%")
        buckets[k].append((gap, first_hour, rest, filled))
    print(f"{'Gap':18s} | {'days':>4s} | {'avg gap':>7s} | {'1st hour':>8s} | {'with gap':>8s} | {'rest of day':>11s} | {'gap filled':>10s}")
    for k in ("gap down > 0.5%", "gap down 0.2-0.5%", "flat +-0.2%", "gap up 0.2-0.5%", "gap up > 0.5%"):
        v = buckets[k]
        if not v:
            continue
        same = sum(1 for g, f, _, _ in v if g * f > 0) / len(v) * 100
        print(f"{k:18s} | {len(v):4d} | {statistics.mean(x[0] for x in v):+6.2f}% | {statistics.mean(x[1] for x in v):+7.3f}% | "
              f"{same:7.0f}% | {statistics.mean(x[2] for x in v):+10.3f}% | {100 * sum(1 for x in v if x[3]) / len(v):9.0f}%")
    print("'with gap' = share of days whose first hour moved in the gap's direction.")


if __name__ == "__main__":
    main()
