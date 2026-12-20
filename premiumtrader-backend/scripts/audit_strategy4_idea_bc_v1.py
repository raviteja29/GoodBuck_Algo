#!/usr/bin/env python3
"""
Self-contained 2-Year Reproducible Audit for Refined Strategy #4 + Idea B + Idea C.

Reads real GoCharting 15m option candles (`gocharting_option_bars`), trade snapshots
(`option_trades_300w`), and GIFT NIFTY 15m index candles (`candles`, token 291849)
from `premiumtrader-backend/data/render.db` (zero external dependencies beyond stdlib).

Usage:
  python3 premiumtrader-backend/scripts/audit_strategy4_idea_bc.py
  python3 premiumtrader-backend/scripts/audit_strategy4_idea_bc.py --expiry 2026-11-23 --expiry 2026-12-01
  python3 premiumtrader-backend/scripts/audit_strategy4_idea_bc.py --export-csv strategy4_bc_trades.csv
"""

from __future__ import annotations

import argparse
import csv
import math
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

IST = timezone(timedelta(hours=5, minutes=30))
DEFAULT_DB = Path(__file__).resolve().parents[1] / "data" / "render.db"
GIFT_TOKEN = 291849


# ---------------------------------------------------------------------------
# Indicator math (matches strategy/indicators.js & fetch_gocharting_300w.py)
# ---------------------------------------------------------------------------

def _wma_at(vals: list[float], period: int, end_idx: int) -> Optional[float]:
    if end_idx + 1 < period:
        return None
    denom = period * (period + 1) / 2.0
    acc = 0.0
    w = 1
    for i in range(end_idx - period + 1, end_idx + 1):
        acc += vals[i] * w
        w += 1
    return acc / denom


def compute_hma_index(closes: list[float], period: int) -> list[Optional[float]]:
    half = max(1, period // 2)
    sqrt_p = max(1, int(math.floor(math.sqrt(period))))
    diff_series: list[Optional[float]] = [None] * len(closes)
    valid_diffs: list[float] = []
    valid_cnt = [0] * len(closes)
    for i in range(len(closes)):
        full = _wma_at(closes, period, i)
        hv = _wma_at(closes, half, i)
        d = None if (full is None or hv is None) else (2.0 * hv - full)
        diff_series[i] = d
        if d is not None:
            valid_diffs.append(d)
        valid_cnt[i] = len(valid_diffs)
    out: list[Optional[float]] = [None] * len(closes)
    warmup = period + sqrt_p - 1
    for i in range(len(closes)):
        if diff_series[i] is None or i + 1 < warmup:
            continue
        out[i] = _wma_at(valid_diffs, sqrt_p, valid_cnt[i] - 1)
    return out


def _wma_series_opt(vals: list[Optional[float]], period: int) -> list[Optional[float]]:
    n = len(vals)
    out: list[Optional[float]] = [None] * n
    if n < period:
        return out
    denom = period * (period + 1) / 2.0
    for i in range(period - 1, n):
        s = 0.0
        ok = True
        for j in range(period):
            v = vals[i - period + 1 + j]
            if v is None:
                ok = False
                break
            s += v * (j + 1)
        if ok:
            out[i] = s / denom
    return out


def compute_hma_option(vals: list[float], period: int) -> list[Optional[float]]:
    half = max(1, period // 2)
    sq = max(1, int(round(math.sqrt(period))))
    opt_vals: list[Optional[float]] = [float(x) for x in vals]
    w_half = _wma_series_opt(opt_vals, half)
    w_full = _wma_series_opt(opt_vals, period)
    diff: list[Optional[float]] = [None] * len(vals)
    for i in range(len(vals)):
        if w_half[i] is not None and w_full[i] is not None:
            diff[i] = 2.0 * w_half[i] - w_full[i]
    return _wma_series_opt(diff, sq)


def compute_sma(closes: list[float], period: int) -> list[Optional[float]]:
    n = len(closes)
    out: list[Optional[float]] = [None] * n
    if n < period:
        return out
    s = sum(closes[:period])
    out[period - 1] = s / period
    for i in range(period, n):
        s += closes[i] - closes[i - period]
        out[i] = s / period
    return out


def ts_to_ist(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000.0, tz=IST).strftime("%Y-%m-%d %H:%M")


def ist_to_ts(ist_str: str) -> int:
    dt = datetime.strptime(ist_str, "%Y-%m-%d %H:%M").replace(tzinfo=IST)
    return int(dt.timestamp() * 1000)


# ---------------------------------------------------------------------------
# Data loading
# ---------------------------------------------------------------------------

def load_gift_series(conn: sqlite3.Connection) -> dict[str, Any]:
    rows = conn.execute(
        "SELECT ts, open, high, low, close FROM candles WHERE instrument_token=? AND interval='15minute' ORDER BY ts",
        (GIFT_TOKEN,),
    ).fetchall()
    closes = [float(r[4]) for r in rows]
    ts_list = [int(r[0]) for r in rows]
    return {
        "rows": rows,
        "ts": ts_list,
        "hma50": compute_hma_index(closes, 50),
        "hma130": compute_hma_index(closes, 130),
        "sma50": compute_sma(closes, 50),
        "idx_by_ist": {ts_to_ist(int(r[0])): i for i, r in enumerate(rows)},
    }


def gift_bar_ind(series: dict[str, Any], ist_str: str) -> Optional[dict[str, Any]]:
    idx = series["idx_by_ist"].get(ist_str)
    if idx is None:
        target = ist_to_ts(ist_str)
        best = None
        for i, t in enumerate(series["ts"]):
            if abs(t - target) <= 3600_000:
                if best is None or abs(t - target) < abs(series["ts"][best] - target):
                    best = i
        idx = best
    if idx is None:
        return None
    h50 = series["hma50"][idx]
    h130 = series["hma130"][idx]
    s50 = series["sma50"][idx]
    return {
        "hma50": round(h50, 2) if h50 is not None else None,
        "hma130": round(h130, 2) if h130 is not None else None,
        "sma50": round(s50, 2) if s50 is not None else None,
    }


def load_option_bars(conn: sqlite3.Connection) -> dict[str, dict[str, Any]]:
    raw_bars: dict[str, list[tuple[str, float]]] = {}
    for r in conn.execute("SELECT symbol, ts_ms, ist, close FROM gocharting_option_bars ORDER BY symbol, ts_ms"):
        raw_bars.setdefault(r["symbol"], []).append((r["ist"], float(r["close"])))
    opt_ind: dict[str, dict[str, Any]] = {}
    for sym, seq in raw_bars.items():
        ists = [x[0] for x in seq]
        closes = [x[1] for x in seq]
        opt_ind[sym] = {
            "ists": ists,
            "closes": closes,
            "h50": compute_hma_option(closes, 50),
            "h130": compute_hma_option(closes, 130),
            "s50": compute_sma(closes, 50),
            "idx": {ist: i for i, ist in enumerate(ists)},
        }
    return opt_ind


# ---------------------------------------------------------------------------
# Strategy #4 + User HMA50/SMA50 Refinements + Idea B + Idea C simulation
# ---------------------------------------------------------------------------

def opp_pnl_base(r: dict[str, Any], opt_ind: dict[str, dict[str, Any]]) -> tuple[float, str]:
    """Hard -35% SL on 15m close; otherwise exit at GIFT exit_ist."""
    od = opt_ind[r["opp_symbol"]]
    oc = float(r["opp_entry_c"])
    sl = oc * 0.65
    for ist, c in zip(od["ists"], od["closes"]):
        if r["entry_ist"] < ist <= r["exit_ist"]:
            if c <= sl:
                return round(c - oc, 2), ist
    return round(float(r["opp_exit_c"]) - oc, 2), r["exit_ist"]


def opp_pnl_split_hma50(r: dict[str, Any], opt_ind: dict[str, dict[str, Any]]) -> tuple[float, str]:
    """
    Split-Exit (User Rule 1): Close Credit Spread at Fib target; if Opp Close > Opp SMA50
    and Opp HMA50 > Opp HMA130, keep riding Opp Buy on max(Opp HMA50, 0.85 * Fib_Close).
    """
    base_p, base_t = opp_pnl_base(r, opt_ind)
    if base_t != r["exit_ist"] or r["exit_reason"] != "target":
        return base_p, base_t
    od = opt_ind[r["opp_symbol"]]
    if r["exit_ist"] not in od["idx"]:
        return base_p, base_t
    ex_i = od["idx"][r["exit_ist"]]
    oc_fib, osm, oh5, oh13 = od["closes"][ex_i], od["s50"][ex_i], od["h50"][ex_i], od["h130"][ex_i]
    if None not in (osm, oh5, oh13) and oc_fib > osm and oh5 > oh13:
        floor_px = oc_fib * 0.85
        last_p, last_t = base_p, base_t
        for k in range(ex_i + 1, len(od["ists"])):
            if od["ists"][k][:10] > r["expiry_date"]:
                break
            ck = od["closes"][k]
            h5k = od["h50"][k]
            last_p = round(ck - float(r["opp_entry_c"]), 2)
            last_t = od["ists"][k]
            if ck < max(h5k or 0.0, floor_px):
                break
        return last_p, last_t
    return base_p, base_t


def sim_pyramid_b(
    r: dict[str, Any],
    end_t: str,
    opt_ind: dict[str, dict[str, Any]],
    strict_pullback: bool = False,
) -> Optional[dict[str, Any]]:
    """
    Idea B: On active DTE>=4 trade, after Opp rallies >= +25%, if it pulls back onto
    Opp HMA50 support (0.97x..1.06x HMA50, Opp > SMA50, HMA50 > HMA130, DTE>=2, Price<=400),
    add +1 Opp lot with structural stop = max(0.72 * add_px, min(SMA50, HMA130)).
    """
    od = opt_ind[r["opp_symbol"]]
    entry = float(r["opp_entry_c"])
    peak = entry
    rallied_bar: Optional[int] = None
    add_i: Optional[int] = None

    for idx, (ist, c) in enumerate(zip(od["ists"], od["closes"])):
        if ist <= r["entry_ist"]:
            continue
        if ist >= end_t:
            break
        if c <= entry * 0.65:
            break
        if c > peak:
            peak = c
        if peak >= entry * 1.25 and rallied_bar is None:
            rallied_bar = idx
        cond_after = (
            (rallied_bar is not None and idx > rallied_bar and c <= peak * 0.94)
            if strict_pullback
            else (rallied_bar is not None)
        )
        if cond_after and ("09:30" <= ist[11:16] <= "15:00"):
            sm, h5, h13 = od["s50"][idx], od["h50"][idx], od["h130"][idx]
            d_cur = datetime.strptime(ist[:10], "%Y-%m-%d").date()
            d_exp = datetime.strptime(r["expiry_date"], "%Y-%m-%d").date()
            if None not in (sm, h5, h13) and (d_exp - d_cur).days >= 2 and c <= 400.0:
                if c > sm and h5 > h13 and (0.97 * h5 <= c <= 1.06 * h5) and c > entry * 1.05:
                    add_i = idx
                    break

    if add_i is None:
        return None

    add_px = od["closes"][add_i]
    add_ist = od["ists"][add_i]
    pyr_out = add_px
    out_ist = add_ist
    for k in range(add_i + 1, len(od["ists"])):
        ist_k = od["ists"][k]
        if ist_k > end_t or ist_k[:10] > r["expiry_date"]:
            break
        ck = od["closes"][k]
        smk, h13k = od["s50"][k], od["h130"][k]
        pyr_out = ck
        out_ist = ist_k
        candidates = [x for x in (smk, h13k) if x is not None]
        struct_sl = max(add_px * 0.72, min(candidates) if candidates else 0.0)
        if ck <= struct_sl:
            break

    return {
        "add_ist": add_ist,
        "exit_ist": out_ist,
        "add_px": round(add_px, 2),
        "exit_px": round(pyr_out, 2),
        "pts": round(pyr_out - add_px, 2),
    }


def build_reversal_trade(
    orig_r: dict[str, Any],
    start_ist: str,
    tag_prefix: str,
    opt_ind: dict[str, dict[str, Any]],
    lot: int,
    enable_idea_c: bool = False,
) -> Optional[dict[str, Any]]:
    """
    User Rules 3 & 4 (Short-Between Opposite Long & SL-Break Opposite Buy):
    Enter 1x breakout option (`sell_symbol`) when Close > SMA50, HMA50 > HMA130,
    resting on HMA50 support (0.96x..1.18x HMA50), DTE >= 2, trading hours 09:30..15:00.
    Optional Idea C: Also short 1x failed opposite leg (`opp_symbol`) if trapped <= SMA50 & HMA50 < HMA130.
    """
    sym = orig_r["sell_symbol"]
    expiry_date = orig_r["expiry_date"]
    d = opt_ind.get(sym)
    if not d:
        return None
    n = len(d["ists"])
    conf_i: Optional[int] = None
    for i in range(n):
        ist = d["ists"][i]
        if ist < start_ist or ist[:10] > expiry_date:
            continue
        if not ("09:30" <= ist[11:16] <= "15:00"):
            continue
        c, sm, h5, h13 = d["closes"][i], d["s50"][i], d["h50"][i], d["h130"][i]
        if None in (sm, h5, h13) or c < 30.0:
            continue
        if c > sm and h5 > h13 and (0.96 * h5 <= c <= 1.18 * h5):
            conf_i = i
            break
    if conf_i is None or conf_i + 1 >= n:
        return None

    rem = [(d["ists"][k], d["closes"][k], d["h50"][k]) for k in range(conf_i + 1, n) if d["ists"][k][:10] <= expiry_date]
    if not rem:
        return None
    in_ist = d["ists"][conf_i]
    in_px = d["closes"][conf_i]
    d_in = datetime.strptime(in_ist[:10], "%Y-%m-%d").date()
    d_exp = datetime.strptime(expiry_date, "%Y-%m-%d").date()
    dte = (d_exp - d_in).days
    if dte < 2:
        return None

    sl_px = in_px * 0.65
    out_px = rem[-1][1]
    out_ist = rem[-1][0]
    peak = in_px
    for ist_k, ck, h5k in rem:
        if ck <= sl_px:
            out_px = ck
            out_ist = ist_k
            break
        peak = max(peak, ck)
        if peak >= in_px * 1.35 and h5k is not None and ck < h5k:
            out_px = ck
            out_ist = ist_k
            break

    buy_pts = round(out_px - in_px, 2)
    short_broken_pts = 0.0
    if enable_idea_c:
        fd = opt_ind.get(orig_r["opp_symbol"])
        if fd and in_ist in fd["idx"]:
            i_in = fd["idx"][in_ist]
            fc_in, fsma, fh5, fh13 = fd["closes"][i_in], fd["s50"][i_in], fd["h50"][i_in], fd["h130"][i_in]
            if None not in (fsma, fh5, fh13) and fc_in <= fsma and fh5 < fh13 and 25.0 <= fc_in <= 180.0:
                fc_out = fc_in
                for k in range(i_in + 1, len(fd["ists"])):
                    if fd["ists"][k] > out_ist:
                        break
                    ck = fd["closes"][k]
                    smk = fd["s50"][k]
                    fc_out = ck
                    if (smk is not None and ck > smk * 1.03) or ck >= fc_in * 1.45:
                        break
                short_broken_pts = round(fc_in - fc_out, 2)

    tot_rs = round((buy_pts + short_broken_pts) * lot, 2)
    return {
        "kind": tag_prefix,
        "source_trade_no": orig_r["trade_no"],
        "tag": f"{tag_prefix}#{orig_r['trade_no']}({sym[-7:]})",
        "entry_ist": in_ist,
        "exit_ist": out_ist,
        "expiry_date": expiry_date,
        "side": "long" if sym.endswith("CE") else "short",
        "dte": dte,
        "spread_pts": short_broken_pts,
        "opp_pts": buy_pts,
        "pyramid_pts": 0.0,
        "rupees": tot_rs,
    }


def merge_non_overlapping(core_evs: list[dict[str, Any]], extra_evs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Core Strategy #4 trades take priority; extras execute only when flat."""
    kept_core: list[dict[str, Any]] = []
    busy = ""
    for e in sorted(core_evs, key=lambda x: x["entry_ist"]):
        if kept_core and e["entry_ist"] < busy:
            continue
        kept_core.append(e)
        busy = e["exit_ist"]

    kept_ex: list[dict[str, Any]] = []
    ebusy = ""
    for e in sorted(extra_evs, key=lambda x: x["entry_ist"]):
        if any(not (e["exit_ist"] <= c["entry_ist"] or e["entry_ist"] >= c["exit_ist"]) for c in kept_core):
            continue
        if kept_ex and e["entry_ist"] < ebusy:
            continue
        kept_ex.append(e)
        ebusy = e["exit_ist"]

    return sorted(kept_core + kept_ex, key=lambda x: x["entry_ist"])


# ---------------------------------------------------------------------------
# Reporting helpers
# ---------------------------------------------------------------------------

def quarter_key(ist: str) -> str:
    yr = ist[:4]
    if yr == "2024":
        return "2025-Q1"
    q = (int(ist[5:7]) - 1) // 3 + 1
    return f"{yr}-Q{q}"


def print_portfolio_line(label: str, evs: list[dict[str, Any]]) -> None:
    pnls = [e["rupees"] for e in evs]
    oos = [e["rupees"] for e in evs if e["entry_ist"] < "2026-09-01"]
    w = [p for p in pnls if p > 0]
    l = [p for p in pnls if p <= 0]
    ow = [p for p in oos if p > 0]
    ol = [p for p in oos if p <= 0]
    net = sum(pnls)
    pf = sum(w) / abs(sum(l)) if l and sum(l) != 0 else 999.0
    opf = sum(ow) / abs(sum(ol)) if ol and sum(ol) != 0 else 999.0
    eq = pk = dd = 0.0
    pk_d = datetime.strptime(evs[0]["entry_ist"][:10], "%Y-%m-%d")
    max_uw = 0
    eq_c: list[float] = []
    for e in evs:
        p = e["rupees"]
        dt = datetime.strptime(e["exit_ist"][:10], "%Y-%m-%d")
        eq += p
        eq_c.append(eq)
        if eq >= pk:
            max_uw = max(max_uw, (dt - pk_d).days)
            pk = eq
            pk_d = dt
        else:
            max_uw = max(max_uw, (dt - pk_d).days)
        dd = max(dd, pk - eq)
    n = len(pnls)
    xm = (n - 1) / 2.0
    ym = sum(eq_c) / n
    den = sum((i - xm) ** 2 for i in range(n)) * sum((eq_c[i] - ym) ** 2 for i in range(n))
    r2 = (sum((i - xm) * (eq_c[i] - ym) for i in range(n)) ** 2) / den if den else 0.0
    print(
        f"{label:56s} | n={n:2d} | WR={100*len(w)/n:4.1f}% | "
        f"2Y=Rs {net:+8,.0f} | PF={pf:4.2f} | DD=Rs {dd:6,.0f} ({net/dd:4.1f}x) | "
        f"OOS=Rs {sum(oos):+8,.0f} (PF {opf:4.2f}) | R2={r2:.3f} UW={max_uw:3d}d"
    )


def main() -> int:
    ap = argparse.ArgumentParser(description="Reproducible 2Y Audit for Strategy #4 + Idea B + Idea C")
    ap.add_argument("--db", default=str(DEFAULT_DB), help="Path to render.db")
    ap.add_argument("--lot-size", type=int, default=65, help="NIFTY option lot size (default 65)")
    ap.add_argument("--spread-lots", type=int, default=3, help="Core 300w Credit Spread lots (default 3)")
    ap.add_argument("--buy-lots", type=int, default=1, help="DTE>=4 Opp Buy lots (default 1)")
    ap.add_argument("--expiry", action="append", default=[], help="Inspect specific expiry YYYY-MM-DD (repeatable)")
    ap.add_argument("--export-csv", default=None, help="Optional CSV output path for executed portfolio trades")
    args = ap.parse_args()

    conn = sqlite3.connect(args.db)
    conn.row_factory = sqlite3.Row
    gift = load_gift_series(conn)
    opt_ind = load_option_bars(conn)
    rows = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM option_trades_300w WHERE trade_no BETWEEN 2 AND 102 ORDER BY entry_ist, trade_no"
        )
    ]

    lot = args.lot_size
    sp_lots = args.spread_lots
    by_lots = args.buy_lots

    for r in rows:
        gi = gift_bar_ind(gift, r["entry_ist"])
        g_btw = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
        r["is_0915"] = r["entry_ist"].endswith("09:15")
        r["short_btw"] = r["side"] == "short" and g_btw
        r["skew"] = (float(r["opp_entry_c"]) / float(r["sell_entry_c"])) if r["sell_entry_c"] else 999.0
        r["is_flt41"] = (not r["is_0915"]) and (not r["short_btw"]) and (r["skew"] < 2.2)
        d_in = datetime.strptime(r["entry_ist"][:10], "%Y-%m-%d").date()
        d_exp = datetime.strptime(r["expiry_date"], "%Y-%m-%d").date()
        r["dte"] = (d_exp - d_in).days

    flt41 = [r for r in rows if r["is_flt41"]]

    # Build 4 progression stages
    core_orig: list[dict[str, Any]] = []
    core_split: list[dict[str, Any]] = []
    core_idea_b: list[dict[str, Any]] = []
    core_idea_b_strict: list[dict[str, Any]] = []

    for r in flt41:
        bm = by_lots if r["dte"] >= 4 else 0
        sp_pts = float(r["actual_spread_pnl"])
        op0, _ = opp_pnl_base(r, opt_ind)
        op1, ot1 = opp_pnl_split_hma50(r, opt_ind)
        end_t = max(r["exit_ist"], ot1) if bm > 0 else r["exit_ist"]

        base_common = {
            "kind": "CORE",
            "source_trade_no": r["trade_no"],
            "tag": f"#{r['trade_no']}",
            "entry_ist": r["entry_ist"],
            "expiry_date": r["expiry_date"],
            "side": r["side"],
            "dte": r["dte"],
            "spread_pts": round(sp_lots * sp_pts, 2),
        }
        core_orig.append({
            **base_common,
            "exit_ist": r["exit_ist"],
            "opp_pts": round(bm * op0, 2),
            "pyramid_pts": 0.0,
            "rupees": round((sp_lots * sp_pts + bm * op0) * lot, 2),
        })
        core_split.append({
            **base_common,
            "exit_ist": end_t,
            "opp_pts": round(bm * op1, 2),
            "pyramid_pts": 0.0,
            "rupees": round((sp_lots * sp_pts + bm * op1) * lot, 2),
        })

        pyr = sim_pyramid_b(r, end_t, opt_ind, strict_pullback=False) if bm > 0 else None
        p_pts = pyr["pts"] if pyr else 0.0
        core_idea_b.append({
            **base_common,
            "exit_ist": end_t,
            "opp_pts": round(bm * op1, 2),
            "pyramid_pts": p_pts,
            "rupees": round((sp_lots * sp_pts + bm * op1 + p_pts) * lot, 2),
        })

        pyr_s = sim_pyramid_b(r, end_t, opt_ind, strict_pullback=True) if bm > 0 else None
        ps_pts = pyr_s["pts"] if pyr_s else 0.0
        core_idea_b_strict.append({
            **base_common,
            "exit_ist": end_t,
            "opp_pts": round(bm * op1, 2),
            "pyramid_pts": ps_pts,
            "rupees": round((sp_lots * sp_pts + bm * op1 + ps_pts) * lot, 2),
        })

    extras_no_c: list[dict[str, Any]] = []
    extras_with_c: list[dict[str, Any]] = []
    for r in rows:
        if r["short_btw"]:
            t0 = build_reversal_trade(r, r["entry_ist"], "OppSBTW", opt_ind, lot, enable_idea_c=False)
            t1 = build_reversal_trade(r, r["entry_ist"], "OppSBTW", opt_ind, lot, enable_idea_c=True)
            if t0:
                extras_no_c.append(t0)
            if t1:
                extras_with_c.append(t1)
        if r["exit_reason"] == "stop":
            t0 = build_reversal_trade(r, r["exit_ist"], "OppSL", opt_ind, lot, enable_idea_c=False)
            t1 = build_reversal_trade(r, r["exit_ist"], "OppSL", opt_ind, lot, enable_idea_c=True)
            if t0:
                extras_no_c.append(t0)
            if t1:
                extras_with_c.append(t1)

    p0 = merge_non_overlapping(core_orig, [])
    p1 = merge_non_overlapping(core_split, [])
    p2 = merge_non_overlapping(core_split, extras_no_c)
    p3 = merge_non_overlapping(core_idea_b, extras_no_c)
    p3_strict = merge_non_overlapping(core_idea_b_strict, extras_no_c)
    p4 = merge_non_overlapping(core_idea_b, extras_with_c)

    print(f"DB: {args.db} | Raw trades={len(rows)} | Option contracts={len(opt_ind)} | Lot={lot}")
    print("\n=== 1. STRATEGY #4 PROGRESSION & IDEA B / C AUDIT (FIXED 1 UNIT, NO COMPOUNDING) ===")
    print_portfolio_line("0. Original Strategy #4 (Before HMA/SMA Refinements)", p0)
    print_portfolio_line("1. + Split-Exit (Trail Opp on Opp HMA50 past Fib)", p1)
    print_portfolio_line("2. Refined #4 (+ OppSBTW & OppSL @ HMA50 Support)", p2)
    print_portfolio_line("3. Phase-1 Recommended: Refined #4 + Idea B (Pyramid)", p3)
    print_portfolio_line("   (Idea B w/ Strict -6% Dip From Peak Check)", p3_strict)
    print_portfolio_line("4. Full Idea B + Idea C (+ Broken-Leg Short < SMA50)", p4)

    print("\n=== 2. QUARTERLY EQUITY CURVE (FIXED 1 UNIT) ===")
    qs_all = ["2025-Q1", "2025-Q2", "2025-Q3", "2025-Q4", "2026-Q1", "2026-Q2", "2026-Q3", "2026-Q4"]
    print(f"{'Quarter':8s} | {'Original #4':>13s} | {'Refined #4':>13s} | {'Refined#4 + IdeaB':>18s} | {'Idea B + C':>13s}")
    print("-" * 76)
    for q in qs_all:
        v0 = sum(e["rupees"] for e in p0 if quarter_key(e["entry_ist"]) == q)
        v2 = sum(e["rupees"] for e in p2 if quarter_key(e["entry_ist"]) == q)
        v3 = sum(e["rupees"] for e in p3 if quarter_key(e["entry_ist"]) == q)
        v4 = sum(e["rupees"] for e in p4 if quarter_key(e["entry_ist"]) == q)
        print(f"{q:8s} | Rs {v0:+10,.0f} | Rs {v2:+10,.0f} | Rs {v3:+15,.0f} | Rs {v4:+10,.0f}")

    print("\n=== 3. STEPPED COMPOUNDING SIMULATION (START Rs 2.20L, DEDUCTING Rs 500/UNIT FRICTION) ===")
    for label, port in [("Phase-1 Recommended (Refined #4 + Idea B)", p3), ("Full Idea B + C", p4)]:
        print(f"-- {label} --")
        for cap_u in (1, 3, 99):
            cap0 = 220_000.0
            eq = pk = cap0
            mdd_rs = mdd_pct = 0.0
            for e in port:
                u = min(cap_u, max(1, int(eq // cap0)))
                eq += u * (e["rupees"] - 500.0)
                pk = max(pk, eq)
                dd = pk - eq
                mdd_rs = max(mdd_rs, dd)
                mdd_pct = max(mdd_pct, 100.0 * dd / pk)
            cap_lbl = "Fixed 1 Unit (No Compounding)" if cap_u == 1 else (f"Capped Max {cap_u} Units" if cap_u < 50 else "Uncapped Compounding")
            print(f"  {cap_lbl:32s} | End=Rs {eq:11,.0f} (Net=Rs {eq - cap0:+11,.0f}) | MaxDD={mdd_pct:4.1f}% (Rs {mdd_rs:7,.0f})")

    expiries_to_show = args.expiry or ["2026-11-23", "2026-12-01"]
    print(f"\n=== 4. EXPIRY WALKTHROUGH ({', '.join(expiries_to_show)}) ===")
    for r in rows:
        if r["expiry_date"] in expiries_to_show:
            status = "EXECUTED" if r["is_flt41"] else (
                "SKIPPED(09:15)" if r["is_0915"] else ("SKIPPED(Short-Btw)" if r["short_btw"] else f"SKIPPED(Skew={r['skew']:.2f})")
            )
            print(
                f"  Raw #{r['trade_no']:3d} [{status:18s}] Exp={r['expiry_date']} | {r['entry_ist']} -> {r['exit_ist']} | "
                f"{r['side'].upper():5s} DTE={r['dte']} | Sell={r['sell_symbol']} ({r['sell_entry_c']}->{r['sell_exit_c']}) | "
                f"Buy={r['buy_symbol']} ({r['buy_entry_c']}->{r['buy_exit_c']}) | Opp={r['opp_symbol']} ({r['opp_entry_c']}->{r['opp_exit_c']})"
            )
    for e in p3:
        if e["expiry_date"] in expiries_to_show:
            print(
                f"    -> Portfolio Fill {e['tag']:6s}: {e['entry_ist']} -> {e['exit_ist']} | "
                f"SpreadPts={e['spread_pts']:+.2f} OppPts={e['opp_pts']:+.2f} PyrPts={e['pyramid_pts']:+.2f} | Net=Rs {e['rupees']:+,.2f}"
            )

    if args.export_csv:
        out_path = Path(args.export_csv)
        with out_path.open("w", newline="") as f:
            writer = csv.DictWriter(
                f,
                fieldnames=["kind", "tag", "source_trade_no", "entry_ist", "exit_ist", "expiry_date", "side", "dte", "spread_pts", "opp_pts", "pyramid_pts", "rupees"],
            )
            writer.writeheader()
            writer.writerows(p4)
        print(f"\nExported {len(p4)} executed trades to {out_path}")

    conn.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
