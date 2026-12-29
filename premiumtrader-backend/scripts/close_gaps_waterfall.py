#!/usr/bin/env python3
"""
Standalone Reproducible Waterfall Audit: Discretionary Naked Option Buying (v1 -> V1-A + Theta-Chop Ban)
Replays all executed FYERS + Zerodha broker fills across FY24-25, FY25-26, and FY26-27 against 15m GIFT NIFTY
and real 15m NIFTY option OHLC bars, closing all 5 automation gaps + testing the Theta-Chop option gate.

Usage:
    python3 premiumtrader-backend/scripts/close_gaps_waterfall.py
    python3 premiumtrader-backend/scripts/close_gaps_waterfall.py --orders-dir "$HOME/Downloads/order and p&l"
"""

from __future__ import annotations

import argparse
import bisect
import csv
import math
import re
import sqlite3
import xml.etree.ElementTree as ET
import zipfile
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

IST_TZ = timezone(timedelta(hours=5, minutes=30))
GIFT_TOKEN = 291849

MONTH_MAP = {
    "JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6,
    "JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12,
}
W_MONTH = {
    "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6,
    "7": 7, "8": 8, "9": 9, "O": 10, "N": 11, "D": 12,
}
W_REV = {v: k for k, v in W_MONTH.items()}


def ts_to_ist(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000.0, tz=IST_TZ).strftime("%Y-%m-%d %H:%M")


def num(s) -> float:
    if s is None:
        return 0.0
    txt = str(s).strip().replace(",", "")
    return float(txt) if txt else 0.0


def read_xlsx(path: Path) -> dict[str, list[list]]:
    ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    with zipfile.ZipFile(path) as z:
        ss: list[str] = []
        if "xl/sharedStrings.xml" in z.namelist():
            root = ET.fromstring(z.read("xl/sharedStrings.xml"))
            for si in root.findall(f"{ns}si"):
                ss.append("".join(t.text or "" for t in si.iter(f"{ns}t")))
        wb = ET.fromstring(z.read("xl/workbook.xml"))
        sheets: dict[str, list[list]] = {}
        for idx, sh in enumerate(wb.findall(f".//{ns}sheet"), 1):
            name = sh.attrib.get("name", f"Sheet{idx}")
            sp = f"xl/worksheets/sheet{idx}.xml"
            if sp not in z.namelist():
                continue
            sroot = ET.fromstring(z.read(sp))
            rows = []
            for row in sroot.findall(f".//{ns}row"):
                vals = {}
                for c in row.findall(f"{ns}c"):
                    ref = c.attrib.get("r", "")
                    col_idx = 0
                    for ch in ref:
                        if ch.isalpha():
                            col_idx = col_idx * 26 + (ord(ch) - 64)
                    t = c.attrib.get("t")
                    v = c.find(f"{ns}v")
                    is_el = c.find(f"{ns}is")
                    val = None
                    if t == "s" and v is not None and v.text is not None:
                        val = ss[int(v.text)]
                    elif t == "inlineStr" and is_el is not None:
                        val = "".join(x.text or "" for x in is_el.iter(f"{ns}t"))
                    elif v is not None:
                        val = v.text
                    vals[col_idx] = val
                if vals:
                    max_c = max(vals)
                    rows.append([vals.get(i) for i in range(1, max_c + 1)])
            sheets[name] = rows
        return sheets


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


def last_weekday_of_month(y: int, m: int, wd: int) -> date:
    d = (date(y + 1, 1, 1) if m == 12 else date(y, m + 1, 1)) - timedelta(days=1)
    while d.weekday() != wd:
        d -= timedelta(days=1)
    return d


def classify_sym(sym: str) -> tuple[str, str, str, int | None]:
    s = sym.replace("NSE:", "").replace("BSE:", "").replace("NFO:", "").strip()
    opt = "CE" if s.endswith("CE") else ("PE" if s.endswith("PE") else ("FUT" if s.endswith("FUT") else "EQ"))
    if s.startswith("BANKNIFTY"):
        und = "BANKNIFTY"
    elif s.startswith("FINNIFTY"):
        und = "FINNIFTY"
    elif s.startswith("MIDCPNIFTY"):
        und = "MIDCPNIFTY"
    elif s.startswith("NIFTY"):
        und = "NIFTY"
    elif s.startswith("SENSEX"):
        und = "SENSEX"
    else:
        und = "OTHER:" + s[:10]
    m = re.search(r"(\d{4,5})(CE|PE)$", s)
    strike = int(m.group(1)) if m else None
    return s, und, opt, strike


def parse_sym_details(sym: str) -> tuple[str, str, int]:
    s = sym.replace("NSE:", "")
    opt = "CE" if s.endswith("CE") else ("PE" if s.endswith("PE") else "FUT")
    und = "BANKNIFTY" if s.startswith("BANKNIFTY") else ("NIFTY" if s.startswith("NIFTY") else "OTHER")
    m = re.search(r"(\d{4,5})(CE|PE)$", s)
    return und, opt, int(m.group(1)) if m else 0


def infer_expiry(sym: str, fallback_dt: datetime) -> datetime:
    s = re.sub(r"^(BANKNIFTY|NIFTY)", "", sym)
    s = re.sub(r"\d{4,5}(CE|PE)$", "", s)
    m = re.match(r"^(\d{2})([1-9OND])(\d{2})$", s)
    if m:
        return datetime(2000 + int(m.group(1)), W_MONTH[m.group(2)], int(m.group(3)), 15, 30)
    m2 = re.match(r"^(\d{2})([A-Z]{3})$", s)
    if m2:
        yy, mm = 2000 + int(m2.group(1)), MONTH_MAP[m2.group(2)]
        last_d = datetime(yy, 12, 31, 15, 30) if mm == 12 else (datetime(yy, mm + 1, 1, 15, 30) - timedelta(days=1))
        return max(fallback_dt + timedelta(minutes=1), last_d)
    return fallback_dt + timedelta(hours=6)


def fy_of(dt: datetime) -> str:
    if dt < datetime(2025, 4, 1):
        return "FY24-25"
    if dt < datetime(2026, 4, 1):
        return "FY25-26"
    return "FY26-27"


def load_broker_campaigns(orders_dir: Path) -> tuple[list[dict], list[dict], dict[str, str]]:
    pnl_records = []
    for fy, fn in [
        ("FY24-25", "FYERS_realised_p&l_XP03731_2024-04-01_to_2025-03-31.csv"),
        ("FY25-26", "FYERS_realised_p&l_XP03731_2025-04-01_to_2026-03-31.csv"),
        ("FY26-27", "FYERS_realised_p&l_XP03731_2026-04-01_to_2027-03-31.csv"),
    ]:
        with open(orders_dir / fn, encoding="utf-8-sig") as f:
            rows = list(csv.reader(f))
        hdr_idx = next(i for i, r in enumerate(rows) if r and r[0] == "Symbol name")
        for r in rows[hdr_idx + 1 :]:
            if not r or not r[0].strip():
                continue
            s, und, opt, strike = classify_sym(r[0])
            bqty, sqty, bpx, spx, gpnl = num(r[4]), num(r[5]), num(r[6]), num(r[7]), num(r[3])
            pnl_records.append({
                "broker": "FYERS", "fy": fy, "symbol": s, "und": und, "opt": opt, "strike": strike,
                "bval": bqty * bpx, "sval": sqty * spx, "gpnl": gpnl,
            })

    for fy, fn in [
        ("FY25-26", "pnl-JW4307 (2).xlsx"),
        ("FY26-27", "pnl-JW4307.xlsx"),
    ]:
        rows = read_xlsx(orders_dir / fn)["F&O"]
        hdr_idx = next(i for i, r in enumerate(rows) if len(r) >= 7 and r[1] == "Symbol" and r[6] == "Realized P&L")
        for r in rows[hdr_idx + 1 :]:
            if not r or len(r) < 7 or not r[1]:
                continue
            s, und, opt, strike = classify_sym(str(r[1]))
            pnl_records.append({
                "broker": "ZERODHA", "fy": fy, "symbol": s, "und": und, "opt": opt, "strike": strike,
                "bval": num(r[4]), "sval": num(r[5]), "gpnl": num(r[6]),
            })

    fills = []
    for fn in [
        "FYERS_orderbook_XP03731_2024-04-01_to_2025-03-31.csv",
        "FYERS_orderbook_XP03731_2025-04-01_to_2026-03-31.csv",
        "FYERS_orderbook_XP03731_2026-04-01_to_2027-03-31.csv",
    ]:
        with open(orders_dir / fn, encoding="utf-8-sig") as f:
            rows = list(csv.reader(f))
        for r in rows[8:]:
            if not r or len(r) < 10 or not r[0].strip() or r[5].strip() != "Executed":
                continue
            fills.append({
                "broker": "FYERS",
                "dt": datetime.strptime(r[2].strip(), "%d-%m-%Y %H:%M:%S"),
                "sym": r[0].replace("NSE:", "").replace("BSE:", "").strip(),
                "side": r[3].strip().upper(),
                "qty": num(r[7]),
                "price": num(r[8]),
                "oid": r[12].strip('="'),
                "expiry": None,
            })

    for fn in ["tradebook-JW4307-FO (1).xlsx", "tradebook-JW4307-FO.xlsx"]:
        rows = read_xlsx(orders_dir / fn)["F&O"]
        for r in rows[5:]:
            if not r or len(r) < 14 or not r[1] or r[1] == "Symbol":
                continue
            fills.append({
                "broker": "ZERODHA",
                "dt": datetime.strptime(str(r[13]).strip(), "%Y-%m-%dT%H:%M:%S"),
                "sym": str(r[1]).strip(),
                "side": str(r[7]).strip().upper(),
                "qty": num(r[9]),
                "price": num(r[10]),
                "oid": str(r[12]).split(".")[0],
                "expiry": str(r[14]).strip() if len(r) > 14 and r[14] else None,
            })

    fills.sort(key=lambda x: (x["dt"], x["oid"]))
    orders = []
    by_oid = {}
    exp_by_sym: dict[str, str] = {}
    for fl in fills:
        if fl["expiry"]:
            exp_by_sym[fl["sym"]] = fl["expiry"]
        key = (fl["broker"], fl["oid"], fl["sym"], fl["side"])
        if key not in by_oid:
            by_oid[key] = {
                "broker": fl["broker"], "dt": fl["dt"], "sym": fl["sym"], "side": fl["side"],
                "qty": fl["qty"], "val": fl["qty"] * fl["price"], "oid": fl["oid"], "expiry": fl["expiry"],
            }
            orders.append(by_oid[key])
        else:
            by_oid[key]["qty"] += fl["qty"]
            by_oid[key]["val"] += fl["qty"] * fl["price"]
    for o in orders:
        o["price"] = o["val"] / o["qty"] if o["qty"] else 0.0
    orders.sort(key=lambda x: x["dt"])

    off_map = defaultdict(lambda: {"bval": 0.0, "sval": 0.0, "gpnl": 0.0})
    for r in pnl_records:
        k = (r["broker"], r["symbol"])
        off_map[k]["bval"] += r["bval"]
        off_map[k]["sval"] += r["sval"]
        off_map[k]["gpnl"] += r["gpnl"]

    all_events = []
    pos_check: dict[tuple[str, str], float] = defaultdict(float)
    last_dt_sym: dict[tuple[str, str], datetime] = {}
    for o in orders:
        all_events.append(dict(o))
        k = (o["broker"], o["sym"])
        pos_check[k] += o["qty"] if o["side"] == "BUY" else -o["qty"]
        last_dt_sym[k] = o["dt"]

    for k, net in pos_check.items():
        if abs(net) > 1e-6 and "26D2225850CE" not in k[1]:
            tb_b = sum(o["val"] for o in orders if (o["broker"], o["sym"]) == k and o["side"] == "BUY")
            tb_s = sum(o["val"] for o in orders if (o["broker"], o["sym"]) == k and o["side"] == "SELL")
            off_p = off_map[k]["gpnl"]
            if net > 0:
                settle_val = max(0.0, off_p + tb_b - tb_s)
                side = "SELL"
            else:
                settle_val = max(0.0, tb_s - tb_b - off_p)
                side = "BUY"
            exp_dt = infer_expiry(k[1], last_dt_sym[k])
            all_events.append({
                "broker": k[0], "dt": exp_dt, "sym": k[1], "side": side,
                "qty": abs(net), "val": settle_val, "price": settle_val / abs(net),
                "oid": "EXPIRY_SETTLE", "expiry": exp_dt.strftime("%Y-%m-%d"),
            })

    all_events.sort(key=lambda x: x["dt"])
    campaigns = []
    active: dict[tuple[str, str], float] = {}
    cur = None
    for ev in all_events:
        if "26D2225850CE" in ev["sym"]:
            continue
        und, _opt, _strike = parse_sym_details(ev["sym"])
        if cur is None:
            cur = {
                "start_dt": ev["dt"], "end_dt": ev["dt"], "events": [],
                "brokers": set(), "unds": set(), "syms": set(),
                "buy_val": 0.0, "sell_val": 0.0,
                "has_short_open": False, "has_long_open": False,
                "concurrent_short_and_long_same_opt": False,
            }
        cur["end_dt"] = ev["dt"]
        cur["events"].append(ev)
        cur["brokers"].add(ev["broker"])
        cur["unds"].add(und)
        cur["syms"].add(ev["sym"])
        if ev["side"] == "BUY":
            cur["buy_val"] += ev["val"]
        else:
            cur["sell_val"] += ev["val"]

        k = (ev["broker"], ev["sym"])
        active[k] = active.get(k, 0.0) + (ev["qty"] if ev["side"] == "BUY" else -ev["qty"])
        if abs(active[k]) < 1e-6:
            del active[k]

        l_ce = s_ce = l_pe = s_pe = 0.0
        for (_b, s), q in active.items():
            _, op, _ = parse_sym_details(s)
            if q > 0:
                cur["has_long_open"] = True
                if op == "CE":
                    l_ce += q
                elif op == "PE":
                    l_pe += q
            elif q < 0:
                cur["has_short_open"] = True
                if op == "CE":
                    s_ce += abs(q)
                elif op == "PE":
                    s_pe += abs(q)
        if (l_ce > 0 and s_ce > 0) or (l_pe > 0 and s_pe > 0):
            cur["concurrent_short_and_long_same_opt"] = True

        if not active:
            cur["pnl"] = cur["sell_val"] - cur["buy_val"]
            campaigns.append(cur)
            cur = None

    if cur is not None:
        cur["pnl"] = cur["sell_val"] - cur["buy_val"]
        campaigns.append(cur)

    for cp in campaigns:
        if cp["concurrent_short_and_long_same_opt"]:
            cp["struct"] = "VERTICAL_SPREAD (Credit/Debit Spread)"
        elif cp["has_short_open"] and not cp["has_long_open"]:
            cp["struct"] = "NAKED_OPTION_SELL"
        elif cp["has_long_open"] and not cp["has_short_open"]:
            cp["struct"] = "NAKED_OPTION_BUY"
        else:
            cp["struct"] = "MIXED_LONG_SHORT"
        e0 = cp["events"][0]
        _, op0, _ = parse_sym_details(e0["sym"])
        cp["dir"] = "long" if op0 == "CE" else "short"

    return pnl_records, campaigns, exp_by_sym


def main() -> None:
    repo_backend = Path(__file__).resolve().parents[1]
    default_orders = Path.home() / "Downloads" / "order and p&l"
    ap = argparse.ArgumentParser(description="Standalone Waterfall Audit for v1 Naked Option Buying")
    ap.add_argument("--orders-dir", type=Path, default=default_orders, help="Directory with FYERS CSVs & Zerodha XLSXs")
    ap.add_argument("--render-db", type=Path, default=repo_backend / "data" / "render.db", help="Path to render.db")
    ap.add_argument("--live-db", type=Path, default=repo_backend / "data" / "live.db", help="Path to live.db")
    args = ap.parse_args()

    pnl_records, campaigns, exp_by_sym = load_broker_campaigns(args.orders_dir)

    c_render = sqlite3.connect(str(args.render_db))
    c_live = sqlite3.connect(str(args.live_db))
    have = set(r[0] for r in c_render.execute("SELECT DISTINCT symbol FROM gocharting_option_bars"))

    def resolve(sym: str) -> str | None:
        raw = sym.replace("NSE:", "")
        direct = "NSE:" + raw
        if direct in have:
            return direct
        m = re.match(r"^NIFTY(\d{2})([A-Z]{3})(\d{4,5})(CE|PE)$", raw)
        if m:
            yy, mon_s, k_str, tp = int(m.group(1)), m.group(2), m.group(3), m.group(4)
            mon = MONTH_MAP.get(mon_s)
            if mon:
                if raw in exp_by_sym:
                    e = datetime.strptime(exp_by_sym[raw], "%Y-%m-%d").date()
                else:
                    wd = 1 if date(2000 + yy, mon, 1) >= date(2025, 9, 1) else 3
                    e = last_weekday_of_month(2000 + yy, mon, wd)
                alt = f"NSE:NIFTY{e.year % 100:02d}{W_REV[e.month]}{e.day:02d}{k_str}{tp}"
                if alt in have:
                    return alt
                # Scan ±2 days around monthly expiry in case of holiday shift
                for delta in (-1, 1, -2, 2):
                    e2 = e + timedelta(days=delta)
                    alt2 = f"NSE:NIFTY{e2.year % 100:02d}{W_REV[e2.month]}{e2.day:02d}{k_str}{tp}"
                    if alt2 in have:
                        return alt2
        return None

    gift_bars = [
        (ts_to_ist(ts), float(o), float(h), float(lw), float(cl))
        for ts, o, h, lw, cl in c_live.execute(
            "SELECT ts, open, high, low, close FROM candles WHERE instrument_token=? AND interval='15minute' ORDER BY ts",
            (GIFT_TOKEN,),
        )
    ]
    gift_ists = [b[0] for b in gift_bars]
    g_closes = [b[4] for b in gift_bars]
    g_h50 = hma(g_closes, 50)
    g_h130 = hma(g_closes, 130)

    def gift_idx_before(dt: datetime) -> int:
        prev_dt = dt - timedelta(minutes=15)
        t = prev_dt.replace(minute=(prev_dt.minute // 15) * 15, second=0, microsecond=0).strftime("%Y-%m-%d %H:%M")
        return bisect.bisect_right(gift_ists, t) - 1

    def gift_prev_stretch_stop(gi_idx: int, direction: str) -> float | None:
        if gi_idx < 140 or g_h50[gi_idx] is None or g_h130[gi_idx] is None:
            return None
        cur_up = g_h50[gi_idx] > g_h130[gi_idx]
        j = gi_idx
        while j >= 0 and g_h50[j] is not None and g_h130[j] is not None and ((g_h50[j] > g_h130[j]) == cur_up):
            j -= 1
        if j < 0:
            return None
        end_prev = j
        opp_up = not cur_up
        while j >= 0 and g_h50[j] is not None and g_h130[j] is not None and ((g_h50[j] > g_h130[j]) == opp_up):
            j -= 1
        start_prev = j + 1
        if start_prev > end_prev:
            return None
        rng = range(start_prev, end_prev + 1)
        return min(gift_bars[k][3] for k in rng) if direction == "long" else max(gift_bars[k][2] for k in rng)

    opt_ser: dict[str, dict] = {}

    def opt_series(sym: str) -> dict | None:
        rn = resolve(sym)
        if not rn:
            return None
        if rn not in opt_ser:
            rows = [
                r for r in c_render.execute(
                    "SELECT ist, open, high, low, close FROM gocharting_option_bars WHERE symbol=? ORDER BY ts_ms",
                    (rn,),
                )
                if not r[0].endswith("15:30")
            ]
            cl = [float(r[4]) for r in rows]
            opt_ser[rn] = {
                "ist": [r[0] for r in rows],
                "o": [float(r[1]) if r[1] is not None else float(r[4]) for r in rows],
                "h": [float(r[2]) if r[2] is not None else float(r[4]) for r in rows],
                "l": [float(r[3]) if r[3] is not None else float(r[4]) for r in rows],
                "c": cl,
                "h50": hma(cl, 50),
                "h130": hma(cl, 130),
                "s50": sma(cl, 50),
            }
        return opt_ser[rn]

    def flip_sym(sym: str) -> str:
        return sym[:-2] + ("PE" if sym.endswith("CE") else "CE")

    def floor15_str(dt: datetime) -> str:
        return dt.replace(minute=(dt.minute // 15) * 15, second=0, microsecond=0).strftime("%Y-%m-%d %H:%M")

    def opt_state_before(sym: str, dt: datetime) -> dict | None:
        s = opt_series(sym)
        if not s:
            return None
        p_dt = dt - timedelta(minutes=15)
        prev = p_dt.replace(minute=(p_dt.minute // 15) * 15, second=0, microsecond=0).strftime("%Y-%m-%d %H:%M")
        i = bisect.bisect_right(s["ist"], prev) - 1
        if i < 0 or None in (s["h50"][i], s["h130"][i], s["s50"][i]):
            return None
        return {
            "up": s["h50"][i] > s["h130"][i],
            "above": s["c"][i] > s["s50"][i],
            "h50": s["h50"][i],
            "h130": s["h130"][i],
            "s50": s["s50"][i],
        }

    nb_camps = [cp for cp in campaigns if cp["struct"] == "NAKED_OPTION_BUY" and "NIFTY" in cp["unds"]]
    ideas_map = defaultdict(list)
    for cp in nb_camps:
        ideas_map[(cp["start_dt"].strftime("%Y-%m-%d"), cp["dir"])].append(cp)

    ideas = []
    for (day, d), cps in sorted(ideas_map.items()):
        cps.sort(key=lambda x: x["start_dt"])
        evs = sorted([e for cp in cps for e in cp["events"]], key=lambda x: x["dt"])
        ideas.append({
            "day": day, "dir": d, "fy": fy_of(cps[0]["start_dt"]),
            "start_dt": cps[0]["start_dt"], "end_dt": max(cp["end_dt"] for cp in cps),
            "events": evs, "actual_pnl": sum(cp["pnl"] for cp in cps),
        })

    eligible = []
    for idea in ideas:
        t0, t1, d = idea["start_dt"], idea["end_dt"], idea["dir"]
        gi = gift_idx_before(t0)
        if gi < 140 or g_h50[gi] is None or g_h130[gi] is None:
            continue
        _b_ist, _bo, _bh, _bl, bc = gift_bars[gi]
        gift_dir = "long" if g_h50[gi] > g_h130[gi] else "short"
        if d != gift_dir:
            continue
        stop_lvl = gift_prev_stretch_stop(gi, d)
        if stop_lvl is None:
            continue
        dist = (bc - stop_lvl) if d == "long" else (stop_lvl - bc)
        if dist < 100.0:
            stop_lvl = (bc - 100.0) if d == "long" else (bc + 100.0)
            dist = 100.0
        if dist > 350.0:
            continue

        start_scan = bisect.bisect_left(gift_ists, t0.strftime("%Y-%m-%d %H:%M")) + 1
        end_scan = bisect.bisect_right(gift_ists, t1.strftime("%Y-%m-%d %H:%M"))
        breach_ist = None
        for j in range(start_scan, min(end_scan + 1, len(gift_bars))):
            jist, _jo, jh, jl, _jc = gift_bars[j]
            if (d == "long" and jl <= stop_lvl) or (d == "short" and jh >= stop_lvl):
                if "09:15" <= jist[11:16] <= "15:15":
                    breach_ist = jist
                    break
                for k in range(j, len(gift_bars)):
                    kist = gift_bars[k][0]
                    if "09:15" <= kist[11:16] <= "15:15":
                        breach_ist = kist
                        break
                break

        buy_evs = [e for e in idea["events"] if e["side"] == "BUY" and e["oid"] != "EXPIRY_SETTLE"]
        if not buy_evs:
            continue
        main_sym, p0, q0 = buy_evs[0]["sym"], buy_evs[0]["price"], buy_evs[0]["qty"]
        m_sells = [e for e in idea["events"] if e["sym"] == main_sym and e["side"] == "SELL"]
        avg_ext = (sum(e["val"] for e in m_sells) / sum(e["qty"] for e in m_sells)) if m_sells and sum(e["qty"] for e in m_sells) > 0 else 0.0

        own_st = opt_state_before(main_sym, t0)
        opp_st = opt_state_before(flip_sym(main_sym), t0)
        own_ok = bool(own_st and own_st["up"] and own_st["above"])
        opp_ok = bool(opp_st and (not opp_st["up"]) and (not opp_st["above"]))
        has_both = own_st is not None and opp_st is not None
        confirm_1 = (own_ok or opp_ok) if has_both else True
        theta_chop = bool(has_both and own_st["h130"] <= own_st["s50"] and opp_st["h130"] <= opp_st["s50"])
        pat_ab = bool(
            has_both
            and (
                (own_st["h50"] > own_st["h130"] > own_st["s50"])
                or ((own_st["h50"] > own_st["s50"] >= own_st["h130"]) and (opp_st["h130"] >= opp_st["s50"] >= opp_st["h50"]))
            )
        )

        eligible.append({
            "idea": idea, "fy": idea["fy"], "main_sym": main_sym, "p0": p0, "q0": q0,
            "avg_ext": avg_ext, "dist": dist, "breach_ist": breach_ist,
            "ser": opt_series(main_sym), "t0": t0, "t1": t1,
            "confirm_1": confirm_1, "theta_chop": theta_chop, "pat_ab": pat_ab,
        })

    def eval_idea(x: dict, mech_exit: bool = False, be_arm: float | None = None, cat_sl: float | None = None, no_avg: bool = False, risk_mode: str | None = None) -> float:
        s, p0, t0, t1, b_ist = x["ser"], x["p0"], x["t0"], x["t1"], x["breach_ist"]
        if risk_mode == "old50k":
            rpl = min(0.9 * p0, 0.5 * x["dist"]) * 65.0
            qty = max(1, int(50000.0 // max(1.0, rpl))) * 65.0
        elif risk_mode == "new50k":
            rpl = max(0.5 * x["dist"], 0.5 * p0) * 65.0
            qty = max(1, int(50000.0 // max(1.0, rpl))) * 65.0
        else:
            qty = x["q0"] if no_avg else None

        if not s:
            return x["idea"]["actual_pnl"] if qty is None else (x["avg_ext"] - p0) * qty
        start_s = floor15_str(t0)
        end_s = min(b_ist, floor15_str(t1)) if b_ist else floor15_str(t1)
        ix = [i for i, st in enumerate(s["ist"]) if start_s <= st <= end_s]
        if not ix:
            return x["idea"]["actual_pnl"] if qty is None else (x["avg_ext"] - p0) * qty

        peak = p0
        be_on = False
        exit_ist = None
        exit_px = None
        for i in ix[1:]:
            o_, h_, l_, cl_ = s["o"][i], s["h"][i], s["l"][i], s["c"][i]
            eff_sl = (cat_sl * p0) if cat_sl is not None else None
            if be_on:
                eff_sl = max(eff_sl, p0) if eff_sl is not None else p0
            if eff_sl is not None and l_ <= eff_sl:
                exit_ist, exit_px = s["ist"][i], (o_ if o_ < eff_sl else eff_sl)
                break
            peak = max(peak, h_)
            if be_arm is not None and peak >= be_arm * p0:
                be_on = True
            if mech_exit and peak >= 1.60 * p0 and s["h50"][i] is not None and cl_ < s["h50"][i]:
                exit_ist, exit_px = s["ist"][i], cl_
                break

        if exit_ist is None and b_ist is not None:
            exit_ist = b_ist
            j = bisect.bisect_right(s["ist"], b_ist) - 1
            exit_px = s["c"][j] if j >= 0 else x["avg_ext"]

        if qty is not None:
            px_out = exit_px if exit_px is not None else x["avg_ext"]
            return (px_out - p0) * qty

        if exit_ist is None:
            return x["idea"]["actual_pnl"]
        b_dt = datetime.strptime(exit_ist, "%Y-%m-%d %H:%M")
        pos: dict[str, float] = defaultdict(float)
        pnl = 0.0
        for e in x["idea"]["events"]:
            if e["dt"] <= b_dt and e["oid"] != "EXPIRY_SETTLE":
                if e["side"] == "BUY":
                    pnl -= e["val"]
                    pos[e["sym"]] += e["qty"]
                else:
                    pnl += e["val"]
                    pos[e["sym"]] -= e["qty"]
        for sym, q in pos.items():
            if abs(q) < 1e-6:
                continue
            ss = opt_series(sym)
            if not ss:
                return x["idea"]["actual_pnl"]
            j = bisect.bisect_right(ss["ist"], exit_ist) - 1
            px_ = exit_px if (sym == x["main_sym"] and exit_px is not None) else (ss["c"][j] if j >= 0 else 0.0)
            pnl += q * px_
        return pnl

    def run_step(lbl: str, subset: list[dict], **kw) -> None:
        by_yr: dict[str, list[float]] = defaultdict(list)
        all_v = []
        for x in subset:
            v = eval_idea(x, **kw)
            by_yr[x["fy"]].append(v)
            all_v.append(v)
        n = len(all_v)
        tot = sum(all_v)
        w = sum(1 for v in all_v if v > 0)
        gw = sum(v for v in all_v if v > 0)
        gl = -sum(v for v in all_v if v < 0)
        cum = pk = dd = 0.0
        for v in all_v:
            cum += v
            pk = max(pk, cum)
            dd = max(dd, pk - cum)
        worst = min(all_v) if all_v else 0.0
        print(
            f"  {lbl:44s} | n={n:3d} | WR={100*w/max(1,n):4.1f}% | PF={gw/max(1,gl):4.2f} | "
            f"3Y={tot:+10,.0f} | DD={dd:8,.0f} | Worst={worst:+9,.0f} | "
            f"FY24:{sum(by_yr['FY24-25']):+8,.0f} FY25:{sum(by_yr['FY25-26']):+8,.0f} FY26:{sum(by_yr['FY26-27']):+9,.0f}"
        )

    print(f"Grouped NIFTY naked-buy ideas: {len(ideas)} | Eligible v1 ideas (Rule 1 + Rule 3 100..350pt): {len(eligible)}")
    print("\n=== 1. WATERFALL: CLOSING ALL 5 GAPS ONE BY ONE (Gross, 3 Years FYERS + Zerodha) ===")
    run_step("0. Baseline v1 (your lots, discretionary R8)", eligible)
    run_step("1. + Gap1: Auto exit (HMA50 @ +60%)", eligible, mech_exit=True)
    run_step("1b. + Gap1: Auto exit (+BE@+20% + HMA50@60)", eligible, mech_exit=True, be_arm=1.20)
    run_step("2. + Gap2: + Resting -40% Catastrophe SL", eligible, mech_exit=True, cat_sl=0.60)
    run_step("3. + Gap4: + No Avg Down (Rule 4b, 1st qty)", eligible, mech_exit=True, cat_sl=0.60, no_avg=True)
    run_step("4. + Gap5: + >=1 Opt Leg Confirms (in chop)", [x for x in eligible if x["confirm_1"]], mech_exit=True, cat_sl=0.60, no_avg=True)

    print("\n=== 2. GAP 3: RISK SIZING COMPARISON (Fixed ₹50k Risk/Idea) ===")
    run_step("3A. Step 2 w/ OLD ₹50k min(0.9p, 0.5d)", eligible, mech_exit=True, cat_sl=0.60, risk_mode="old50k")
    run_step("3B. Step 2 w/ NEW ₹50k max(0.5d, 0.5p)", eligible, mech_exit=True, cat_sl=0.60, risk_mode="new50k")
    run_step("4A. Step 4 w/ OLD ₹50k min(0.9p, 0.5d)", [x for x in eligible if x["confirm_1"]], mech_exit=True, cat_sl=0.60, risk_mode="old50k")
    run_step("4B. Step 4 w/ NEW ₹50k max(0.5d, 0.5p)", [x for x in eligible if x["confirm_1"]], mech_exit=True, cat_sl=0.60, risk_mode="new50k")

    print("\n=== 3. THETA-CHOP BAN & OPTION GEOMETRY ON V1 (NEW ₹50k True Risk, -50% Cat SL, HMA50@+60%) ===")
    run_step("All v1 eligible (V1-A baseline)", eligible, mech_exit=True, cat_sl=0.50, risk_mode="new50k")
    run_step("v1 inside Theta-Chop (Both H130<=S50)", [x for x in eligible if x["theta_chop"]], mech_exit=True, cat_sl=0.50, risk_mode="new50k")
    run_step("v1 inside Pattern A + B (Active/Flip)", [x for x in eligible if x["pat_ab"]], mech_exit=True, cat_sl=0.50, risk_mode="new50k")
    run_step("v1 banning Theta-Chop (Upgrade!)", [x for x in eligible if not x["theta_chop"]], mech_exit=True, cat_sl=0.50, risk_mode="new50k")


if __name__ == "__main__":
    main()
