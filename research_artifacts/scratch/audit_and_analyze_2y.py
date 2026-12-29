import sqlite3, json
from pathlib import Path
from analyze_3month_300w import load_series, bar_ind

DB_PATH = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
SCHED_PATH = Path("/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch/layer1_2y_schedule.json")

conn = sqlite3.connect(DB_PATH)
conn.row_factory = sqlite3.Row
sched = json.loads(SCHED_PATH.read_text())
sched_by_no = {x["no"]: x for x in sched}

rows = [dict(r) for r in conn.execute("SELECT * FROM option_trades_300w ORDER BY trade_no")]
print(f"DB option_trades_300w rows: {len(rows)} / {len(sched)}")
saved_nos = {r["trade_no"] for r in rows}
missing = [x["no"] for x in sched if x["no"] not in saved_nos]
print(f"Missing trade_nos ({len(missing)}): {missing}")
for m in missing:
    x = sched_by_no[m]
    print(f"  MISSING #{m}: {x['entryTs']} -> {x['exitTs']} | {x['sellSymbol']} / {x['buySymbol']}")

# Audit data quality: null HMAs, null opp, zero-delta entry==exit
null_hma = [r["trade_no"] for r in rows if r["sell_entry_hma50"] is None or r["sell_entry_hma130"] is None]
null_opp = [r["trade_no"] for r in rows if r["opp_entry_c"] is None or r["opp_entry_hma50"] is None]
zero_pnl = [r["trade_no"] for r in rows if r["actual_spread_pnl"] == 0 and r["sell_entry_c"] == r["sell_exit_c"]]
print(f"Rows missing sell HMA50/130 ({len(null_hma)}): {null_hma[:15]}")
print(f"Rows missing opp c/HMA50 ({len(null_opp)}): {null_opp[:15]}")
print(f"Rows with entry==exit & pnl==0 ({len(zero_pnl)}): {zero_pnl}")

# Exclude #1 if it's the bad Dec 2024 row (entry==exit & null_hma)
valid = [r for r in rows if not (r["trade_no"] in zero_pnl and r["sell_entry_hma50"] is None)]
print(f"\nClean valid trades for 2Y analysis: {len(valid)} (date range: {valid[0]['entry_ist']} .. {valid[-1]['entry_ist']})")

gift = load_series(conn, 291849)
nifty = load_series(conn, 256265)

enriched = []
for r in valid:
    ts = r["entry_ist"]
    gi = bar_ind(gift, ts)
    ni = bar_ind(nifty, ts)
    sh50, sh130 = r["sell_entry_hma50"], r["sell_entry_hma130"]
    oh50, oh130 = r["opp_entry_hma50"], r["opp_entry_hma130"]
    sell_ok = (sh50 is not None and sh130 is not None and sh50 < sh130)
    opp_ok = (oh50 is not None and oh130 is not None and oh50 > oh130)
    g_align = bool(gi and ((r["side"] == "long" and gi["sma50"] < gi["hma130"]) or (r["side"] == "short" and gi["sma50"] > gi["hma130"])))
    g_btw = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
    n_align = bool(ni and ((r["side"] == "long" and ni["hma50"] > ni["hma130"]) or (r["side"] == "short" and ni["hma50"] < ni["hma130"])))
    enriched.append({
        **r,
        "sell_ok": sell_ok,
        "opp_ok": opp_ok,
        "opt_any": sell_ok or opp_ok,
        "opt_both": sell_ok and opp_ok,
        "both_bad": (sh50 is not None and oh50 is not None and not sell_ok and not opp_ok),
        "g_align": g_align,
        "g_short_btw": (r["side"] == "short" and g_btw),
        "n_align": n_align,
        "is_0915": ts.endswith("09:15"),
    })

def stats(lbl, sub):
    n = len(sub)
    if not n:
        print(f"{lbl:48s} | n=0")
        return
    pnls = [x["actual_spread_pnl"] for x in sub]
    w = [p for p in pnls if p > 0]
    l = [p for p in pnls if p <= 0]
    net = sum(pnls)
    gp = sum(w)
    gl = abs(sum(l))
    pf = gp / gl if gl else float("inf")
    eq = pk = dd = 0.0
    for p in pnls:
        eq += p; pk = max(pk, eq); dd = max(dd, pk - eq)
    avg_w = (gp / len(w)) if w else 0
    avg_l = (sum(l) / len(l)) if l else 0
    print(f"{lbl:48s} | n={n:3d} | W/L={len(w):2d}/{len(l):2d} ({100*len(w)/n:5.1f}%) | Net={net:+8.2f} | PF={pf:5.2f} | DD={dd:6.2f} | AvgW={avg_w:+6.2f} AvgL={avg_l:+6.2f}")

print("\n=== 2-YEAR LAYER 1 REAL GOCHARTING RESULTS ===")
stats("1. Baseline (All valid Layer 1 300w)", enriched)
stats("2. Skip Short-Between (GIFT SMA50 btw)", [x for x in enriched if not x["g_short_btw"]])
stats("3. GIFT SMA50 Aligned (SMA50<H130 long)", [x for x in enriched if x["g_align"]])
stats("4. Option Confirm (Sell H50<130 OR Opp H50>130)", [x for x in enriched if x["opt_any"]])
stats("5. Option Strict (Sell H50<H130 only)", [x for x in enriched if x["sell_ok"]])
stats("6. Option Dual (Sell H50<130 AND Opp H50>130)", [x for x in enriched if x["opt_both"]])
stats("7. Variant A (GIFT SMA50 OR Option Confirm)", [x for x in enriched if x["g_align"] or x["opt_any"]])
stats("8. NIFTY HMA50/130 Aligned", [x for x in enriched if x["n_align"]])
stats("9. Skip 09:15 Gap Entries", [x for x in enriched if not x["is_0915"]])
stats("10. Skip Both-Option-Bad (when HMA present)", [x for x in enriched if not x["both_bad"]])

print("\n=== Yearly Split (Baseline vs Variant A vs Option Confirm) ===")
for yr in ["2025", "2026"]:
    sub = [x for x in enriched if x["entry_ist"].startswith(yr)]
    stats(f"  {yr} Baseline", sub)
    stats(f"  {yr} Variant A (GIFT SMA50 OR Opt Confirm)", [x for x in sub if x["g_align"] or x["opt_any"]])
    stats(f"  {yr} Option Confirm", [x for x in sub if x["opt_any"]])

print("\n=== Loser Breakdown (first 30 / all) ===")
losers = [x for x in enriched if x["actual_spread_pnl"] <= 0]
print(f"Total losers: {len(losers)} | both_bad={sum(x['both_bad'] for x in losers)} | sell_ok={sum(x['sell_ok'] for x in losers)} | opp_ok={sum(x['opp_ok'] for x in losers)} | g_align={sum(x['g_align'] for x in losers)} | n_align={sum(x['n_align'] for x in losers)}")
for x in losers:
    print(f"  #{x['trade_no']:3d} {x['entry_ist']} {x['side']:5s} {x['sell_symbol'][-7:]} | Cr={x['actual_net_credit']:6.2f} PnL={x['actual_spread_pnl']:+7.2f} | sell_ok={str(x['sell_ok']):5s} opp_ok={str(x['opp_ok']):5s} g_align={str(x['g_align']):5s} n_align={str(x['n_align']):5s} short_btw={x['g_short_btw']}")
