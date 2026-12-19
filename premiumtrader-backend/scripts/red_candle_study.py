#!/usr/bin/env python3
"""
Option-chart rule: price rallies up to SMA 50, a red candle forms -> SELL the option at the red candle's close,
stop at the red candle's high. Does it make money, and does the SMA 50 touch add anything?

Analysis only (reads the DBs, writes nothing). Standard library only.

  python3 premiumtrader-backend/scripts/red_candle_study.py

Part A (exact rule, real OHLC): Kite 15m option candles in data/live.db (about 6 weeks).
Part B (2 years): GoCharting 15m OHLC in data/render.db (after fetch_gocharting_300w.py --bars-ohlc). Without it,
a close-only approximation runs instead ("red" = close below the previous close, stop = previous close).

Rule details (Part A)
  touch : bar high >= SMA 50 and the previous close was below its SMA 50 (price rising into the line)
  signal: the first red candle (close < open) from the touch bar to `within` bars later, closing below SMA 50
  entry : sell at the signal close; stop = signal high (hit if a later bar's high reaches it; filled at the
          stop, or at the bar's open if it opened above); risk = stop - entry (>= 1 point)
  exit  : target 1R / 2R / 3R, else 15:15 close (intraday) -- or plain 15:15 close
  costs : `COST_PTS` points per trade; Rs = points x 65 (one lot)
Baselines with identical entry/exit mechanics: fake lines at 0.97x / 1.03x SMA 50, and every red candle (no line).
"""

from __future__ import annotations

import math
import sqlite3
import statistics
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

DATA = Path(__file__).resolve().parents[1] / "data"
IST = timezone(timedelta(hours=5, minutes=30))
LOT = 65
COST_PTS = 1.5
ENTRY_FIRST, ENTRY_LAST, EOD = "09:15", "15:00", "15:15"


def sma(vals, n):
    out, s = [None] * len(vals), 0.0
    for i, v in enumerate(vals):
        s += v
        if i >= n:
            s -= vals[i - n]
        if i >= n - 1:
            out[i] = s / n
    return out


def weekday_bar(ist):
    d = datetime.strptime(ist, "%Y-%m-%d %H:%M")
    return d.weekday() < 5 and "09:15" <= ist[11:16] <= EOD and d.minute % 15 == 0


def simulate(bars, level, mult, mode, within, exit_mode):
    """bars: list of dicts ist/o/h/l/c (one contract). mode: 'line' (touch level*mult then red) or 'any' (every red)."""
    trades = []
    i, n = 1, len(bars)
    while i < n:
        b = bars[i]
        if not (ENTRY_FIRST <= b["ist"][11:16] <= ENTRY_LAST):
            i += 1
            continue
        sig = None
        if mode == "any":
            if b["c"] < b["o"]:
                sig = i
        else:
            L, Lp = level[i], level[i - 1]
            if L is not None and Lp is not None and bars[i - 1]["c"] < Lp * mult and b["h"] >= L * mult:
                for k in range(i, min(n, i + within + 1)):
                    bk = bars[k]
                    if bk["ist"][:10] != b["ist"][:10] or bk["ist"][11:16] > ENTRY_LAST or level[k] is None:
                        break
                    if bk["c"] < bk["o"] and bk["c"] < level[k] * mult:
                        sig = k
                        break
        if sig is None:
            i += 1
            continue
        s = bars[sig]
        entry, stop = s["c"], s["h"]
        risk = stop - entry
        if risk < 1.0:
            i = sig + 1
            continue
        tgt = entry - exit_mode * risk if isinstance(exit_mode, (int, float)) else None
        exit_px, exit_i, how = None, None, None
        for k in range(sig + 1, n):
            bk = bars[k]
            if bk["ist"][:10] != s["ist"][:10]:
                break
            if bk["h"] >= stop:
                exit_px, exit_i, how = max(stop, bk["o"]), k, "stop"
                break
            if tgt is not None and bk["l"] <= tgt:
                exit_px, exit_i, how = min(tgt, bk["o"]), k, "target"
                break
            if bk["ist"][11:16] >= EOD:
                exit_px, exit_i, how = bk["c"], k, "eod"
                break
        if exit_px is None:  # no later bar that day: exit at the last bar of the day
            last = max(k for k in range(sig, n) if bars[k]["ist"][:10] == s["ist"][:10])
            exit_px, exit_i, how = bars[last]["c"], last, "eod"
        pts = entry - exit_px - COST_PTS
        trades.append({"ist": s["ist"], "entry": entry, "risk": risk, "pts": pts, "R": (entry - exit_px) / risk, "how": how})
        i = exit_i + 1
    return trades


def summarise(label, tr):
    if not tr:
        return f"{label:34s} | n=   0"
    w = sum(1 for t in tr if t["pts"] > 0)
    rs = sum(t["pts"] for t in tr) * LOT
    gw = sum(t["pts"] for t in tr if t["pts"] > 0)
    gl = -sum(t["pts"] for t in tr if t["pts"] <= 0)
    eq = pk = dd = 0.0
    for t in sorted(tr, key=lambda t: t["ist"]):
        eq += t["pts"] * LOT
        pk = max(pk, eq)
        dd = max(dd, pk - eq)
    times = len({t["ist"] for t in tr})
    stops = sum(1 for t in tr if t["how"] == "stop")
    return (f"{label:34s} | n={len(tr):4d} ({times:4d} distinct times) | win {100 * w / len(tr):5.1f}% | stopped {100 * stops / len(tr):4.0f}% | "
            f"avg {statistics.mean(t['R'] for t in tr):+5.2f}R | avg Rs {rs / len(tr):+7,.0f} | total Rs {rs:+10,.0f} | PF {gw / gl if gl else float('inf'):4.2f} | DD Rs {dd:,.0f}")


def load_kite(db):
    conn = sqlite3.connect(db)
    rows = conn.execute("""SELECT o.tradingsymbol, o.expiry, c.ts, c.open, c.high, c.low, c.close FROM candles c
                           JOIN option_contracts o ON o.instrument_token = c.instrument_token
                           WHERE c.interval = '15minute' ORDER BY o.tradingsymbol, c.ts""").fetchall()
    out = defaultdict(list)
    for sym, exp, ts, o, h, l, c in rows:
        ist = datetime.fromtimestamp(ts / 1000, tz=IST).strftime("%Y-%m-%d %H:%M")
        if weekday_bar(ist):
            out[(sym, exp)].append({"ist": ist, "o": o, "h": h, "l": l, "c": c})
    return out


def load_gocharting(db, exact=True):
    """exact=True: real 15m OHLC (rows fetched with fetch_gocharting_300w.py --bars-ohlc; symbols with any bar
    lacking OHLC are dropped). exact=False: close-only approximation (open = previous close, high/low = the two closes)."""
    conn = sqlite3.connect(db)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(gocharting_option_bars)").fetchall()}
    if exact and not {"open", "high", "low"} <= cols:
        return {}
    sel = "open, high, low" if {"open", "high", "low"} <= cols else "NULL, NULL, NULL"
    out = defaultdict(list)
    for sym, ist, o, h, l, c in conn.execute(f"SELECT symbol, ist, {sel}, close FROM gocharting_option_bars ORDER BY symbol, ts_ms"):
        if weekday_bar(ist):
            out[sym].append((ist, o, h, l, float(c)))
    bars = {}
    for sym, seq in out.items():
        if exact:
            if any(x[1] is None for x in seq):
                continue
            bars[sym] = [{"ist": ist, "o": o, "h": h, "l": l, "c": c} for ist, o, h, l, c in seq]
        else:
            bars[sym] = [{"ist": seq[k][0], "o": seq[k - 1][4], "h": max(seq[k - 1][4], seq[k][4]),
                          "l": min(seq[k - 1][4], seq[k][4]), "c": seq[k][4]} for k in range(1, len(seq))]
    return bars


def run_part(title, contracts, within_list=(0, 3)):
    print(f"\n=== {title} ===")
    print(f"{len(contracts)} contracts, {sum(len(v) for v in contracts.values()):,} bars, "
          f"{min(b['ist'] for v in contracts.values() for b in v)[:10]} -> {max(b['ist'] for v in contracts.values() for b in v)[:10]}; "
          f"cost {COST_PTS} pts/trade, 1 lot = {LOT}")
    for exit_mode in (1, 2, 3, "eod"):
        print(f"-- exit: {'target ' + str(exit_mode) + 'R (else 15:15)' if exit_mode != 'eod' else 'hold to 15:15 (stop only)'} --")
        for within in within_list:
            for label, mult, mode in (("SMA 50 touch + red", 1.0, "line"), ("  fake line 0.97x SMA 50", 0.97, "line"),
                                      ("  fake line 1.03x SMA 50", 1.03, "line")):
                tr = []
                for bars in contracts.values():
                    lvl = sma([b["c"] for b in bars], 50)
                    tr += simulate(bars, lvl, mult, mode, within, exit_mode)
                print(summarise(f"{label} [red within {within}]", tr))
        tr = []
        for bars in contracts.values():
            tr += simulate(bars, [None] * len(bars), 1.0, "any", 0, exit_mode)
        print(summarise("  every red candle (no line)", tr))


def main():
    kite = load_kite(DATA / "live.db")
    run_part("PART A — EXACT RULE ON KITE 15m OHLC OPTION CANDLES", kite)
    by_week = defaultdict(list)
    for (sym, exp), bars in kite.items():
        lvl = sma([b["c"] for b in bars], 50)
        by_week[exp] += simulate(bars, lvl, 1.0, "line", 3, "eod")
    print("\nPart A, SMA 50 rule [red within 3], hold to 15:15 — by expiry week:")
    for exp in sorted(by_week):
        print(summarise(f"  expiry {exp}", by_week[exp]))
    by_day = defaultdict(float)
    for t in sum(by_week.values(), []):
        by_day[t["ist"][:10]] += t["pts"] * LOT
    print(f"  days with signals: {len(by_day)}, losing days: {sum(1 for v in by_day.values() if v < 0)}, "
          f"best day Rs {max(by_day.values()):+,.0f}, worst day Rs {min(by_day.values()):+,.0f}")

    gc = load_gocharting(DATA / "render.db", exact=True)
    if gc:
        run_part("PART B — EXACT RULE ON 2 YEARS OF GOCHARTING 15m OHLC OPTION CANDLES", gc)
    else:
        print("\n(no GoCharting OHLC stored yet: run fetch_gocharting_300w.py --bars-ohlc; showing the close-only approximation)")
        run_part("PART B — CLOSE-ONLY APPROXIMATION (stop = previous close; real stops are wider)",
                 load_gocharting(DATA / "render.db", exact=False), within_list=(3,))

if __name__ == "__main__":
    main()
