import sqlite3, statistics
from datetime import datetime
from analyze_3month_300w import load_series, bar_ind

conn = sqlite3.connect("/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db")
conn.row_factory = sqlite3.Row
rows = [dict(r) for r in conn.execute("SELECT * FROM option_trades_300w WHERE trade_no BETWEEN 2 AND 102 ORDER BY trade_no")]
gift = load_series(conn, 291849)
nifty = load_series(conn, 256265)

# Identify flip entries (entry_ist == previous trade's exit_ist)
prev_exit = None
for r in rows:
    r["is_flip"] = (prev_exit == r["entry_ist"])
    prev_exit = r["exit_ist"]
    d_in = datetime.strptime(r["entry_ist"][:10], "%Y-%m-%d").date()
    d_exp = datetime.strptime(r["expiry_date"], "%Y-%m-%d").date()
    r["dte"] = (d_exp - d_in).days
    t1 = datetime.strptime(r["entry_ist"], "%Y-%m-%d %H:%M")
    t2 = datetime.strptime(r["exit_ist"], "%Y-%m-%d %H:%M")
    r["hrs"] = (t2 - t1).total_seconds() / 3600.0
    r["is_0915"] = r["entry_ist"].endswith("09:15")
    r["exit_0915"] = r["exit_ist"].endswith("09:15")
    r["hedge_ratio"] = r["buy_entry_c"] / r["sell_entry_c"] if r["sell_entry_c"] else 0
    r["opp_ratio"] = r["opp_entry_c"] / r["sell_entry_c"] if (r["sell_entry_c"] and r["opp_entry_c"]) else 0
    gi = bar_ind(gift, r["entry_ist"])
    ni = bar_ind(nifty, r["entry_ist"])
    r["g_btw"] = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
    r["short_btw"] = (r["side"] == "short" and r["g_btw"])
    # NIFTY overnight gap at 09:15
    idx_n = nifty["idx_by_ist"].get(r["entry_ist"])
    r["nifty_gap"] = (nifty["rows"][idx_n][1] - nifty["rows"][idx_n - 1][4]) if (idx_n and idx_n > 0) else 0.0
    r["nifty_move"] = (r["nifty_exit_px"] - r["nifty_entry_px"]) * (1 if r["side"] == "long" else -1)


def report(title, key_fn, sub=rows):
    print(f"\n=== {title} (n={len(sub)}) ===")
    b = {}
    for r in sub:
        b.setdefault(key_fn(r), []).append(r)
    for k, items in sorted(b.items(), key=lambda kv: str(kv[0])):
        pnls = [x["actual_spread_pnl"] for x in items]
        w = [p for p in pnls if p > 0]
        l = [p for p in pnls if p <= 0]
        gp = sum(w)
        gl = abs(sum(l))
        pf = gp / gl if gl else float("inf")
        print(f"  {str(k):22s} | n={len(items):2d} | W={len(w):2d} ({100*len(w)/len(items):5.1f}%) | Net={sum(pnls):+8.2f} | Mean={statistics.mean(pnls):+6.2f} | PF={pf:5.2f} | AvgCr={statistics.mean(x['actual_net_credit'] for x in items):5.1f}")


report("1. First Signal vs SL Flip", lambda r: "SL Flip" if r["is_flip"] else "First Touch")
report("2. Days to Expiry (DTE)", lambda r: f"DTE {r['dte']}d" if r["dte"] <= 6 else "DTE >=7d")
report("2b. DTE Bucket (0-1 vs 2-3 vs 4+)", lambda r: "0-1 DTE (exp/prev)" if r["dte"] <= 1 else ("2-3 DTE (mid-wk)" if r["dte"] <= 3 else "4+ DTE (early)"))
report("3. Hedge Cost Ratio (Buy/Sell)", lambda r: "<0.25 (far OTM)" if r["hedge_ratio"] < 0.25 else ("0.25-0.38" if r["hedge_ratio"] < 0.38 else ">=0.38 (expensive)"))
report("4. Opp/Sell Price Ratio (Skew)", lambda r: "Opp < 1.3x Sell" if r["opp_ratio"] < 1.3 else ("1.3x - 2.2x" if r["opp_ratio"] < 2.2 else ">= 2.2x Sell"))
report("5. Trade # in Same Expiry Week", lambda r: "1st in week" if r["_wk_seq"] == 1 else ("2nd in week" if r["_wk_seq"] == 2 else "3rd+ in week")) if False else None

# Compute sequence within expiry_date
wk_cnt = {}
for r in rows:
    wk_cnt[r["expiry_date"]] = wk_cnt.get(r["expiry_date"], 0) + 1
    r["_wk_seq"] = wk_cnt[r["expiry_date"]]

report("5. Trade Sequence in Expiry Week", lambda r: "1st trade in wk" if r["_wk_seq"] == 1 else ("2nd trade in wk" if r["_wk_seq"] == 2 else "3rd+ trade in wk"))
report("6. Stops: Gap 09:15 Exit vs Intraday Stop", lambda r: "09:15 Gap Exit" if r["exit_0915"] else "Intraday Stop", [r for r in rows if r["exit_reason"] == "stop"])

# Check how often SL flip wins AFTER a stop!
flip_pairs = []
for i in range(1, len(rows)):
    if rows[i]["is_flip"] and rows[i - 1]["exit_reason"] == "stop":
        flip_pairs.append((rows[i - 1]["actual_spread_pnl"], rows[i]["actual_spread_pnl"], rows[i - 1]["entry_ist"], rows[i]["side"]))
print(f"\n=== SL Flip Pair Economics (Stop -> Immediate Flip, n={len(flip_pairs)}) ===")
print(f"  Stop legs net: {sum(x[0] for x in flip_pairs):+.2f} | Flip legs net: {sum(x[1] for x in flip_pairs):+.2f} ({sum(1 for x in flip_pairs if x[1]>0)}/{len(flip_pairs)} wins) | Combined pair net: {sum(x[0]+x[1] for x in flip_pairs):+.2f}")
