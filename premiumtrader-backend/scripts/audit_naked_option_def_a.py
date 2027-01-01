#!/usr/bin/env python3
"""
Standalone Reproducible Audit: Naked Option Buying — Definition A + Option Geometry Gate (2024–2026)

Usage:
    python3 premiumtrader-backend/scripts/audit_naked_option_def_a.py
    python3 premiumtrader-backend/scripts/audit_naked_option_def_a.py --ledger
"""

from __future__ import annotations

import argparse
import math
import re
import sqlite3
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

IST_TZ = timezone(timedelta(hours=5, minutes=30))
GIFT_TOKEN = 291849
NIFTY_TOKEN = 256265
LOT_SIZE = 65
COST_1LOT = 250.0

W_MAP = {
    "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6,
    "7": 7, "8": 8, "9": 9, "O": 10, "N": 11, "D": 12,
}
MON_MAP = {
    "JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6,
    "JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12,
}


def ts_to_ist(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000.0, tz=IST_TZ).strftime("%Y-%m-%d %H:%M")


def wma(vals: list[float | None], period: int) -> list[float | None]:
    out: list[float | None] = [None] * len(vals)
    denom = period * (period + 1) / 2.0
    for i in range(period - 1, len(vals)):
        win = vals[i - period + 1 : i + 1]
        if None in win:
            continue
        out[i] = sum(x * (j + 1) for j, x in enumerate(win)) / denom  # type: ignore[arg-type,misc]
    return out


def hma(vals: list[float], period: int) -> list[float | None]:
    half = wma(vals, period // 2)  # type: ignore[arg-type]
    full = wma(vals, period)  # type: ignore[arg-type]
    diff = [2.0 * a - b if (a is not None and b is not None) else None for a, b in zip(half, full)]
    return wma(diff, int(round(math.sqrt(period))))


def sma(vals: list[float], period: int) -> list[float | None]:
    out: list[float | None] = [None] * len(vals)
    running = 0.0
    for i, v in enumerate(vals):
        running += v
        if i >= period:
            running -= vals[i - period]
        if i >= period - 1:
            out[i] = running / period
    return out


def fy_of(ist: str) -> str:
    d = ist[:10]
    if d < "2024-04-01":
        return "FY23-24"
    if d < "2025-04-01":
        return "FY24-25"
    if d < "2026-04-01":
        return "FY25-26"
    return "FY26-27"


def build_definition_a_signals(bars: list[tuple[str, float, float, float, float]], h50, h130, s50):
    n = len(bars)

    def prev_stretch_stop(i_cross: int, side: str) -> float | None:
        opp_up = side != "L"
        j = i_cross - 1
        if j < 0:
            return None
        end_p = j
        while j >= 0 and h50[j] is not None and h130[j] is not None and ((h50[j] > h130[j]) == opp_up):
            j -= 1
        start_p = j + 1
        if start_p > end_p:
            return None
        if side == "L":
            return min(bars[k][3] for k in range(start_p, end_p + 1))
        return max(bars[k][2] for k in range(start_p, end_p + 1))

    setups = []
    setup = None
    for i in range(145, n):
        ist, _o, h, lw, _cl = bars[i]
        if None in (h50[i], h130[i], s50[i], h50[i - 1], h130[i - 1]):
            continue
        cu = (h50[i - 1] <= h130[i - 1]) and (h50[i] > h130[i])
        cd = (h50[i - 1] >= h130[i - 1]) and (h50[i] < h130[i])

        if setup and ((setup["side"] == "L" and h50[i] < h130[i]) or (setup["side"] == "S" and h50[i] > h130[i])):
            setups.append(setup)
            setup = None

        if (cu or cd) and ist >= "2024-01-01":
            if setup:
                setups.append(setup)
            side = "L" if cu else "S"
            setup = {
                "side": side,
                "i_cross": i,
                "cross_ist": ist,
                "stop_raw": prev_stretch_stop(i, side),
                "stop_broken_before_sig": False,
                "i_pb": None,
                "pb_ist": None,
                "lvl": None,
                "i_s50": None,
                "s50_ist": None,
                "signals": [],
            }
            continue

        if setup and i > setup["i_cross"]:
            sl = setup["stop_raw"]
            if sl is not None:
                if (setup["side"] == "L" and lw <= sl) or (setup["side"] == "S" and h >= sl):
                    if not setup["signals"]:
                        setup["stop_broken_before_sig"] = True

            h130_ok = (h130[i] > s50[i]) if setup["side"] == "L" else (h130[i] < s50[i])
            if h130_ok and setup["i_s50"] is None:
                setup["i_s50"] = i
                setup["s50_ist"] = ist

            in_nse = "09:15" <= ist[11:16] <= "15:15"
            if setup["lvl"] is None and lw <= h50[i] <= h:
                setup["lvl"] = h50[i]
                setup["i_pb"] = i
                setup["pb_ist"] = ist
                if h130_ok and in_nse:
                    setup["signals"].append((i, ist, setup["stop_broken_before_sig"]))
            elif setup["lvl"] is not None and h130_ok and in_nse and lw <= setup["lvl"] <= h:
                setup["signals"].append((i, ist, setup["stop_broken_before_sig"]))

    if setup:
        setups.append(setup)

    clean = [s for s in setups if s["signals"] and not s["signals"][0][2]]
    return setups, clean


def main() -> None:
    default_db = Path(__file__).resolve().parents[1] / "data" / "render.db"
    ap = argparse.ArgumentParser(description="Reproducible audit of Naked Option Buying (Definition A + Option Gate)")
    ap.add_argument("--db", type=Path, default=default_db, help="Path to render.db")
    ap.add_argument("--ledger", action="store_true", help="Print the full 80-trade chronological ledger")
    args = ap.parse_args()

    conn = sqlite3.connect(str(args.db))
    bars = [
        (ts_to_ist(ts), float(o), float(h), float(lw), float(cl))
        for ts, o, h, lw, cl in conn.execute(
            "SELECT ts, open, high, low, close FROM candles WHERE instrument_token=? AND interval='15minute' ORDER BY ts",
            (GIFT_TOKEN,),
        )
    ]
    closes_gift = [b[4] for b in bars]
    g_h50 = hma(closes_gift, 50)
    g_h130 = hma(closes_gift, 130)
    g_s50 = sma(closes_gift, 50)

    nifty_spot = {
        ts_to_ist(ts): float(cl)
        for ts, cl in conn.execute(
            "SELECT ts, close FROM candles WHERE instrument_token=? AND interval='15minute'",
            (NIFTY_TOKEN,),
        )
    }

    setups, clean_sig = build_definition_a_signals(bars, g_h50, g_h130, g_s50)

    # Index NIFTY option contracts in gocharting_option_bars
    by_exp: dict[date, list[tuple[int, str, str, str, str, int]]] = defaultdict(list)
    opt_rows = conn.execute(
        "SELECT symbol, MIN(ist), MAX(ist), COUNT(*) FROM gocharting_option_bars "
        "WHERE symbol LIKE 'NSE:NIFTY%' GROUP BY symbol"
    ).fetchall()
    for sym, mn, mx, cnt in opt_rows:
        s_clean = sym.replace("NSE:NIFTY", "")
        ed, st, tp = None, None, None
        m1 = re.match(r"^(\d{2})([1-9OND])(\d{2})(\d{4,5})(CE|PE)$", s_clean)
        m2 = re.match(r"^(\d{2})([A-Z]{3})(\d{4,5})(CE|PE)$", s_clean)
        if m1:
            try:
                ed = date(2000 + int(m1.group(1)), W_MAP[m1.group(2)], int(m1.group(3)))
                st, tp = int(m1.group(4)), m1.group(5)
            except ValueError:
                pass
        elif m2:
            mon = MON_MAP.get(m2.group(2))
            if mon and mx:
                ed = datetime.strptime(mx[:10], "%Y-%m-%d").date()
                st, tp = int(m2.group(3)), m2.group(4)
        if ed and st is not None and tp and mn and mx:
            by_exp[ed].append((st, tp, sym, mn, mx, cnt))

    opt_cache: dict[str, dict] = {}

    def load_opt(sym: str) -> dict:
        if sym in opt_cache:
            return opt_cache[sym]
        rws = [
            r for r in conn.execute(
                "SELECT ist, open, high, low, close FROM gocharting_option_bars WHERE symbol=? ORDER BY ts_ms",
                (sym,),
            )
            if not r[0].endswith("15:30")
        ]
        cl = [float(r[4]) for r in rws]
        op = [float(r[1]) if r[1] is not None else float(r[4]) for r in rws]
        hi = [float(r[2]) if r[2] is not None else float(r[4]) for r in rws]
        lo = [float(r[3]) if r[3] is not None else float(r[4]) for r in rws]
        ists = [r[0] for r in rws]
        d = {
            "ist": ists,
            "idx": {t: i for i, t in enumerate(ists)},
            "o": op, "h": hi, "l": lo, "c": cl,
            "h50": hma(cl, 50),
            "h130": hma(cl, 130),
            "s50": sma(cl, 50),
        }
        opt_cache[sym] = d
        return d

    def opt_ind(sym: str, ist: str) -> dict | None:
        d = load_opt(sym)
        i = d["idx"].get(ist)
        if i is None:
            cands = [k for k, t in enumerate(d["ist"]) if t[:10] == ist[:10] and t <= ist]
            if not cands:
                return None
            i = cands[-1]
        h50_v, h130_v, s50_v = d["h50"][i], d["h130"][i], d["s50"][i]
        if None in (h50_v, h130_v, s50_v):
            return None
        up_now = h50_v > h130_v
        j = i - 1
        while j >= 0 and d["h50"][j] is not None and d["h130"][j] is not None and ((d["h50"][j] > d["h130"][j]) == up_now):
            j -= 1
        end_p = j
        while j >= 0 and d["h50"][j] is not None and d["h130"][j] is not None and ((d["h50"][j] > d["h130"][j]) != up_now):
            j -= 1
        start_p = j + 1
        prev_hi = max(d["h"][start_p : end_p + 1]) if start_p <= end_p else None
        return {
            "i": i,
            "ist": d["ist"][i],
            "c": d["c"][i],
            "h50": h50_v,
            "h130": h130_v,
            "s50": s50_v,
            "h130_gt_s50": h130_v > s50_v,
            "prev_hi": prev_hi,
        }

    records = []
    for idx, sp in enumerate(clean_sig, 1):
        i_ent, ist, _ = sp["signals"][0]
        if sp["i_s50"] is not None and sp["i_pb"] < sp["i_s50"] <= i_ent:
            subcase = "A2"
        elif i_ent == sp["i_pb"]:
            subcase = "A1"
        else:
            subcase = "A1b"
        spot = nifty_spot.get(ist) or sp["lvl"]
        d0 = datetime.strptime(ist[:10], "%Y-%m-%d").date()
        atm = int(round(spot / 50.0) * 50)
        b_tp = "CE" if sp["side"] == "L" else "PE"
        o_tp = "PE" if sp["side"] == "L" else "CE"

        cand_exps = sorted(ed for ed in by_exp if 1 <= (ed - d0).days <= 12) + sorted(
            ed for ed in by_exp if (ed - d0).days == 0
        )
        chosen = None
        for ed in cand_exps:
            b_cands, o_cands = [], []
            for st, tp, sym, mn, mx, _cnt in by_exp[ed]:
                if tp == b_tp and mn <= ist <= mx and abs(st - atm) <= 250:
                    ind = opt_ind(sym, ist)
                    if ind and ind["c"] >= 15.0:
                        b_cands.append((abs(st - atm), st, sym, ind))
                if tp == o_tp and mn <= ist <= mx and abs(st - atm) <= 300:
                    ind = opt_ind(sym, ist)
                    if ind:
                        o_cands.append((abs(st - atm), st, sym, ind))
            if b_cands and o_cands:
                b_cands.sort(key=lambda x: x[0])
                b_best = b_cands[0]
                same_st = [x for x in o_cands if x[1] == b_best[1]]
                o_best = same_st[0] if same_st else sorted(o_cands, key=lambda x: x[0])[0]
                chosen = (ed, b_best, o_best)
                break
        if chosen:
            ed, (_, b_st, b_sym, b_ind), (_, o_st, o_sym, o_ind) = chosen
            records.append({
                "idx": idx, "sp": sp, "subcase": subcase, "side": sp["side"],
                "ist": ist, "year": ist[:4], "fy": fy_of(ist),
                "spot": spot, "atm": atm, "exp": ed, "dte": (ed - d0).days,
                "b_st": b_st, "b_sym": b_sym, "b": b_ind,
                "o_st": o_st, "o_sym": o_sym, "o": o_ind,
            })

    n_bars = len(bars)

    def sim_trade(rec: dict, mode: str = "opp_stretch_hi", sl_opt_pct: float = 0.50, trail_arm: float = 1.60, risk_50k: bool = False):
        sp = rec["sp"]
        side = rec["side"]
        i_gift_ent = sp["signals"][0][0]
        gift_ent = sp["lvl"]
        sl_raw = sp["stop_raw"]
        if sl_raw is None:
            return None
        dist = (gift_ent - sl_raw) if side == "L" else (sl_raw - gift_ent)
        if dist <= 0 or dist > 350.0:
            return None
        if dist < 100.0:
            dist = 100.0
            sl_gift = (gift_ent - 100.0) if side == "L" else (gift_ent + 100.0)
        else:
            sl_gift = sl_raw

        bd = load_opt(rec["b_sym"])
        od = load_opt(rec["o_sym"])
        ei = rec["b"]["i"]
        ent_px = bd["c"][ei]
        if ent_px < 15.0:
            return None

        if risk_50k:
            risk_per_pt = max(0.5 * dist, 0.5 * ent_px)
            lots = max(1, int(50000.0 // (risk_per_pt * LOT_SIZE)))
            fee = lots * 70.0 + 180.0
        else:
            lots = 1
            fee = COST_1LOT
        qty = lots * LOT_SIZE

        gift_exit_ist = None
        gift_exit_rsn = None
        for k in range(i_gift_ent + 1, min(n_bars, i_gift_ent + 600)):
            g_ist, _go, gh, gl, _gc = bars[k]
            if (side == "L" and gl <= sl_gift) or (side == "S" and gh >= sl_gift):
                gift_exit_ist, gift_exit_rsn = g_ist, "gift_stop"
                break
            if g_h50[k] is not None and g_h130[k] is not None:
                if (side == "L" and g_h50[k] < g_h130[k]) or (side == "S" and g_h50[k] > g_h130[k]):
                    gift_exit_ist, gift_exit_rsn = g_ist, "gift_opp_cross"
                    break

        exp_lim = f"{rec['exp'].strftime('%Y-%m-%d')} 15:15"
        opt_sl = (1.0 - sl_opt_pct) * ent_px if sl_opt_pct else None
        opp_prev_hi = rec["o"]["prev_hi"]
        peak = ent_px

        last_j = ei
        for j in range(ei + 1, len(bd["ist"])):
            t = bd["ist"][j]
            if t > exp_lim:
                break
            last_j = j
            bo, bh, bl, bc = bd["o"][j], bd["h"][j], bd["l"][j], bd["c"][j]

            if mode == "v1_gift_stop" and gift_exit_ist and t >= gift_exit_ist:
                px = bo if gift_exit_ist < t else bc
                if opt_sl and bl <= opt_sl:
                    px = min(px, bo if bo < opt_sl else opt_sl)
                return (px - ent_px) * qty - fee, gift_exit_rsn, lots

            if opt_sl and bl <= opt_sl:
                fill = bo if bo < opt_sl else opt_sl
                return (fill - ent_px) * qty - fee, "opt_sl", lots

            if mode == "opp_stretch_hi" and opp_prev_hi is not None:
                oi_j = od["idx"].get(t)
                if oi_j is not None and od["h"][oi_j] >= opp_prev_hi:
                    return (bc - ent_px) * qty - fee, "opp_prev_hi", lots

            peak = max(peak, bh)
            if trail_arm and peak >= trail_arm * ent_px and bd["h50"][j] is not None and bc < bd["h50"][j]:
                return (bc - ent_px) * qty - fee, "hma50_trail", lots

            if mode == "opp_stretch_hi" and gift_exit_ist and t >= gift_exit_ist and gift_exit_rsn == "gift_opp_cross":
                return (bc - ent_px) * qty - fee, "gift_opp_cross", lots

            if t == exp_lim:
                return (bc - ent_px) * qty - fee, "expiry", lots

        return (bd["c"][last_j] - ent_px) * qty - fee, "end", lots

    valid_recs = [r for r in records if sim_trade(r, mode="v1_gift_stop") is not None]

    def is_pat_a(r: dict) -> bool:
        return r["b"]["h50"] > r["b"]["h130"] > r["b"]["s50"]

    def is_pat_b(r: dict) -> bool:
        return (r["b"]["h50"] > r["b"]["s50"] >= r["b"]["h130"]) and (r["o"]["h130"] >= r["o"]["s50"] >= r["o"]["h50"])

    def is_theta_chop(r: dict) -> bool:
        return (not r["b"]["h130_gt_s50"]) and (not r["o"]["h130_gt_s50"])

    def no_otm(r: dict) -> bool:
        itm = (r["spot"] - r["b_st"]) if r["side"] == "L" else (r["b_st"] - r["spot"])
        return itm >= -25.0

    locked_80 = [r for r in valid_recs if (is_pat_a(r) or is_pat_b(r)) and no_otm(r)]

    print("=== 1. SIGNAL & DATABASE COVERAGE FUNNEL (2024-01-01 .. 2026-12-08) ===")
    print(f"  GIFT 15m HMA 50 x 130 crosses:                     {len(setups)}")
    print(f"  Clean Definition A NSE signals (stop unbroken):    {len(clean_sig)} "
          f"({sum(1 for s in clean_sig if s['side']=='L')} LONG, {sum(1 for s in clean_sig if s['side']=='S')} SHORT)")
    print(f"  Warmed-up Bought + Opposite Option pairs in DB:    {len(records)} / {len(clean_sig)} "
          f"{dict(sorted(Counter(r['year'] for r in records).items()))}")
    print(f"  Valid GIFT stop <= 350 pts:                        {len(valid_recs)}")
    print(f"  Locked Pattern A + Pattern B (ITM/ATM, no OTM):    {len(locked_80)} trades")

    def summarize(label: str, subset: list[dict], risk_50k: bool = False) -> None:
        evs = [(r, *sim_trade(r, mode="opp_stretch_hi", sl_opt_pct=0.50, risk_50k=risk_50k)) for r in subset]
        vals = [e[1] for e in evs]
        n = len(vals)
        wins = sum(1 for v in vals if v > 0)
        gw = sum(v for v in vals if v > 0)
        gl = -sum(v for v in vals if v < 0)
        cum = pk = dd = 0.0
        by_fy: dict[str, float] = defaultdict(float)
        by_side: dict[str, float] = defaultdict(float)
        for r, v, _rsn, _lots in evs:
            cum += v
            pk = max(pk, cum)
            dd = max(dd, pk - cum)
            by_fy[r["fy"]] += v
            by_side[r["side"]] += v
        print(
            f"  {label:48s} | N={n:3d} | WR={100*wins/max(1,n):4.1f}% | PF={gw/max(1,gl):4.2f} | "
            f"Net={sum(vals):+10,.0f} | MaxDD={dd:8,.0f} | "
            f"FY24-25:{by_fy['FY24-25']:+8,.0f} FY25-26:{by_fy['FY25-26']:+8,.0f} FY26-27:{by_fy['FY26-27']:+8,.0f} | "
            f"L:{by_side['L']:+8,.0f} S:{by_side['S']:+8,.0f}"
        )

    print("\n=== 2. OPTION GEOMETRY ATTRIBUTION (Opp Prev-Stretch-High SL + HMA50@+60%) ===")
    summarize("Unfiltered Valid Signals (1 Lot)", valid_recs, risk_50k=False)
    summarize("Theta-Chop Trap: Both CE & PE H130<=S50 (1 Lot)", [r for r in valid_recs if is_theta_chop(r)], risk_50k=False)
    summarize("Pattern A: Buy H50>H130>SMA50 (1 Lot)", [r for r in valid_recs if is_pat_a(r)], risk_50k=False)
    summarize("Pattern B: Fresh Flip 50>S>130 & 130>S>50 (1 Lot)", [r for r in valid_recs if is_pat_b(r)], risk_50k=False)
    summarize("LOCKED: Pattern A + B, ITM/ATM Only (1 Lot)", locked_80, risk_50k=False)
    summarize("LOCKED: Pattern A + B, ITM/ATM Only (₹50k Risk)", locked_80, risk_50k=True)

    if args.ledger:
        print("\n=== 3. COMPLETE 80-TRADE CHRONOLOGICAL LEDGER ===")
        print(f"{'#':>3s} | {'Signal IST':16s} | {'Side':5s} | {'DefA':4s} | {'Gate':18s} | {'Bought':14s} | {'Ent ₹':>6s} | {'DTE':>3s} | {'Exit':14s} | {'1-Lot Net':>9s} | {'₹50k Lots / Net':>16s}")
        print("-" * 130)
        for i, r in enumerate(locked_80, 1):
            pat = "Pat-A (50>130>S50)" if is_pat_a(r) else "Pat-B (Fresh Flip)"
            p1, rsn, _ = sim_trade(r, mode="opp_stretch_hi", sl_opt_pct=0.50, risk_50k=False)
            p50, _, l50 = sim_trade(r, mode="opp_stretch_hi", sl_opt_pct=0.50, risk_50k=True)
            b_short = r["b_sym"].replace("NSE:NIFTY", "")
            side_s = "LONG" if r["side"] == "L" else "SHORT"
            print(
                f"{i:3d} | {r['ist']:16s} | {side_s:5s} | {r['subcase']:4s} | {pat:18s} | "
                f"{b_short:14s} | {r['b']['c']:6.1f} | {r['dte']:3d} | {rsn:14s} | {p1:+9,.0f} | {l50:2d}L / {p50:+10,.0f}"
            )


if __name__ == "__main__":
    main()
