import sqlite3
import sys
from datetime import datetime

sys.path.insert(0, "/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch")
from analyze_3month_300w import load_series, bar_ind

DB_PATH = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
LOT = 65

conn = sqlite3.connect(DB_PATH)
conn.row_factory = sqlite3.Row
rows = [dict(r) for r in conn.execute("SELECT * FROM option_trades_300w WHERE trade_no BETWEEN 2 AND 102 ORDER BY entry_ist, trade_no")]
gift = load_series(conn, 291849)
nifty = load_series(conn, 256265)

opt_bars = {}
for r in conn.execute("SELECT symbol, ist, close FROM gocharting_option_bars ORDER BY symbol, ts_ms"):
    opt_bars.setdefault(r["symbol"], []).append((r["ist"], r["close"]))

for r in rows:
    gi = bar_ind(gift, r["entry_ist"])
    ni = bar_ind(nifty, r["entry_ist"])
    g_btw = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
    r["g_btw"] = g_btw
    r["is_0915"] = r["entry_ist"].endswith("09:15")
    r["is_flt57"] = not (r["side"] == "short" and g_btw) and not r["is_0915"]
    r["skew"] = (r["opp_entry_c"] / r["sell_entry_c"]) if r["sell_entry_c"] else 999.0
    r["is_flt41"] = r["is_flt57"] and r["skew"] < 2.2
    d_in = datetime.strptime(r["entry_ist"][:10], "%Y-%m-%d").date()
    d_exp = datetime.strptime(r["expiry_date"], "%Y-%m-%d").date()
    r["dte"] = (d_exp - d_in).days
    r["cred"] = round(r["sell_entry_c"] - r["buy_entry_c"], 2)
    r["opp_seq"] = [(ist, c) for ist, c in opt_bars.get(r["opp_symbol"], []) if r["entry_ist"] < ist <= r["exit_ist"]]
    r["sell_seq"] = [(ist, c) for ist, c in opt_bars.get(r["sell_symbol"], []) if r["entry_ist"] < ist <= r["exit_ist"]]
    r["buy_seq"] = [(ist, c) for ist, c in opt_bars.get(r["buy_symbol"], []) if r["entry_ist"] < ist <= r["exit_ist"]]
    r["opp_base"] = round(r["opp_exit_c"] - r["opp_entry_c"], 2)
    # Check opp HMA alignment
    r["opp_h_bull"] = (r["opp_entry_hma50"] is not None and r["opp_entry_hma130"] is not None and r["opp_entry_hma50"] > r["opp_entry_hma130"])
    if ni and ni["hma50"] and ni["hma130"]:
        r["nifty_aligned"] = (ni["hma50"] > ni["hma130"]) if r["side"] == "long" else (ni["hma50"] < ni["hma130"])
    else:
        r["nifty_aligned"] = None


def sim_opp(r, pct_sl=0.35, be_pts=None, trail_pct=None):
    entry = r["opp_entry_c"]
    cur_sl = entry * (1.0 - pct_sl) if pct_sl is not None else -1e9
    peak = entry
    for ist, c in r["opp_seq"]:
        if c <= cur_sl:
            return round(c - entry, 2), ist, "opp_sl"
        peak = max(peak, c)
        if be_pts is not None and (peak - entry) >= be_pts:
            cur_sl = max(cur_sl, entry)
        if trail_pct is not None and (peak - entry) >= 40:
            cur_sl = max(cur_sl, peak * (1.0 - trail_pct))
    return r["opp_base"], r["exit_ist"], "signal"


def metrics(label, rupee_pnls, cap_lakhs=None):
    n = len(rupee_pnls)
    wins = [p for p in rupee_pnls if p > 0]
    losses = [p for p in rupee_pnls if p <= 0]
    net = sum(rupee_pnls)
    gp = sum(wins)
    gl = abs(sum(losses))
    pf = gp / gl if gl else 999.0
    eq = pk = dd = 0.0
    cur_ls = max_ls = 0
    for p in rupee_pnls:
        eq += p
        pk = max(pk, eq)
        dd = max(dd, pk - eq)
        if p <= 0:
            cur_ls += 1
            max_ls = max(max_ls, cur_ls)
        else:
            cur_ls = 0
    ret_dd = net / dd if dd else 999.0
    cap_str = f" | ROI={100*net/(cap_lakhs*100000):5.1f}%" if cap_lakhs else ""
    print(
        f"{label:52s} | n={n:2d} | WR={100*len(wins)/n:4.1f}% | Net=Rs {net:+9,.0f} | "
        f"PF={pf:4.2f} | MaxDD=Rs {dd:7,.0f} | Ret/DD={ret_dd:4.1f}x | MaxLS={max_ls} | "
        f"AvgW=Rs {(gp/len(wins) if wins else 0):+7,.0f} AvgL=Rs {(-gl/len(losses) if losses else 0):+7,.0f} | "
        f"Worst=Rs {min(rupee_pnls):+8,.0f}{cap_str}"
    )


flt57 = [r for r in rows if r["is_flt57"]]
flt41 = [r for r in rows if r["is_flt41"]]

print("=== 1. APPLES-TO-APPLES RATIO & CAPITAL COMPARISON ===")
# Approx capital:
# 1x 300w Spread ~ Rs 60,000 margin
# 1x Opp Buy ~ Rs 13,500 cash premium (avg 206*65 = 13,396; 90th pct ~ 300*65 = 19,500 -> ~Rs 20k buffer)
# So:
# Setup A+ (1x Spread): ~Rs 0.65L
# Setup A+ x2 (2x Spread): ~Rs 1.30L
# Setup B+ (1x Spread + 1x Buy): ~Rs 0.85L
# Core+Kicker (2x Spread + 1x Buy): ~Rs 1.45L
# Setup B+ x2 (2x Spread + 2x Buy): ~Rs 1.70L

metrics("A+. 1x Pure Spread (41 trades, ~0.65L cap)", [r["actual_spread_pnl"]*LOT for r in flt41], 0.65)
metrics("A+ x2. 2x Pure Spread (41 trades, ~1.30L cap)", [2*r["actual_spread_pnl"]*LOT for r in flt41], 1.30)
metrics("B+. 1x Spread + 1x Buy -35%SL (41 tr, ~0.85L)", [(r["actual_spread_pnl"] + sim_opp(r, 0.35)[0])*LOT for r in flt41], 0.85)
metrics("Core+Kicker (41 tr): 2x Spread + 1x Buy (~1.45L)", [(2*r["actual_spread_pnl"] + sim_opp(r, 0.35)[0])*LOT for r in flt41], 1.45)
metrics("Core+Kicker (57 tr): 2x Spread all + 1x Buy all", [(2*r["actual_spread_pnl"] + sim_opp(r, 0.35)[0])*LOT for r in flt57], 1.45)
metrics("Core+Kicker (57 tr): 2x Spread all + 1x Buy if <2.2", [(2*r["actual_spread_pnl"] + (sim_opp(r, 0.35)[0] if r["skew"] < 2.2 else 0.0))*LOT for r in flt57], 1.45)
metrics("Core+Kicker (3:1, 41 tr): 3x Spread + 1x Buy (~2.05L)", [(3*r["actual_spread_pnl"] + sim_opp(r, 0.35)[0])*LOT for r in flt41], 2.05)

print("\n=== 2. OUTCOME QUADRANT DECOMPOSITION (41 SKEW-FILTERED TRADES) ===")
for mode_name, sp_mult in [("Setup B+ (1 Spread : 1 Buy)", 1), ("Core + Kicker (2 Spread : 1 Buy)", 2)]:
    q_both_win, q_sp_win_buy_sl, q_sp_lose_buy_win, q_both_lose = [], [], [], []
    for r in flt41:
        sp = sp_mult * r["actual_spread_pnl"] * LOT
        by_pts, _, by_why = sim_opp(r, 0.35)
        by = by_pts * LOT
        tot = sp + by
        if sp > 0 and by > 0:
            q_both_win.append((r, sp, by, tot))
        elif sp > 0 and by <= 0:
            q_sp_win_buy_sl.append((r, sp, by, tot))
        elif sp <= 0 and by > 0:
            q_sp_lose_buy_win.append((r, sp, by, tot))
        else:
            q_both_lose.append((r, sp, by, tot))
    print(f"\n--- {mode_name} ---")
    for qname, qlist in [
        ("1. Clean Trend (Spread WIN + Buy WIN)", q_both_win),
        ("2. Chop-then-Drift (Spread WIN + Buy Stopped)", q_sp_win_buy_sl),
        ("3. Spread LOSE + Buy WIN", q_sp_lose_buy_win),
        ("4. True Failure (Spread LOSE + Buy Stopped)", q_both_lose),
    ]:
        if qlist:
            net_q = sum(x[3] for x in qlist)
            pos_q = sum(1 for x in qlist if x[3] > 0)
            avg_q = net_q / len(qlist)
            print(f"  {qname:46s}: n={len(qlist):2d} | NetPos={pos_q:2d}/{len(qlist):2d} | Total=Rs {net_q:+9,.0f} | Avg=Rs {avg_q:+7,.0f}")
        else:
            print(f"  {qname:46s}: n= 0")

print("\n=== 3. SETUP B+ DEEP DIVE: REGIME / HALF-YEAR / SIDE / DTE / OUTLIER SENSITIVITY ===")
bplus_records = []
for r in flt41:
    by_pts, by_exit_t, by_why = sim_opp(r, 0.35)
    sp_pts = r["actual_spread_pnl"]
    tot_pts = round(sp_pts + by_pts, 2)
    bplus_records.append((r, sp_pts, by_pts, tot_pts, by_exit_t, by_why))

# Half-year breakdown
periods = {}
for rec in bplus_records:
    r = rec[0]
    dt = r["entry_ist"][:7]  # YYYY-MM
    yr = dt[:4]
    mo = int(dt[5:7])
    hy = f"{yr}-H1" if mo <= 6 else f"{yr}-H2"
    periods.setdefault(hy, []).append(rec[3] * LOT)
print("\n-- By Half-Year --")
for hy in sorted(periods):
    metrics(f"  Period {hy}", periods[hy])

# By Side
print("\n-- By Direction (Long vs Short) --")
for s in ["long", "short"]:
    metrics(f"  Side = {s.upper()}", [rec[3]*LOT for rec in bplus_records if rec[0]["side"] == s])

# By DTE
print("\n-- By DTE at Entry --")
for dlabel, dpred in [
    ("DTE 0-1 (Wed/Thu expiry)", lambda d: d <= 1),
    ("DTE 2-3", lambda d: 2 <= d <= 3),
    ("DTE 4-5", lambda d: 4 <= d <= 5),
    ("DTE 6+ (Early cycle)", lambda d: d >= 6),
]:
    sub_p = [rec[3]*LOT for rec in bplus_records if dpred(rec[0]["dte"])]
    if sub_p:
        metrics(f"  {dlabel}", sub_p)

# By Opp Entry Premium Bracket
print("\n-- By Opp Buy Entry Premium --")
for plabel, ppred in [
    ("Opp <= 160 pts", lambda p: p <= 160),
    ("Opp 160-230 pts", lambda p: 160 < p <= 230),
    ("Opp > 230 pts", lambda p: p > 230),
]:
    sub_p = [rec[3]*LOT for rec in bplus_records if ppred(rec[0]["opp_entry_c"])]
    if sub_p:
        metrics(f"  {plabel}", sub_p)

# By Opp HMA50 > HMA130 and NIFTY alignment
print("\n-- Extra Indicator Confirmations on Setup B+ --")
metrics("  Opp HMA50 > HMA130 at entry", [rec[3]*LOT for rec in bplus_records if rec[0]["opp_h_bull"]])
metrics("  Opp HMA50 <= HMA130 (or warmup)", [rec[3]*LOT for rec in bplus_records if not rec[0]["opp_h_bull"]])
metrics("  NIFTY HMA50/130 aligned at entry", [rec[3]*LOT for rec in bplus_records if rec[0]["nifty_aligned"] is True])
metrics("  NIFTY HMA50/130 NOT aligned", [rec[3]*LOT for rec in bplus_records if rec[0]["nifty_aligned"] is False])

# SL parameter sensitivity (check for cliff / overfitting)
print("\n-- Opp SL Sensitivity Curve on Setup B+ (41 trades) --")
for sl in [0.20, 0.25, 0.30, 0.35, 0.40, 0.45, 0.50, None]:
    lbl = f"  Opp SL = -{int(sl*100)}%" if sl else "  Opp SL = NONE (GIFT SL only)"
    metrics(lbl, [(r["actual_spread_pnl"] + sim_opp(r, sl)[0])*LOT for r in flt41])

# Outlier removal test & Friction (Slippage + Brokerage/STT) test
print("\n-- Stress Tests: Outlier Removal & Live Execution Friction --")
sorted_pnls = sorted([rec[3]*LOT for rec in bplus_records], reverse=True)
print(f"  Top 5 winners (Rs): {[round(x) for x in sorted_pnls[:5]]}")
print(f"  Bottom 5 losers (Rs): {[round(x) for x in sorted_pnls[-5:]]}")
print(f"  Net removing Top 3 winners: Rs {sum(sorted_pnls[3:]):+9,.0f} (across remaining 38 trades)")
print(f"  Net removing Top 5 winners: Rs {sum(sorted_pnls[5:]):+9,.0f} (across remaining 36 trades)")

# Friction: Rs 350/trade (~5.4 pts across 3 legs: brokerage Rs 120 + STT/exchange ~Rs 130 + ~1.5 pt slippage)
# Harsh friction: Rs 650/trade (10 pts/trade slippage + taxes)
metrics("  B+ after Realistic Friction (Rs 350 / trade)", [rec[3]*LOT - 350 for rec in bplus_records])
metrics("  B+ after Harsh Friction (Rs 650 / 10pt slip)", [rec[3]*LOT - 650 for rec in bplus_records])
metrics("  2:1 Core+Kicker after Friction (Rs 450 / trade)", [(2*rec[1] + rec[2])*LOT - 450 for rec in bplus_records])

print("\n=== 4. ALL LOSING TRADES & OVERNIGHT GAP CHECK IN SETUP B+ ===")
overnight_gaps_on_opp = 0
for rec in bplus_records:
    r, sp_pts, by_pts, tot_pts, by_exit_t, by_why = rec
    # Check if opp_sl triggered on a different date at 09:15 (overnight gap past -35%)
    gap_flag = ""
    if by_why == "opp_sl" and by_pts < -0.38 * r["opp_entry_c"]:
        overnight_gaps_on_opp += 1
        gap_flag = f" [GAP SLIP: {100*by_pts/r['opp_entry_c']:.1f}%]"
    if tot_pts <= 0 or gap_flag:
        print(
            f"  #{r['trade_no']:3d} | {r['entry_ist']} -> {r['exit_ist'][5:]} | {r['side']:5s} | DTE={r['dte']} | "
            f"Exit={r['exit_reason']:8s} | Cred={r['cred']:5.1f} OppIn={r['opp_entry_c']:6.1f} | "
            f"Sp={sp_pts:+6.1f} Buy={by_pts:+6.1f} ({by_why}@{by_exit_t[5:]}) | "
            f"Tot={tot_pts:+6.1f} (Rs {tot_pts*LOT:+7,.0f}){gap_flag}"
        )
print(f"Total trades where Opp SL slipped past -38% (gap/fast bar): {overnight_gaps_on_opp}/41")
