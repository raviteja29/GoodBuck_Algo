import sqlite3, statistics
from datetime import datetime
from analyze_3month_300w import load_series, bar_ind

conn = sqlite3.connect("/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db")
conn.row_factory = sqlite3.Row
rows = [dict(r) for r in conn.execute("SELECT * FROM option_trades_300w WHERE trade_no BETWEEN 2 AND 102 ORDER BY trade_no")]
gift = load_series(conn, 291849)

for r in rows:
    gi = bar_ind(gift, r["entry_ist"])
    g_btw = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
    r["short_btw"] = (r["side"] == "short" and g_btw)
    r["is_0915"] = r["entry_ist"].endswith("09:15")
    t1 = datetime.strptime(r["entry_ist"], "%Y-%m-%d %H:%M")
    t2 = datetime.strptime(r["exit_ist"], "%Y-%m-%d %H:%M")
    r["hrs"] = (t2 - t1).total_seconds() / 3600.0
    r["pct_cr"] = 100.0 * r["actual_spread_pnl"] / r["actual_net_credit"] if r["actual_net_credit"] else 0.0


def grp(title, key_fn, sub=rows):
    print(f"\n=== {title} (n={len(sub)}) ===")
    buckets = {}
    for r in sub:
        buckets.setdefault(key_fn(r), []).append(r)
    for k, items in sorted(buckets.items()):
        pnls = [x["actual_spread_pnl"] for x in items]
        w = [p for p in pnls if p > 0]
        net = sum(pnls)
        mean_p = statistics.mean(pnls)
        med_p = statistics.median(pnls)
        mean_cr = statistics.mean(x["actual_net_credit"] for x in items)
        mean_pct = statistics.mean(x["pct_cr"] for x in items)
        mean_h = statistics.mean(x["hrs"] for x in items)
        print(f"  {str(k):14s} | n={len(items):2d} | W={len(w):2d} ({100*len(w)/len(items):5.1f}%) | Net={net:+8.2f} | Mean={mean_p:+6.2f} | Med={med_p:+6.2f} | AvgCr={mean_cr:5.1f} ({mean_pct:+5.1f}%) | AvgHrs={mean_h:5.1f}h")


grp("By Exit Reason (All 98)", lambda r: r["exit_reason"])
grp("By Side (All 98)", lambda r: r["side"])
grp("By Entry Hour (All 98)", lambda r: "09:15 gap" if r["is_0915"] else ("09:30-11:30" if r["entry_ist"][11:] <= "11:30" else ("11:45-13:45" if r["entry_ist"][11:] <= "13:45" else "14:00-15:15")))
grp("Reversals Detail (Short-Btw vs Clean)", lambda r: "Short-Btw" if r["short_btw"] else ("09:15 gap" if r["is_0915"] else "Clean"), [r for r in rows if r["exit_reason"] == "reversal"])
grp("Target Trades by Hold Duration", lambda r: "< 4h (fast)" if r["hrs"] < 4 else ("4h-24h" if r["hrs"] < 24 else ">= 24h"), [r for r in rows if r["exit_reason"] == "target"])

print("\n=== All Reversal Trades (detail) ===")
for r in rows:
    if r["exit_reason"] == "reversal":
        print(f"  #{r['trade_no']:3d} {r['entry_ist']} -> {r['exit_ist']} ({r['hrs']:4.1f}h) | {r['side']:5s} | Cr={r['actual_net_credit']:5.1f} PnL={r['actual_spread_pnl']:+6.2f} | 09:15={r['is_0915']} short_btw={r['short_btw']}")
