#!/usr/bin/env python3
"""
Reproducible 2-year audit for Refined Strategy #4 + Idea B (pyramid) + Idea C (broken-leg short).

Reads real GoCharting 15m option closes (`gocharting_option_bars`), the Layer-1 trade snapshots
(`option_trades_300w`) and GIFT NIFTY 15m candles (`candles`, token 291849) from
`premiumtrader-backend/data/render.db`. Standard library only. Analysis only: never trades.

Usage:
  python3 premiumtrader-backend/scripts/audit_strategy4_idea_bc.py
  python3 premiumtrader-backend/scripts/audit_strategy4_idea_bc.py --skew-max 2.2       # re-enable the skew filter
  python3 premiumtrader-backend/scripts/audit_strategy4_idea_bc.py --lot-size 65        # one lot size for all dates
  python3 premiumtrader-backend/scripts/audit_strategy4_idea_bc.py --expiry 2026-11-23 --expiry 2026-12-01
  python3 premiumtrader-backend/scripts/audit_strategy4_idea_bc.py --export-csv trades.csv

Execution model (each item is a fix over the first version of this audit):
  * Bars: only weekday bars 09:15-15:15 can trigger an entry, exit or stop. The 15:30 bar is dropped
    (Kite has no such bar, so indicators now match what the live engine sees). Weekend special
    sessions (Budget days, Muhurat) stay in the indicator history but nothing is decided on them.
  * Stops: every stop (-35% Opp, pyramid floor, trails) is checked on the 15m close by default.
    --intrabar-stops checks the fixed-price ones (-35% Opp, 0.72x pyramid floor, -35% reversal) on the
    15m low instead, as a resting exchange stop would fire (needs the open/low columns, see
    fetch_gocharting_300w.py --bars-ohlc). Moving-average exits stay on the close.
  * Lot size: the NIFTY lot of the entry date (75 until 2025-12-30, 65 after) unless --lot-size.
  * Reversal trades are simulated in time order: if a core trade fires while one is open, the
    reversal trade is closed at that bar's close (core takes priority). The first version instead
    dropped such reversal trades entirely, which needs knowledge of the future.
  * Skew filter (Opp / Sell premium) is off by default: the trades it removes are net profitable.
  * Periods are reported as "Dec24-Aug26" and "Sep26-Dec26". The filters were chosen looking at all
    trades, so neither period is a true out-of-sample test; only forward trading is.
"""

from __future__ import annotations

import argparse
import csv
import math
import sqlite3
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

IST = timezone(timedelta(hours=5, minutes=30))
DEFAULT_DB = Path(__file__).resolve().parents[1] / "data" / "render.db"
GIFT_TOKEN = 291849
NIFTY_LOTS = [("2021-07-01", 50), ("2024-04-26", 25), ("2024-11-20", 75), ("2025-12-31", 65)]  # same table as levelTrades.js
SPLIT_DATE = "2026-09-01"
SESSION_FIRST, SESSION_LAST = "09:15", "15:15"


def lot_on(day: str) -> int:
    lot = NIFTY_LOTS[0][1]
    for d, n in NIFTY_LOTS:
        if day >= d:
            lot = n
    return lot


def d_of(ist: str) -> date:
    return datetime.strptime(ist[:10], "%Y-%m-%d").date()


def tradable(ist: str) -> bool:
    """A bar the live engine can act on: weekday, 09:15-15:15 IST."""
    return d_of(ist).weekday() < 5 and SESSION_FIRST <= ist[11:16] <= SESSION_LAST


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


# ---------------------------------------------------------------------------
# Data loading
# ---------------------------------------------------------------------------

def load_gift_series(conn: sqlite3.Connection) -> dict[str, Any]:
    rows = conn.execute(
        "SELECT ts, close FROM candles WHERE instrument_token=? AND interval='15minute' ORDER BY ts",
        (GIFT_TOKEN,),
    ).fetchall()
    closes = [float(r[1]) for r in rows]
    return {
        "hma50": compute_hma_index(closes, 50),
        "hma130": compute_hma_index(closes, 130),
        "sma50": compute_sma(closes, 50),
        "idx_by_ist": {ts_to_ist(int(r[0])): i for i, r in enumerate(rows)},
    }


def gift_bar_ind(series: dict[str, Any], ist_str: str) -> Optional[dict[str, float]]:
    """GIFT indicators on the exact entry bar. No nearest-bar fallback (it could pick a future bar)."""
    idx = series["idx_by_ist"].get(ist_str)
    if idx is None:
        return None
    vals = {k: series[k][idx] for k in ("hma50", "hma130", "sma50")}
    return None if None in vals.values() else vals


INTRABAR_STOPS = False  # --intrabar-stops: fixed-price stops fire on the 15m low (needs the open/low columns)


def load_option_bars(conn: sqlite3.Connection, keep_1530: bool) -> dict[str, dict[str, Any]]:
    raw: dict[str, list[tuple]] = {}
    cols = {r[1] for r in conn.execute("PRAGMA table_info(gocharting_option_bars)").fetchall()}
    ol = "open, low" if {"open", "low"} <= cols else "NULL, NULL"
    for sym, ist, close, o, lo in conn.execute(f"SELECT symbol, ist, close, {ol} FROM gocharting_option_bars ORDER BY symbol, ts_ms"):
        if not keep_1530 and ist[11:16] > SESSION_LAST:
            continue
        raw.setdefault(sym, []).append((ist, float(close), o, lo))
    out: dict[str, dict[str, Any]] = {}
    for sym, seq in raw.items():
        ists = [x[0] for x in seq]
        closes = [x[1] for x in seq]
        out[sym] = {
            "ists": ists,
            "closes": closes,
            "opens": [x[2] for x in seq],
            "lows": [x[3] for x in seq],
            "trad": [tradable(x) for x in ists],
            "h50": compute_hma_option(closes, 50),
            "h130": compute_hma_option(closes, 130),
            "s50": compute_sma(closes, 50),
            "idx": {ist: i for i, ist in enumerate(ists)},
        }
    return out


def stop_fill(od: dict[str, Any], k: int, level: float) -> Optional[float]:
    """Fill price if a sell stop at `level` is hit on bar k, else None. Default: on the 15m close (fill = close).
    With INTRABAR_STOPS and a stored low: hit when low <= level, filled at the level, or at the open if it gapped below."""
    lo, op = od["lows"][k], od["opens"][k]
    if INTRABAR_STOPS and lo is not None and op is not None:
        return round(min(level, op), 2) if lo <= level else None
    c = od["closes"][k]
    return c if c <= level else None


def close_at(od: dict[str, Any], ist: str) -> Optional[float]:
    """Close of the last tradable bar at or before `ist`."""
    best = None
    for k, t in enumerate(od["ists"]):
        if t > ist:
            break
        if od["trad"][k]:
            best = od["closes"][k]
    return best


# ---------------------------------------------------------------------------
# Strategy legs
# ---------------------------------------------------------------------------

def opp_pnl_base(r: dict[str, Any], oi: dict[str, dict[str, Any]]) -> tuple[float, str]:
    """1x Opp buy: hard -35% stop on a 15m close, otherwise exit with the GIFT trade."""
    od = oi[r["opp_symbol"]]
    oc = float(r["opp_entry_c"])
    for k, ist in enumerate(od["ists"]):
        if r["entry_ist"] < ist <= r["exit_ist"] and od["trad"][k]:
            f = stop_fill(od, k, oc * 0.65)
            if f is not None:
                return round(f - oc, 2), ist
    return round(float(r["opp_exit_c"]) - oc, 2), r["exit_ist"]


def opp_pnl_split(r: dict[str, Any], oi: dict[str, dict[str, Any]]) -> tuple[float, str]:
    """Split-exit: at the Fib target, keep the Opp runner if Close > SMA50 and HMA50 > HMA130,
    trailing on max(HMA50, 0.85 x price at target) until expiry 15:15."""
    base_p, base_t = opp_pnl_base(r, oi)
    if base_t != r["exit_ist"] or r["exit_reason"] != "target":
        return base_p, base_t
    od = oi[r["opp_symbol"]]
    ex_i = od["idx"].get(r["exit_ist"])
    if ex_i is None:
        return base_p, base_t
    oc_fib, osm, oh5, oh13 = od["closes"][ex_i], od["s50"][ex_i], od["h50"][ex_i], od["h130"][ex_i]
    if None in (osm, oh5, oh13) or not (oc_fib > osm and oh5 > oh13):
        return base_p, base_t
    floor_px = oc_fib * 0.85
    last_p, last_t = base_p, base_t
    for k in range(ex_i + 1, len(od["ists"])):
        if od["ists"][k][:10] > r["expiry_date"]:
            break
        if not od["trad"][k]:
            continue
        ck = od["closes"][k]
        last_p, last_t = round(ck - float(r["opp_entry_c"]), 2), od["ists"][k]
        if ck < max(od["h50"][k] or 0.0, floor_px):
            break
    return last_p, last_t


def sim_pyramid_b(r: dict[str, Any], end_t: str, oi: dict[str, dict[str, Any]], cfg: dict[str, Any],
                  strict_pullback: bool = False) -> Optional[dict[str, Any]]:
    """Idea B: after Opp rallies >= rally x entry, add +1 lot on a pullback into the HMA50 band
    (lo..hi x HMA50, Close > SMA50, HMA50 > HMA130, DTE >= 2, price <= cap).
    Exit on close <= max(0.72 x add, min(SMA50, HMA130)) or when the main runner exits."""
    od = oi[r["opp_symbol"]]
    entry = float(r["opp_entry_c"])
    peak = entry
    rallied: Optional[int] = None
    add_i: Optional[int] = None
    d_exp = d_of(r["expiry_date"])
    for idx, ist in enumerate(od["ists"]):
        if ist <= r["entry_ist"]:
            continue
        if ist >= end_t:
            break
        if not od["trad"][idx]:
            continue
        c = od["closes"][idx]
        if c <= entry * 0.65:
            break
        peak = max(peak, c)
        if peak >= entry * cfg["rally"] and rallied is None:
            rallied = idx
        armed = (rallied is not None and idx > rallied and c <= peak * 0.94) if strict_pullback else rallied is not None
        if not armed or not ("09:30" <= ist[11:16] <= "15:00"):
            continue
        sm, h5, h13 = od["s50"][idx], od["h50"][idx], od["h130"][idx]
        if None in (sm, h5, h13) or (d_exp - d_of(ist)).days < 2 or c > cfg["cap"]:
            continue
        if c > sm and h5 > h13 and cfg["lo"] * h5 <= c <= cfg["hi"] * h5 and c > entry * 1.05:
            add_i = idx
            break
    if add_i is None:
        return None
    add_px, add_ist = od["closes"][add_i], od["ists"][add_i]
    out_px, out_ist = add_px, add_ist
    for k in range(add_i + 1, len(od["ists"])):
        ist_k = od["ists"][k]
        if ist_k > end_t or ist_k[:10] > r["expiry_date"]:
            break
        if not od["trad"][k]:
            continue
        ck = od["closes"][k]
        out_px, out_ist = ck, ist_k
        f = stop_fill(od, k, add_px * 0.72)  # hard floor: can be a resting stop
        if f is not None:
            out_px = f
            break
        cands = [x for x in (od["s50"][k], od["h130"][k]) if x is not None]
        if cands and ck <= min(cands):  # MA exit: decided on the close
            break
    return {"add_ist": add_ist, "exit_ist": out_ist, "add_px": round(add_px, 2),
            "exit_px": round(out_px, 2), "pts": round(out_px - add_px, 2)}


def build_reversal_trade(orig: dict[str, Any], start_ist: str, tag: str, oi: dict[str, dict[str, Any]],
                         enable_idea_c: bool) -> Optional[dict[str, Any]]:
    """OppSBTW / OppSL: buy 1x the breakout option (`sell_symbol`) once Close > SMA50, HMA50 > HMA130
    and 0.96..1.18 x HMA50, DTE >= 2, 09:30-15:00. Stop -35%, trail < HMA50 after +35%.
    Idea C: also short 1x the failed leg (`opp_symbol`) if <= SMA50 and HMA50 < HMA130."""
    sym, expiry = orig["sell_symbol"], orig["expiry_date"]
    d = oi.get(sym)
    if not d:
        return None
    conf_i: Optional[int] = None
    for i, ist in enumerate(d["ists"]):
        if ist < start_ist or ist[:10] > expiry or not d["trad"][i] or not ("09:30" <= ist[11:16] <= "15:00"):
            continue
        c, sm, h5, h13 = d["closes"][i], d["s50"][i], d["h50"][i], d["h130"][i]
        if None in (sm, h5, h13) or c < 30.0:
            continue
        if c > sm and h5 > h13 and 0.96 * h5 <= c <= 1.18 * h5:
            conf_i = i
            break
    if conf_i is None:
        return None
    in_ist, in_px = d["ists"][conf_i], d["closes"][conf_i]
    dte = (d_of(expiry) - d_of(in_ist)).days
    rem = [(d["ists"][k], d["closes"][k], d["h50"][k], k) for k in range(conf_i + 1, len(d["ists"]))
           if d["ists"][k][:10] <= expiry and d["trad"][k]]
    if dte < 2 or not rem:
        return None
    out_ist, out_px = rem[-1][0], rem[-1][1]
    peak = in_px
    for ist_k, ck, h5k, k in rem:
        f = stop_fill(d, k, in_px * 0.65)
        if f is not None:
            out_ist, out_px = ist_k, f
            break
        peak = max(peak, ck)
        if peak >= in_px * 1.35 and h5k is not None and ck < h5k:
            out_ist, out_px = ist_k, ck
            break

    short_sym, short_in = None, None
    if enable_idea_c:
        fd = oi.get(orig["opp_symbol"])
        i_in = fd["idx"].get(in_ist) if fd else None
        if i_in is not None:
            fc, fsma, fh5, fh13 = fd["closes"][i_in], fd["s50"][i_in], fd["h50"][i_in], fd["h130"][i_in]
            if None not in (fsma, fh5, fh13) and fc <= fsma and fh5 < fh13 and 25.0 <= fc <= 180.0:
                short_sym, short_in = orig["opp_symbol"], fc
    ev = {
        "kind": tag, "source_trade_no": orig["trade_no"], "tag": f"{tag}#{orig['trade_no']}({sym[-7:]})",
        "entry_ist": in_ist, "expiry_date": expiry, "side": "long" if sym.endswith("CE") else "short",
        "dte": dte, "lot": lot_on(in_ist[:10]), "sym": sym, "in_px": in_px,
        "short_sym": short_sym, "short_in": short_in, "cut": False,
    }
    _close_reversal(ev, out_ist, out_px, oi)
    return ev


def _close_reversal(ev: dict[str, Any], out_ist: str, out_px: float, oi: dict[str, dict[str, Any]]) -> None:
    """Set the exit of a reversal trade (and its Idea C short leg) at `out_ist`."""
    short_pts = 0.0
    if ev["short_sym"]:
        fd = oi[ev["short_sym"]]
        fc_out = ev["short_in"]
        for k in range(fd["idx"][ev["entry_ist"]] + 1, len(fd["ists"])):
            if fd["ists"][k] > out_ist:
                break
            if not fd["trad"][k]:
                continue
            fc_out = fd["closes"][k]
            smk = fd["s50"][k]
            if (smk is not None and fc_out > smk * 1.03) or fc_out >= ev["short_in"] * 1.45:
                break
        short_pts = round(ev["short_in"] - fc_out, 2)
    ev["exit_ist"] = out_ist
    ev["opp_pts"] = round(out_px - ev["in_px"], 2)
    ev["spread_pts"] = short_pts
    ev["pyramid_pts"] = 0.0
    ev["rupees"] = round((ev["opp_pts"] + short_pts) * ev["lot"], 2)
    ev["sp_rs"], ev["opp_rs"], ev["pyr_rs"] = short_pts * ev["lot"], ev["opp_pts"] * ev["lot"], 0.0


def merge_in_time_order(core_evs: list[dict[str, Any]], extra_evs: list[dict[str, Any]],
                        oi: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    """Walk signals in time order. A core trade is skipped while the core book is open.
    A reversal trade starts only when nothing is open; if a core trade fires while it is open,
    it is closed at that bar's close (core takes priority)."""
    timeline = sorted([(e["entry_ist"], 0, e) for e in core_evs] + [(e["entry_ist"], 1, e) for e in extra_evs],
                      key=lambda x: (x[0], x[1]))
    kept: list[dict[str, Any]] = []
    core_busy, open_extra = "", None
    for ist, is_extra, e in timeline:
        if not is_extra:
            if ist < core_busy:
                continue
            if open_extra and open_extra["exit_ist"] > ist:
                px = close_at(oi[open_extra["sym"]], ist)
                if px is not None:
                    _close_reversal(open_extra, ist, px, oi)
                    open_extra["cut"] = True
            kept.append(e)
            core_busy = e["exit_ist"]
        else:
            if ist < core_busy or (open_extra and ist < open_extra["exit_ist"]):
                continue
            e = dict(e)
            kept.append(e)
            open_extra = e
    return sorted(kept, key=lambda x: x["entry_ist"])


# ---------------------------------------------------------------------------
# Portfolio construction
# ---------------------------------------------------------------------------

def prepare_rows(conn: sqlite3.Connection, gift: dict[str, Any], lot_size: Optional[int],
                 trades: tuple[int, int] = (2, 102)) -> list[dict[str, Any]]:
    rows = [dict(r) for r in conn.execute(
        "SELECT * FROM option_trades_300w WHERE trade_no BETWEEN ? AND ? ORDER BY entry_ist, trade_no", trades)]
    for r in rows:
        gi = gift_bar_ind(gift, r["entry_ist"])
        btw = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
        r["is_0915"] = r["entry_ist"].endswith("09:15")
        r["short_btw"] = r["side"] == "short" and btw
        r["skew"] = float(r["opp_entry_c"]) / float(r["sell_entry_c"]) if r["sell_entry_c"] else 999.0
        r["dte"] = (d_of(r["expiry_date"]) - d_of(r["entry_ist"])).days
        r["lot"] = lot_size or lot_on(r["entry_ist"][:10])
    return rows


def raw_rupees(r: dict[str, Any], oi: dict[str, dict[str, Any]], sp_lots: int, by_lots: int) -> float:
    bm = by_lots if r["dte"] >= 4 else 0
    return (sp_lots * float(r["actual_spread_pnl"]) + bm * opp_pnl_base(r, oi)[0]) * r["lot"]


def core_event(r: dict[str, Any], oi: dict[str, dict[str, Any]], cfg: dict[str, Any], stage: str,
               strict: bool = False) -> dict[str, Any]:
    """stage: 'orig' (flat exit), 'split' (runner), 'b' (runner + Idea B pyramid)."""
    bm = cfg["buy_lots"] if r["dte"] >= 4 else 0
    sp_pts = cfg["spread_lots"] * float(r["actual_spread_pnl"])
    if stage == "orig":
        op, ot = opp_pnl_base(r, oi)
    else:
        op, ot = opp_pnl_split(r, oi)
    end_t = max(r["exit_ist"], ot) if bm > 0 else r["exit_ist"]
    pyr = sim_pyramid_b(r, end_t, oi, cfg, strict) if (stage == "b" and bm > 0) else None
    p_pts = pyr["pts"] if pyr else 0.0
    lot = r["lot"]
    return {
        "kind": "CORE", "source_trade_no": r["trade_no"], "tag": f"#{r['trade_no']}", "r": r,
        "entry_ist": r["entry_ist"], "exit_ist": end_t, "expiry_date": r["expiry_date"], "side": r["side"],
        "dte": r["dte"], "lot": lot, "bm": bm, "opp_exit_ist": ot, "pyr": pyr,
        "spread_pts": round(sp_pts, 2), "opp_pts": round(bm * op, 2), "pyramid_pts": p_pts,
        "sp_rs": sp_pts * lot, "opp_rs": bm * op * lot, "pyr_rs": p_pts * lot,
        "rupees": round((sp_pts + bm * op + p_pts) * lot, 2),
    }


def build_portfolios(rows: list[dict[str, Any]], oi: dict[str, dict[str, Any]], cfg: dict[str, Any]) -> dict[str, list]:
    sbtw_on = cfg.get("short_btw_filter", True)
    core = [r for r in rows if not r["is_0915"] and not (sbtw_on and r["short_btw"]) and (not cfg["skew_max"] or r["skew"] < cfg["skew_max"])]
    ex_no_c, ex_c = [], []
    for r in rows:
        starts = []
        if sbtw_on and r["short_btw"]:
            starts.append((r["entry_ist"], "OppSBTW"))
        if r["exit_reason"] == "stop":
            starts.append((r["exit_ist"], "OppSL"))
        for st, tag in starts:
            for lst, c in ((ex_no_c, False), (ex_c, True)):
                t = build_reversal_trade(r, st, tag, oi, c)
                if t:
                    lst.append(t)
    c_orig = [core_event(r, oi, cfg, "orig") for r in core]
    c_split = [core_event(r, oi, cfg, "split") for r in core]
    c_b = [core_event(r, oi, cfg, "b") for r in core]
    c_bs = [core_event(r, oi, cfg, "b", strict=True) for r in core]
    return {
        "p0": merge_in_time_order(c_orig, [], oi),
        "p1": merge_in_time_order(c_split, [], oi),
        "p2": merge_in_time_order(c_split, ex_no_c, oi),
        "p3": merge_in_time_order(c_b, ex_no_c, oi),
        "p3s": merge_in_time_order(c_bs, ex_no_c, oi),
        "p4": merge_in_time_order(c_b, ex_c, oi),
    }


# ---------------------------------------------------------------------------
# Mark-to-market path (open P&L bar by bar) for drawdown
# ---------------------------------------------------------------------------

def _carry(od: Optional[dict[str, Any]], times: list[str]) -> dict[str, float]:
    out: dict[str, float] = {}
    if not od:
        return out
    j, last = 0, None
    for t in times:
        while j < len(od["ists"]) and od["ists"][j] <= t:
            if od["trad"][j]:
                last = od["closes"][j]
            j += 1
        if last is not None:
            out[t] = last
    return out


def event_path(e: dict[str, Any], oi: dict[str, dict[str, Any]]) -> list[float]:
    """Open P&L of one trade on every tradable bar it is open, ending at its realised result."""
    syms = [e["r"]["sell_symbol"], e["r"]["buy_symbol"], e["r"]["opp_symbol"]] if e["kind"] == "CORE" else [e["sym"], e["short_sym"]]
    times = sorted({t for s in syms if s and s in oi for k, t in enumerate(oi[s]["ists"])
                    if e["entry_ist"] < t < e["exit_ist"] and oi[s]["trad"][k]})
    vals: list[float] = []
    if e["kind"] == "CORE":
        r, lot = e["r"], e["lot"]
        S, B, O = (_carry(oi.get(r[k]), times) for k in ("sell_symbol", "buy_symbol", "opp_symbol"))
        sp_lots = e["spread_pts"] / float(r["actual_spread_pnl"]) if r["actual_spread_pnl"] else 0.0
        for t in times:
            if t < r["exit_ist"] and t in S and t in B:
                v = sp_lots * ((r["sell_entry_c"] - S[t]) - (r["buy_entry_c"] - B[t])) * lot
            else:
                v = e["sp_rs"] if t >= r["exit_ist"] else 0.0
            if e["bm"]:
                v += e["opp_rs"] if t >= e["opp_exit_ist"] else (e["bm"] * (O[t] - r["opp_entry_c"]) * lot if t in O else 0.0)
            p = e["pyr"]
            if p and t >= p["add_ist"]:
                v += e["pyr_rs"] if t >= p["exit_ist"] else ((O[t] - p["add_px"]) * lot if t in O else 0.0)
            vals.append(v)
    else:
        L = _carry(oi.get(e["sym"]), times)
        F = _carry(oi.get(e["short_sym"]), times) if e["short_sym"] else {}
        for t in times:
            v = (L[t] - e["in_px"]) * e["lot"] if t in L else 0.0
            if e["short_sym"] and t in F:
                v += (e["short_in"] - F[t]) * e["lot"]
            vals.append(v)
    vals.append(e["rupees"])
    return vals


# ---------------------------------------------------------------------------
# Reporting
# ---------------------------------------------------------------------------

def quarter_key(ist: str) -> str:
    return f"{ist[:4]}-Q{(int(ist[5:7]) - 1) // 3 + 1}"


def stats(evs: list[dict[str, Any]], oi: Optional[dict[str, dict[str, Any]]] = None) -> dict[str, Any]:
    p = [e["rupees"] for e in evs]
    w = [x for x in p if x > 0]
    l = [x for x in p if x <= 0]
    eq = pk = dd = 0.0
    for x in p:
        eq += x
        pk = max(pk, eq)
        dd = max(dd, pk - eq)
    mtm_dd = None
    if oi is not None:
        closed = pk2 = 0.0
        mtm_dd = 0.0
        for e in evs:
            for v in event_path(e, oi):
                pk2 = max(pk2, closed + v)
                mtm_dd = max(mtm_dd, pk2 - (closed + v))
            closed += e["rupees"]
    a = [e["rupees"] for e in evs if e["entry_ist"] < SPLIT_DATE]
    b = [e["rupees"] for e in evs if e["entry_ist"] >= SPLIT_DATE]
    pf = lambda xs: (sum(x for x in xs if x > 0) / abs(sum(x for x in xs if x <= 0))) if any(x < 0 for x in xs) else float("inf")
    return {"n": len(p), "wr": 100 * len(w) / len(p) if p else 0.0, "net": sum(p), "pf": pf(p), "dd": dd,
            "mtm_dd": mtm_dd, "a": sum(a), "a_pf": pf(a), "b": sum(b),
            "cut": sum(1 for e in evs if e.get("cut"))}


def fmt_line(label: str, s: dict[str, Any]) -> str:
    mtm = f"{s['mtm_dd']:7,.0f}" if s["mtm_dd"] is not None else "      -"
    return (f"{label:44s} | n={s['n']:2d} | WR={s['wr']:4.1f}% | Net {s['net']:+9,.0f} | PF {s['pf']:5.2f} | "
            f"DD closed {s['dd']:6,.0f} / open {mtm} | Dec24-Aug26 {s['a']:+9,.0f} (PF {s['a_pf']:4.2f}) | "
            f"Sep-Dec26 {s['b']:+8,.0f}" + (f" | cut {s['cut']}" if s["cut"] else ""))


def raw_line(label: str, rs: list[dict[str, Any]]) -> str:
    p = [r["raw"] for r in rs]
    if not p:
        return f"{label:30s} | n= 0"
    wr = 100 * sum(1 for x in p if x > 0) / len(p)
    pre = sum(r["raw"] for r in rs if r["entry_ist"] < SPLIT_DATE)
    post = sum(r["raw"] for r in rs if r["entry_ist"] >= SPLIT_DATE)
    y25 = sum(r["raw"] for r in rs if r["entry_ist"] < "2026-01-01")
    y26 = sum(r["raw"] for r in rs if r["entry_ist"] >= "2026-01-01")
    return (f"{label:30s} | n={len(p):2d} | WR={wr:4.1f}% | Net {sum(p):+9,.0f} | 2025 {y25:+8,.0f} | 2026 {y26:+8,.0f} | "
            f"Dec24-Aug26 {pre:+8,.0f} | Sep-Dec26 {post:+8,.0f}")


def main() -> int:
    ap = argparse.ArgumentParser(description="Reproducible 2Y audit for Strategy #4 + Idea B + Idea C")
    ap.add_argument("--db", default=str(DEFAULT_DB), help="Path to render.db")
    ap.add_argument("--lot-size", type=int, default=None, help="One lot size for all dates (default: lot of the entry date)")
    ap.add_argument("--spread-lots", type=int, default=3)
    ap.add_argument("--buy-lots", type=int, default=1)
    ap.add_argument("--skew-max", type=float, default=0.0, help="Skip trades with Opp/Sell premium >= this (0 = off, default)")
    ap.add_argument("--no-short-between", action="store_true",
                    help="Do not skip Short-Between shorts (they become core trades; no OppSBTW reversal buys)")
    ap.add_argument("--rally", type=float, default=1.25, help="Idea B: Opp must first reach this x entry")
    ap.add_argument("--friction", type=float, default=1100.0, help="Costs + slippage per unit per trade, Rs (default 1100)")
    ap.add_argument("--unit-capital", type=float, default=220_000.0)
    ap.add_argument("--trades", default="2-102", help="trade_no range to audit (default 2-102: Dec 2024 - Dec 2026)")
    ap.add_argument("--intrabar-stops", action="store_true",
                    help="Fixed-price stops (-35%% Opp, 0.72x pyramid floor, -35%% reversal) fire on the 15m low, not the close")
    ap.add_argument("--keep-1530-bars", action="store_true", help="Keep GoCharting's 15:30 bar (first-version behaviour)")
    ap.add_argument("--expiry", action="append", default=[], help="Walk through an expiry YYYY-MM-DD (repeatable)")
    ap.add_argument("--export-csv", default=None, help="Write the Phase-1 portfolio trades to this CSV")
    args = ap.parse_args()
    global INTRABAR_STOPS
    INTRABAR_STOPS = args.intrabar_stops

    conn = sqlite3.connect(args.db)
    conn.row_factory = sqlite3.Row
    gift = load_gift_series(conn)
    oi = load_option_bars(conn, args.keep_1530_bars)
    lo_t, hi_t = (int(x) for x in args.trades.split("-"))
    rows = prepare_rows(conn, gift, args.lot_size, (lo_t, hi_t))
    conn.close()
    cfg = {"spread_lots": args.spread_lots, "buy_lots": args.buy_lots, "skew_max": args.skew_max,
           "rally": args.rally, "lo": 0.97, "hi": 1.06, "cap": 400.0, "short_btw_filter": not args.no_short_between}
    for r in rows:
        r["raw"] = raw_rupees(r, oi, cfg["spread_lots"], cfg["buy_lots"])

    lot_txt = f"{args.lot_size} (fixed)" if args.lot_size else "lot of entry date (75 to 2025-12-30, 65 after)"
    print(f"DB: {args.db}\nRaw setups={len(rows)} | Option contracts={len(oi)} | Lot={lot_txt} | "
          f"Skew filter={'< ' + str(args.skew_max) if args.skew_max else 'off'} | Idea B rally={args.rally} | "
          f"15:30 bar={'kept' if args.keep_1530_bars else 'dropped'} | Short-Between filter={'off' if args.no_short_between else 'on'} | Stops on 15m close")

    # 1. What each filter removes (raw strategy: 3x spread + 1x Opp on DTE>=4, flat exit)
    print("\n=== 1. FILTER ATTRIBUTION (raw trades each filter removes, applied in order) ===")
    f1 = [r for r in rows if r["is_0915"]]
    rest = [r for r in rows if not r["is_0915"]]
    f2 = [r for r in rest if r["short_btw"]]
    rest = [r for r in rest if not r["short_btw"]]
    f3 = [r for r in rest if r["skew"] >= 2.2]
    print(raw_line("All raw setups", rows))
    print(raw_line("Removed: 09:15 entry", f1))
    print(raw_line("Removed: Short-Between", f2))
    print(raw_line("Would remove: skew >= 2.2", f3))
    print(raw_line("Kept (09:15 + S-Btw only)", rest))

    # 2. Progression
    P = build_portfolios(rows, oi, cfg)
    print("\n=== 2. STRATEGY PROGRESSION (FIXED 1 UNIT, NO COMPOUNDING; 'open' DD includes open-trade P&L) ===")
    for key, label in [("p0", "0. Strategy #4 (flat exit)"), ("p1", "1. + Split-exit runner"),
                       ("p2", "2. Refined #4 (+ OppSBTW / OppSL reversals)"), ("p3", "3. Phase-1: Refined #4 + Idea B"),
                       ("p3s", "   Idea B with strict -6% dip"), ("p4", "4. + Idea C")]:
        print(fmt_line(label, stats(P[key], oi)))
    print("   Neither period is out-of-sample: the filters were chosen looking at all trades.")

    # 3. Sensitivity
    print("\n=== 3. SENSITIVITY OF PHASE-1 (Refined #4 + Idea B) ===")
    print("-- Skew filter threshold --")
    for sk in (0.0, 2.0, 2.2, 2.4, 2.6, 3.0):
        s = stats(build_portfolios(rows, oi, {**cfg, "skew_max": sk})["p3"])
        print(fmt_line(f"skew {'off' if not sk else '< ' + str(sk)}", s))
    print("-- Idea B settings (Idea B rupees = Phase-1 minus Refined #4) --")
    base_p2 = sum(e["rupees"] for e in P["p2"])
    for label, over in [("rally 1.15", {"rally": 1.15}), ("rally 1.20", {"rally": 1.20}), ("rally 1.25", {"rally": 1.25}),
                        ("rally 1.30", {"rally": 1.30}), ("rally 1.35", {"rally": 1.35}), ("band 0.95-1.10", {"lo": 0.95, "hi": 1.10}),
                        ("band 0.99-1.03", {"lo": 0.99, "hi": 1.03}), ("price cap 300", {"cap": 300.0}), ("price cap 600", {"cap": 600.0})]:
        p3 = build_portfolios(rows, oi, {**cfg, **over})["p3"]
        adds = sum(1 for e in p3 if e.get("pyr"))
        s = stats(p3)
        print(f"{label:16s} | adds {adds:2d} | Idea B {s['net'] - base_p2:+9,.0f} | Phase-1 {s['net']:+9,.0f} | DD closed {s['dd']:6,.0f}")

    # 4. Quarterly
    print("\n=== 4. QUARTERLY P&L (FIXED 1 UNIT) ===")
    qs = sorted({quarter_key(e["entry_ist"]) for k in ("p0", "p2", "p3", "p4") for e in P[k]})
    print(f"{'Quarter':8s} | {'Strategy #4':>11s} | {'Refined #4':>11s} | {'Phase-1':>11s} | {'+ Idea C':>11s}")
    for q in qs:
        v = [sum(e["rupees"] for e in P[k] if quarter_key(e["entry_ist"]) == q) for k in ("p0", "p2", "p3", "p4")]
        print(f"{q:8s} | " + " | ".join(f"{x:+11,.0f}" for x in v))
    months = {}
    for e in P["p3"]:
        months[e["entry_ist"][:7]] = months.get(e["entry_ist"][:7], 0.0) + e["rupees"]
    print(f"Phase-1 months with trades: {len(months)} | losing months: {sum(1 for x in months.values() if x < 0)}")

    # 5. Composition & concentration
    p3 = P["p3"]
    tot = sum(e["rupees"] for e in p3)
    print("\n=== 5. WHERE PHASE-1 PROFIT COMES FROM ===")
    comp = {"3x credit spread": sum(e["sp_rs"] for e in p3 if e["kind"] == "CORE"),
            "1x Opp buy (+ runner)": sum(e["opp_rs"] for e in p3 if e["kind"] == "CORE"),
            "Idea B pyramid": sum(e["pyr_rs"] for e in p3 if e["kind"] == "CORE"),
            "Reversal buys": sum(e["rupees"] for e in p3 if e["kind"] != "CORE")}
    for k, v in comp.items():
        print(f"  {k:24s} {v:+10,.0f}  ({100 * v / tot:4.1f}%)")
    top = sorted(p3, key=lambda e: -e["rupees"])
    for k in (3, 10):
        print(f"  Top {k:2d} trades: {100 * sum(e['rupees'] for e in top[:k]) / tot:4.1f}% of profit ({', '.join(e['tag'] for e in top[:k])})")
    print(f"  Net without the top 3 trades: {tot - sum(e['rupees'] for e in top[:3]):+,.0f}")
    cuts = [e for e in p3 if e.get("cut")]
    if cuts:
        print("  Reversal trades closed early because a core trade fired: " + ", ".join(f"{e['tag']} {e['rupees']:+,.0f}" for e in cuts))

    # 6. Compounding
    print(f"\n=== 6. STEPPED COMPOUNDING (start Rs {args.unit_capital:,.0f}, +1 unit per Rs {args.unit_capital:,.0f} of equity, "
          f"Rs {args.friction:,.0f}/unit/trade costs) ===")
    for label, port in [("Phase-1", P["p3"]), ("Phase-1 + Idea C", P["p4"])]:
        for cap_u, step_x in ((1, 1.0), (3, 1.0), (3, 1.5)):
            step = args.unit_capital * step_x  # 1.5: add a unit only per 1.5x its margin (the safer default)
            eq = pk = args.unit_capital
            mdd = mdd_pct = 0.0
            for e in port:
                u = min(cap_u, max(1, int(eq // step)))
                eq += u * (e["rupees"] - args.friction)
                pk = max(pk, eq)
                mdd, mdd_pct = max(mdd, pk - eq), max(mdd_pct, 100 * (pk - eq) / pk)
            print(f"  {label:17s} max {cap_u} unit{'s' if cap_u > 1 else ' '} step {step_x:.1f}x | End Rs {eq:12,.0f} (Net {eq - args.unit_capital:+12,.0f}) | "
                  f"Max closed DD {mdd_pct:4.1f}% (Rs {mdd:,.0f})")

    # 7. Expiry walkthrough
    exps = args.expiry or ["2026-11-23", "2026-12-01"]
    print(f"\n=== 7. EXPIRY WALKTHROUGH ({', '.join(exps)}) — raw P&L shown for skipped setups too ===")
    for r in rows:
        if r["expiry_date"] not in exps:
            continue
        if r["is_0915"]:
            st = "SKIP 09:15"
        elif r["short_btw"] and not args.no_short_between:
            st = "SKIP S-Btw"
        elif args.skew_max and r["skew"] >= args.skew_max:
            st = f"SKIP skew {r['skew']:.2f}"
        else:
            st = "TAKEN"
        print(f"  Raw #{r['trade_no']:3d} [{st:14s}] {r['entry_ist']} -> {r['exit_ist']} {r['side'].upper():5s} DTE={r['dte']} "
              f"exit={r['exit_reason']:11s} | raw result {r['raw']:+9,.0f}")
    for e in P["p3"]:
        if e["expiry_date"] in exps:
            print(f"    -> Phase-1 {e['tag']:22s} {e['entry_ist']} -> {e['exit_ist']} | spread {e['sp_rs']:+8,.0f} "
                  f"opp {e['opp_rs']:+8,.0f} pyramid {e['pyr_rs']:+8,.0f} | Net {e['rupees']:+9,.2f}" + (" (cut)" if e.get("cut") else ""))

    if args.export_csv:
        fields = ["kind", "tag", "source_trade_no", "entry_ist", "exit_ist", "expiry_date", "side", "dte", "lot",
                  "spread_pts", "opp_pts", "pyramid_pts", "rupees", "cut"]
        with Path(args.export_csv).open("w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=fields, extrasaction="ignore")
            w.writeheader()
            w.writerows(P["p3"])
        print(f"\nExported {len(P['p3'])} Phase-1 trades to {args.export_csv}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
