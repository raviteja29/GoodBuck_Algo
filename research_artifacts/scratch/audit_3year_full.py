import sqlite3
import sys
from datetime import datetime

# Import the exact verified functions from audit_strategy4_idea_bc_v1.py
sys.path.insert(0, "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/scripts")
import audit_strategy4_idea_bc_v1 as aud

DB_MAIN = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
DB_2024 = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/oos2024.db"
LOT = 65
SP_LOTS = 3
BY_LOTS = 1

c_main = sqlite3.connect(DB_MAIN)
c_main.row_factory = sqlite3.Row
c_2024 = sqlite3.connect(DB_2024)
c_2024.row_factory = sqlite3.Row

print("Loading GIFT 15m & all 576,717 GoCharting 15m option bars (2023-2026)...")
gift = aud.load_gift_series(c_main)
# render.db and oos2024.db share the full 576,717-bar gocharting_option_bars table!
opt_ind = aud.load_option_bars(c_main)

# Also load intrabar LOWs for stress-testing exchange resting stops (-35% SL on 15m low vs 15m close)
opt_ohlc = {}
for r in c_main.execute("SELECT symbol, ist, open, high, low, close FROM gocharting_option_bars ORDER BY symbol, ts_ms"):
    opt_ohlc.setdefault(r["symbol"], {})[r["ist"]] = (r["open"], r["high"], r["low"], r["close"])

rows_2024 = [dict(r) for r in c_2024.execute("SELECT * FROM option_trades_300w ORDER BY entry_ist, trade_no")]
rows_2526 = [dict(r) for r in c_main.execute("SELECT * FROM option_trades_300w WHERE trade_no BETWEEN 2 AND 102 ORDER BY entry_ist, trade_no")]
all_rows = sorted(rows_2024 + rows_2526, key=lambda x: (x["entry_ist"], x["trade_no"]))

print(f"Loaded {len(rows_2024)} trades (2024: {rows_2024[0]['entry_ist']}..{rows_2024[-1]['entry_ist']}) + "
      f"{len(rows_2526)} trades (2025-26: {rows_2526[0]['entry_ist']}..{rows_2526[-1]['entry_ist']}) = {len(all_rows)} total 3Y trades.")

for r in all_rows:
    gi = aud.gift_bar_ind(gift, r["entry_ist"])
    g_btw = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
    r["is_0915"] = r["entry_ist"].endswith("09:15")
    r["short_btw"] = r["side"] == "short" and g_btw
    r["skew"] = (float(r["opp_entry_c"]) / float(r["sell_entry_c"])) if r["sell_entry_c"] else 999.0
    r["is_flt"] = (not r["is_0915"]) and (not r["short_btw"]) and (r["skew"] < 2.2)
    r["is_flt_noskew"] = (not r["is_0915"]) and (not r["short_btw"])
    d_in = datetime.strptime(r["entry_ist"][:10], "%Y-%m-%d").date()
    d_exp = datetime.strptime(r["expiry_date"], "%Y-%m-%d").date()
    r["dte"] = (d_exp - d_in).days


def build_stages(subset_rows, use_skew_filter=True):
    flt = [r for r in subset_rows if (r["is_flt"] if use_skew_filter else r["is_flt_noskew"])]
    core_orig, core_split, core_b = [], [], []
    for r in flt:
        bm = BY_LOTS if r["dte"] >= 4 else 0
        sp_pts = float(r["actual_spread_pnl"])
        op0, _ = aud.opp_pnl_base(r, opt_ind)
        op1, ot1 = aud.opp_pnl_split_hma50(r, opt_ind)
        end_t = max(r["exit_ist"], ot1) if bm > 0 else r["exit_ist"]

        base_common = {
            "kind": "CORE",
            "source_trade_no": r["trade_no"],
            "tag": f"#{r['trade_no']}",
            "entry_ist": r["entry_ist"],
            "expiry_date": r["expiry_date"],
            "side": r["side"],
            "dte": r["dte"],
            "spread_pts": round(SP_LOTS * sp_pts, 2),
        }
        core_orig.append({
            **base_common,
            "exit_ist": r["exit_ist"],
            "opp_pts": round(bm * op0, 2),
            "pyramid_pts": 0.0,
            "rupees": round((SP_LOTS * sp_pts + bm * op0) * LOT, 2),
        })
        core_split.append({
            **base_common,
            "exit_ist": end_t,
            "opp_pts": round(bm * op1, 2),
            "pyramid_pts": 0.0,
            "rupees": round((SP_LOTS * sp_pts + bm * op1) * LOT, 2),
        })
        pyr = aud.sim_pyramid_b(r, end_t, opt_ind, strict_pullback=False) if bm > 0 else None
        p_pts = pyr["pts"] if pyr else 0.0
        core_b.append({
            **base_common,
            "exit_ist": end_t,
            "opp_pts": round(bm * op1, 2),
            "pyramid_pts": p_pts,
            "rupees": round((SP_LOTS * sp_pts + bm * op1 + p_pts) * LOT, 2),
        })

    ex_no_c, ex_with_c = [], []
    for r in subset_rows:
        if r["short_btw"]:
            t0 = aud.build_reversal_trade(r, r["entry_ist"], "OppSBTW", opt_ind, LOT, enable_idea_c=False)
            t1 = aud.build_reversal_trade(r, r["entry_ist"], "OppSBTW", opt_ind, LOT, enable_idea_c=True)
            if t0: ex_no_c.append(t0)
            if t1: ex_with_c.append(t1)
        if r["exit_reason"] == "stop":
            t0 = aud.build_reversal_trade(r, r["exit_ist"], "OppSL", opt_ind, LOT, enable_idea_c=False)
            t1 = aud.build_reversal_trade(r, r["exit_ist"], "OppSL", opt_ind, LOT, enable_idea_c=True)
            if t0: ex_no_c.append(t0)
            if t1: ex_with_c.append(t1)

    return {
        "orig4": aud.merge_non_overlapping(core_orig, []),
        "split4": aud.merge_non_overlapping(core_split, []),
        "refined4": aud.merge_non_overlapping(core_split, ex_no_c),
        "idea_b": aud.merge_non_overlapping(core_b, ex_no_c),
        "idea_bc": aud.merge_non_overlapping(core_b, ex_with_c),
    }


def year_bucket(ist):
    # Group Dec 2023 (2 trades) into Year 1 (2024 OOS window: Dec 2023 - Dec 6 2024),
    # Dec 16 2024 - Dec 2025 into Year 2 (2025), Jan 2026 - Dec 2026 into Year 3 (2026)
    if ist < "2024-12-15":
        return "Year 1: 2024 (Dec23-Dec24)"
    elif ist < "2026-01-01":
        return "Year 2: 2025 (Dec24-Dec25)"
    else:
        return "Year 3: 2026 (Jan26-Dec26)"


def q_bucket(ist):
    yr = ist[:4]
    m = int(ist[5:7])
    if ist < "2024-01-01":
        return "2024-Q1"
    if "2024-12-15" <= ist < "2025-01-01":
        return "2025-Q1"
    return f"{yr}-Q{(m - 1)//3 + 1}"


def stats_line(label, evs):
    pnls = [e["rupees"] for e in evs]
    n = len(pnls)
    w = [p for p in pnls if p > 0]
    l = [p for p in pnls if p <= 0]
    net = sum(pnls)
    pf = sum(w) / abs(sum(l)) if l and sum(l) != 0 else 999.0
    eq = pk = dd = 0.0
    pk_d = datetime.strptime(evs[0]["entry_ist"][:10], "%Y-%m-%d")
    max_uw = 0
    eq_c = []
    for e in evs:
        p = e["rupees"]
        dt = datetime.strptime(e["exit_ist"][:10], "%Y-%m-%d")
        eq += p
        eq_c.append(eq)
        if eq >= pk:
            max_uw = max(max_uw, (dt - pk_d).days)
            pk = eq
            pk_d = dt
        else:
            max_uw = max(max_uw, (dt - pk_d).days)
        dd = max(dd, pk - eq)
    xm = (n - 1) / 2.0
    ym = sum(eq_c) / n
    den = sum((i - xm) ** 2 for i in range(n)) * sum((eq_c[i] - ym) ** 2 for i in range(n))
    r2 = (sum((i - xm) * (eq_c[i] - ym) for i in range(n)) ** 2) / den if den else 0.0
    print(
        f"  {label:50s} | n={n:2d} | WR={100*len(w)/n:4.1f}% | Net=Rs {net:+10,.0f} | "
        f"PF={pf:4.2f} | MaxDD=Rs {dd:7,.0f} ({net/dd if dd else 999:4.1f}x) | R2={r2:.3f} | UW={max_uw:3d}d | Worst=Rs {min(pnls):+8,.0f}"
    )


print("\n==================== 1. UNTOUCHED 2024 YEAR ALONE (Dec 2023 - Dec 06, 2024) ====================")
st_24 = build_stages(rows_2024, use_skew_filter=True)
stats_line("0. Original Strategy #4 (2024 OOS)", st_24["orig4"])
stats_line("1. + Split-Exit HMA50 Trail (2024 OOS)", st_24["split4"])
stats_line("2. Refined #4 (+ OppSBTW & OppSL, 2024 OOS)", st_24["refined4"])
stats_line("3. Refined #4 + Idea B Pyramid (2024 OOS)", st_24["idea_b"])
stats_line("4. Full Idea B + Idea C (2024 OOS)", st_24["idea_bc"])

print("\n==================== 2. FULL 3-YEAR P&L (Dec 2023 - Dec 2026, FIXED 1 UNIT, LOT=65) ====================")
st_3y = build_stages(all_rows, use_skew_filter=True)
stats_line("0. Original Strategy #4 (3 Years)", st_3y["orig4"])
stats_line("1. + Split-Exit HMA50 Trail (3 Years)", st_3y["split4"])
stats_line("2. Refined #4 (+ OppSBTW & OppSL, 3 Years)", st_3y["refined4"])
stats_line("3. Phase-1: Refined #4 + Idea B (3 Years)", st_3y["idea_b"])
stats_line("4. Full Idea B + Idea C (3 Years)", st_3y["idea_bc"])

st_3y_noskew = build_stages(all_rows, use_skew_filter=False)
print("\n-- Also checking Without Skew<2.2 Filter across 3 Years --")
stats_line("3b. Refined #4 + Idea B (No Skew Filter, 3Y)", st_3y_noskew["idea_b"])
stats_line("4b. Full Idea B + Idea C (No Skew Filter, 3Y)", st_3y_noskew["idea_bc"])

print("\n==================== 3. YEAR-BY-YEAR BREAKDOWN (2024 vs 2025 vs 2026) ====================")
for y_lbl in ["Year 1: 2024 (Dec23-Dec24)", "Year 2: 2025 (Dec24-Dec25)", "Year 3: 2026 (Jan26-Dec26)"]:
    print(f"\n--- {y_lbl} ---")
    for k, nm in [("orig4", "Original #4"), ("refined4", "Refined #4"), ("idea_b", "Refined #4 + Idea B"), ("idea_bc", "Full Idea B + C")]:
        sub = [e for e in st_3y[k] if year_bucket(e["entry_ist"]) == y_lbl]
        stats_line(nm, sub)

print("\n==================== 4. ALL 12 QUARTERS (2024-Q1 TO 2026-Q4, FIXED 1 UNIT) ====================")
all_qs = ["2024-Q1","2024-Q2","2024-Q3","2024-Q4","2025-Q1","2025-Q2","2025-Q3","2025-Q4","2026-Q1","2026-Q2","2026-Q3","2026-Q4"]
print(f"{'Quarter':8s} | {'Trades':>6s} | {'Original #4':>13s} | {'Refined #4':>13s} | {'Refined#4 + IdeaB':>18s} | {'Full Idea B+C':>14s}")
print("-" * 86)
for q in all_qs:
    cnt = sum(1 for e in st_3y["idea_bc"] if q_bucket(e["entry_ist"]) == q)
    v0 = sum(e["rupees"] for e in st_3y["orig4"] if q_bucket(e["entry_ist"]) == q)
    v2 = sum(e["rupees"] for e in st_3y["refined4"] if q_bucket(e["entry_ist"]) == q)
    v3 = sum(e["rupees"] for e in st_3y["idea_b"] if q_bucket(e["entry_ist"]) == q)
    v4 = sum(e["rupees"] for e in st_3y["idea_bc"] if q_bucket(e["entry_ist"]) == q)
    print(f"{q:8s} | {cnt:6d} | Rs {v0:+10,.0f} | Rs {v2:+10,.0f} | Rs {v3:+15,.0f} | Rs {v4:+11,.0f}")

print("\n==================== 5. JUNE 2024 ELECTION CRASH WEEK & 2024 TRADE HIGHLIGHTS ====================")
for e in st_24["idea_bc"]:
    if "2024-05-25" <= e["entry_ist"][:10] <= "2024-06-15" or abs(e["rupees"]) >= 25000:
        print(f"  {e['tag']:22s} | {e['entry_ist']} -> {e['exit_ist'][5:]} | {e['side']:5s} DTE={e['dte']} | "
              f"Sp={e['spread_pts']:+6.1f} Opp={e['opp_pts']:+6.1f} Pyr={e['pyramid_pts']:+6.1f} | Rs {e['rupees']:+9,.0f}")

print("\n==================== 6. 3-YEAR STEPPED COMPOUNDING (START Rs 2.20L, -Rs 500/UNIT FRICTION) ====================")
for lbl, port in [("Phase-1 (Refined #4 + Idea B)", st_3y["idea_b"]), ("Full Idea B + C", st_3y["idea_bc"])]:
    print(f"-- {lbl} --")
    for cap_u in (1, 3, 5):
        cap0 = 220_000.0
        eq = pk = cap0
        mdd_rs = mdd_pct = 0.0
        for e in port:
            u = min(cap_u, max(1, int(eq // cap0)))
            eq += u * (e["rupees"] - 500.0)
            pk = max(pk, eq)
            dd = pk - eq
            mdd_rs = max(mdd_rs, dd)
            mdd_pct = max(mdd_pct, 100.0 * dd / pk)
        print(f"  MaxUnits={cap_u:2d} | Start=Rs 2,20,000 -> End=Rs {eq:11,.0f} (3Y Net=Rs {eq-cap0:+11,.0f}) | MaxDD={mdd_pct:4.1f}% (Rs {mdd_rs:8,.0f})")
