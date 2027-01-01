import math
import sqlite3
import sys
from datetime import datetime

sys.path.insert(0, "/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch")
from analyze_3month_300w import load_series, bar_ind

DB_PATH = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
LOT = 65

conn = sqlite3.connect(DB_PATH)
conn.row_factory = sqlite3.Row


def wma_series(vals, period):
    n = len(vals)
    out = [None] * n
    if n < period:
        return out
    denom = period * (period + 1) / 2.0
    for i in range(period - 1, n):
        s = 0.0
        ok = True
        for j in range(period):
            v = vals[i - period + 1 + j]
            if v is None:
                ok = False
                break
            s += v * (j + 1)
        if ok:
            out[i] = s / denom
    return out


def hma_series(vals, period):
    half = max(1, period // 2)
    sq = max(1, int(round(math.sqrt(period))))
    w_half = wma_series(vals, half)
    w_full = wma_series(vals, period)
    diff = [None] * len(vals)
    for i in range(len(vals)):
        if w_half[i] is not None and w_full[i] is not None:
            diff[i] = 2.0 * w_half[i] - w_full[i]
    return wma_series(diff, sq)


def sma_series(vals, period):
    n = len(vals)
    out = [None] * n
    if n < period:
        return out
    s = sum(vals[:period])
    out[period - 1] = s / period
    for i in range(period, n):
        s += vals[i] - vals[i - period]
        out[i] = s / period
    return out


# Load all option bars and compute full HMA50, HMA130, SMA50 series per contract
print("Loading 125,762 option bars and computing HMA50, HMA130, SMA50...")
raw_bars = {}
for r in conn.execute("SELECT symbol, ts_ms, ist, close FROM gocharting_option_bars ORDER BY symbol, ts_ms"):
    raw_bars.setdefault(r["symbol"], []).append((r["ist"], r["close"]))

opt_ind = {}
for sym, seq in raw_bars.items():
    closes = [x[1] for x in seq]
    ists = [x[0] for x in seq]
    h50 = hma_series(closes, 50)
    h130 = hma_series(closes, 130)
    s50 = sma_series(closes, 50)
    opt_ind[sym] = {
        "ists": ists,
        "closes": closes,
        "h50": h50,
        "h130": h130,
        "s50": s50,
        "idx": {ist: i for i, ist in enumerate(ists)},
    }

rows = [dict(r) for r in conn.execute("SELECT * FROM option_trades_300w WHERE trade_no BETWEEN 2 AND 102 ORDER BY entry_ist, trade_no")]
gift = load_series(conn, 291849)
nifty = load_series(conn, 256265)

# Build NIFTY bar lookup for regime chop vs trend check
nifty_by_ist = {}
from analyze_3month_300w import ts_to_ist
for idx_i, row_n in enumerate(nifty["rows"]):
    ist_s = ts_to_ist(row_n[0])
    nifty_by_ist[ist_s] = (idx_i, row_n[4])

for r in rows:
    gi = bar_ind(gift, r["entry_ist"])
    g_btw = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
    r["is_flt57"] = not (r["side"] == "short" and g_btw) and not r["entry_ist"].endswith("09:15")
    r["skew"] = (r["opp_entry_c"] / r["sell_entry_c"]) if r["sell_entry_c"] else 999.0
    r["is_flt41"] = r["is_flt57"] and r["skew"] < 2.2

# ==============================================================================
# PART 1: WHERE ARE WE LOSING THE EDGE? (Expiry Zero Truth vs Our Exits)
# ==============================================================================
print("\n=== PART 1: EXPIRY SETTLEMENT vs STRATEGY EXIT (WHERE DO WE LOSE EDGE?) ===")
for sub_name, sub in [("ALL 98 TRADES", rows), ("41 SKEW-FILTERED TRADES", [x for x in rows if x["is_flt41"]])]:
    print(f"\n--- {sub_name} ---")
    sell_zero_cnt = 0
    shaken_out_but_zero = []
    target_left_on_table = []
    true_itm_blowups = []
    hold_to_exp_spread_pnls = []
    actual_spread_pnls = []

    for r in sub:
        s_data = opt_ind.get(r["sell_symbol"])
        b_data = opt_ind.get(r["buy_symbol"])
        o_data = opt_ind.get(r["opp_symbol"])
        if not s_data or not b_data:
            continue
        # Last bar on or before expiry_date 15:30
        exp_d = r["expiry_date"]
        s_exp_bars = [(ist, c) for ist, c in zip(s_data["ists"], s_data["closes"]) if ist[:10] <= exp_d]
        b_exp_bars = [(ist, c) for ist, c in zip(b_data["ists"], b_data["closes"]) if ist[:10] <= exp_d]
        o_exp_bars = [(ist, c) for ist, c in zip(o_data["ists"], o_data["closes"]) if ist[:10] <= exp_d] if o_data else []
        s_final, s_last_t = s_exp_bars[-1][1], s_exp_bars[-1][0]
        b_final = b_exp_bars[-1][1]
        o_final = o_exp_bars[-1][1] if o_exp_bars else None

        cred = r["sell_entry_c"] - r["buy_entry_c"]
        exp_spread_pnl = cred - (s_final - b_final)
        hold_to_exp_spread_pnls.append(exp_spread_pnl)
        actual_spread_pnls.append(r["actual_spread_pnl"])

        expired_zero = s_final <= 2.0  # essentially 0 at expiry
        if expired_zero:
            sell_zero_cnt += 1
        if r["actual_spread_pnl"] < 0 and expired_zero:
            shaken_out_but_zero.append((r, s_final, exp_spread_pnl))
        elif r["actual_spread_pnl"] < 0 and not expired_zero:
            true_itm_blowups.append((r, s_final, exp_spread_pnl))
        elif r["exit_reason"] == "target":
            target_left_on_table.append((r, s_final, exp_spread_pnl, exp_spread_pnl - r["actual_spread_pnl"], o_final))

    print(f"  Total trades: {len(sub)}")
    print(f"  Sell leg eventually expired ~0 (<= Rs 2): {sell_zero_cnt}/{len(sub)} ({100*sell_zero_cnt/len(sub):.1f}%)")
    print(f"  Actual Spread Net: {sum(actual_spread_pnls):+.1f} pts | Blind Hold-to-Expiry Spread Net: {sum(hold_to_exp_spread_pnls):+.1f} pts")
    print(f"  1) SHAKEN OUT ON STOP, YET SELL STRIKE EXPIRED AT ZERO: {len(shaken_out_but_zero)} trades")
    if shaken_out_but_zero:
        lost_pts = sum(x[0]["actual_spread_pnl"] for x in shaken_out_but_zero)
        would_have_made = sum(x[2] for x in shaken_out_but_zero)
        print(f"     -> Actual booked on these: {lost_pts:+.1f} pts | If held to 0 at expiry: {would_have_made:+.1f} pts (Edge leaked = {would_have_made - lost_pts:+.1f} pts!)")
    print(f"  2) GENUINE WRONG DIRECTION (Sell strike expired ITM): {len(true_itm_blowups)} trades")
    if true_itm_blowups:
        lost_pts = sum(x[0]["actual_spread_pnl"] for x in true_itm_blowups)
        would_have_lost = sum(x[2] for x in true_itm_blowups)
        print(f"     -> Actual booked with GIFT SL: {lost_pts:+.1f} pts | If held unstopped to expiry: {would_have_lost:+.1f} pts (SL SAVED = {lost_pts - would_have_lost:+.1f} pts!)")
    print(f"  3) EXITED AT FIB TARGET EARLY: {len(target_left_on_table)} trades")
    if target_left_on_table:
        booked = sum(x[0]["actual_spread_pnl"] for x in target_left_on_table)
        exp_val = sum(x[2] for x in target_left_on_table)
        z_cnt = sum(1 for x in target_left_on_table if x[1] <= 2.0)
        rev_against_after_fib = sum(1 for x in target_left_on_table if x[2] < x[0]["actual_spread_pnl"])
        print(f"     -> Still expired at 0: {z_cnt}/{len(target_left_on_table)} | Reversed worse after Fib touch: {rev_against_after_fib}/{len(target_left_on_table)}")
        print(f"     -> Booked at Fib: {booked:+.1f} pts | Held to expiry: {exp_val:+.1f} pts")

# ==============================================================================
# PART 2: EMPIRICAL TEST OF USER'S OBSERVATION ACROSS ALL 274 OPTION CONTRACTS
# "When choppy, SMA50 becomes resistance; when trending, option takes support on HMA50 & HMA130"
# ==============================================================================
print("\n=== PART 2: TESTING USER'S HYPOTHESIS ACROSS ALL 274 OPTION CONTRACTS (125,762 BARS) ===")

# Test A: SMA50 as RESISTANCE on option strikes
# Event: Option is below SMA50 (prev_close < prev_sma50 * 0.97), rallies up to test SMA50
# (close within [0.97*sma50, 1.03*sma50]). Split by Choppy/Decaying regime (HMA50 < HMA130 or SMA50 falling)
# vs Bullish Option Trend regime (HMA50 > HMA130 and SMA50 rising).
sma_res_chop = []
sma_res_trend = []

# Test B: HMA50 & HMA130 as SUPPORT during Option Uptrend (HMA50 > HMA130 and close > SMA50 at prior peak)
# Event: Option is in confirmed uptrend (HMA50 > HMA130, HMA130 rising), price pulls back from above HMA50
# to test HMA50 (within +-3% of HMA50, still >= HMA130). Does it bounce higher over next 4..12 bars?
hma50_sup_trend = []
hma50_sup_chop = []
hma130_sup_trend = []

for sym, d in opt_ind.items():
    closes, h50, h130, s50, ists = d["closes"], d["h50"], d["h130"], d["s50"], d["ists"]
    n = len(closes)
    last_sma_evt = -10
    last_hma_evt = -10
    last_h130_evt = -10
    for i in range(145, n - 12):
        c = closes[i]
        if c < 15:  # skip penny garbage < Rs 15
            continue
        sm = s50[i]
        sm_prev4 = s50[i - 4]
        hm50 = h50[i]
        hm130 = h130[i]
        hm130_prev4 = h130[i - 4]
        if None in (sm, sm_prev4, hm50, hm130, hm130_prev4):
            continue

        # Check NIFTY index chop vs trend over past 16 bars (~4 hours):
        # Efficiency ratio ER = |net move| / sum(|bar moves|)
        er = None
        if ists[i] in nifty_by_ist:
            ni_idx, _ = nifty_by_ist[ists[i]]
            if ni_idx >= 16:
                net_mv = abs(nifty["rows"][ni_idx][4] - nifty["rows"][ni_idx - 16][4])
                path_mv = sum(abs(nifty["rows"][k][4] - nifty["rows"][k - 1][4]) for k in range(ni_idx - 15, ni_idx + 1))
                er = net_mv / path_mv if path_mv > 0 else 0.0

        # A. Rally from below into SMA50 zone [0.96*SMA50, 1.03*SMA50]
        was_below = closes[i - 3] < s50[i - 3] * 0.94 and closes[i - 1] < s50[i - 1]
        at_sma = 0.96 * sm <= c <= 1.03 * sm
        if was_below and at_sma and (i - last_sma_evt >= 8):
            last_sma_evt = i
            # Did SMA50 act as resistance? Check next 8 bars (2 hours):
            # Rejected = fails to close > 1.05 * sm AND drops at least -10% (or closes lower after 8 bars)
            fut8 = closes[i + 1 : i + 9]
            max_f8 = max(fut8)
            end_f8 = closes[i + 8]
            min_f8 = min(fut8)
            rejected = (end_f8 < c) and (max_f8 < sm * 1.08)
            drop_pct = 100.0 * (min_f8 - c) / c
            end_pct = 100.0 * (end_f8 - c) / c
            is_chop = (hm50 <= hm130) or (er is not None and er < 0.30)
            if is_chop:
                sma_res_chop.append((rejected, drop_pct, end_pct))
            else:
                sma_res_trend.append((rejected, drop_pct, end_pct))

        # B. Pullback from above onto HMA50 while option in uptrend (HMA50 > HMA130)
        was_above_h50 = closes[i - 3] > h50[i - 3] * 1.04 and closes[i - 1] >= h50[i - 1]
        at_h50 = 0.97 * hm50 <= c <= 1.03 * hm50
        if was_above_h50 and at_h50 and (i - last_hma_evt >= 8):
            last_hma_evt = i
            fut8 = closes[i + 1 : i + 9]
            max_gain_pct = 100.0 * (max(fut8) - c) / c
            end_pct = 100.0 * (closes[i + 8] - c) / c
            bounced = max_gain_pct >= 12.0 or closes[i + 8] > c
            # Trending option: HMA50 > HMA130, close > SMA50, HMA130 rising
            if hm50 > hm130 and c > sm and hm130 > hm130_prev4:
                hma50_sup_trend.append((bounced, max_gain_pct, end_pct))
            elif hm50 <= hm130 or c < sm:
                hma50_sup_chop.append((bounced, max_gain_pct, end_pct))

        # C. Deeper pullback in uptrend onto HMA130 support (HMA50 > HMA130, HMA130 rising)
        was_above_h130 = closes[i - 4] > h130[i - 4] * 1.08
        at_h130 = 0.97 * hm130 <= c <= 1.03 * hm130
        if hm50 > hm130 and hm130 > hm130_prev4 and was_above_h130 and at_h130 and (i - last_h130_evt >= 8):
            last_h130_evt = i
            fut8 = closes[i + 1 : i + 9]
            max_gain_pct = 100.0 * (max(fut8) - c) / c
            end_pct = 100.0 * (closes[i + 8] - c) / c
            bounced = max_gain_pct >= 12.0 or closes[i + 8] > c
            hma130_sup_trend.append((bounced, max_gain_pct, end_pct))

print(f"1) SMA50 Resistance Test in CHOPPY / DECAY Regime (n={len(sma_res_chop)} touches from below):")
if sma_res_chop:
    rej_rate = 100.0 * sum(1 for x in sma_res_chop if x[0]) / len(sma_res_chop)
    avg_max_drop = sum(x[1] for x in sma_res_chop) / len(sma_res_chop)
    avg_8bar = sum(x[2] for x in sma_res_chop) / len(sma_res_chop)
    print(f"   -> Rejected at SMA50: {rej_rate:.1f}% | Avg 2h max drop after touch: {avg_max_drop:+.1f}% | Avg 2h net change: {avg_8bar:+.1f}%")

print(f"2) SMA50 Resistance Test when Option HMA50 > HMA130 & Index Trending (n={len(sma_res_trend)} touches):")
if sma_res_trend:
    rej_rate = 100.0 * sum(1 for x in sma_res_trend if x[0]) / len(sma_res_trend)
    avg_max_drop = sum(x[1] for x in sma_res_trend) / len(sma_res_trend)
    avg_8bar = sum(x[2] for x in sma_res_trend) / len(sma_res_trend)
    print(f"   -> Rejected at SMA50: {rej_rate:.1f}% | Avg 2h max drop: {avg_max_drop:+.1f}% | Avg 2h net change: {avg_8bar:+.1f}%")

print(f"3) HMA50 Support Test when Option is TRENDING (HMA50 > HMA130, Price > SMA50, n={len(hma50_sup_trend)} pullbacks):")
if hma50_sup_trend:
    b_rate = 100.0 * sum(1 for x in hma50_sup_trend if x[0]) / len(hma50_sup_trend)
    avg_pop = sum(x[1] for x in hma50_sup_trend) / len(hma50_sup_trend)
    avg_8bar = sum(x[2] for x in hma50_sup_trend) / len(hma50_sup_trend)
    print(f"   -> Bounced off HMA50 support: {b_rate:.1f}% | Avg 2h max bounce: {avg_pop:+.1f}% | Avg 2h net change: {avg_8bar:+.1f}%")

print(f"4) HMA50 Pullback when Option is CHOPPY / Below SMA50 (n={len(hma50_sup_chop)} pullbacks):")
if hma50_sup_chop:
    b_rate = 100.0 * sum(1 for x in hma50_sup_chop if x[0]) / len(hma50_sup_chop)
    avg_pop = sum(x[1] for x in hma50_sup_chop) / len(hma50_sup_chop)
    avg_8bar = sum(x[2] for x in hma50_sup_chop) / len(hma50_sup_chop)
    print(f"   -> Bounced: {b_rate:.1f}% | Avg 2h max bounce: {avg_pop:+.1f}% | Avg 2h net change: {avg_8bar:+.1f}%")

print(f"5) HMA130 Major Trend Support Test (HMA50 > HMA130 rising, n={len(hma130_sup_trend)} pullbacks):")
if hma130_sup_trend:
    b_rate = 100.0 * sum(1 for x in hma130_sup_trend if x[0]) / len(hma130_sup_trend)
    avg_pop = sum(x[1] for x in hma130_sup_trend) / len(hma130_sup_trend)
    avg_8bar = sum(x[2] for x in hma130_sup_trend) / len(hma130_sup_trend)
    print(f"   -> Held HMA130 support & bounced: {b_rate:.1f}% | Avg 2h max bounce: {avg_pop:+.1f}% | Avg 2h net change: {avg_8bar:+.1f}%")

# ==============================================================================
# PART 3: CAN WE USE USER'S OBSERVATION DIRECTLY IN OUR STRATEGY (ENTRY OR EXIT)?
# ==============================================================================
print("\n=== PART 3: APPLYING USER'S SMA50 / HMA50 / HMA130 OPTION RULES TO LAYER 1 ===")
# Check 3 concrete applications on the 57 and 41 trades:
# App 1 (Entry Check on Sell Leg): Is Sell leg below its SMA50 (capped by decay resistance) vs above SMA50 (breaking out)?
# App 2 (Stop Filter on Spread): When GIFT hits an intraday/chop stop, what if we ONLY stop out the Credit Spread
#        when the SELL option actually breaks ABOVE its SMA50 (and HMA50 > HMA130 = true option breakout),
#        otherwise if Sell option is STILL capped below SMA50 resistance, it's just index chop — hold the spread!
# App 3 (Runner / SL on Opp Buy Leg): Instead of blind -35% SL or exiting Opp Buy early, what if Opp Buy trails HMA130
#        support once trending (Close > SMA50 and HMA50 > HMA130), or exits if rejected below SMA50?

for sub_name, sub in [("57 FILTERED TRADES", [x for x in rows if x["is_flt57"]]), ("41 SKEW-FILTERED TRADES", [x for x in rows if x["is_flt41"]])]:
    print(f"\n--- {sub_name} ---")
    # App 1: Entry state of Sell leg vs Sell SMA50
    sell_below_sma = [r for r in sub if r["sell_entry_sma50"] is not None and r["sell_entry_c"] <= r["sell_entry_sma50"]]
    sell_above_sma = [r for r in sub if r["sell_entry_sma50"] is not None and r["sell_entry_c"] > r["sell_entry_sma50"]]
    for lbl, grp in [("Sell Entry <= Sell SMA50 (Resistance intact)", sell_below_sma), ("Sell Entry > Sell SMA50 (Option elevated)", sell_above_sma)]:
        if grp:
            w = sum(1 for x in grp if x["actual_spread_pnl"] > 0)
            net = sum(x["actual_spread_pnl"] for x in grp)
            print(f"  [App 1 Spread] {lbl:46s}: n={len(grp):2d} | WR={100*w/len(grp):4.1f}% | SpreadNet={net:+7.1f} (Avg {net/len(grp):+5.1f})")

    # App 1b: Entry state of Opp Buy leg vs Opp SMA50 & HMA50>HMA130
    opp_above_sma = [r for r in sub if r["opp_entry_sma50"] is not None and r["opp_entry_c"] >= r["opp_entry_sma50"]]
    opp_below_sma = [r for r in sub if r["opp_entry_sma50"] is not None and r["opp_entry_c"] < r["opp_entry_sma50"]]
    for lbl, grp in [("Opp Entry >= Opp SMA50 (Cleared chop res)", opp_above_sma), ("Opp Entry < Opp SMA50 (Under chop resistance)", opp_below_sma)]:
        if grp:
            op_pnls = []
            for r in grp:
                sd = opt_ind[r["opp_symbol"]]
                seq = [c for ist, c in zip(sd["ists"], sd["closes"]) if r["entry_ist"] < ist <= r["exit_ist"]]
                sl = r["opp_entry_c"] * 0.65
                p = r["opp_exit_c"] - r["opp_entry_c"]
                for c in seq:
                    if c <= sl:
                        p = c - r["opp_entry_c"]
                        break
                op_pnls.append(p)
            w = sum(1 for p in op_pnls if p > 0)
            print(f"  [App 1b OppBuy] {lbl:45s}: n={len(grp):2d} | WR={100*w/len(grp):4.1f}% | OppNet={sum(op_pnls):+7.1f} (Avg {sum(op_pnls)/len(grp):+5.1f})")

    # App 2: Smart Spread Stop using Sell Option SMA50 Resistance!
    # At exit_ist, if exit_reason == 'stop': check Sell Option's close vs SMA50 & HMA50 vs HMA130!
    # If Sell Option at GIFT stop is STILL <= Sell SMA50 (or HMA50 < HMA130), what happens if we DO NOT panic-stop,
    # and instead hold until either (a) Sell closes > SMA50 AND HMA50 > HMA130 (real option trend against us), or (b) expiry / target?
    smart_sp_pnls = []
    saved_stops = 0
    worsened_stops = 0
    for r in sub:
        if r["exit_reason"] != "stop":
            smart_sp_pnls.append(r["actual_spread_pnl"])
            continue
        sd = opt_ind.get(r["sell_symbol"])
        bd = opt_ind.get(r["buy_symbol"])
        if not sd or not bd or r["exit_ist"] not in sd["idx"]:
            smart_sp_pnls.append(r["actual_spread_pnl"])
            continue
        ex_i = sd["idx"][r["exit_ist"]]
        sm = sd["s50"][ex_i]
        h5 = sd["h50"][ex_i]
        h13 = sd["h130"][ex_i]
        sc = sd["closes"][ex_i]
        # Is Sell option ACTUALLY breaking out above SMA50 + HMA trend, or still below SMA50 resistance?
        if sm is not None and sc <= sm * 1.02:
            # Sell option is STILL capped by SMA50 resistance! Hold unless it breaks > 1.03*SMA50 (with H50>H130), else carry to expiry!
            b_map = dict(zip(bd["ists"], bd["closes"]))
            cred = r["sell_entry_c"] - r["buy_entry_c"]
            new_pnl = None
            for k in range(ex_i + 1, len(sd["ists"])):
                ist_k = sd["ists"][k]
                if ist_k[:10] > r["expiry_date"]:
                    break
                sk = sd["closes"][k]
                smk = sd["s50"][k]
                h5k = sd["h50"][k]
                h13k = sd["h130"][k]
                bk = b_map.get(ist_k, r["buy_exit_c"])
                # Break of SMA50 resistance on Sell leg = real stop!
                if smk is not None and sk > smk * 1.05 and (h5k is None or h13k is None or h5k > h13k):
                    new_pnl = cred - (sk - bk)
                    break
                new_pnl = cred - (sk - bk)
            if new_pnl is None:
                new_pnl = r["actual_spread_pnl"]
            if new_pnl > r["actual_spread_pnl"]:
                saved_stops += 1
            elif new_pnl < r["actual_spread_pnl"]:
                worsened_stops += 1
            smart_sp_pnls.append(new_pnl)
        else:
            smart_sp_pnls.append(r["actual_spread_pnl"])
    print(
        f"  [App 2 Smart Spread Stop (Hold GIFT stop if Sell <= SMA50)]: "
        f"Base={sum(x['actual_spread_pnl'] for x in sub):+7.1f} -> Smart={sum(smart_sp_pnls):+7.1f} "
        f"(Saved={saved_stops}, Worsened={worsened_stops})"
    )

    # App 3: What if on Fib Target exit, Opp Buy is in strong HMA50 > HMA130 uptrend above SMA50?
    # Instead of killing the Opp Buy runner at the first Fib touch, ride Opp Buy as long as Close >= HMA50 (or HMA130) support until expiry!
    base_opp_total = 0.0
    ride_h50_total = 0.0
    ride_h130_total = 0.0
    for r in sub:
        od = opt_ind.get(r["opp_symbol"])
        if not od:
            continue
        # Base Opp with -35% SL exiting at r['exit_ist']
        entry = r["opp_entry_c"]
        sl = entry * 0.65
        stopped_before_exit = False
        base_p = r["opp_exit_c"] - entry
        for ist, c in zip(od["ists"], od["closes"]):
            if r["entry_ist"] < ist <= r["exit_ist"]:
                if c <= sl:
                    base_p = c - entry
                    stopped_before_exit = True
                    break
        base_opp_total += base_p

        if stopped_before_exit or r["exit_reason"] != "target" or r["exit_ist"] not in od["idx"]:
            ride_h50_total += base_p
            ride_h130_total += base_p
            continue

        # At Fib target touch, check if Opp option is trending (Close > SMA50 and HMA50 > HMA130)
        ex_i = od["idx"][r["exit_ist"]]
        oc = od["closes"][ex_i]
        osm = od["s50"][ex_i]
        oh5 = od["h50"][ex_i]
        oh13 = od["h130"][ex_i]
        if osm is not None and oh5 is not None and oh13 is not None and oc > osm and oh5 > oh13:
            # Ride HMA50 support (with floor at Fib target price * 0.85 or HMA50)
            p50 = base_p
            for k in range(ex_i + 1, len(od["ists"])):
                if od["ists"][k][:10] > r["expiry_date"]:
                    break
                ck = od["closes"][k]
                h5k = od["h50"][k]
                p50 = ck - entry
                if h5k is not None and ck < h5k:
                    break
            ride_h50_total += p50

            # Ride HMA130 support
            p130 = base_p
            for k in range(ex_i + 1, len(od["ists"])):
                if od["ists"][k][:10] > r["expiry_date"]:
                    break
                ck = od["closes"][k]
                h13k = od["h130"][k]
                p130 = ck - entry
                if h13k is not None and ck < h13k:
                    break
            ride_h130_total += p130
        else:
            ride_h50_total += base_p
            ride_h130_total += base_p

    print(
        f"  [App 3 Trail Opp Buy past Fib Target on HMA Support]: "
        f"Exit@Fib={base_opp_total:+7.1f} pts -> Trail HMA50={ride_h50_total:+7.1f} pts | Trail HMA130={ride_h130_total:+7.1f} pts"
    )
