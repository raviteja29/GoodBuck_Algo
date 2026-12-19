#!/usr/bin/env python3
"""
Build data/oos2024.db: a copy of render.db whose option_trades_300w holds the Dec 2023 - Dec 2024 trades
(queue trades 1-50, renumbered 1001-1050), priced from GoCharting 15m closes with the same strike rules
as the audited trades: sell 50 OTM = round((NIFTY +/- 50) / 50) x 50, buy = sell +/- 300, Opp = sell -/+ 50
of the other type, expiry from the queue. Entry = close of the entry bar; exit = close of the last bar at or
before the exit time (capped at expiry 15:15). Then:
  python3 audit_strategy4_idea_bc.py --db ../data/oos2024.db --trades 1001-1050 [--no-short-between] [--lot-size 65]
"""
import datetime as dt
import json
import shutil
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE.parent / "data"
M1 = "123456789OND"
M3 = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]


def main() -> None:
    src, dst = DATA / "render.db", DATA / "oos2024.db"
    shutil.copyfile(src, dst)
    conn = sqlite3.connect(dst)
    have = {r[0] for r in conn.execute("SELECT DISTINCT symbol FROM gocharting_option_bars")}
    q = json.loads((HERE / "trades_300w_queue.json").read_text())
    exps = sorted({t["expiry_date"] for t in q})
    trades = [t for t in q if t["entry_ist"] < "2024-12-16"]

    def sym(exp, k, ty):
        d = dt.date.fromisoformat(exp)
        for n in (f"NSE:NIFTY{d.year % 100:02d}{M1[d.month - 1]}{d.day:02d}{k}{ty}", f"NSE:NIFTY{d.year % 100:02d}{M3[d.month - 1]}{k}{ty}"):
            if n in have:
                return n
        return None

    def close(s, ist, exact):
        if exact:
            r = conn.execute("SELECT close FROM gocharting_option_bars WHERE symbol=? AND ist=?", (s, ist)).fetchone()
        else:
            r = conn.execute("SELECT close FROM gocharting_option_bars WHERE symbol=? AND ist<=? AND substr(ist,12,5) BETWEEN '09:15' AND '15:15' "
                             "ORDER BY ist DESC LIMIT 1", (s, ist)).fetchone()
        return r[0] if r else None

    conn.execute("DELETE FROM option_trades_300w")
    ok, miss = 0, []
    for t in trades:
        px, short = t["nifty_entry_px"], t["side"] == "short"
        k = int(round((px + 50) / 50) * 50) if short else int(round((px - 50) / 50) * 50)
        b, o = (k + 300, k + 50) if short else (k - 300, k - 50)
        ty, oty = ("CE", "PE") if short else ("PE", "CE")
        exp = t["expiry_date"]
        ss, bs, os_ = sym(exp, k, ty), sym(exp, b, ty), sym(exp, o, oty)
        x_ist = min(t["exit_ist"], f"{exp} 15:15")
        vals = None
        if ss and bs and os_:
            vals = [close(ss, t["entry_ist"], True), close(bs, t["entry_ist"], True), close(os_, t["entry_ist"], True),
                    close(ss, x_ist, False), close(bs, x_ist, False), close(os_, x_ist, False)]
        if not vals or None in vals:
            miss.append((t["trade_no"], t["entry_ist"], ss, bs, os_, vals))
            continue
        se, be, oe, sx, bx, ox = vals
        cred, deb = round(se - be, 2), round(sx - bx, 2)
        conn.execute("""INSERT INTO option_trades_300w (trade_no, entry_ist, exit_ist, expiry_date, side, setup_key, exit_reason,
            nifty_entry_px, nifty_exit_px, sell_symbol, buy_symbol, opp_symbol, sell_strike, buy_strike, opp_strike, option_type, opp_type,
            sell_entry_c, buy_entry_c, opp_entry_c, sell_exit_c, buy_exit_c, opp_exit_c, actual_net_credit, actual_exit_debit, actual_spread_pnl, source)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                     (1000 + t["trade_no"], t["entry_ist"], x_ist, exp, t["side"], t["setup_key"], t["exit_reason"], px, t["nifty_exit_px"],
                      ss, bs, os_, k, b, o, ty, oty, se, be, oe, sx, bx, ox, cred, deb, round(cred - deb, 2), "oos2024_build"))
        ok += 1
    conn.commit()
    print(f"{dst}: {ok} trades priced, {len(miss)} not priced")
    for m in miss:
        print("  not priced:", m)


if __name__ == "__main__":
    sys.exit(main())
