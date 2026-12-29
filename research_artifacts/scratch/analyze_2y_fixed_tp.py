import sqlite3
from analyze_3month_300w import load_series, bar_ind

DB_PATH = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
LOT = 65

conn = sqlite3.connect(DB_PATH)
conn.row_factory = sqlite3.Row

bar_cnt = conn.execute("SELECT count(*), count(DISTINCT symbol) FROM gocharting_option_bars").fetchone()
print(f"gocharting_option_bars: {bar_cnt[0]:,} bars across {bar_cnt[1]} distinct option symbols")

rows = [dict(r) for r in conn.execute("SELECT * FROM option_trades_300w WHERE trade_no BETWEEN 2 AND 102 ORDER BY trade_no")]
gift = load_series(conn, 291849)

# Check bar coverage per trade between entry_ist and exit_ist
bars_by_sym = {}
for r in conn.execute("SELECT symbol, ist, close FROM gocharting_option_bars ORDER BY symbol, ts_ms"):
    bars_by_sym.setdefault(r["symbol"], []).append((r["ist"], r["close"]))

trade_paths = []
missing_path = []
for r in rows:
    s_bars = bars_by_sym.get(r["sell_symbol"], [])
    b_bars = bars_by_sym.get(r["buy_symbol"], [])
    b_map = dict(b_bars)
    cr = r["actual_net_credit"]
    path = []
    for ist, sc in s_bars:
        if r["entry_ist"] <= ist <= r["exit_ist"] and ist in b_map:
            path.append((ist, round(cr - (sc - b_map[ist]), 2)))
    # Also check expiry hold path up to expiry_date 15:15
    exp_end = f"{r['expiry_date']} 15:15"
    exp_path = []
    for ist, sc in s_bars:
        if r["entry_ist"] <= ist <= exp_end and ist in b_map:
            exp_path.append((ist, round(cr - (sc - b_map[ist]), 2)))

    if not path:
        missing_path.append(r["trade_no"])
    gi = bar_ind(gift, r["entry_ist"])
    g_btw = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
    is_flt = not (r["side"] == "short" and g_btw) and not r["entry_ist"].endswith("09:15")
    trade_paths.append({
        **r,
        "path": path,
        "exp_path": exp_path,
        "is_flt": is_flt,
        "mfe": max((p[1] for p in path), default=r["actual_spread_pnl"]),
        "mae": min((p[1] for p in path), default=r["actual_spread_pnl"]),
    })

print(f"Trades with bar-by-bar intermediate path: {len(rows) - len(missing_path)} / {len(rows)} (missing: {missing_path})")
avg_bars = sum(len(t["path"]) for t in trade_paths) / len(trade_paths)
print(f"Average 15m bars tracked per trade (entry->exit): {avg_bars:.1f}")


def eval_tp(subset, label, tp_rs_list):
    print(f"\n=== {label} (n={len(subset)}, Lot={LOT}) ===")
    # Baseline signal exit
    def summarize(name, pnls):
        n = len(pnls)
        w = [p for p in pnls if p > 0]
        l = [p for p in pnls if p <= 0]
        net = sum(pnls)
        gp = sum(w)
        gl = abs(sum(l))
        pf = gp / gl if gl else float("inf")
        eq = pk = dd = 0.0
        for p in pnls:
            eq += p
            pk = max(pk, eq)
            dd = max(dd, pk - eq)
        print(f"  {name:34s} | W/L={len(w):2d}/{len(l):2d} ({100*len(w)/n:5.1f}%) | Net={net:+8.2f} (Rs {net*LOT:+9,.0f}) | PF={pf:5.2f} | DD={dd:6.2f} (Rs {dd*LOT:7,.0f})")

    summarize("Signal Exit (actual)", [t["actual_spread_pnl"] for t in subset])
    for rs in tp_rs_list:
        pts_tp = rs / LOT
        pnls = []
        for t in subset:
            hit = None
            for _, upnl in t["path"]:
                if upnl >= pts_tp:
                    hit = pts_tp
                    break
            pnls.append(hit if hit is not None else t["actual_spread_pnl"])
        summarize(f"Fixed TP >= Rs {rs:,} ({pts_tp:.1f} pts)", pnls)

    # Also test: Hold until expiry ONLY if not stopped out? (Signal exit on stop/reversal, hold winners to expiry!)
    # Check using exp_path for target trades!
    exp_hold_pnls = []
    for t in subset:
        if t["exit_reason"] == "target" and t["exp_path"]:
            exp_hold_pnls.append(t["exp_path"][-1][1])
        else:
            exp_hold_pnls.append(t["actual_spread_pnl"])
    summarize("Hold Fib-Target Winners to Expiry", exp_hold_pnls)


eval_tp(trade_paths, "2-Year Baseline", [1500, 2000, 2500, 3000, 3250, 4000])
eval_tp([t for t in trade_paths if t["is_flt"]], "2-Year Filtered (Skip Short-Btw + Skip 09:15)", [1500, 2000, 2500, 3000, 3250, 4000])
