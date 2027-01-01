import sqlite3
from datetime import datetime
from analyze_3month_300w import load_series, bar_ind, ts_to_ist

DB_PATH = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
LOT = 65

conn = sqlite3.connect(DB_PATH)
conn.row_factory = sqlite3.Row
rows = [dict(r) for r in conn.execute("SELECT * FROM option_trades_300w WHERE trade_no BETWEEN 2 AND 102 ORDER BY trade_no")]
gift = load_series(conn, 291849)
nifty = load_series(conn, 256265)

# Load all gocharting_option_bars
opt_bars = {}
for r in conn.execute("SELECT symbol, ist, close FROM gocharting_option_bars ORDER BY symbol, ts_ms"):
    opt_bars.setdefault(r["symbol"], []).append((r["ist"], r["close"]))

# Index nifty 15m bars by ist string and keep ordered list
nifty_bars = [(ts_to_ist(r[0]), r[1], r[2], r[3], r[4]) for r in nifty["rows"]]

for r in rows:
    gi = bar_ind(gift, r["entry_ist"])
    g_btw = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
    r["is_flt"] = not (r["side"] == "short" and g_btw) and not r["entry_ist"].endswith("09:15")
    d_in = datetime.strptime(r["entry_ist"][:10], "%Y-%m-%d").date()
    d_exp = datetime.strptime(r["expiry_date"], "%Y-%m-%d").date()
    r["dte"] = (d_exp - d_in).days

    # Opp path (entry_ist -> exit_ist, skipping entry bar itself for exit trigger)
    o_seq = [c for ist, c in opt_bars.get(r["opp_symbol"], []) if r["entry_ist"] < ist <= r["exit_ist"]]
    r["opp_path"] = o_seq
    r["opp_base"] = round(r["opp_exit_c"] - r["opp_entry_c"], 2)

    # Nifty path (entry_ist < ist <= exit_ist): (ist, o, h, l, c)
    n_seq = [b for b in nifty_bars if r["entry_ist"] < b[0] <= r["exit_ist"]]
    r["nifty_path"] = n_seq
    r["fut_base"] = round((r["nifty_exit_px"] - r["nifty_entry_px"]) * (1 if r["side"] == "long" else -1), 2)

    # Protective hedges on Futures (real option PnL from option_trades_300w):
    # Buying 50-OTM protective option (sell_symbol): gains (sell_exit_c - sell_entry_c)
    r["hedge_50otm_pnl"] = round(r["sell_exit_c"] - r["sell_entry_c"], 2)
    # Buying 350-OTM tail hedge (buy_symbol): gains (buy_exit_c - buy_entry_c)
    r["hedge_350otm_pnl"] = round(r["buy_exit_c"] - r["buy_entry_c"], 2)


def summarize(label, pnls):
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
    ret_dd = net / dd if dd else float("inf")
    print(
        f"  {label:44s} | n={n:2d} W={len(w):2d}({100*len(w)/n:4.1f}%) | "
        f"Net={net:+7.1f} (Rs {net*LOT:+9,.0f}) | PF={pf:4.2f} | DD={dd:6.1f} (Rs {dd*LOT:7,.0f}) | "
        f"Ret/DD={ret_dd:4.1f}x | Worst={min(pnls):+6.1f}"
    )


def sim_opp_sl(r, pct_sl=None, pts_sl=None, be_after_pts=None):
    entry = r["opp_entry_c"]
    sl_px = 0.0
    if pct_sl is not None:
        sl_px = max(sl_px, entry * (1.0 - pct_sl))
    if pts_sl is not None:
        sl_px = max(sl_px, entry - pts_sl)
    cur_sl = sl_px
    for c in r["opp_path"]:
        if c <= cur_sl:
            return round(c - entry, 2)
        if be_after_pts is not None and (c - entry) >= be_after_pts:
            cur_sl = max(cur_sl, entry)
    return r["opp_base"]


def sim_fut(r, hard_sl=None, be_after=None, trail_dist=None):
    entry = r["nifty_entry_px"]
    sgn = 1 if r["side"] == "long" else -1
    cur_sl = -hard_sl if hard_sl is not None else -1e9  # in trade-direction points relative to entry
    peak = 0.0
    for _, o, h, l, c in r["nifty_path"]:
        adv = (l - entry) if sgn == 1 else (entry - h)
        fav = (h - entry) if sgn == 1 else (entry - l)
        open_pts = (o - entry) * sgn
        if adv <= cur_sl:
            # Gapped past SL at bar open?
            fill = open_pts if open_pts <= cur_sl else cur_sl
            return round(fill, 2)
        peak = max(peak, fav)
        if be_after is not None and peak >= be_after:
            cur_sl = max(cur_sl, 0.0)
        if trail_dist is not None and peak >= trail_dist:
            cur_sl = max(cur_sl, peak - trail_dist)
    return r["fut_base"]


for subset_name, sub in [("ALL 98 TRADES (Unfiltered)", rows), ("FILTERED 57 TRADES (Skip 09:15 + Skip Short-Btw)", [x for x in rows if x["is_flt"]])]:
    print(f"\n==================== {subset_name} ====================")
    print("--- A. OPTION BUYING (Opp Leg: 50 ITM / ATM) ---")
    summarize("0. Baseline Option Buy (GIFT SL only)", [r["opp_base"] for r in sub])
    summarize("1. Hard Option SL = -25% of premium", [sim_opp_sl(r, pct_sl=0.25) for r in sub])
    summarize("2. Hard Option SL = -35% of premium", [sim_opp_sl(r, pct_sl=0.35) for r in sub])
    summarize("3. Hard Option SL = -45% of premium", [sim_opp_sl(r, pct_sl=0.45) for r in sub])
    summarize("4. Hard Option SL = -50 pts fixed", [sim_opp_sl(r, pts_sl=50) for r in sub])
    summarize("5. Hard Option SL = -70 pts fixed", [sim_opp_sl(r, pts_sl=70) for r in sub])
    summarize("6. Option SL -35% + Breakeven @ +60 pts", [sim_opp_sl(r, pct_sl=0.35, be_after_pts=60) for r in sub])
    summarize("7. Financed Buy: 1x Opp Buy + 1x 300w Spread", [r["opp_base"] + r["actual_spread_pnl"] for r in sub])
    summarize("8. Financed Buy + Opp SL -35% (+ 300w Spread)", [sim_opp_sl(r, pct_sl=0.35) + r["actual_spread_pnl"] for r in sub])
    cheap_sub = [r for r in sub if r["opp_entry_c"] <= 230]
    summarize("9. Cap Entry Premium <= 230 + SL -35%", [sim_opp_sl(r, pct_sl=0.35) for r in cheap_sub])

    print("\n--- B. NIFTY FUTURES (1x) ---")
    summarize("0. Baseline Futures (GIFT SL only)", [r["fut_base"] for r in sub])
    summarize("1. Hard Futures SL = -100 pts", [sim_fut(r, hard_sl=100) for r in sub])
    summarize("2. Hard Futures SL = -130 pts", [sim_fut(r, hard_sl=130) for r in sub])
    summarize("3. Hard Futures SL = -160 pts", [sim_fut(r, hard_sl=160) for r in sub])
    summarize("4. Hard SL -130 + Move SL to BE @ +120 pts", [sim_fut(r, hard_sl=130, be_after=120) for r in sub])
    summarize("5. Married Hedge: Futures + Buy 50-OTM Opt", [r["fut_base"] + r["hedge_50otm_pnl"] for r in sub])
    summarize("6. Tail Hedge: Futures + Buy 350-OTM Opt", [r["fut_base"] + r["hedge_350otm_pnl"] for r in sub])
    summarize("7. Hedged Stack: Futures + 1x 300w Spread", [r["fut_base"] + r["actual_spread_pnl"] for r in sub])
    summarize("8. Futures SL -130 + Tail Hedge (350-OTM)", [sim_fut(r, hard_sl=130) + r["hedge_350otm_pnl"] for r in sub])
