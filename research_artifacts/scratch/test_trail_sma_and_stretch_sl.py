import importlib.machinery, importlib.util, sqlite3, math
from datetime import datetime
from collections import defaultdict

DB_MAIN = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
DB_2024 = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/oos2024.db"
PYC = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/scripts/__pycache__/audit_strategy4_idea_bc.cpython-314.pyc"

loader = importlib.machinery.SourcelessFileLoader("v2", PYC)
spec = importlib.util.spec_from_loader("v2", loader)
v2 = importlib.util.module_from_spec(spec)
loader.exec_module(v2)
v2.INTRABAR_STOPS = True

LOT = 65
SP_LOTS = 3
BY_LOTS = 1
COST = 1100.0

c_main = sqlite3.connect(DB_MAIN); c_main.row_factory = sqlite3.Row
c_oos = sqlite3.connect(DB_2024); c_oos.row_factory = sqlite3.Row

gift = v2.load_gift_series(c_main)
oi_main = v2.load_option_bars(c_main, keep_1530=False)
oi_oos = v2.load_option_bars(c_oos, keep_1530=False)
oi = {**oi_oos, **oi_main}

rows_24 = v2.prepare_rows(c_oos, gift, lot_size=LOT, trades=(1001, 1050))
rows_25 = v2.prepare_rows(c_main, gift, lot_size=LOT, trades=(2, 102))
all_rows = sorted(rows_24 + rows_25, key=lambda x: (x["entry_ist"], x["trade_no"]))

# Also inspect one oi entry structure
sample_sym = next(iter(oi.keys()))
print("oi keys:", list(oi[sample_sym].keys()))

# Build clean OHLC + sorted bar lists (no 15:30) for stretch calculations
def load_ohlc(conn):
    out = {}
    for sym, ist, o, h, l, cl in conn.execute(
        "SELECT symbol, ist, open, high, low, close FROM gocharting_option_bars ORDER BY symbol, ts_ms"
    ):
        if ist.endswith("15:30"):
            continue
        o_ = o if o is not None else cl
        h_ = h if h is not None else cl
        l_ = l if l is not None else cl
        out.setdefault(sym, []).append((ist, o_, h_, l_, cl))
    return out

ohlc_raw = {**load_ohlc(c_oos), **load_ohlc(c_main)}

# Precompute per-symbol arrays aligned with oi[sym]
def get_sym_series(sym):
    d = oi.get(sym)
    bars = ohlc_raw.get(sym)
    if not d or not bars:
        return None
    return d, bars

def find_idx(bars, ist):
    lo, hi = 0, len(bars)
    while lo < hi:
        m = (lo + hi) // 2
        if bars[m][0] < ist:
            lo = m + 1
        else:
            hi = m
    if lo < len(bars) and bars[lo][0] == ist:
        return lo
    return lo - 1 if lo > 0 else -1

def ind_at(sym, ist):
    d = oi.get(sym)
    if not d:
        return None
    idx = d["idx"].get(ist)
    if idx is None:
        return None
    return {
        "c": d["closes"][idx],
        "h50": d["h50"][idx],
        "h130": d["h130"][idx],
        "s50": d["s50"][idx],
    }

def prev_stretch_levels(sym, entry_ist, side="long_opt"):
    """
    Exact crossPullback.js definition on the 15m option chart:
    Walk backwards from bar index at entry_ist (strictly <= entry_ist).
    For a LONG option (wanting HMA50 > HMA130):
      - If currently HMA50 > HMA130, find the most recent upward cross; the previous stretch
        is the entire preceding block where HMA50 <= HMA130 -> return min(low) over that block.
      - If currently HMA50 <= HMA130 (cross hasn't happened yet), return min(low) of the current
        down-stretch so far (up to entry_ist).
    For a SHORT/OPPOSING option (sell_sym, wanting HMA50 < HMA130):
      - If currently HMA50 < HMA130, find the most recent downward cross; the previous stretch
        is the entire preceding block where HMA50 >= HMA130 -> return max(high) over that block.
      - If currently HMA50 >= HMA130, return max(high) of the current up-stretch so far.
    Also return (prev_stretch_val, bars_in_stretch, kind).
    """
    d = oi.get(sym)
    bars = ohlc_raw.get(sym)
    if not d or not bars:
        return None, 0, "no_data"
    # Build aligned HMA50/130 array lookup by ist
    ist_to_i = d["idx"]
    ei = find_idx(bars, entry_ist)
    if ei < 1:
        return None, 0, "too_short"

    def diff_at(j):
        bi = ist_to_i.get(bars[j][0])
        if bi is None:
            return None
        h50, h130 = d["h50"][bi], d["h130"][bi]
        if h50 is None or h130 is None:
            return None
        return h50 - h130

    cur_d = diff_at(ei)
    if cur_d is None:
        # Fallback if HMA130 not warmed up yet
        return None, 0, "no_hma130"

    if side == "long_opt":
        if cur_d > 0:
            # Walk back through current UP stretch to find when it crossed above 0
            j = ei
            while j >= 0:
                dj = diff_at(j)
                if dj is not None and dj <= 0:
                    break
                j -= 1
            if j < 0:
                return None, 0, "no_prev_cross"
            # Now collect the entire previous DOWN stretch (diff <= 0)
            end_s = j
            while j >= 0:
                dj = diff_at(j)
                if dj is not None and dj > 0:
                    break
                j -= 1
            start_s = j + 1
            lows = [bars[k][3] for k in range(start_s, end_s + 1)]
            return min(lows), len(lows), "prev_cross_stretch"
        else:
            # Still in down stretch: low of current stretch so far
            j = ei
            while j >= 0:
                dj = diff_at(j)
                if dj is not None and dj > 0:
                    break
                j -= 1
            start_s = j + 1
            lows = [bars[k][3] for k in range(start_s, ei + 1)]
            return min(lows), len(lows), "current_stretch"
    else:
        # opposing option (sell_sym): want its HIGH of previous UP stretch
        if cur_d < 0:
            j = ei
            while j >= 0:
                dj = diff_at(j)
                if dj is not None and dj >= 0:
                    break
                j -= 1
            if j < 0:
                return None, 0, "no_prev_cross"
            end_s = j
            while j >= 0:
                dj = diff_at(j)
                if dj is not None and dj < 0:
                    break
                j -= 1
            start_s = j + 1
            highs = [bars[k][2] for k in range(start_s, end_s + 1)]
            return max(highs), len(highs), "prev_cross_stretch"
        else:
            j = ei
            while j >= 0:
                dj = diff_at(j)
                if dj is not None and dj < 0:
                    break
                j -= 1
            start_s = j + 1
            highs = [bars[k][2] for k in range(start_s, ei + 1)]
            return max(highs), len(highs), "current_stretch"


def recent_swing_low_high(sym, entry_ist, side="long_opt", lookback=24):
    """Simple recent 24-bar (1 trading day) swing low/high fallback for comparison."""
    bars = ohlc_raw.get(sym)
    if not bars:
        return None
    ei = find_idx(bars, entry_ist)
    if ei < 1:
        return None
    win = bars[max(0, ei - lookback): ei + 1]
    return min(b[3] for b in win) if side == "long_opt" else max(b[2] for b in win)


# Filter to Phase-1 Core trades
core_rows = [r for r in all_rows if (not r["is_0915"]) and (not r["short_btw"]) and (r["skew"] < 2.2)]
print(f"\nPhase-1 Core trades (3Y, 2024-2026): {len(core_rows)} | DTE>=4 (have Opp Buy): {sum(1 for r in core_rows if r['dte']>=4)}")

# --- Baseline v2 Phase-1 P3 (exact official numbers) ---
cfg_base = {"short_btw_filter": True, "skew_max": 2.2, "spread_lots": SP_LOTS, "buy_lots": BY_LOTS,
            "rally": 1.25, "lo": 0.97, "hi": 1.06, "cap": 400.0, "raw": False}
p3_base = v2.build_portfolios(all_rows, oi, cfg_base)["p3"]

def summarize(name, evs):
    n = len(evs)
    if not n:
        return
    gross = sum(e["rupees"] for e in evs)
    net = gross - COST * n
    wins = sum(1 for e in evs if (e["rupees"] - COST) > 0)
    gw = sum(e["rupees"] - COST for e in evs if (e["rupees"] - COST) > 0)
    gl = -sum(e["rupees"] - COST for e in evs if (e["rupees"] - COST) < 0)
    pf = gw / gl if gl > 0 else 999.0
    cum = pk = dd = 0.0
    by_yr = defaultdict(float)
    for e in sorted(evs, key=lambda x: x["entry_ist"]):
        v = e["rupees"] - COST
        cum += v; pk = max(pk, cum); dd = max(dd, pk - cum)
        by_yr[e["entry_ist"][:4]] += v
    print(f"  {name:46s} | n={n:2d} | WR={100*wins/n:4.1f}% | Net={net:+9,.0f} | PF={pf:4.2f} | DD={dd:6,.0f} | 24:{by_yr['2024']:+8,.0f} 25:{by_yr['2025']:+8,.0f} 26:{by_yr['2026']:+8,.0f}")

print("\n=== BASELINE (Strict v2, Intrabar Stops, -₹1,100/tr, Lot=65) ===")
summarize("Phase-1 Full P3 (Core+Split+B+Rev)", p3_base)
core_only_base = [e for e in p3_base if e["kind"] == "CORE"]
summarize("  Core Only (Spread+Split Opp+B)", core_only_base)

# =========================================================================
# TEST 1: OPP-BUY EXIT / TRAIL VARIANTS ON 3-YEAR PHASE-1 CORE (DTE >= 4)
# =========================================================================
print("\n=== TEST 1: OPP-BUY EXIT / TRAIL VARIANTS (3-Year Phase-1 Core DTE>=4, Lot=65, Intrabar SL) ===")

def sim_opp_variant(r, sl_pct=0.65, trail_mode="fib_split", arm_pct=None, trail_ma="hma50", be_arm=None):
    """Simulate Opp Buy (1 lot) from entry_ist up to expiry 15:15 or GIFT exit depending on mode."""
    sym = r["opp_symbol"]
    d = oi.get(sym)
    bars = ohlc_raw.get(sym)
    if not d or not bars:
        return 0.0, r["exit_ist"], "no_data"
    ent_px = float(r["opp_entry_c"])
    ei = find_idx(bars, r["entry_ist"])
    xi_gift = find_idx(bars, r["exit_ist"])
    exp_last = find_idx(bars, f"{r['expiry_date']} 15:15")
    if ei < 0 or xi_gift < 0:
        return 0.0, r["exit_ist"], "no_idx"

    if trail_mode == "fib_split":
        # Exact v2 split exit
        pts, xist = v2.opp_pnl_split(r, oi)
        return pts, xist, "fib_split"

    # Generic intrabar-stop + trail simulator
    stop_px = (sl_pct * ent_px) if sl_pct is not None else None
    be_active = False
    peak = ent_px
    end_lim = exp_last if (trail_mode in ("arm_trail_free", "arm_trail_after_fib") and exp_last >= xi_gift) else xi_gift
    if trail_mode == "arm_trail_after_fib" and r["exit_reason"] != "target":
        end_lim = xi_gift

    for j in range(ei + 1, end_lim + 1):
        b_ist, bo, bh, bl, bc = bars[j]
        # 1. Hard SL / BE stop on intrabar low
        eff_stop = stop_px
        if be_active:
            eff_stop = max(eff_stop, ent_px) if eff_stop is not None else ent_px
        if eff_stop is not None and bl <= eff_stop:
            fill = bo if bo < eff_stop else eff_stop
            why = "be_stop" if (be_active and eff_stop == ent_px) else "hard_sl"
            return fill - ent_px, b_ist, why

        # Update peak (using bar high after stop check — conservative)
        peak = max(peak, bh)
        if be_arm is not None and peak >= be_arm * ent_px:
            be_active = True

        # 2. If GIFT stopped or reversed before Fib target (for free/after_fib modes), close at GIFT exit!
        if trail_mode == "arm_trail_after_fib" and j == xi_gift and r["exit_reason"] != "target":
            return bc - ent_px, b_ist, "gift_exit"
        if trail_mode == "arm_trail_after_fib" and j >= xi_gift and r["exit_reason"] == "target":
            # Only trail after Fib target touch AND armed
            pass

        # 3. Trail exit on 15m close
        armed = (arm_pct is not None and peak >= arm_pct * ent_px)
        if trail_mode in ("arm_trail_free", "arm_trail_to_gift") and armed:
            ind = ind_at(sym, b_ist)
            ref = ind[trail_ma] if ind else None
            if ref is not None and bc < ref:
                return bc - ent_px, b_ist, f"trail_{trail_ma}"
        elif trail_mode == "arm_trail_after_fib" and j >= xi_gift and armed:
            ind = ind_at(sym, b_ist)
            ref = ind[trail_ma] if ind else None
            if ref is not None and bc < ref:
                return bc - ent_px, b_ist, f"trail_{trail_ma}"

        # 4. At GIFT exit for modes capped at GIFT exit
        if trail_mode in ("sl_only_to_gift", "arm_trail_to_gift") and j == xi_gift:
            return bc - ent_px, b_ist, "gift_exit"

    last_ist, _, _, _, last_c = bars[end_lim]
    return last_c - ent_px, last_ist, "end_bar"

opp_variants = [
    ("V0: Current v2 Split-Exit (Fib+HMA50+0.85)", dict(sl_pct=0.65, trail_mode="fib_split")),
    ("V1: -35% SL only (hold to GIFT exit)",       dict(sl_pct=0.65, trail_mode="sl_only_to_gift")),
    ("V2: -35% SL + HMA50 trail @+35% (to expiry)",dict(sl_pct=0.65, trail_mode="arm_trail_free", arm_pct=1.35, trail_ma="h50")),
    ("V3: -35% SL + HMA50 trail @+60% (to expiry)",dict(sl_pct=0.65, trail_mode="arm_trail_free", arm_pct=1.60, trail_ma="h50")),
    ("V4: -35% SL + HMA50 trail @+60% (to GIFT)",  dict(sl_pct=0.65, trail_mode="arm_trail_to_gift", arm_pct=1.60, trail_ma="h50")),
    ("V5: -35% SL + HMA50 trail @+60% after Fib",  dict(sl_pct=0.65, trail_mode="arm_trail_after_fib", arm_pct=1.60, trail_ma="h50")),
    ("V6: -35% SL + BE@+20% + HMA50 @+60%",        dict(sl_pct=0.65, trail_mode="arm_trail_free", arm_pct=1.60, trail_ma="h50", be_arm=1.20)),
    ("V7: -35% SL + BE@+25% + v2 Split-Exit?",     dict(sl_pct=0.65, trail_mode="arm_trail_to_gift", arm_pct=1.50, trail_ma="h130", be_arm=1.25)),
    ("V8: -35% SL + HMA130 trail @+60% (to exp)",  dict(sl_pct=0.65, trail_mode="arm_trail_free", arm_pct=1.60, trail_ma="h130")),
    ("V9: -35% SL + SMA50 trail @+60% (to exp)",   dict(sl_pct=0.65, trail_mode="arm_trail_free", arm_pct=1.60, trail_ma="s50")),
    ("V10: -35% SL + HMA50 trail @+80% (to exp)",  dict(sl_pct=0.65, trail_mode="arm_trail_free", arm_pct=1.80, trail_ma="h50")),
    ("V11: -35% SL + HMA50 trail @+100% (to exp)", dict(sl_pct=0.65, trail_mode="arm_trail_free", arm_pct=2.00, trail_ma="h50")),
]

dte4_core = [r for r in core_rows if r["dte"] >= 4]
for lbl, kw in opp_variants:
    tot_rs = 0.0
    gw = gl = 0.0
    wins = 0
    by_yr = defaultdict(float)
    reasons = defaultdict(int)
    for r in dte4_core:
        pts, _, why = sim_opp_variant(r, **kw)
        rs = pts * LOT
        tot_rs += rs
        by_yr[r["entry_ist"][:4]] += rs
        reasons[why] += 1
        if rs > 0: wins += 1; gw += rs
        elif rs < 0: gl += -rs
    pf = gw / gl if gl > 0 else 999.0
    print(f"  {lbl:44s} | n={len(dte4_core)} | WR={100*wins/len(dte4_core):4.1f}% | OppRs={tot_rs:+9,.0f} | PF={pf:4.2f} | 24:{by_yr['2024']:+8,.0f} 25:{by_yr['2025']:+8,.0f} 26:{by_yr['2026']:+8,.0f}")

# =========================================================================
# TEST 2: "OPPOSITE OPTION STILL ABOVE SMA50" & OWN OPTION AT CORE ENTRY
# =========================================================================
print("\n=== TEST 2: OPPOSING (sell_sym) & BOUGHT (opp_sym) SMA50 TIMING AT CORE ENTRY (3Y Phase-1 Core) ===")
# Note: in Phase-1, core_only_base has exact v2 P&L (3*Spread + 1*SplitOpp + IdeaB)
ev_by_no = {e["source_trade_no"]: e for e in core_only_base}

def group_stats(lbl, rows_sub):
    evs = [ev_by_no[r["trade_no"]] for r in rows_sub if r["trade_no"] in ev_by_no]
    n = len(evs)
    if not n:
        print(f"  {lbl:52s} | n= 0")
        return
    gross = sum(e["rupees"] for e in evs)
    net = gross - COST * n
    wins = sum(1 for e in evs if (e["rupees"] - COST) > 0)
    gw = sum(e["rupees"] - COST for e in evs if (e["rupees"] - COST) > 0)
    gl = -sum(e["rupees"] - COST for e in evs if (e["rupees"] - COST) < 0)
    pf = gw / gl if gl > 0 else 999.0
    by_yr = defaultdict(float)
    for e in evs:
        by_yr[e["entry_ist"][:4]] += e["rupees"] - COST
    print(f"  {lbl:52s} | n={n:2d} | WR={100*wins/n:4.1f}% | Net={net:+9,.0f} | PF={pf:4.2f} | Avg={net/n:+7,.0f} | 24:{by_yr['2024']:+7,.0f} 25:{by_yr['2025']:+8,.0f} 26:{by_yr['2026']:+8,.0f}")

# Annotate core_rows with entry indicator states for sell_symbol and opp_symbol
for r in core_rows:
    si = ind_at(r["sell_symbol"], r["entry_ist"])
    oi_ = ind_at(r["opp_symbol"], r["entry_ist"])
    r["sell_gt_s50"] = (si["c"] > si["s50"]) if (si and si["s50"] is not None) else None
    r["sell_h_up"] = (si["h50"] > si["h130"]) if (si and si["h130"] is not None) else None
    r["opp_gt_s50"] = (oi_["c"] > oi_["s50"]) if (oi_ and oi_["s50"] is not None) else None
    r["opp_h_up"] = (oi_["h50"] > oi_["h130"]) if (oi_ and oi_["h130"] is not None) else None

group_stats("ALL Phase-1 Core trades", core_rows)
group_stats("  Opposing (sell_sym) > SMA50 (still strong/early)", [r for r in core_rows if r["sell_gt_s50"] is True])
group_stats("  Opposing (sell_sym) <= SMA50 (already weak/late)", [r for r in core_rows if r["sell_gt_s50"] is False])
group_stats("  Opposing (sell_sym) HMA50 > HMA130", [r for r in core_rows if r["sell_h_up"] is True])
group_stats("  Opposing (sell_sym) HMA50 <= HMA130", [r for r in core_rows if r["sell_h_up"] is False])
group_stats("  Bought (opp_sym) > SMA50", [r for r in core_rows if r["opp_gt_s50"] is True])
group_stats("  Bought (opp_sym) <= SMA50", [r for r in core_rows if r["opp_gt_s50"] is False])
group_stats("  Bought (opp_sym) HMA50 > HMA130", [r for r in core_rows if r["opp_h_up"] is True])
group_stats("  Bought (opp_sym) HMA50 <= HMA130", [r for r in core_rows if r["opp_h_up"] is False])
group_stats("  BOTH sell_sym > SMA50 AND opp_sym > SMA50", [r for r in core_rows if r["sell_gt_s50"] is True and r["opp_gt_s50"] is True])

# =========================================================================
# TEST 3: PREVIOUS STRETCH LOW (OWN/OPP) vs OPPOSITE STRETCH HIGH (SELL) SL
# =========================================================================
print("\n=== TEST 3: STRETCH-BASED SLs vs FIXED -35% SL (3-Year Phase-1 Core DTE>=4, Intrabar) ===")
print("  (Using exact crossPullback.js stretch definition: entire prior opposite HMA50/130 block)")

# Diagnostic: how far away are the stretch SLs on entry?
own_dists, opp_dists = [], []
own_kinds, opp_kinds = defaultdict(int), defaultdict(int)
for r in dte4_core:
    ol, on_b, okind = prev_stretch_levels(r["opp_symbol"], r["entry_ist"], "long_opt")
    sh, sn_b, skind = prev_stretch_levels(r["sell_symbol"], r["entry_ist"], "opp_opt")
    own_kinds[okind] += 1; opp_kinds[skind] += 1
    r["_own_sl"] = ol; r["_own_sl_kind"] = okind
    r["_opp_hi"] = sh; r["_opp_hi_kind"] = skind
    if ol is not None and r["opp_entry_c"]:
        own_dists.append(100.0 * (ol / float(r["opp_entry_c"]) - 1.0))
    if sh is not None and r["sell_entry_c"]:
        opp_dists.append(100.0 * (sh / float(r["sell_entry_c"]) - 1.0))

print(f"  Own (Opp-buy) stretch low coverage: {dict(own_kinds)} | median dist={sorted(own_dists)[len(own_dists)//2]:+.1f}% (avg {sum(own_dists)/len(own_dists):+.1f}%)")
print(f"  Sell (opposing) stretch high coverage: {dict(opp_kinds)} | median dist={sorted(opp_dists)[len(opp_dists)//2]:+.1f}% (avg {sum(opp_dists)/len(opp_dists):+.1f}%)")

def sim_opp_stretch_sl(r, mode="fixed35", exit_spread_too=False):
    """
    Compare SL types on Opp Buy (using v2 Fib-split exit logic once Fib hit):
      - fixed35: opp_low <= 0.65 * opp_entry
      - own_stretch_low: opp_low < prev_stretch_low(opp_sym)
      - opp_stretch_high: sell_high > prev_stretch_high(sell_sym)
      - own_swing24_low: opp_low < 24-bar low(opp_sym)
      - opp_swing24_high: sell_high > 24-bar high(sell_sym)
      - either_stretch: own_stretch_low OR opp_stretch_high (whichever hits first)
      - capped_own: max(0.65*ent, own_stretch_low) — tighter of -35% and stretch low
      - capped_opp: opp_stretch_high OR -35% floor (whichever hits first)
    """
    osym, ssym, bsym = r["opp_symbol"], r["sell_symbol"], r["buy_symbol"]
    obars = ohlc_raw.get(osym)
    sbars = ohlc_raw.get(ssym)
    bbars = ohlc_raw.get(bsym)
    if not obars or not sbars:
        return 0.0, float(r["actual_spread_pnl"]), "no_data"

    ent_o = float(r["opp_entry_c"])
    ei_o = find_idx(obars, r["entry_ist"])
    xi_o = find_idx(obars, r["exit_ist"])
    if ei_o < 0 or xi_o < 0:
        return 0.0, float(r["actual_spread_pnl"]), "no_idx"

    # Build sell_sym and buy_sym bar maps by ist for exact same-bar checking
    s_map = {b[0]: b for b in sbars}
    b_map = {b[0]: b for b in bbars} if bbars else {}

    own_sl = r["_own_sl"]
    opp_hi = r["_opp_hi"]
    own_sw = recent_swing_low_high(osym, r["entry_ist"], "long_opt", 24)
    opp_sw = recent_swing_low_high(ssym, r["entry_ist"], "opp_opt", 24)

    fix_sl = 0.65 * ent_o
    # Start from bar after entry up to exit_ist (and if we don't hit SL, fall back to v2.opp_pnl_split!)
    sl_hit_pts = None
    sl_hit_sp_pts = None
    hit_why = "no_sl"

    for j in range(ei_o + 1, xi_o + 1):
        ist, oo, oh, ol, oc = obars[j]
        sb = s_map.get(ist)
        hit = False
        fill_o = None

        if mode == "fixed35":
            if ol <= fix_sl:
                hit = True; fill_o = oo if oo < fix_sl else fix_sl; hit_why = "fixed35"
        elif mode == "own_stretch_low":
            if own_sl is not None and ol < own_sl:
                hit = True; fill_o = oo if oo < own_sl else own_sl; hit_why = "own_stretch"
        elif mode == "opp_stretch_high":
            if sb and opp_hi is not None and sb[2] > opp_hi:
                hit = True; fill_o = oc; hit_why = "opp_stretch"
        elif mode == "own_swing24_low":
            if own_sw is not None and ol < own_sw:
                hit = True; fill_o = oo if oo < own_sw else own_sw; hit_why = "own_sw24"
        elif mode == "opp_swing24_high":
            if sb and opp_sw is not None and sb[2] > opp_sw:
                hit = True; fill_o = oc; hit_why = "opp_sw24"
        elif mode == "either_stretch":
            hit_own = (own_sl is not None and ol < own_sl)
            hit_opp = (sb is not None and opp_hi is not None and sb[2] > opp_hi)
            if hit_own or hit_opp:
                hit = True
                fill_o = (oo if oo < own_sl else own_sl) if hit_own else oc
                hit_why = "either_own" if hit_own else "either_opp"
        elif mode == "capped_own":
            eff = max(fix_sl, own_sl) if own_sl is not None else fix_sl
            if ol <= eff:
                hit = True; fill_o = oo if oo < eff else eff; hit_why = "cap_own"
        elif mode == "capped_opp":
            if ol <= fix_sl:
                hit = True; fill_o = oo if oo < fix_sl else fix_sl; hit_why = "cap_fix35"
            elif sb and opp_hi is not None and sb[2] > opp_hi:
                hit = True; fill_o = oc; hit_why = "cap_opp"
        elif mode == "no_sl":
            pass

        if hit:
            sl_hit_pts = fill_o - ent_o
            if sb and ist in b_map:
                bb = b_map[ist]
                cred_in = float(r["sell_entry_c"]) - float(r["buy_entry_c"])
                deb_out = sb[4] - bb[4]
                sl_hit_sp_pts = cred_in - deb_out
            else:
                sl_hit_sp_pts = float(r["actual_spread_pnl"])
            break

    if sl_hit_pts is not None:
        sp_pts = sl_hit_sp_pts if exit_spread_too else float(r["actual_spread_pnl"])
        return sl_hit_pts, sp_pts, hit_why

    # Not stopped out before exit_ist -> use exact v2.opp_pnl_split (with SL disabled for post-Fib trail if no_sl)
    if mode == "no_sl":
        pts, _, _ = sim_opp_variant(r, sl_pct=None, trail_mode="sl_only_to_gift")
        return pts, float(r["actual_spread_pnl"]), "gift_exit"
    pts, _ = v2.opp_pnl_split(r, oi)
    return pts, float(r["actual_spread_pnl"]), "v2_split"

# Run on ALL core trades for spread impact check AND DTE>=4 for Opp impact
sl_modes = [
    ("no_sl",             "No SL (hold to GIFT exit)"),
    ("fixed35",           "Fixed -35% SL (Phase-1 baseline)"),
    ("own_stretch_low",   "Own/Opp prev stretch LOW (exact HMA cross)"),
    ("opp_stretch_high",  "Opposite/Sell prev stretch HIGH (exact cross)"),
    ("either_stretch",    "Either stretch (whichever hits first)"),
    ("capped_own",        "Tighter of -35% and Own stretch LOW"),
    ("capped_opp",        "-35% OR Opposite stretch HIGH"),
    ("own_swing24_low",   "Own/Opp 24-bar (1-day) swing LOW"),
    ("opp_swing24_high",  "Opposite/Sell 24-bar (1-day) swing HIGH"),
]

print("\n  --- A. Effect on Opp Buy Leg Only (1 lot, 3Y DTE>=4 Core trades) ---")
for mode, lbl in sl_modes:
    tot = gw = gl = wins = hits = 0.0
    by_yr = defaultdict(float)
    for r in dte4_core:
        op_pts, _, why = sim_opp_stretch_sl(r, mode=mode, exit_spread_too=False)
        rs = op_pts * LOT
        tot += rs; by_yr[r["entry_ist"][:4]] += rs
        if rs > 0: wins += 1; gw += rs
        elif rs < 0: gl += -rs
        if why not in ("v2_split", "gift_exit", "no_data", "no_idx"):
            hits += 1
    pf = gw / gl if gl > 0 else 999.0
    print(f"  {lbl:44s} | SLhits={int(hits):2d} | WR={100*wins/len(dte4_core):4.1f}% | OppRs={tot:+9,.0f} | PF={pf:4.2f} | 24:{by_yr['2024']:+8,.0f} 25:{by_yr['2025']:+8,.0f} 26:{by_yr['2026']:+8,.0f}")

print("\n  --- B. Effect if SL Closes the ENTIRE Position (3x Spread + 1x Opp Buy, 3Y DTE>=4 Core) ---")
for mode, lbl in sl_modes:
    tot = gw = gl = wins = hits = 0.0
    by_yr = defaultdict(float)
    for r in dte4_core:
        op_pts, sp_pts, why = sim_opp_stretch_sl(r, mode=mode, exit_spread_too=True)
        rs = (SP_LOTS * sp_pts + BY_LOTS * op_pts) * LOT
        tot += rs; by_yr[r["entry_ist"][:4]] += rs
        if rs > 0: wins += 1; gw += rs
        elif rs < 0: gl += -rs
        if why not in ("v2_split", "gift_exit", "no_data", "no_idx"):
            hits += 1
    pf = gw / gl if gl > 0 else 999.0
    print(f"  {lbl:44s} | SLhits={int(hits):2d} | WR={100*wins/len(dte4_core):4.1f}% | TotRs={tot:+9,.0f} | PF={pf:4.2f} | 24:{by_yr['2024']:+8,.0f} 25:{by_yr['2025']:+8,.0f} 26:{by_yr['2026']:+8,.0f}")

# Print side-by-side detail on the key trades where own_stretch_low vs opp_stretch_high differed!
print("\n  --- C. Trades where Stretch SLs fired (detail) ---")
for r in dte4_core:
    o_pts, _, o_why = sim_opp_stretch_sl(r, "own_stretch_low", False)
    s_pts, _, s_why = sim_opp_stretch_sl(r, "opp_stretch_high", False)
    f_pts, _, f_why = sim_opp_stretch_sl(r, "fixed35", False)
    if (o_why == "own_stretch") or (s_why == "opp_stretch") or (f_why == "fixed35"):
        ol_pct = (100*(r["_own_sl"]/float(r["opp_entry_c"])-1)) if r["_own_sl"] is not None else float("nan")
        sh_pct = (100*(r["_opp_hi"]/float(r["sell_entry_c"])-1)) if r["_opp_hi"] is not None else float("nan")
        print(f"  #{r['trade_no']:4d} {r['entry_ist']} {r['side']:5s} {r['exit_reason']:6s} | Fix35:{f_pts*LOT:+8,.0f}({f_why:8s}) | OwnStr({ol_pct:+5.0f}%):{o_pts*LOT:+8,.0f}({o_why:11s}) | OppStr({sh_pct:+5.0f}%):{s_pts*LOT:+8,.0f}({s_why:11s})")
