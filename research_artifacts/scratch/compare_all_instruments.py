import sqlite3, statistics
from analyze_3month_300w import load_series, bar_ind

conn = sqlite3.connect("/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db")
conn.row_factory = sqlite3.Row
rows = [dict(r) for r in conn.execute("SELECT * FROM option_trades_300w WHERE trade_no BETWEEN 2 AND 102 ORDER BY trade_no")]
gift = load_series(conn, 291849)
LOT = 65

for r in rows:
    gi = bar_ind(gift, r["entry_ist"])
    g_btw = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
    r["is_flt"] = not (r["side"] == "short" and g_btw) and not r["entry_ist"].endswith("09:15")
    r["opp_skew_bad"] = (r["opp_entry_c"] / r["sell_entry_c"]) >= 2.2 if (r["sell_entry_c"] and r["opp_entry_c"]) else False
    r["is_flt3"] = r["is_flt"] and not r["opp_skew_bad"]
    # 4 instruments (real prices from option_trades_300w):
    r["fut_pnl"] = round((r["nifty_exit_px"] - r["nifty_entry_px"]) * (1 if r["side"] == "long" else -1), 2)
    r["naked_sell_pnl"] = round(r["sell_entry_c"] - r["sell_exit_c"], 2)
    r["spread_300w_pnl"] = r["actual_spread_pnl"]
    r["naked_buy_opp_pnl"] = round(r["opp_exit_c"] - r["opp_entry_c"], 2)


def show_table(title, sub):
    print(f"\n=== {title} (n={len(sub)}, Lot={LOT}) ===")
    strats = [
        ("1. NIFTY Futures / Index (1x)", "fut_pnl"),
        ("2. Naked 50-OTM Option Sell", "naked_sell_pnl"),
        ("3. 300w Credit Spread (50 OTM)", "spread_300w_pnl"),
        ("4. Naked Option Buy (Opp leg)", "naked_buy_opp_pnl"),
    ]
    for name, key in strats:
        pnls = [r[key] for r in sub]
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
        ret_dd = net / dd if dd else float("inf")
        worst = min(pnls)
        best = max(pnls)
        print(
            f"  {name:32s} | W={len(w):2d}/{len(sub):2d} ({100*len(w)/len(sub):5.1f}%) | "
            f"Net={net:+8.1f} (Rs {net*LOT:+9,.0f}) | PF={pf:4.2f} | DD={dd:6.1f} (Rs {dd*LOT:7,.0f}) | "
            f"Ret/DD={ret_dd:4.1f}x | Worst={worst:+7.1f} Best={best:+7.1f}"
        )


show_table("ALL 98 TRADES (Baseline)", rows)
show_table("FILTERED 57 TRADES (Skip 09:15 + Skip Short-Btw)", [r for r in rows if r["is_flt"]])
show_table("FILTERED 41 TRADES (+ Opp < 2.2x Sell)", [r for r in rows if r["is_flt3"]])
