#!/usr/bin/env python3
"""
Build the missing NIFTY weekly option symbol queue for the 2024-2026
Balanced Price-Action + (HMA 50 / HMA 130 / SMA 50) Weekly Spread / Iron Condor / Iron Fly study,
and backfill their 15m OHLC from GoCharting's TS/V2 WebSocket stream into render.db -> gocharting_option_bars.

Usage:
    /usr/bin/python3 premiumtrader-backend/scripts/build_pa_option_queue.py --dry-run
    /usr/bin/python3 premiumtrader-backend/scripts/build_pa_option_queue.py --fetch [--limit 10] [--workers 5]
"""
from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import json
import math
import re
import shutil
import sqlite3
import sys
import time
import zlib
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "render.db"
DEFAULT_OUT = ROOT / "scripts" / "pa_missing_symbols.json"
DEFAULT_PROFILE = Path.home() / ".goodbuck_gocharting_profile_pa"

IST_TZ = timezone(timedelta(hours=5, minutes=30))
GIFT_TOKEN = 291849
NIFTY_TOKEN = 256265

W_CODE = {1: "1", 2: "2", 3: "3", 4: "4", 5: "5", 6: "6", 7: "7", 8: "8", 9: "9", 10: "O", 11: "N", 12: "D"}
W_REV = {v: k for k, v in W_CODE.items()}
MON_CODE = {1: "JAN", 2: "FEB", 3: "MAR", 4: "APR", 5: "MAY", 6: "JUN", 7: "JUL", 8: "AUG", 9: "SEP", 10: "OCT", 11: "NOV", 12: "DEC"}

TUESDAY_FROM = "2025-09-01"
EXPIRY_HOLIDAYS = {
    "2023-06-29", "2024-03-29", "2024-04-11", "2024-05-01", "2024-08-15", "2024-10-02", "2024-12-25",
    "2025-02-26", "2025-03-14", "2025-03-31", "2025-04-10", "2025-04-14", "2025-04-18", "2025-05-01",
    "2025-08-15", "2025-08-27", "2025-10-02", "2025-10-21", "2025-10-22", "2025-11-05", "2025-12-25",
    "2026-01-26", "2026-03-03", "2026-03-31", "2026-04-03", "2026-04-14", "2026-05-01", "2026-05-28",
    "2026-06-26", "2026-09-14", "2026-10-02", "2026-10-20", "2026-11-10", "2026-11-24", "2026-12-25",
}


def ts_to_ist(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000.0, tz=IST_TZ).strftime("%Y-%m-%d %H:%M")


def wma(vals: list[Optional[float]], period: int) -> list[Optional[float]]:
    out: list[Optional[float]] = [None] * len(vals)
    denom = period * (period + 1) / 2.0
    valid_run = 0
    for i, v in enumerate(vals):
        if v is None:
            valid_run = 0
            continue
        valid_run += 1
        if valid_run >= period:
            s = 0.0
            for j in range(period):
                s += float(vals[i - period + 1 + j]) * (j + 1)  # type: ignore[arg-type]
            out[i] = s / denom
    return out


def hma(vals: list[float], period: int) -> list[Optional[float]]:
    half = wma(vals, period // 2)  # type: ignore[arg-type]
    full = wma(vals, period)  # type: ignore[arg-type]
    diff: list[Optional[float]] = [2.0 * a - b if (a is not None and b is not None) else None for a, b in zip(half, full)]
    return wma(diff, max(1, int(math.floor(math.sqrt(period)))))


def sma(vals: list[float], period: int) -> list[Optional[float]]:
    out: list[Optional[float]] = [None] * len(vals)
    s = 0.0
    for i, v in enumerate(vals):
        s += v
        if i >= period:
            s -= vals[i - period]
        if i >= period - 1:
            out[i] = s / period
    return out


def nse_atr(bars: list[tuple[str, float, float, float, float]], period: int = 14) -> list[Optional[float]]:
    out: list[Optional[float]] = [None] * len(bars)
    nse_trs: list[float] = []
    prev_cl: Optional[float] = None
    for i, (ist, _o, h, lw, cl) in enumerate(bars):
        if "09:15" <= ist[11:16] <= "15:15":
            tr = (h - lw) if prev_cl is None else max(h - lw, abs(h - prev_cl), abs(lw - prev_cl))
            nse_trs.append(tr)
            prev_cl = cl
        if len(nse_trs) >= period:
            out[i] = sum(nse_trs[-period:]) / period
    return out


def compute_fractals(bars: list[tuple[str, float, float, float, float]], lr: int = 3):
    n = len(bars)
    conf_hi: dict[int, tuple[int, float]] = {}
    conf_lo: dict[int, tuple[int, float]] = {}
    for p in range(lr, n - lr):
        hp, lp = bars[p][2], bars[p][3]
        if all(hp > bars[p - k][2] for k in range(1, lr + 1)) and all(hp >= bars[p + k][2] for k in range(1, lr + 1)):
            conf_hi[p + lr] = (p, hp)
        if all(lp < bars[p - k][3] for k in range(1, lr + 1)) and all(lp <= bars[p + k][3] for k in range(1, lr + 1)):
            conf_lo[p + lr] = (p, lp)
    return conf_hi, conf_lo


# --- Protobuf TS/V2 WebSocket Decoder ---

def _read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    val = 0
    shift = 0
    while pos < len(buf):
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7
    return val, pos


def _parse_proto(buf: bytes) -> list[tuple[int, int, Any]]:
    out: list[tuple[int, int, Any]] = []
    pos = 0
    n = len(buf)
    while pos < n:
        tag, pos = _read_varint(buf, pos)
        fno = tag >> 3
        wtype = tag & 0x07
        if wtype == 0:
            v, pos = _read_varint(buf, pos)
            out.append((fno, wtype, v))
        elif wtype == 2:
            ln, pos = _read_varint(buf, pos)
            out.append((fno, wtype, buf[pos : pos + ln]))
            pos += ln
        elif wtype == 1:
            out.append((fno, wtype, buf[pos : pos + 8]))
            pos += 8
        elif wtype == 5:
            out.append((fno, wtype, buf[pos : pos + 4]))
            pos += 4
        else:
            break
    return out


def decode_tsv2_ohlc(raw: bytes) -> list[tuple[int, Optional[float], Optional[float], Optional[float], float]]:
    if b"TS/V2" not in raw:
        return []
    tz_idx = raw.find(b"Asia/Kolkata")
    if tz_idx < 2:
        return []
    start = tz_idx - 2
    bars: list[tuple[int, Optional[float], Optional[float], Optional[float], float]] = []
    try:
        for fno, wt, val in _parse_proto(raw[start:]):
            if fno != 4 or wt != 2:
                continue
            for dfno, dwt, dval in _parse_proto(val):
                if dfno != 2 or dwt != 2:
                    continue
                day_start_ms: Optional[int] = None
                for bfno, bwt, bval in _parse_proto(dval):
                    if bfno == 2 and bwt == 2:
                        try:
                            day_start_ms = int(dt.datetime.fromisoformat(bval.decode("utf-8")).timestamp() * 1000)
                        except Exception:
                            day_start_ms = None
                    elif bfno == 5 and bwt == 2 and day_start_ms is not None:
                        min_off = 0
                        f: dict[int, int] = {}
                        for cfno, cwt, cval in _parse_proto(bval):
                            if cfno == 1 and cwt == 0:
                                min_off = cval
                            elif cfno in (2, 3, 4, 5) and cwt == 0:
                                f[cfno] = cval
                        if 5 in f:
                            px = lambda k: round(f[k] / 100.0, 2) if k in f else None
                            bars.append((day_start_ms + min_off * 60000, px(2), px(3), px(4), px(5)))
    except Exception:
        return []
    return bars


def build_all_expiries(conn: sqlite3.Connection, spot_days: set[str]) -> tuple[list[date], dict[date, str]]:
    known_prefix: dict[date, str] = {}
    have = [r[0] for r in conn.execute("SELECT DISTINCT symbol FROM gocharting_option_bars WHERE symbol LIKE 'NSE:NIFTY%'")]
    for sym in have:
        s = sym.replace("NSE:NIFTY", "")
        m1 = re.match(r"^(\d{2})([1-9OND])(\d{2})(\d{4,5})(CE|PE)$", s)
        m2 = re.match(r"^(\d{2})([A-Z]{3})(\d{4,5})(CE|PE)$", s)
        if m1:
            try:
                ed = date(2000 + int(m1.group(1)), W_REV[m1.group(2)], int(m1.group(3)))
                known_prefix[ed] = f"{m1.group(1)}{m1.group(2)}{m1.group(3)}"
            except ValueError:
                pass
        elif m2:
            mx = conn.execute("SELECT MAX(ist) FROM gocharting_option_bars WHERE symbol=?", (sym,)).fetchone()[0]
            if mx and mx[:10] in spot_days:
                ed = datetime.strptime(mx[:10], "%Y-%m-%d").date()
                if ed not in known_prefix:
                    known_prefix[ed] = f"{m2.group(1)}{m2.group(2)}"

    cal_exps: set[date] = set(known_prefix.keys())
    cur = date(2023, 12, 1)
    end_d = date(2026, 12, 31)
    while cur <= end_d:
        ds = cur.strftime("%Y-%m-%d")
        is_exp_wd = (ds < TUESDAY_FROM and cur.weekday() == 3) or (ds >= TUESDAY_FROM and cur.weekday() == 1)
        if is_exp_wd:
            e = cur
            while e.strftime("%Y-%m-%d") in EXPIRY_HOLIDAYS or e.weekday() >= 5 or (e.year in (2024, 2025, 2026) and e <= date(2026, 12, 1) and e.strftime("%Y-%m-%d") not in spot_days):
                e -= timedelta(days=1)
            if not any(abs((e - kd).days) <= 2 for kd in known_prefix):
                cal_exps.add(e)
        cur += timedelta(days=1)

    return sorted(cal_exps), known_prefix


def symbol_candidates_for(exp: date, strike: int, opt_type: str, sorted_exps: list[date], known_prefix: dict[date, str]) -> list[str]:
    if exp in known_prefix:
        pref = known_prefix[exp]
        primary = f"NSE:NIFTY{pref}{strike}{opt_type}"
        w_sym = f"NSE:NIFTY{exp.year%100:02d}{W_CODE[exp.month]}{exp.day:02d}{strike}{opt_type}"
        m_sym = f"NSE:NIFTY{exp.year%100:02d}{MON_CODE[exp.month]}{strike}{opt_type}"
        alts = [primary]
        for a in (m_sym, w_sym):
            if a not in alts:
                alts.append(a)
        return alts[:2]

    same_ym = [e for e in sorted_exps if e.year == exp.year and e.month == exp.month]
    w_sym = f"NSE:NIFTY{exp.year%100:02d}{W_CODE[exp.month]}{exp.day:02d}{strike}{opt_type}"
    m_sym = f"NSE:NIFTY{exp.year%100:02d}{MON_CODE[exp.month]}{strike}{opt_type}"
    return [m_sym, w_sym] if (same_ym and exp == same_ym[-1]) else [w_sym, m_sym]


def detect_pa_signals_and_weekly_anchors(conn: sqlite3.Connection):
    bars = [
        (ts_to_ist(ts), float(o), float(h), float(lw), float(cl))
        for ts, o, h, lw, cl in conn.execute(
            "SELECT ts, open, high, low, close FROM candles WHERE instrument_token=? AND interval='15minute' ORDER BY ts",
            (GIFT_TOKEN,),
        )
    ]
    n = len(bars)
    closes = [b[4] for b in bars]
    h50 = hma(closes, 50)
    h130 = hma(closes, 130)
    s50 = sma(closes, 50)
    atr14 = nse_atr(bars, 14)
    conf_hi, conf_lo = compute_fractals(bars, 3)

    nifty_spot: dict[str, float] = {}
    spot_by_day: dict[str, list[tuple[str, float]]] = defaultdict(list)
    for ts, cl in conn.execute("SELECT ts, close FROM candles WHERE instrument_token=? AND interval='15minute' ORDER BY ts", (NIFTY_TOKEN,)):
        ist = ts_to_ist(ts)
        fcl = float(cl)
        nifty_spot[ist] = fcl
        spot_by_day[ist[:10]].append((ist, fcl))

    spot_days = set(spot_by_day.keys())
    sorted_exps, known_prefix = build_all_expiries(conn, spot_days)
    exp_strs = [e.strftime("%Y-%m-%d") for e in sorted_exps]

    nse_day_hl: dict[str, tuple[float, float]] = {}
    all_day_hl: dict[str, tuple[float, float]] = {}
    for ist, _o, h, lw, _cl in bars:
        d, hm = ist[:10], ist[11:16]
        all_day_hl[d] = (h, lw) if d not in all_day_hl else (max(all_day_hl[d][0], h), min(all_day_hl[d][1], lw))
        if "09:15" <= hm <= "15:15":
            nse_day_hl[d] = (h, lw) if d not in nse_day_hl else (max(nse_day_hl[d][0], h), min(nse_day_hl[d][1], lw))

    nse_days = sorted(nse_day_hl.keys())
    pdh_pdl = {nse_days[k]: nse_day_hl[nse_days[k - 1]] for k in range(1, len(nse_days))}
    all_days = sorted(all_day_hl.keys())
    weekly_hml: dict[str, tuple[float, float, float]] = {}
    for d in all_days:
        pe = [e for e in exp_strs if e < d]
        if len(pe) >= 2:
            span = [k for k in all_days if pe[-2] < k <= pe[-1]]
            if span:
                wh = max(all_day_hl[k][0] for k in span)
                wl = min(all_day_hl[k][1] for k in span)
                weekly_hml[d] = (wh, (wh + wl) / 2.0, wl)

    def spot_at(ist: str) -> Optional[float]:
        if ist in nifty_spot:
            return nifty_spot[ist]
        arr = [px for t, px in spot_by_day.get(ist[:10], []) if t <= ist]
        return arr[-1] if arr else None

    last_hi: Optional[tuple[int, float]] = None
    last_lo: Optional[tuple[int, float]] = None
    broken_hi_idx = -1
    broken_lo_idx = -1
    swept_levels_today: set[str] = set()
    cur_day = ""
    next_free_idx = 0
    signals = []

    for i in range(160, n):
        if i in conf_hi:
            last_hi = conf_hi[i]
        if i in conf_lo:
            last_lo = conf_lo[i]
        ist, o, h, lw, cl = bars[i]
        if ist < "2024-01-01" or ist > "2026-12-31":
            continue
        if None in (h50[i], h130[i], s50[i], h50[i - 1], h130[i - 1], atr14[i]):
            continue
        d_str, hm = ist[:10], ist[11:16]
        if d_str != cur_day:
            cur_day = d_str
            swept_levels_today.clear()
        if not ("09:30" <= hm <= "14:45") or i < next_free_idx:
            continue

        atr = atr14[i] or 55.0
        rng = max(0.05, h - lw)
        body = abs(cl - o)
        pos_up = (cl - lw) / rng
        pos_dn = (h - cl) / rng

        h50_up = h50[i] > h50[i - 1]  # type: ignore[operator]
        h50_dn = h50[i] < h50[i - 1]  # type: ignore[operator]
        h130_up = h130[i] >= h130[i - 1]  # type: ignore[operator]
        h130_dn = h130[i] <= h130[i - 1]  # type: ignore[operator]

        bull_tide = (h50[i] > h130[i] and h130[i] >= s50[i] - 0.15 * atr) or (cl > s50[i] and h50[i] > s50[i] and h50_up and h130_up)  # type: ignore[operator]
        bear_tide = (h50[i] < h130[i] and h130[i] <= s50[i] + 0.15 * atr) or (cl < s50[i] and h50[i] < s50[i] and h50_dn and h130_dn)  # type: ignore[operator]
        ma_spread = max(h50[i], h130[i], s50[i]) - min(h50[i], h130[i], s50[i])  # type: ignore[type-var]
        tangled_chop = ma_spread < 0.25 * atr and abs(h50[i] - (h50[i - 3] or h50[i])) < 0.18 * atr  # type: ignore[operator]

        whml = weekly_hml.get(d_str)
        pdhl = pdh_pdl.get(d_str)
        signal = None

        bull_pools, bear_pools = [], []
        if pdhl:
            bull_pools.append(("PDL", pdhl[1]))
            bear_pools.append(("PDH", pdhl[0]))
        if whml:
            bull_pools.extend([("Weekly-L", whml[2]), ("Weekly-M", whml[1])])
            bear_pools.extend([("Weekly-H", whml[0]), ("Weekly-M", whml[1])])
        if last_lo and i - last_lo[0] <= 80:
            bull_pools.append(("Swing-Low", last_lo[1]))
        if last_hi and i - last_hi[0] <= 80:
            bear_pools.append(("Swing-High", last_hi[1]))

        if bull_tide:
            for pname, plvl in bull_pools:
                key = f"L:{pname}:{round(plvl)}"
                if key in swept_levels_today:
                    continue
                was_above = any(bars[k][4] >= plvl for k in range(i - 4, i))
                min_2 = min(lw, bars[i - 1][3])
                if was_above and (min_2 < plvl - 2.0) and ((plvl - min_2) <= 0.75 * atr) and (cl > plvl + 2.0) and (pos_up >= 0.58) and (cl >= h50[i] - 0.15 * atr):  # type: ignore[operator]
                    swept_levels_today.add(key)
                    signal = ("L", "liquidity-sweep", min_2 - 0.18 * atr)
                    break

        if signal is None and bear_tide:
            for pname, plvl in bear_pools:
                key = f"S:{pname}:{round(plvl)}"
                if key in swept_levels_today:
                    continue
                was_below = any(bars[k][4] <= plvl for k in range(i - 4, i))
                max_2 = max(h, bars[i - 1][2])
                if was_below and (max_2 > plvl + 2.0) and ((max_2 - plvl) <= 0.75 * atr) and (cl < plvl - 2.0) and (pos_dn >= 0.58) and (cl <= h50[i] + 0.15 * atr):  # type: ignore[operator]
                    swept_levels_today.add(key)
                    signal = ("S", "liquidity-sweep", max_2 + 0.18 * atr)
                    break

        if signal is None and not tangled_chop:
            if bull_tide and abs(cl - s50[i]) <= 2.8 * atr:  # type: ignore[operator]
                if not ((cl < o) and (body > 1.1 * atr) and (pos_up <= 0.25)):
                    pb_low_2 = min(lw, bars[i - 1][3])
                    in_h50 = (pb_low_2 <= h50[i] + 0.15 * atr) and (cl >= h50[i]) and (abs(cl - h50[i]) <= 0.80 * atr)  # type: ignore[operator]
                    ptop, pbot = max(h130[i], s50[i]), min(h130[i], s50[i])  # type: ignore[type-var]
                    in_deep = (pb_low_2 <= ptop + 0.12 * atr) and (pb_low_2 >= pbot - 0.45 * atr) and (cl > ptop) and (cl >= o)  # type: ignore[operator]
                    wick_rej = (lw <= h50[i] + 0.12 * atr) and pos_up >= 0.60  # type: ignore[operator]
                    two_bar = (bars[i - 1][4] < bars[i - 1][1] or bars[i - 1][3] <= (h50[i - 1] or 0)) and (cl > o) and (cl > bars[i - 1][4]) and pos_up >= 0.55
                    was_tr = any(bars[k][4] > (h50[k] or 0) + 0.25 * atr for k in range(i - 8, i - 1) if h50[k] is not None)
                    if (in_h50 or in_deep) and (wick_rej or two_bar) and was_tr:
                        signal = ("L", "trend-pullback", min(bars[k][3] for k in range(i - 3, i + 1)) - 0.18 * atr)

            if signal is None and bear_tide and abs(cl - s50[i]) <= 2.8 * atr:  # type: ignore[operator]
                if not ((cl > o) and (body > 1.1 * atr) and (pos_dn <= 0.25)):
                    pb_hi_2 = max(h, bars[i - 1][2])
                    in_h50 = (pb_hi_2 >= h50[i] - 0.15 * atr) and (cl <= h50[i]) and (abs(cl - h50[i]) <= 0.80 * atr)  # type: ignore[operator]
                    ptop, pbot = max(h130[i], s50[i]), min(h130[i], s50[i])  # type: ignore[type-var]
                    in_deep = (pb_hi_2 >= pbot - 0.12 * atr) and (pb_hi_2 <= ptop + 0.45 * atr) and (cl < pbot) and (cl <= o)  # type: ignore[operator]
                    wick_rej = (h >= h50[i] - 0.12 * atr) and pos_dn >= 0.60  # type: ignore[operator]
                    two_bar = (bars[i - 1][4] > bars[i - 1][1] or bars[i - 1][2] >= (h50[i - 1] or 1e9)) and (cl < o) and (cl < bars[i - 1][4]) and pos_dn >= 0.55
                    was_tr = any(bars[k][4] < (h50[k] or 0) - 0.25 * atr for k in range(i - 8, i - 1) if h50[k] is not None)
                    if (in_h50 or in_deep) and (wick_rej or two_bar) and was_tr:
                        signal = ("S", "trend-pullback", max(bars[k][2] for k in range(i - 3, i + 1)) + 0.18 * atr)

        if signal is None:
            c_hi = max(bars[k][2] for k in range(i - 6, i))
            c_lo = min(bars[k][3] for k in range(i - 6, i))
            if (c_hi - c_lo) <= 2.8 * atr:
                if bull_tide and h50_up:
                    cands_b = ([("Swing", last_hi[0], last_hi[1])] if (last_hi and last_hi[0] != broken_hi_idx) else []) + ([("PDH", -1, pdhl[0])] if pdhl else [])
                    for _bn, bidx, blvl in cands_b:
                        if bars[i - 1][4] <= blvl and cl > blvl + 3.0 and cl > o and pos_up >= 0.60 and (cl - s50[i]) <= 2.8 * atr:  # type: ignore[operator]
                            if bidx != -1:
                                broken_hi_idx = bidx
                            signal = ("L", "bos-breakout", min(lw, bars[i - 1][3], h50[i]) - 0.20 * atr)  # type: ignore[type-var]
                            break
                if signal is None and bear_tide and h50_dn:
                    cands_s = ([("Swing", last_lo[0], last_lo[1])] if (last_lo and last_lo[0] != broken_lo_idx) else []) + ([("PDL", -1, pdhl[1])] if pdhl else [])
                    for _bn, bidx, blvl in cands_s:
                        if bars[i - 1][4] >= blvl and cl < blvl - 3.0 and cl < o and pos_dn >= 0.60 and (s50[i] - cl) <= 2.8 * atr:  # type: ignore[operator]
                            if bidx != -1:
                                broken_lo_idx = bidx
                            signal = ("S", "bos-breakout", max(h, bars[i - 1][2], h50[i]) + 0.20 * atr)  # type: ignore[type-var]
                            break

        if signal is None:
            continue

        side, fam, raw_stop = signal
        risk = (cl - raw_stop) if side == "L" else (raw_stop - cl)
        if risk < 35 or risk > 240:
            continue
        eff_risk = max(75.0, risk)
        stop_px = (cl - eff_risk) if side == "L" else (cl + eff_risk)
        if whml:
            wh, _wm, wl = whml
            if side == "L" and cl < wh and (wh - cl) < 0.85 * eff_risk:
                continue
            if side == "S" and cl > wl and (cl - wl) < 0.85 * eff_risk:
                continue

        tgt_px = (cl + 2.2 * eff_risk) if side == "L" else (cl - 2.2 * eff_risk)
        peak_fav = 0.0
        ex_i = min(n - 1, i + 1)
        ex_rsn = "eod"
        for k in range(i + 1, min(n, i + 240)):
            k_ist, _ko, kh, kl, kcl = bars[k]
            if not ("09:15" <= k_ist[11:16] <= "15:15"):
                continue
            if (side == "L" and kl <= stop_px) or (side == "S" and kh >= stop_px):
                ex_i, ex_rsn = k, "sl"
                break
            fav = (kh - cl) if side == "L" else (cl - kl)
            peak_fav = max(peak_fav, fav)
            if (side == "L" and kh >= tgt_px) or (side == "S" and kl <= tgt_px):
                ex_i, ex_rsn = k, "tgt"
                break
            if peak_fav >= 1.25 * eff_risk and h50[k] is not None:
                if (side == "L" and kcl < h50[k]) or (side == "S" and kcl > h50[k]):  # type: ignore[operator]
                    ex_i, ex_rsn = k, "trail"
                    break
            ex_i = k

        sp = spot_at(ist)
        if sp is not None:
            signals.append((ist, side, fam, sp))
        next_free_idx = ex_i + (2 if ex_rsn == "sl" else 1)

    return signals, sorted_exps, known_prefix, spot_by_day


async def async_fetch_one(page, sym: str, first_on_page: bool = False) -> dict[int, tuple]:
    """Stream 15m OHLC for `sym` from GoCharting Terminal V2 with fast early-exit once TS/V2 bars arrive."""
    bar_map: dict[int, tuple] = {}

    def on_ws(ws):
        def on_frame(payload):
            raw_b = payload if isinstance(payload, bytes) else str(payload).encode("latin-1", "replace")
            if len(raw_b) >= 2 and raw_b[0] == 0x78 and raw_b[1] in (0x01, 0x5E, 0x9C, 0xDA):
                try:
                    raw_b = zlib.decompress(raw_b)
                except Exception:
                    pass
            if b"TS/V2" in raw_b:
                for ts, o, h, l, c in decode_tsv2_ohlc(raw_b):
                    bar_map[ts] = (o, h, l, c)
        ws.on("framereceived", on_frame)

    page.on("websocket", on_ws)
    try:
        await page.goto(f"https://gocharting.com/terminal?ticker={sym}&layout=1", wait_until="domcontentloaded", timeout=25000)
        # Fast path: if 15m is already persisted in profile localStorage, TS/V2 often streams 200+ bars within 1.5s!
        if not first_on_page:
            for _ in range(10):
                await page.wait_for_timeout(220)
                if len(bar_map) >= 120:
                    await page.wait_for_timeout(220)
                    return bar_map

        try:
            await page.locator('button:has-text("GoTo")').first.wait_for(state="visible", timeout=6000)
        except Exception:
            await page.wait_for_timeout(1500)

        if first_on_page:
            for label in ("Dismiss", "Later"):
                try:
                    loc = page.get_by_text(label, exact=True)
                    if await loc.count() > 0 and await loc.first.is_visible():
                        await loc.first.click(timeout=600)
                except Exception:
                    pass

        try:
            await page.evaluate("""() => {
                const btn = document.getElementById('interval-selector-btn');
                if (btn && btn.innerText.trim() !== '15m') btn.click();
            }""")
            await page.wait_for_timeout(350)
            await page.evaluate("""() => {
                const btn = document.getElementById('interval-selector-btn');
                if (btn && btn.innerText.trim() !== '15m') {
                    const els = [...document.querySelectorAll('button,li,div,span,a')];
                    const hit = els.find(e => e.children.length === 0 && (e.innerText.trim() === '15m' || e.innerText.trim() === '15 Minutes'));
                    if (hit) hit.click();
                }
            }""")
        except Exception:
            pass

        await page.wait_for_timeout(450)
        if len(bar_map) < 80:
            try:
                all_btn = page.locator('button:text-is("All")').last
                if await all_btn.count() > 0:
                    await all_btn.click(timeout=1200)
            except Exception:
                pass

        prev_cnt = -1
        stable_ticks = 0
        for _ in range(12):
            await page.wait_for_timeout(250)
            cur_cnt = len(bar_map)
            if cur_cnt > 10 and cur_cnt == prev_cnt:
                stable_ticks += 1
                if stable_ticks >= 2:
                    break
            else:
                stable_ticks = 0
            prev_cnt = cur_cnt
    finally:
        page.remove_listener("websocket", on_ws)
    return bar_map


async def run_parallel_backfill(db_path: Path, items: list[str], workers: int = 5):
    from playwright.async_api import async_playwright

    conn = sqlite3.connect(str(db_path))
    have = {r[0] for r in conn.execute("SELECT DISTINCT symbol FROM gocharting_option_bars")}
    todo = [it for it in items if not any(n in have for n in it.split("|"))]
    print(f"Total queued: {len(items)} | Remaining to fetch: {len(todo)} (workers={workers})", flush=True)
    if not todo:
        conn.close()
        return 0

    t0 = time.time()
    q: asyncio.Queue[Optional[str]] = asyncio.Queue()
    for it in todo:
        q.put_nowait(it)
    for _ in range(workers):
        q.put_nowait(None)

    stats = {"added": 0, "empty": 0, "done": 0}
    db_lock = asyncio.Lock()

    async with async_playwright() as p:
        DEFAULT_PROFILE.mkdir(parents=True, exist_ok=True)
        ctx = await p.chromium.launch_persistent_context(
            user_data_dir=str(DEFAULT_PROFILE),
            channel="chrome",
            headless=True,
            viewport={"width": 1280, "height": 800},
        )
        pages = [ctx.pages[0]] if ctx.pages else []
        while len(pages) < workers:
            pages.append(await ctx.new_page())
        for pg in pages:
            await pg.route("**/*.{png,jpg,jpeg,gif,webp,svg,woff,woff2,ttf}", lambda r: r.abort())

        async def worker_loop(wid: int, page):
            first = True
            while True:
                item = await q.get()
                if item is None:
                    break
                names = item.split("|")
                got, used = {}, None
                for nm in names:
                    try:
                        got = await async_fetch_one(page, nm, first_on_page=first)
                        first = False
                    except Exception:
                        got = {}
                    if got:
                        used = nm
                        break
                async with db_lock:
                    stats["done"] += 1
                    if got and used:
                        rows = [
                            (used, ts, dt.datetime.fromtimestamp(ts / 1000.0, IST_TZ).strftime("%Y-%m-%d %H:%M"), b[3], b[0], b[1], b[2])
                            for ts, b in got.items() if b[3] is not None
                        ]
                        conn.executemany(
                            "INSERT OR IGNORE INTO gocharting_option_bars (symbol, ts_ms, ist, close, open, high, low) VALUES (?,?,?,?,?,?,?)",
                            rows,
                        )
                        conn.commit()
                        stats["added"] += 1
                        if stats["done"] <= 10 or stats["done"] % 25 == 0:
                            el = time.time() - t0
                            rate = stats["done"] / max(0.1, el)
                            rem = (len(todo) - stats["done"]) / max(0.01, rate)
                            print(f"[{stats['done']}/{len(todo)}] +{used} ({len(rows)} bars) | added={stats['added']} empty={stats['empty']} | {rate:.2f}/s ETA {rem/60:.1f}m", flush=True)
                    else:
                        stats["empty"] += 1
                        if stats["empty"] <= 15 or stats["done"] % 25 == 0:
                            print(f"[{stats['done']}/{len(todo)}] [NONE] {item}", flush=True)

        await asyncio.gather(*(worker_loop(idx, pages[idx]) for idx in range(workers)))
        await ctx.close()

    conn.close()
    print(f"Backfill complete in {(time.time()-t0)/60:.1f}m: added={stats['added']}, empty={stats['empty']}", flush=True)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", type=Path, default=DEFAULT_DB)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--fetch", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--workers", type=int, default=5)
    args = ap.parse_args()

    user_db = args.db.parent / "user_trades_opts.db"
    if args.fetch:
        bak = args.db.parent / "render.db.pre-pa-backfill"
        if not bak.exists():
            shutil.copy2(args.db, bak)
            print(f"Created safety backup: {bak}")
        if user_db.exists():
            wconn = sqlite3.connect(str(args.db))
            wconn.execute("ATTACH DATABASE ? AS udb", (str(user_db),))
            b_cnt = wconn.execute("SELECT COUNT(DISTINCT symbol) FROM gocharting_option_bars").fetchone()[0]
            wconn.execute("INSERT OR IGNORE INTO gocharting_option_bars (symbol, ts_ms, ist, close, open, high, low) SELECT symbol, ts_ms, ist, close, open, high, low FROM udb.gocharting_option_bars")
            wconn.commit()
            a_cnt = wconn.execute("SELECT COUNT(DISTINCT symbol) FROM gocharting_option_bars").fetchone()[0]
            wconn.close()
            if a_cnt > b_cnt:
                print(f"Merged {a_cnt - b_cnt} contracts from user_trades_opts.db -> render.db")

    conn = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    have = {r[0] for r in conn.execute("SELECT DISTINCT symbol FROM gocharting_option_bars")}
    signals, sorted_exps, known_prefix, spot_by_day = detect_pa_signals_and_weekly_anchors(conn)
    conn.close()

    needed_items: list[str] = []
    seen_primary: set[str] = set()

    def require_contract(exp: date, strike: int, opt_type: str):
        cands = symbol_candidates_for(exp, strike, opt_type, sorted_exps, known_prefix)
        if any(c in have for c in cands):
            return
        key = "|".join(cands)
        if cands[0] not in seen_primary:
            seen_primary.add(cands[0])
            needed_items.append(key)

    # Unified 6-contract core per setup/week covering:
    # - 300w Bull Put Spread: Sell (ATM-50) PE / Buy (ATM-350) PE
    # - 300w Bear Call Spread: Sell (ATM+50) CE / Buy (ATM+350) CE
    # - 300w Iron Condor (+/-50 / +/-350): all 4 contracts above!
    # - Centered Iron Fly (ATM Straddle + +/-350 wings): Sell ATM CE + Sell ATM PE + Buy (ATM-350) PE + Buy (ATM+350) CE!
    covered_sigs = 0
    for ist, _side, _fam, spot in signals:
        d_obj = datetime.strptime(ist[:10], "%Y-%m-%d").date()
        exp = next((e for e in sorted_exps if 1 <= (e - d_obj).days <= 10), None)
        if exp is None:
            continue
        atm = int(round(spot / 50.0) * 50)
        b_len = len(needed_items)
        for st, tp in [
            (atm, "CE"), (atm, "PE"),
            (atm - 50, "PE"), (atm - 350, "PE"),
            (atm + 50, "CE"), (atm + 350, "CE"),
        ]:
            require_contract(exp, st, tp)
        if len(needed_items) == b_len:
            covered_sigs += 1

    # Also ensure every weekly expiry in 2024-2026 has week-opening (DTE 4..6) 6-contract Iron Condor / Iron Fly coverage
    all_spot_days = sorted(spot_by_day.keys())
    for idx_e, exp in enumerate(sorted_exps):
        if not (date(2024, 1, 1) <= exp <= date(2026, 12, 31)):
            continue
        prev_exp = sorted_exps[idx_e - 1] if idx_e > 0 else (exp - timedelta(days=7))
        wk_days = [d for d in all_spot_days if prev_exp.strftime("%Y-%m-%d") < d <= exp.strftime("%Y-%m-%d")]
        if not wk_days:
            continue
        day_bars = spot_by_day[wk_days[0]]
        sp_open = next((px for t, px in day_bars if t[11:16] >= "10:00"), day_bars[0][1])
        atm = int(round(sp_open / 50.0) * 50)
        for st, tp in [
            (atm, "CE"), (atm, "PE"),
            (atm - 50, "PE"), (atm - 350, "PE"),
            (atm + 50, "CE"), (atm + 350, "CE"),
        ]:
            require_contract(exp, st, tp)

    args.out.write_text(json.dumps(needed_items, indent=2))
    print(f"Signals (2024-2026): {len(signals)} | Already 100% covered: {covered_sigs}/{len(signals)}")
    print(f"Existing contracts in render.db: {len(have)} | Unique missing contracts queued: {len(needed_items)} -> {args.out}")

    if args.fetch and needed_items:
        batch = needed_items[: args.limit] if args.limit > 0 else needed_items
        return asyncio.run(run_parallel_backfill(args.db, batch, workers=args.workers))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
