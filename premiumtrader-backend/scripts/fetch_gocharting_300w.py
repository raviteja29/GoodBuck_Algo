#!/usr/bin/env python3
"""
Fetch real historical NIFTY 50 300w credit-spread prices from GoCharting using
Playwright (connected to your logged-in Chrome via CDP, or a persistent Chrome
profile where you log in once) and store them in render.db -> option_trades_300w.

Usage:
  # Option A: Launch persistent Chrome (log into GoCharting once, then press Enter)
  python3 fetch_gocharting_300w.py --limit 5

  # Option B: Attach to an already-open Chrome started with --remote-debugging-port=9222
  python3 fetch_gocharting_300w.py --cdp http://127.0.0.1:9222 --limit 152

  # Add open/high/low to the stored 15m bars (gocharting_option_bars); closes are left unchanged
  /usr/bin/python3 fetch_gocharting_300w.py --bars-ohlc --no-prompt [--symbol NSE:NIFTY26D0125700PE] [--limit 5]

Running locally uses zero LLM / model quota and resumes automatically from
the last saved trade_no in render.db.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sqlite3
import sys
import time
import zlib
from pathlib import Path
from typing import Any, Optional

from playwright.sync_api import Page, sync_playwright

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = ROOT / "data" / "render.db"
DEFAULT_QUEUE = ROOT / "scripts" / "trades_300w_queue.json"
DEFAULT_PROFILE = Path.home() / ".goodbuck_gocharting_profile"

MONTH_1CH = {
    1: "1", 2: "2", 3: "3", 4: "4", 5: "5", 6: "6",
    7: "7", 8: "8", 9: "9", 10: "O", 11: "N", 12: "D",
}
MONTH_3CH = {
    1: "JAN", 2: "FEB", 3: "MAR", 4: "APR", 5: "MAY", 6: "JUN",
    7: "JUL", 8: "AUG", 9: "SEP", 10: "OCT", 11: "NOV", 12: "DEC",
}

OHLC_RE = re.compile(
    r"(NSE:[^\s]+)\s+\([^)]+\)\s+O:\s*([\d.]+)\s+H:\s*([\d.]+)\s+L:\s*([\d.]+)\s+C:\s*([\d.]+)"
)


def compute_wma(values: list[float], period: int, end_idx: int) -> Optional[float]:
    if end_idx + 1 < period:
        return None
    wsum = period * (period + 1) / 2.0
    acc = 0.0
    w = 1
    for i in range(end_idx - period + 1, end_idx + 1):
        acc += values[i] * w
        w += 1
    return acc / wsum


def compute_hma_series(closes: list[float], period: int) -> list[Optional[float]]:
    """Exact match to strategy/indicators.js computeHMASeries."""
    half = period // 2
    sqrt_p = max(1, int(period ** 0.5))
    diff_series: list[Optional[float]] = [None] * len(closes)
    valid_diffs: list[float] = []
    valid_cnt = [0] * len(closes)
    for i in range(len(closes)):
        full = compute_wma(closes, period, i)
        hv = compute_wma(closes, half, i)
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
        val = compute_wma(valid_diffs, sqrt_p, valid_cnt[i] - 1)
        out[i] = round(val, 2) if val is not None else None
    return out


def compute_sma_series(closes: list[float], period: int) -> list[Optional[float]]:
    out: list[Optional[float]] = [None] * len(closes)
    for i in range(period - 1, len(closes)):
        out[i] = round(sum(closes[i - period + 1 : i + 1]) / period, 2)
    return out


NEW_COLUMNS = {
    "opp_symbol": "TEXT",
    "opp_strike": "INTEGER",
    "opp_type": "TEXT",
    "sell_entry_hma50": "REAL",
    "sell_entry_hma130": "REAL",
    "sell_entry_sma50": "REAL",
    "buy_entry_hma50": "REAL",
    "buy_entry_hma130": "REAL",
    "buy_entry_sma50": "REAL",
    "opp_entry_c": "REAL",
    "opp_entry_hma50": "REAL",
    "opp_entry_hma130": "REAL",
    "opp_entry_sma50": "REAL",
    "sell_exit_hma50": "REAL",
    "sell_exit_hma130": "REAL",
    "sell_exit_sma50": "REAL",
    "buy_exit_hma50": "REAL",
    "buy_exit_hma130": "REAL",
    "buy_exit_sma50": "REAL",
    "opp_exit_c": "REAL",
    "opp_exit_hma50": "REAL",
    "opp_exit_hma130": "REAL",
    "opp_exit_sma50": "REAL",
}


def init_db(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS option_trades_300w (
            trade_no INTEGER PRIMARY KEY,
            entry_ist TEXT NOT NULL,
            exit_ist TEXT NOT NULL,
            expiry_date TEXT NOT NULL,
            side TEXT NOT NULL,
            setup_key TEXT,
            exit_reason TEXT,
            nifty_entry_px REAL,
            nifty_exit_px REAL,
            sell_symbol TEXT,
            buy_symbol TEXT,
            sell_strike INTEGER,
            buy_strike INTEGER,
            option_type TEXT,
            sell_entry_c REAL,
            buy_entry_c REAL,
            sell_exit_c REAL,
            buy_exit_c REAL,
            actual_net_credit REAL,
            actual_exit_debit REAL,
            actual_spread_pnl REAL,
            source TEXT DEFAULT 'gocharting_playwright',
            updated_at TEXT DEFAULT (datetime('now'))
        )
        """
    )
    existing = {r[1] for r in conn.execute("PRAGMA table_info(option_trades_300w)").fetchall()}
    for col, col_type in NEW_COLUMNS.items():
        if col not in existing:
            conn.execute(f"ALTER TABLE option_trades_300w ADD COLUMN {col} {col_type}")
    conn.commit()


def candidate_queries(expiry_date: str, strike: int, opt_type: str) -> list[str]:
    """Generate GoCharting NSE option search patterns across 2023-2026 formats."""
    d = dt.date.fromisoformat(expiry_date)
    yy = f"{d.year % 100:02d}"
    dd = f"{d.day:02d}"
    m1 = MONTH_1CH[d.month]
    m3 = MONTH_3CH[d.month]
    mm = f"{d.month:02d}"
    # Examples seen in GoCharting: NIFTY2631723550CE, NIFTY25N1825850CE, NIFTY26D0125800CE, NIFTY24DEC24500CE
    return [
        f"NIFTY{yy}{m1}{dd}{strike}{opt_type}",
        f"NIFTY{yy}{mm}{dd}{strike}{opt_type}",
        f"NIFTY{yy}{m3}{strike}{opt_type}",
        f"NIFTY {d.day} {m3}",
    ]


def resolve_symbol(page: Page, expiry_date: str, strike: int, opt_type: str, cache: dict[str, str], known_sell_sym: Optional[str] = None, known_sell_strike: Optional[int] = None) -> Optional[str]:
    key = f"{expiry_date}:{strike}:{opt_type}"
    if key in cache:
        return cache[key]

    # Fast path: if we already know the sell symbol for the same expiry (e.g. from option_pilot_100w), swap the strike!
    if known_sell_sym and known_sell_strike is not None:
        old_tail = f"{known_sell_strike}{opt_type}"
        new_tail = f"{strike}{opt_type}"
        if old_tail in known_sell_sym:
            derived = known_sell_sym.replace(old_tail, new_tail, 1)
            cache[key] = derived
            return derived

    for q in candidate_queries(expiry_date, strike, opt_type):
        try:
            data = page.evaluate(
                """async (q) => {
                    const r = await fetch(`/api/instruments/search?q=${encodeURIComponent(q)}`, { credentials: 'include' });
                    if (!r.ok) return null;
                    return await r.json();
                }""",
                q,
            )
        except Exception:
            data = None
        if not isinstance(data, (list, dict)):
            continue
        raw_items = data if isinstance(data, list) else (data.get("results") or data.get("data") or data.get("payload"))
        items = raw_items if isinstance(raw_items, list) else []
        for it in items:
            if not isinstance(it, dict):
                continue
            sym = str(it.get("symbol") or it.get("ticker") or it.get("name") or "")
            exch = str(it.get("exchange") or "")
            full = sym if sym.startswith("NSE:") else (f"NSE:{sym}" if exch == "NSE" or sym.startswith("NIFTY") else sym)
            if f"{strike}{opt_type}" in full.upper() and "NIFTY" in full.upper() and "BANK" not in full.upper() and "FIN" not in full.upper():
                cache[key] = full
                return full
    # Fallback: use standard NSE weekly symbol format if search returned nothing
    d = dt.date.fromisoformat(expiry_date)
    fallback = f"NSE:NIFTY{d.year % 100:02d}{MONTH_1CH[d.month]}{d.day:02d}{strike}{opt_type}"
    cache[key] = fallback
    return fallback


def goto_datetime(page: Page, ist_str: str, debug: bool = False) -> bool:
    """Open GoTo... modal and jump chart to YYYY-MM-DD HH:MM IST."""
    dt_obj = dt.datetime.strptime(ist_str[:16], "%Y-%m-%d %H:%M")
    mm = f"{dt_obj.month:02d}"
    dd = f"{dt_obj.day:02d}"
    yyyy = f"{dt_obj.year:04d}"
    hh12 = dt_obj.strftime("%I")
    minute = dt_obj.strftime("%M")
    ampm = dt_obj.strftime("%p")

    btn = page.locator('button:has-text("GoTo")').first
    btn.wait_for(state="visible", timeout=20000)
    btn.click(timeout=10000)
    page.wait_for_timeout(400)

    # Navigate calendar month/year in #github-modal (V2 ignores typing into month/day/year alone)
    if page.locator("#github-modal button").count() >= 6:
        if debug:
            print(f"  [goto {ist_str}] branch=#github-modal", file=sys.stderr)
        target_label = dt_obj.strftime("%B %Y")
        for _ in range(48):
            cur_label = (page.locator("#github-modal button").nth(3).inner_text() or "").strip()
            if cur_label == target_label:
                break
            cur_dt = dt.datetime.strptime(cur_label, "%B %Y")
            cur_ym = cur_dt.year * 12 + cur_dt.month
            tgt_ym = dt_obj.year * 12 + dt_obj.month
            diff = tgt_ym - cur_ym
            if diff <= -12:
                page.locator("#github-modal button").nth(1).click()  # « prev year
            elif diff < 0:
                page.locator("#github-modal button").nth(2).click()  # ‹ prev month
            elif diff >= 12:
                page.locator("#github-modal button").nth(5).click()  # » next year
            else:
                page.locator("#github-modal button").nth(4).click()  # › next month
            page.wait_for_timeout(120)

        day_str = str(dt_obj.day)
        pick_last = dt_obj.day >= 15
        for _ in range(3):
            page.evaluate(
                """([dayStr, pickLast]) => {
                    const btns = [...document.querySelectorAll('#github-modal button')];
                    const grid = btns.slice(6, -1).filter(b => b.innerText.trim() === dayStr);
                    const tgt = pickLast ? grid[grid.length - 1] : grid[0];
                    if (tgt) tgt.click();
                }""",
                [day_str, pick_last],
            )
            page.wait_for_timeout(200)
            y_val = page.locator('input[name="year"]').first.input_value()
            m_val = page.locator('input[name="month"]').first.input_value()
            d_val = page.locator('input[name="day"]').first.input_value()
            if y_val == str(dt_obj.year) and m_val == str(dt_obj.month) and d_val == day_str:
                break

        page.locator('input[name="hour12"]').first.fill(hh12)
        page.locator('input[name="minute"]').first.fill(minute)
        ampm_sel = page.locator('select[name="amPm"], select[name="ampm"], select:has(option:text-is("AM"))')
        if ampm_sel.count() > 0:
            ampm_sel.first.select_option(ampm.lower())
        if debug:
            yv = page.locator('input[name="year"]').first.input_value()
            mv = page.locator('input[name="month"]').first.input_value()
            dv = page.locator('input[name="day"]').first.input_value()
            hv = page.locator('input[name="hour12"]').first.input_value()
            minv = page.locator('input[name="minute"]').first.input_value()
            print(
                f"  [goto {ist_str}] inputs=({yv}-{mv}-{dv} {hv}:{minv} ampm_cnt={ampm_sel.count()})",
                file=sys.stderr,
            )
    else:
        spins = page.locator('[role="spinbutton"]')
        count = spins.count()
        if debug:
            print(f"  [goto {ist_str}] branch=spinbutton count={count}", file=sys.stderr)
        if count >= 5:
            vals = [mm, dd, yyyy, hh12, minute]
            for idx, val in enumerate(vals):
                sp = spins.nth(idx)
                sp.click()
                page.wait_for_timeout(120)
                page.keyboard.press("Meta+a")
                page.keyboard.type(val, delay=50)
                page.wait_for_timeout(150)
            if count >= 6:
                sp_ampm = spins.nth(5)
                sp_ampm.click()
                page.wait_for_timeout(100)
                page.keyboard.type(ampm[0], delay=50)
                page.wait_for_timeout(120)
        else:
            return False

    before_txt = page.evaluate("() => document.body.innerText") or ""
    apply_btn = page.locator('#github-modal button:has-text("Apply"), button:text-is("Apply")')
    if debug:
        print(f"  [goto {ist_str}] apply_cnt={apply_btn.count()}", file=sys.stderr)
    if apply_btn.count() > 0:
        apply_btn.first.click()
    else:
        page.keyboard.press("Enter")
    # Wait for modal to close AND chart data to settle
    page.wait_for_timeout(1800)
    return True


def read_ohlc_headers(page: Page, expected_syms: list[str]) -> dict[str, dict[str, float]]:
    """Parse OHLC header values directly after GoTo (GoTo already places the crosshair on target bar)."""
    out: dict[str, dict[str, float]] = {}

    buttons = page.locator("button")
    for i in range(buttons.count()):
        try:
            txt = buttons.nth(i).inner_text(timeout=150) or ""
            aria = buttons.nth(i).get_attribute("aria-label") or ""
            for candidate in (aria, txt):
                m = OHLC_RE.search(candidate)
                if m:
                    sym = m.group(1)
                    out[sym] = {
                        "o": float(m.group(2)),
                        "h": float(m.group(3)),
                        "l": float(m.group(4)),
                        "c": float(m.group(5)),
                    }
        except Exception:
            continue

    # V2 fallback: parse OHLC legend lines from visible DOM text if button aria-labels weren't present
    if len(out) < len(expected_syms):
        body_txt = page.evaluate("() => document.body.innerText") or ""
        ohlc_any = re.findall(r"O\s*:?\s*([\d.]+)\s+H\s*:?\s*([\d.]+)\s+L\s*:?\s*([\d.]+)\s+C\s*:?\s*([\d.]+)", body_txt)
        for idx, sym in enumerate(expected_syms):
            if sym not in out and idx < len(ohlc_any):
                o, h, l, c = ohlc_any[idx]
                out[sym] = {"o": float(o), "h": float(h), "l": float(l), "c": float(c)}
    return out


def ensure_15m(page: Page) -> None:
    try:
        # Wait for chart GoTo button to appear before touching interval
        page.locator('button:has-text("GoTo")').first.wait_for(state="visible", timeout=20000)
        btn = page.get_by_role("button", name="15m", exact=True)
        if btn.count() > 0:
            btn.first.click()
            page.wait_for_timeout(500)
            return
        # Terminal V2 (Dec 2026): the toolbar shows the current interval (e.g. "30m"); click it, then pick 15m.
        for cur in ("30m", "1m", "3m", "5m", "10m", "45m", "1h", "2h", "4h", "1D"):
            cur_btn = page.locator(f'button:text-is("{cur}")')
            if cur_btn.count() > 0 and cur_btn.first.is_visible():
                cur_btn.first.click()
                page.wait_for_timeout(500)
                opt = page.locator('button:text-is("15m")')
                if opt.count() > 0:
                    opt.first.click()
                    page.wait_for_timeout(800)
                    return
                break
        # V2 interval dropdown fallback
        sel = page.locator("#interval-selector-btn")
        if sel.count() > 0 and "15m" not in (sel.first.inner_text() or ""):
            sel.first.click()
            page.wait_for_timeout(300)
            opt = page.get_by_text("15m", exact=True)
            if opt.count() > 0:
                opt.first.click()
                page.wait_for_timeout(500)
    except Exception:
        pass


def normalize_trade(raw: dict[str, Any], otm_50: bool = False) -> dict[str, Any]:
    """Support both trades_300w_queue.json and layer1_2y_schedule.json schemas."""
    if "no" in raw and "trade_no" not in raw:
        sell_sym = raw["sellSymbol"]
        buy_sym = raw["buySymbol"]
        opp_sym = raw["oppSymbol"]
        opt_type = "CE" if sell_sym.endswith("CE") else "PE"
        opp_type = "PE" if opt_type == "CE" else "CE"
        m_sell = re.search(r"(\d{5})(CE|PE)$", sell_sym)
        m_buy = re.search(r"(\d{5})(CE|PE)$", buy_sym)
        m_opp = re.search(r"(\d{5})(CE|PE)$", opp_sym)
        return {
            "trade_no": raw["no"],
            "entry_ist": raw["entryTs"],
            "exit_ist": raw["exitTs"],
            "expiry_date": raw["expiry"],
            "side": raw["side"],
            "setup_key": raw.get("setup"),
            "exit_reason": raw.get("exitReason"),
            "nifty_entry_px": raw.get("niftyEntry"),
            "nifty_exit_px": raw.get("niftyExit"),
            "option_type": opt_type,
            "opp_type": opp_type,
            "sell_strike": int(m_sell.group(1)) if m_sell else None,
            "buy_strike": int(m_buy.group(1)) if m_buy else None,
            "opp_strike": int(m_opp.group(1)) if m_opp else None,
            "known_sell_symbol": sell_sym,
            "known_buy_symbol": buy_sym,
            "known_opp_symbol": opp_sym,
            "known_sell_entry_c": None,
            "known_sell_exit_c": None,
        }

    t = dict(raw)
    opt_type = t["option_type"]
    opp_type = "PE" if opt_type == "CE" else "CE"
    sell_k = int(t["sell_strike"])
    buy_k = int(t["buy_strike"])
    if otm_50:
        px = t.get("nifty_entry_px")
        if px is not None:
            sell_k = int(round((px + 50) / 50) * 50) if t["side"] == "short" else int(round((px - 50) / 50) * 50)
        else:
            sell_k = sell_k + 50 if t["side"] == "short" else sell_k - 50
        buy_k = sell_k + 300 if t["side"] == "short" else sell_k - 300
        t["known_sell_entry_c"] = None
        t["known_sell_exit_c"] = None
    opp_k = sell_k + 50 if t["side"] == "short" else sell_k - 50
    t["sell_strike"] = sell_k
    t["buy_strike"] = buy_k
    t["opp_strike"] = opp_k
    t["opp_type"] = opp_type
    return t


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
    """Minimal protobuf wire parser returning (field_no, wire_type, value)."""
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


def decode_tsv2_bars(raw: bytes) -> list[tuple[int, float]]:
    """Decode GoCharting TS/V2 binary WebSocket frames into (ts_ms, close) pairs."""
    return [(ts, c) for ts, _o, _h, _l, c in decode_tsv2_ohlc(raw)]


def decode_tsv2_ohlc(raw: bytes) -> list[tuple[int, Optional[float], Optional[float], Optional[float], float]]:
    """Decode GoCharting TS/V2 frames into (ts_ms, open, high, low, close).
    Bar message: field 1 = minute offset from the day start, fields 2/3/4/5 = open/high/low/close x 100."""
    if b"TS/V2" not in raw:
        return []
    # Root protobuf begins right at field 1 timezone string (e.g. \x0a\x0cAsia/Kolkata)
    tz_idx = raw.find(b"Asia/Kolkata")
    if tz_idx < 2:
        return []
    start = tz_idx - 2
    bars: list[tuple[int, Optional[float], Optional[float], Optional[float], float]] = []
    try:
        root_fields = _parse_proto(raw[start:])
        for fno, wt, val in root_fields:
            if fno != 4 or wt != 2:
                continue
            for dfno, dwt, dval in _parse_proto(val):
                if dfno != 2 or dwt != 2:
                    continue
                day_start_ms: Optional[int] = None
                for bfno, bwt, bval in _parse_proto(dval):
                    if bfno == 2 and bwt == 2:
                        try:
                            ts_str = bval.decode("utf-8")
                            day_start_ms = int(dt.datetime.fromisoformat(ts_str).timestamp() * 1000)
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


def extract_bars_from_payload(payload: Any) -> list[tuple[int, float]]:
    """Extract sorted (ts_ms, close) pairs from a GoCharting chart-data JSON response."""
    bars: list[tuple[int, float]] = []
    if isinstance(payload, list) and len(payload) >= 5:
        for r in payload:
            if isinstance(r, (list, tuple)) and len(r) >= 5 and isinstance(r[0], (int, float)):
                ts_ms = int(r[0] * 1000) if float(r[0]) < 1e12 else int(r[0])
                bars.append((ts_ms, float(r[4])))
            elif isinstance(r, dict) and ("close" in r or "c" in r):
                ts_v = r.get("t") or r.get("ts") or r.get("time") or r.get("timestamp")
                c_v = r.get("c") if "c" in r else r.get("close")
                if ts_v is not None and c_v is not None:
                    ts_ms = int(ts_v * 1000) if isinstance(ts_v, (int, float)) and float(ts_v) < 1e12 else int(ts_v)
                    bars.append((ts_ms, float(c_v)))
        return sorted(bars, key=lambda x: x[0])
    if not isinstance(payload, dict):
        return bars
    candidates = [payload]
    for k in ("data", "payload", "result"):
        if isinstance(payload.get(k), dict):
            candidates.append(payload[k])
    for obj in candidates:
        t_arr = obj.get("t") or obj.get("time") or obj.get("timestamps")
        c_arr = obj.get("c") or obj.get("close") or obj.get("closes")
        if isinstance(t_arr, list) and isinstance(c_arr, list) and len(t_arr) == len(c_arr) and len(c_arr) >= 5:
            for ts_v, c_v in zip(t_arr, c_arr):
                if ts_v is None or c_v is None:
                    continue
                ts_ms = int(ts_v * 1000) if float(ts_v) < 1e12 else int(ts_v)
                bars.append((ts_ms, float(c_v)))
            return sorted(bars, key=lambda x: x[0])
        rows = obj.get("candles") or obj.get("bars") or obj.get("ohlc")
        if isinstance(rows, list) and len(rows) >= 5:
            for r in rows:
                if isinstance(r, dict) and ("close" in r or "c" in r):
                    ts_v = r.get("t") or r.get("ts") or r.get("time") or r.get("timestamp")
                    c_v = r.get("c") if "c" in r else r.get("close")
                    if ts_v is None or c_v is None:
                        continue
                    ts_ms = int(ts_v * 1000) if isinstance(ts_v, (int, float)) and float(ts_v) < 1e12 else int(ts_v)
                    bars.append((ts_ms, float(c_v)))
                elif isinstance(r, (list, tuple)) and len(r) >= 5:
                    ts_v, c_v = r[0], r[4]
                    ts_ms = int(ts_v * 1000) if float(ts_v) < 1e12 else int(ts_v)
                    bars.append((ts_ms, float(c_v)))
            if bars:
                return sorted(bars, key=lambda x: x[0])
    return bars


def lookup_bar_indicators(bars: list[tuple[int, float]], target_ist: str) -> dict[str, Optional[float]]:
    if not bars:
        return {"c": None, "hma50": None, "hma130": None, "sma50": None}
    ist_tz = dt.timezone(dt.timedelta(hours=5, minutes=30))
    target_ms = int(dt.datetime.strptime(target_ist[:16], "%Y-%m-%d %H:%M").replace(tzinfo=ist_tz).timestamp() * 1000)
    best_i = None
    best_diff = 3600_001
    for i, (ts_ms, _) in enumerate(bars):
        diff = abs(ts_ms - target_ms)
        if diff < best_diff:
            best_diff = diff
            best_i = i
    if best_i is None:
        return {"c": None, "hma50": None, "hma130": None, "sma50": None}
    closes = [b[1] for b in bars]
    h50 = compute_hma_series(closes, 50)
    h130 = compute_hma_series(closes, 130)
    s50 = compute_sma_series(closes, 50)
    return {"c": closes[best_i], "hma50": h50[best_i], "hma130": h130[best_i], "sma50": s50[best_i]}


def fetch_trade(page: Page, trade: dict[str, Any], sym_cache: dict[str, str], use_known_sell: bool, fetch_opp: bool = True, debug: bool = False) -> dict[str, Any]:
    exp = trade["expiry_date"]
    otype = trade["option_type"]
    opp_type = trade["opp_type"]
    buy_sym = trade.get("known_buy_symbol") or resolve_symbol(
        page, exp, trade["buy_strike"], otype, sym_cache,
        known_sell_sym=trade.get("known_sell_symbol"),
        known_sell_strike=trade.get("sell_strike"),
    )
    if not buy_sym:
        raise RuntimeError(f"Could not resolve buy symbol for {exp} {trade['buy_strike']}{otype}")

    have_sell = use_known_sell and trade.get("known_sell_symbol") and trade.get("known_sell_entry_c") is not None and trade.get("known_sell_exit_c") is not None
    sell_sym = trade.get("known_sell_symbol") or resolve_symbol(page, exp, trade["sell_strike"], otype, sym_cache)
    if not sell_sym:
        raise RuntimeError(f"Could not resolve sell symbol for {exp} {trade['sell_strike']}{otype}")

    opp_sym = None
    if fetch_opp and trade.get("opp_strike") is not None:
        opp_sym = trade.get("known_opp_symbol") or resolve_symbol(
            page, exp, trade["opp_strike"], opp_type, sym_cache,
            known_sell_sym=sell_sym.replace(f"{trade['sell_strike']}{otype}", f"{trade['opp_strike']}{opp_type}") if f"{trade['sell_strike']}{otype}" in sell_sym else None,
            known_sell_strike=trade["opp_strike"],
        )

    def fetch_single_leg(sym: str) -> tuple[dict[str, Optional[float]], dict[str, Optional[float]]]:
        bar_map: dict[int, float] = {}
        seen_urls: list[str] = []
        ws_msgs: list[str] = []

        def merge_bars(new_bars: list[tuple[int, float]]) -> None:
            for ts_ms, c_val in new_bars:
                bar_map[ts_ms] = c_val

        def on_resp(resp):
            try:
                u = resp.url
                if "/assets/" in u or any(u.endswith(ext) for ext in (".js", ".css", ".png", ".svg", ".woff2")):
                    return
                if resp.status == 200:
                    seen_urls.append(f"{resp.headers.get('content-type','?')[:20]} {u[:120]}")
                    ctype = resp.headers.get("content-type", "")
                    if "json" in ctype or "text/plain" in ctype:
                        merge_bars(extract_bars_from_payload(resp.json()))
            except Exception:
                pass

        def on_ws(ws):
            ws_msgs.append(f"WS:{ws.url[:100]}")

            def on_frame(payload):
                raw_b = payload if isinstance(payload, bytes) else None
                if raw_b and len(raw_b) >= 2 and raw_b[0] == 0x78 and raw_b[1] in (0x01, 0x5E, 0x9C, 0xDA):
                    try:
                        raw_b = zlib.decompress(raw_b)
                    except Exception:
                        pass
                if raw_b and b"TS/V2" in raw_b:
                    merge_bars(decode_tsv2_bars(raw_b))
                    return
                s = raw_b.decode("utf-8", "replace") if raw_b is not None else str(payload)
                if "TS/V2" in s:
                    merge_bars(decode_tsv2_bars(s.encode("latin-1", "replace")))
                    return
                if s.startswith("PONG") or s.startswith("Welcome"):
                    return
                if "EXCHANGE_STATUS_V2" in s and len(s) < 500:
                    return
                if len(ws_msgs) < 12:
                    ws_msgs.append(f"FRAME(len={len(s)}):{s[:160]}")

            ws.on("framereceived", on_frame)

        page.on("response", on_resp)
        page.on("websocket", on_ws)
        try:
            url = f"https://gocharting.com/terminal?ticker={sym}&layout=1"
            page.goto(url, wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(2800)
            ensure_15m(page)
            page.wait_for_timeout(800)
            if not goto_datetime(page, trade["entry_ist"], debug=debug):
                raise RuntimeError(f"GoTo entry modal failed for {sym}")
            e_bars = read_ohlc_headers(page, [sym])
            if not goto_datetime(page, trade["exit_ist"], debug=debug):
                raise RuntimeError(f"GoTo exit modal failed for {sym}")
            x_bars = read_ohlc_headers(page, [sym])
            if debug:
                print(f"  [ohlc {sym}] entry={e_bars.get(sym)} exit={x_bars.get(sym)}", file=sys.stderr)
        finally:
            page.remove_listener("response", on_resp)
            page.remove_listener("websocket", on_ws)

        captured_bars = sorted(bar_map.items(), key=lambda x: x[0])
        ind_in = lookup_bar_indicators(captured_bars, trade["entry_ist"])
        ind_out = lookup_bar_indicators(captured_bars, trade["exit_ist"])
        if debug:
            print(f"  [bars {sym}] total={len(captured_bars)} ind_in={ind_in} ind_out={ind_out}", file=sys.stderr)
        if not captured_bars:
            print(f"  [warn] {sym}: 0 bars parsed. API URLs={seen_urls[:5]} | WS={ws_msgs[:4]}", file=sys.stderr)
        c_in = ind_in["c"] if ind_in["c"] is not None else e_bars.get(sym, {}).get("c")
        c_out = ind_out["c"] if ind_out["c"] is not None else x_bars.get(sym, {}).get("c")
        if ind_in["c"] is None and ind_out["c"] is None and trade["entry_ist"] != trade["exit_ist"] and e_bars.get(sym) == x_bars.get(sym):
            raise RuntimeError(f"No 15m data for {sym} at {trade['entry_ist']} (past GoCharting retention?)")
        if c_in is None or c_out is None:
            raise RuntimeError(f"Missing OHLC close(s) for {sym}: in={c_in}, out={c_out}")
        ind_in["c"] = c_in
        ind_out["c"] = c_out
        return ind_in, ind_out

    buy_in, buy_out = fetch_single_leg(buy_sym)
    if have_sell:
        sell_in = {"c": float(trade["known_sell_entry_c"]), "hma50": None, "hma130": None, "sma50": None}
        sell_out = {"c": float(trade["known_sell_exit_c"]), "hma50": None, "hma130": None, "sma50": None}
    else:
        sell_in, sell_out = fetch_single_leg(sell_sym)

    if opp_sym:
        opp_in, opp_out = fetch_single_leg(opp_sym)
    else:
        opp_in = {"c": None, "hma50": None, "hma130": None, "sma50": None}
        opp_out = {"c": None, "hma50": None, "hma130": None, "sma50": None}

    net_credit = round(sell_in["c"] - buy_in["c"], 2)
    exit_debit = round(sell_out["c"] - buy_out["c"], 2)
    spread_pnl = round(net_credit - exit_debit, 2)

    return {
        "trade_no": trade["trade_no"],
        "entry_ist": trade["entry_ist"],
        "exit_ist": trade["exit_ist"],
        "expiry_date": exp,
        "side": trade["side"],
        "setup_key": trade.get("setup_key"),
        "exit_reason": trade.get("exit_reason"),
        "nifty_entry_px": trade["nifty_entry_px"],
        "nifty_exit_px": trade["nifty_exit_px"],
        "sell_symbol": sell_sym,
        "buy_symbol": buy_sym,
        "opp_symbol": opp_sym,
        "sell_strike": trade["sell_strike"],
        "buy_strike": trade["buy_strike"],
        "opp_strike": trade.get("opp_strike"),
        "option_type": otype,
        "opp_type": opp_type,
        "sell_entry_c": sell_in["c"],
        "sell_entry_hma50": sell_in["hma50"],
        "sell_entry_hma130": sell_in["hma130"],
        "sell_entry_sma50": sell_in["sma50"],
        "buy_entry_c": buy_in["c"],
        "buy_entry_hma50": buy_in["hma50"],
        "buy_entry_hma130": buy_in["hma130"],
        "buy_entry_sma50": buy_in["sma50"],
        "opp_entry_c": opp_in["c"],
        "opp_entry_hma50": opp_in["hma50"],
        "opp_entry_hma130": opp_in["hma130"],
        "opp_entry_sma50": opp_in["sma50"],
        "sell_exit_c": sell_out["c"],
        "sell_exit_hma50": sell_out["hma50"],
        "sell_exit_hma130": sell_out["hma130"],
        "sell_exit_sma50": sell_out["sma50"],
        "buy_exit_c": buy_out["c"],
        "buy_exit_hma50": buy_out["hma50"],
        "buy_exit_hma130": buy_out["hma130"],
        "buy_exit_sma50": buy_out["sma50"],
        "opp_exit_c": opp_out["c"],
        "opp_exit_hma50": opp_out["hma50"],
        "opp_exit_hma130": opp_out["hma130"],
        "opp_exit_sma50": opp_out["sma50"],
        "actual_net_credit": net_credit,
        "actual_exit_debit": exit_debit,
        "actual_spread_pnl": spread_pnl,
    }


def dismiss_popups(page: Page) -> None:
    """Close GoCharting's login / what's-new popups that cover the chart (historical data loads without login)."""
    for label in ("Dismiss", "Later"):
        try:
            loc = page.get_by_text(label, exact=True)
            if loc.count() > 0 and loc.first.is_visible():
                loc.first.click(timeout=2000)
                page.wait_for_timeout(300)
        except Exception:
            pass


def fetch_symbol_ohlc(page: Page, sym: str, debug: bool = False) -> dict[int, tuple]:
    """Open `sym` on a 15m chart and return {ts_ms: (open, high, low, close)} decoded from the TS/V2 stream.
    Terminal V2 streams the whole contract history at 15m on load; the "All" range button is clicked as a backstop."""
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
        page.goto(f"https://gocharting.com/terminal?ticker={sym}&layout=1", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(3000)
        dismiss_popups(page)
        ensure_15m(page)
        page.wait_for_timeout(2500)
        try:
            page.locator('button:text-is("All")').last.click(timeout=3000)
            page.wait_for_timeout(2500)
        except Exception:
            pass
    finally:
        page.remove_listener("websocket", on_ws)
    if debug:
        print(f"  [{sym}] streamed {len(bar_map)} bars", file=sys.stderr)
    return bar_map


def run_bars_ohlc(page: Page, conn: sqlite3.Connection, args) -> int:
    """--bars-ohlc: add open/high/low to the existing gocharting_option_bars rows (closes are kept as they are)."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(gocharting_option_bars)").fetchall()}
    for col in ("open", "high", "low"):
        if col not in cols:
            conn.execute(f"ALTER TABLE gocharting_option_bars ADD COLUMN {col} REAL")
    conn.commit()
    q = "SELECT symbol, MIN(ist), MAX(ist), COUNT(*), SUM(high IS NULL) FROM gocharting_option_bars GROUP BY symbol ORDER BY MIN(ist)"
    syms = [r for r in conn.execute(q).fetchall() if args.force or r[4] > 0]
    if args.symbol:
        syms = [r for r in syms if r[0] == args.symbol]
    if args.limit > 0:
        syms = syms[: args.limit]
    print(f"Symbols needing OHLC: {len(syms)}")
    ok = fail = 0
    for sym, first, last, n, missing in syms:
        try:
            bar_map = fetch_symbol_ohlc(page, sym, debug=args.debug)
            rows = conn.execute("SELECT ts_ms, close FROM gocharting_option_bars WHERE symbol = ?", (sym,)).fetchall()
            upd, miss, close_diff = 0, 0, 0
            for ts_ms, close in rows:
                b = bar_map.get(ts_ms)
                if not b or None in b[:3]:
                    miss += 1
                    continue
                if abs(b[3] - close) > 0.051:
                    close_diff += 1  # stored close disagrees: leave this bar's OHLC empty rather than mix two sources
                    continue
                if not (b[1] >= max(b[0], b[3]) - 1e-9 and b[2] <= min(b[0], b[3]) + 1e-9):
                    miss += 1
                    continue
                conn.execute("UPDATE gocharting_option_bars SET open = ?, high = ?, low = ?, close = close WHERE symbol = ? AND ts_ms = ?",
                             (b[0], b[1], b[2], sym, ts_ms))
                upd += 1
            conn.commit()
            print(f"[{'OK' if miss == 0 and close_diff == 0 else 'PART'}] {sym}: streamed {len(bar_map)}, updated {upd}/{n}, "
                  f"missing {miss}, close mismatches {close_diff}", flush=True)
            ok += 1
        except Exception as exc:
            fail += 1
            print(f"[FAIL] {sym}: {exc}", file=sys.stderr)
        time.sleep(0.5)
    print(f"Finished OHLC run: ok={ok}, fail={fail}")
    return 0


def run_add_symbols(page: Page, conn: sqlite3.Connection, args) -> int:
    """--add-symbols FILE (JSON list of NSE:NIFTY... names): fetch each contract's full 15m OHLC history and insert it
    into gocharting_option_bars. For a monthly expiry GoCharting may use either NIFTY26FEB25700PE or NIFTY2622425700PE,
    so a name with no bars is retried in the other form when the JSON gives it as "name|alternative"."""
    ist_tz = dt.timezone(dt.timedelta(hours=5, minutes=30))
    have = {r[0] for r in conn.execute("SELECT DISTINCT symbol FROM gocharting_option_bars")}
    items = json.loads(Path(args.add_symbols).read_text())
    if args.limit > 0:
        items = items[: args.limit]
    ok = empty = 0
    for item in items:
        names = item.split("|")
        if any(n in have for n in names):
            continue
        got, used = {}, None
        for name in names:
            try:
                got = fetch_symbol_ohlc(page, name, debug=args.debug)
            except Exception as exc:
                print(f"[FAIL] {name}: {exc}", file=sys.stderr)
                got = {}
            if got:
                used = name
                break
        if not got:
            empty += 1
            print(f"[NONE] {item}: no bars", flush=True)
            continue
        rows = [(used, ts, dt.datetime.fromtimestamp(ts / 1000, ist_tz).strftime("%Y-%m-%d %H:%M"), b[3], b[0], b[1], b[2])
                for ts, b in got.items() if b[3] is not None]
        conn.executemany("INSERT OR IGNORE INTO gocharting_option_bars (symbol, ts_ms, ist, close, open, high, low) VALUES (?,?,?,?,?,?,?)", rows)
        conn.commit()
        have.add(used)
        ok += 1
        print(f"[ADD] {used}: {len(rows)} bars", flush=True)
        time.sleep(0.5)
    print(f"Finished add run: added={ok}, empty={empty}")
    return 0


def resolve_cdp_url(cdp_arg: str) -> str:
    """Resolve Chrome 136+ DevToolsActivePort ws:// URL if an http://127.0.0.1:PORT URL is passed."""
    if cdp_arg.startswith("ws://") or cdp_arg.startswith("wss://"):
        return cdp_arg
    active_port = Path.home() / "Library" / "Application Support" / "Google" / "Chrome" / "DevToolsActivePort"
    if cdp_arg == "auto" or (cdp_arg.startswith("http://127.0.0.1:") and active_port.exists()):
        lines = [ln.strip() for ln in active_port.read_text().splitlines() if ln.strip()]
        if len(lines) >= 2:
            return f"ws://127.0.0.1:{lines[0]}{lines[1]}"
    return cdp_arg


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--queue", default=str(DEFAULT_QUEUE))
    ap.add_argument("--cdp", default=None, help="Existing Chrome CDP endpoint, e.g. auto or http://127.0.0.1:9222")
    ap.add_argument("--profile", default=str(DEFAULT_PROFILE))
    ap.add_argument("--limit", type=int, default=0, help="Max new trades to fetch this run (0 = all)")
    ap.add_argument("--trade-no", type=int, default=0, help="Fetch only this specific trade_no (for testing)")
    ap.add_argument("--min-trade-no", type=int, default=1, help="Skip trades before this trade_no")
    ap.add_argument("--no-prompt", action="store_true", help="Do not wait for Enter prompt before starting")
    ap.add_argument("--headless", action="store_true", help="Run headless (only works if already logged in)")
    ap.add_argument("--no-known-sell", action="store_true", help="Re-fetch sell leg even if in option_pilot_100w")
    ap.add_argument("--otm-50", action="store_true", help="Shift ATM strikes in queue to 50 OTM (Layer 1 >25 delta)")
    ap.add_argument("--no-opp", action="store_true", help="Skip opposite strike fetch")
    ap.add_argument("--from-date", default=None, help="Only process trades with entry_ist >= YYYY-MM-DD")
    ap.add_argument("--force", action="store_true", help="Re-fetch even if already in DB")
    ap.add_argument("--debug", action="store_true", help="Print GoTo and network diagnostics")
    ap.add_argument("--bars-ohlc", action="store_true", help="Add open/high/low to existing gocharting_option_bars rows")
    ap.add_argument("--add-symbols", default=None, help="JSON list of option symbols to fetch and add to gocharting_option_bars")
    ap.add_argument("--symbol", default=None, help="With --bars-ohlc: only this symbol, e.g. NSE:NIFTY26D0125700PE")
    args = ap.parse_args()

    raw_queue: list[dict[str, Any]] = json.loads(Path(args.queue).read_text())
    queue = [normalize_trade(t, otm_50=args.otm_50) for t in raw_queue]
    if args.from_date:
        queue = [t for t in queue if t["entry_ist"][:10] >= args.from_date]
    conn = sqlite3.connect(args.db)
    init_db(conn)
    if args.bars_ohlc or args.add_symbols:
        with sync_playwright() as p:
            if args.cdp:
                browser = p.chromium.connect_over_cdp(resolve_cdp_url(args.cdp))
                page = browser.contexts[0].new_page()
            else:
                ctx = p.chromium.launch_persistent_context(user_data_dir=args.profile, channel="chrome", headless=args.headless,
                                                           viewport={"width": 1440, "height": 900})
                page = ctx.pages[0] if ctx.pages else ctx.new_page()
                page.goto("https://gocharting.com/terminal", wait_until="domcontentloaded")
                page.wait_for_timeout(2000)
                if not args.no_prompt:
                    input("Log into GoCharting in the opened Chrome window (if needed), then press Enter to start...")
            rc = run_add_symbols(page, conn, args) if args.add_symbols else run_bars_ohlc(page, conn, args)
            if args.cdp:
                page.close()
            else:
                ctx.close()
        return rc
    if args.force:
        done = set()
    elif args.no_opp:
        done = {r[0] for r in conn.execute("SELECT trade_no FROM option_trades_300w").fetchall()}
    else:
        done = {r[0] for r in conn.execute("SELECT trade_no FROM option_trades_300w WHERE opp_entry_c IS NOT NULL").fetchall()}
    if args.trade_no > 0:
        todo = [t for t in queue if t["trade_no"] == args.trade_no]
    else:
        todo = [t for t in queue if t["trade_no"] not in done and t["trade_no"] >= args.min_trade_no]
    if args.limit > 0:
        todo = todo[: args.limit]
    print(f"Queue={len(queue)} | Already complete in DB={len(done)} | To fetch now={len(todo)}")
    if not todo:
        return 0

    sym_cache: dict[str, str] = {}
    with sync_playwright() as p:
        if args.cdp:
            ws_url = resolve_cdp_url(args.cdp)
            browser = p.chromium.connect_over_cdp(ws_url)
            ctx = browser.contexts[0]
            page = ctx.new_page()
        else:
            ctx = p.chromium.launch_persistent_context(
                user_data_dir=args.profile,
                channel="chrome",
                headless=args.headless,
                viewport={"width": 1440, "height": 900},
            )
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            page.goto("https://gocharting.com/terminal", wait_until="domcontentloaded")
            page.wait_for_timeout(2000)
            if not args.no_prompt:
                input("Log into GoCharting in the opened Chrome window (if needed), then press Enter to start...")

        ok = 0
        fail = 0
        for t in todo:
            try:
                row = fetch_trade(page, t, sym_cache, use_known_sell=not args.no_known_sell, fetch_opp=not args.no_opp, debug=args.debug)
                conn.execute(
                    """
                    INSERT OR REPLACE INTO option_trades_300w (
                        trade_no, entry_ist, exit_ist, expiry_date, side, setup_key, exit_reason,
                        nifty_entry_px, nifty_exit_px, sell_symbol, buy_symbol, opp_symbol,
                        sell_strike, buy_strike, opp_strike, option_type, opp_type,
                        sell_entry_c, sell_entry_hma50, sell_entry_hma130, sell_entry_sma50,
                        buy_entry_c, buy_entry_hma50, buy_entry_hma130, buy_entry_sma50,
                        opp_entry_c, opp_entry_hma50, opp_entry_hma130, opp_entry_sma50,
                        sell_exit_c, sell_exit_hma50, sell_exit_hma130, sell_exit_sma50,
                        buy_exit_c, buy_exit_hma50, buy_exit_hma130, buy_exit_sma50,
                        opp_exit_c, opp_exit_hma50, opp_exit_hma130, opp_exit_sma50,
                        actual_net_credit, actual_exit_debit, actual_spread_pnl
                    ) VALUES (
                        :trade_no, :entry_ist, :exit_ist, :expiry_date, :side, :setup_key, :exit_reason,
                        :nifty_entry_px, :nifty_exit_px, :sell_symbol, :buy_symbol, :opp_symbol,
                        :sell_strike, :buy_strike, :opp_strike, :option_type, :opp_type,
                        :sell_entry_c, :sell_entry_hma50, :sell_entry_hma130, :sell_entry_sma50,
                        :buy_entry_c, :buy_entry_hma50, :buy_entry_hma130, :buy_entry_sma50,
                        :opp_entry_c, :opp_entry_hma50, :opp_entry_hma130, :opp_entry_sma50,
                        :sell_exit_c, :sell_exit_hma50, :sell_exit_hma130, :sell_exit_sma50,
                        :buy_exit_c, :buy_exit_hma50, :buy_exit_hma130, :buy_exit_sma50,
                        :opp_exit_c, :opp_exit_hma50, :opp_exit_hma130, :opp_exit_sma50,
                        :actual_net_credit, :actual_exit_debit, :actual_spread_pnl
                    )
                    """,
                    row,
                )
                conn.commit()
                ok += 1
                print(
                    f"[OK #{row['trade_no']}] {row['entry_ist']} -> {row['exit_ist']} | "
                    f"{row['sell_symbol']} / {row['buy_symbol']} | cred={row['actual_net_credit']} pnl={row['actual_spread_pnl']}"
                )
            except Exception as exc:
                fail += 1
                print(f"[FAIL #{t['trade_no']}] {t['entry_ist']}: {exc}", file=sys.stderr)
            time.sleep(0.5)

        print(f"Finished run: ok={ok}, fail={fail}")
        if args.cdp:
            page.close()
        else:
            ctx.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
