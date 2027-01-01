import sqlite3
import sys
from datetime import datetime

sys.path.insert(0, "/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch")
from test_user_sma_hma_hypothesis import rows, opt_ind, gift, nifty, LOT
from analyze_3month_300w import bar_ind, ts_to_ist

# Enrich all 98 rows with GIFT, NIFTY, and Option indicator states at entry
gift_ts_list = [ts_to_ist(r[0]) for r in gift["rows"]]
gift_idx_map = {ist: i for i, ist in enumerate(gift_ts_list)}

nifty_ts_list = [ts_to_ist(r[0]) for r in nifty["rows"]]
nifty_idx_map = {ist: i for i, ist in enumerate(nifty_ts_list)}

for r in rows:
    gi = bar_ind(gift, r["entry_ist"])
    ni = bar_ind(nifty, r["entry_ist"])
    r["gi"] = gi
    r["ni"] = ni
    r["is_0915"] = r["entry_ist"].endswith("09:15")
    g_btw = bool(gi and min(gi["hma50"], gi["hma130"]) <= gi["sma50"] <= max(gi["hma50"], gi["hma130"]))
    r["g_btw"] = g_btw
    r["short_btw"] = (r["side"] == "short" and g_btw)
    r["long_btw"] = (r["side"] == "long" and g_btw)
    d_in = datetime.strptime(r["entry_ist"][:10], "%Y-%m-%d").date()
    d_exp = datetime.strptime(r["expiry_date"], "%Y-%m-%d").date()
    r["dte"] = (d_exp - d_in).days

    # Option indicator alignment at entry:
    # For our trade direction to be supported by option charts:
    # - Sell option should be decaying/capped: sell_c <= sell_sma50 AND/OR sell_hma50 < sell_hma130
    # - Opp option should be supported/trending: opp_c >= opp_sma50 AND opp_hma50 > opp_hma130
    sc, ssma, sh50, sh130 = r["sell_entry_c"], r["sell_entry_sma50"], r["sell_entry_hma50"], r["sell_entry_hma130"]
    oc, osma, oh50, oh130 = r["opp_entry_c"], r["opp_entry_sma50"], r["opp_entry_hma50"], r["opp_entry_hma130"]

    r["sell_bearish"] = (ssma is not None and sc <= ssma) and (sh50 is not None and sh130 is not None and sh50 < sh130)
    r["sell_below_sma"] = (ssma is not None and sc <= ssma)
    r["sell_breaking_up"] = (ssma is not None and sc > ssma) or (sh50 is not None and sh130 is not None and sh50 > sh130)

    r["opp_bullish"] = (osma is not None and oc >= osma) and (oh50 is not None and oh130 is not None and oh50 > oh130)
    r["opp_hma_bull"] = (oh50 is not None and oh130 is not None and oh50 > oh130)
    r["opp_above_sma"] = (osma is not None and oc >= osma)

    # Compute Opp PnL with -35% SL
    od = opt_ind[r["opp_symbol"]]
    sl = oc * 0.65
    by = r["opp_exit_c"] - oc
    for ist, c in zip(od["ists"], od["closes"]):
        if r["entry_ist"] < ist <= r["exit_ist"]:
            if c <= sl:
                by = c - oc
                break
    r["opp_pnl35"] = round(by, 2)


def quick_stat(lbl, grp):
    if not grp:
        print(f"  {lbl:52s} | n= 0")
        return
    n = len(grp)
    sp = [r["actual_spread_pnl"] for r in grp]
    op = [r["opp_pnl35"] for r in grp]
    bp = [a + b for a, b in zip(sp, op)]
    w_sp = sum(1 for x in sp if x > 0)
    w_bp = sum(1 for x in bp if x > 0)
    print(
        f"  {lbl:52s} | n={n:2d} | Spread: WR={100*w_sp/n:4.1f}% Net={sum(sp):+7.1f} (Rs {sum(sp)*LOT:+8,.0f}) | "
        f"B+(1:1): WR={100*w_bp/n:4.1f}% Net={sum(bp):+7.1f} (Rs {sum(bp)*LOT:+8,.0f})"
    )


# ==============================================================================
# 1. FORENSIC BREAKDOWN OF THE 28 `09:15` CLUSTER TRADES
# ==============================================================================
print("=== 1. INSIDE THE 28 `09:15` TRADES: CLOCK FILTER vs OPTION INDICATOR CONFIRMATION ===")
t0915 = [r for r in rows if r["is_0915"]]
quick_stat("All 28 `09:15` Trades (Raw)", t0915)
quick_stat("09:15 where Option AGREES (Sell<SMA & H50<H130, Opp H50>H130)", [r for r in t0915 if r["sell_bearish"] and r["opp_hma_bull"]])
quick_stat("09:15 where Sell Bearish (Sell<=SMA & Sell H50<H130)", [r for r in t0915 if r["sell_bearish"]])
quick_stat("09:15 where Sell FIGHTS GIFT (Sell>SMA or Sell H50>H130)", [r for r in t0915 if r["sell_breaking_up"]])
quick_stat("09:15 where Opp Bullish (Opp>=SMA & Opp H50>H130)", [r for r in t0915 if r["opp_bullish"]])
quick_stat("09:15 where Opp FIGHTS GIFT (not Opp Bullish)", [r for r in t0915 if not r["opp_bullish"]])
quick_stat("09:15 where NIFTY 50 Index HMA50/130 agrees w/ GIFT", [r for r in t0915 if r["ni"] and ((r["ni"]["hma50"]>r["ni"]["hma130"]) if r["side"]=="long" else (r["ni"]["hma50"]<r["ni"]["hma130"]))])
quick_stat("09:15 where NIFTY 50 Index HMA50/130 OPPOSES GIFT", [r for r in t0915 if r["ni"] and not ((r["ni"]["hma50"]>r["ni"]["hma130"]) if r["side"]=="long" else (r["ni"]["hma50"]<r["ni"]["hma130"]))])

# What if on unconfirmed 09:15 trades (where Option opposes GIFT at 09:15), we DO NOT skip by clock,
# instead we wait for Option Confirmation (Sell <= SMA50 & Sell H50 < H130 & Opp >= H50 & Opp H50 > H130)
# before exit_ist on that same day/setup?
print("\n--- Testing Structure-Based Entry Confirmation on the 28 `09:15` Setups (Zero Clock Waiting!) ---")
confirmed_immediate = []
confirmed_later = []
never_confirmed = []

for r in t0915:
    sd = opt_ind[r["sell_symbol"]]
    bd = opt_ind[r["buy_symbol"]]
    od = opt_ind[r["opp_symbol"]]
    b_map = dict(zip(bd["ists"], bd["closes"]))
    o_map = {ist: idx for idx, ist in enumerate(od["ists"])}

    # Check bar by bar from entry_ist up to exit_ist:
    # Confirmation rule based PURELY on HMA50, HMA130, SMA50 as support/resistance on the options:
    # 1) Sell option is BELOW its SMA50 resistance AND Sell HMA50 < Sell HMA130
    # 2) Opp option is ABOVE its SMA50 AND Opp HMA50 > Opp HMA130 (trend support active)
    found = None
    for i, ist in enumerate(sd["ists"]):
        if ist < r["entry_ist"]:
            continue
        if ist >= r["exit_ist"]:
            break
        if ist not in o_map or ist not in b_map:
            continue
        oi = o_map[ist]
        sc, ssma, sh5, sh13 = sd["closes"][i], sd["s50"][i], sd["h50"][i], sd["h130"][i]
        oc, osma, oh5, oh13 = od["closes"][oi], od["s50"][oi], od["h50"][oi], od["h130"][oi]
        if None in (ssma, sh5, sh13, osma, oh5, oh13):
            continue
        if (sc <= ssma and sh5 < sh13) and (oc >= osma and oh5 > oh13):
            found = (ist, sc, b_map[ist], oc)
            break

    if found is None:
        never_confirmed.append(r)
    else:
        c_ist, sc_in, bc_in, oc_in = found
        cred = sc_in - bc_in
        sp_pnl = cred - (r["sell_exit_c"] - r["buy_exit_c"])
        # Opp PnL with -35% SL from c_ist -> exit_ist
        sl = oc_in * 0.65
        op_pnl = r["opp_exit_c"] - oc_in
        for ist2, c2 in zip(od["ists"], od["closes"]):
            if c_ist < ist2 <= r["exit_ist"]:
                if c2 <= sl:
                    op_pnl = c2 - oc_in
                    break
        rec = (r, c_ist, round(sp_pnl, 2), round(op_pnl, 2))
        if c_ist == r["entry_ist"]:
            confirmed_immediate.append(rec)
        else:
            confirmed_later.append(rec)

print(f"  1) Confirmed RIGHT AT 09:15 by Option HMA/SMA structure: n={len(confirmed_immediate)}")
if confirmed_immediate:
    sp_s = sum(x[2] for x in confirmed_immediate)
    bp_s = sum(x[2]+x[3] for x in confirmed_immediate)
    w_s = sum(1 for x in confirmed_immediate if x[2] > 0)
    w_b = sum(1 for x in confirmed_immediate if x[2]+x[3] > 0)
    print(f"     -> Spread WR={100*w_s/len(confirmed_immediate):.1f}% Net={sp_s:+.1f} (Rs {sp_s*LOT:+,.0f}) | B+ WR={100*w_b/len(confirmed_immediate):.1f}% Net={bp_s:+.1f} (Rs {bp_s*LOT:+,.0f})")

print(f"  2) Unconfirmed at 09:15, CONFIRMED LATER by Option HMA/SMA: n={len(confirmed_later)}")
if confirmed_later:
    sp_s = sum(x[2] for x in confirmed_later)
    bp_s = sum(x[2]+x[3] for x in confirmed_later)
    w_s = sum(1 for x in confirmed_later if x[2] > 0)
    w_b = sum(1 for x in confirmed_later if x[2]+x[3] > 0)
    print(f"     -> Spread WR={100*w_s/len(confirmed_later):.1f}% Net={sp_s:+.1f} (Rs {sp_s*LOT:+,.0f}) | B+ WR={100*w_b/len(confirmed_later):.1f}% Net={bp_s:+.1f} (Rs {bp_s*LOT:+,.0f})")

print(f"  3) NEVER confirmed by Option HMA/SMA before failing/exiting (Avoided!): n={len(never_confirmed)}")
if never_confirmed:
    sp_avoided = sum(r["actual_spread_pnl"] for r in never_confirmed)
    bp_avoided = sum(r["actual_spread_pnl"] + r["opp_pnl35"] for r in never_confirmed)
    w_s = sum(1 for r in never_confirmed if r["actual_spread_pnl"] > 0)
    print(f"     -> Original raw result of these unconfirmed 09:15 trades: Spread WR={100*w_s/len(never_confirmed):.1f}% Net={sp_avoided:+.1f} (Rs {sp_avoided*LOT:+,.0f}) | B+ Net={bp_avoided:+.1f} (Rs {bp_avoided*LOT:+,.0f})")


# ==============================================================================
# 2. ALL 98 TRADES: REPLACING CLOCK FILTER WITH PURE HMA/SMA STRUCTURE ACROSS ALL HOURS!
# ==============================================================================
print("\n=== 2. ACROSS ALL 98 TRADES (INCLUDING 09:15): OPTION STRUCTURE ALIGNMENT ===")
quick_stat("All 98 Trades", rows)
quick_stat("Sell Option Bearish (Sell<=SMA50 & Sell H50<H130)", [r for r in rows if r["sell_bearish"]])
quick_stat("Sell Option NOT Bearish (Sell>SMA50 or Sell H50>=H130)", [r for r in rows if not r["sell_bearish"]])
quick_stat("Both Legs Aligned (Sell Bearish + Opp Bullish)", [r for r in rows if r["sell_bearish"] and r["opp_bullish"]])
quick_stat("Sell Bearish + Not Short-Between + Skew<2.2 (INCL 09:15!)", [r for r in rows if r["sell_bearish"] and not r["short_btw"] and r["skew"] < 2.2])


# ==============================================================================
# 3. SHORT-BETWEEN (`SMA50` BETWEEN `HMA50` AND `HMA130`): CAN WE FLIP OPPOSITE (LONG)?
# ==============================================================================
print("\n=== 3. FORENSIC TEST OF `SMA50` BETWEEN `HMA50` & `HMA130` (SHORT-BETWEEN & LONG-BETWEEN) ===")
sbtw = [r for r in rows if r["short_btw"]]
lbtw = [r for r in rows if r["long_btw"]]
quick_stat("All Short-Between (17 trades, taken as SHORT)", sbtw)
quick_stat("All Long-Between  (21 trades, taken as LONG)", lbtw)

print("\n--- Inspecting Every Single `Short-Between` Trade & What Happens If We Flip LONG on Confirmation! ---")
# Remember: on a SHORT trade, `sell_symbol` IS the 50-OTM CALL (CE) and `opp_symbol` IS the 100-ITM PUT (PE)!
# If `Short-Between` is a bear-trap in chop, when the market rejects the short and confirms LONG:
# Confirmation A (Option confirmation on the Call = `sell_symbol`):
#   Call (`sell_symbol`) breaks/closes ABOVE its `SMA50` AND `HMA50 > HMA130` (or pulls back to rising `HMA50` > `HMA130`)!
# Confirmation B (GIFT / NIFTY Index confirmation):
#   GIFT closes ABOVE `GIFT SMA50` & `GIFT HMA130` (or breaks the Short's SL = upside breakout)!
# Let's check what that exact 50-OTM Call (`sell_symbol`) did from confirmation until expiry (or -35% SL / HMA50 trail)!

flip_on_opt_confirm = []
flip_on_sl_break = []

for r in sbtw:
    sd = opt_ind[r["sell_symbol"]]  # THIS IS THE CALL (50-OTM CE)!
    od = opt_ind[r["opp_symbol"]]   # THIS IS THE PUT (100-ITM PE)!
    exp_d = r["expiry_date"]
    # Print basic short outcome + max future value of the Call (sell_symbol) into expiry!
    future_ce = [(ist, c, sd["s50"][idx], sd["h50"][idx], sd["h130"][idx])
                 for idx, (ist, c) in enumerate(zip(sd["ists"], sd["closes"]))
                 if r["entry_ist"] <= ist and ist[:10] <= exp_d]
    ce_entry = r["sell_entry_c"]
    ce_exit_at_short_exit = r["sell_exit_c"]
    ce_max = max(x[1] for x in future_ce) if future_ce else ce_entry
    ce_exp = future_ce[-1][1] if future_ce else ce_entry

    # Test 1: If Short breaks SL (`exit_reason == 'stop'`), buy the Call (`sell_symbol`) right at `exit_ist`
    # (with -35% SL and ride HMA50 or hold to expiry / next GIFT short signal)!
    if r["exit_reason"] == "stop":
        after_stop = [x for x in future_ce if x[0] > r["exit_ist"]]
        if after_stop:
            in_px = ce_exit_at_short_exit
            sl_px = in_px * 0.65
            out_px = after_stop[-1][1]
            peak_px = in_px
            for ist_k, ck, smk, h5k, h13k in after_stop:
                if ck <= sl_px:
                    out_px = ck
                    break
                peak_px = max(peak_px, ck)
                # Trail on HMA50 once up >= +40%
                if peak_px >= in_px * 1.40 and h5k is not None and ck < h5k:
                    out_px = ck
                    break
            flip_on_sl_break.append((r["trade_no"], r["entry_ist"], r["exit_ist"], in_px, out_px, round(out_px - in_px, 1), ce_max))

    # Test 2: From `entry_ist` onward (within that expiry), wait for Call (`sell_symbol`) to confirm LONG trend:
    # Call Close > Call SMA50 AND Call HMA50 > Call HMA130! Enter Long Call (-35% SL, trail HMA50 after +40% gain or hold to expiry).
    conf_bar = None
    for idx_f, (ist_k, ck, smk, h5k, h13k) in enumerate(future_ce):
        if ist_k <= r["entry_ist"]:
            continue
        # Must be trading hours 09:30..15:15 and at least 1 bar before expiry end
        hhmm = ist_k[11:16]
        if not ("09:30" <= hhmm <= "15:00"):
            continue
        if None not in (smk, h5k, h13k) and ck > smk and h5k > h13k:
            conf_bar = (idx_f, ist_k, ck)
            break

    if conf_bar is not None:
        idx_f, c_ist, in_px = conf_bar
        rem_bars = future_ce[idx_f + 1 :]
        if rem_bars:
            sl_px = in_px * 0.65
            out_px = rem_bars[-1][1]
            out_t = rem_bars[-1][0]
            peak_px = in_px
            for ist_k, ck, smk, h5k, h13k in rem_bars:
                if ck <= sl_px:
                    out_px = ck
                    out_t = ist_k
                    break
                peak_px = max(peak_px, ck)
                if peak_px >= in_px * 1.40 and h5k is not None and ck < h5k:
                    out_px = ck
                    out_t = ist_k
                    break
            flip_on_opt_confirm.append((r["trade_no"], c_ist, out_t, round(in_px,1), round(out_px,1), round(out_px - in_px,1)))

    print(
        f"  #{r['trade_no']:2d} | {r['entry_ist']} -> {r['exit_ist'][5:]} | Exit={r['exit_reason']:11s} | "
        f"ShortSp={r['actual_spread_pnl']:+6.1f} | CE_in={ce_entry:5.1f} CE_at_exit={ce_exit_at_short_exit:5.1f} CE_max={ce_max:5.1f} CE_exp={ce_exp:5.1f}"
    )

print(f"\n--- Result A: Flip LONG on Call (`sell_symbol`) when Short-Between hits SL (n={len(flip_on_sl_break)}) ---")
for x in flip_on_sl_break:
    print(f"  #{x[0]:2d} | Stop@{x[2]} | Buy CE @ {x[3]:.1f} -> Exit @ {x[4]:.1f} | PnL = {x[5]:+6.1f} pts (CE peak={x[6]:.1f})")
if flip_on_sl_break:
    w = sum(1 for x in flip_on_sl_break if x[5] > 0)
    tot = sum(x[5] for x in flip_on_sl_break)
    print(f"  SUMMARY SL-Break Long CE: n={len(flip_on_sl_break)} | WR={100*w/len(flip_on_sl_break):.1f}% | Net={tot:+.1f} pts (Rs {tot*LOT:+,.0f})")

print(f"\n--- Result B: Opposite LONG Call on Short-Between once CE > SMA50 & CE HMA50 > HMA130 (n={len(flip_on_opt_confirm)}/17 confirmed) ---")
for x in flip_on_opt_confirm:
    print(f"  #{x[0]:2d} | Confirm@{x[1]} -> {x[2][5:]} | Buy CE @ {x[3]:.1f} -> {x[4]:.1f} | PnL = {x[5]:+6.1f} pts")
if flip_on_opt_confirm:
    w = sum(1 for x in flip_on_opt_confirm if x[5] > 0)
    tot = sum(x[5] for x in flip_on_opt_confirm)
    print(f"  SUMMARY Confirmed Opposite Long CE: n={len(flip_on_opt_confirm)} | WR={100*w/len(flip_on_opt_confirm):.1f}% | Net={tot:+.1f} pts (Rs {tot*LOT:+,.0f})")


# ==============================================================================
# 4. ACROSS ALL 35 STOPPED TRADES IN 98: DOES THE OPPOSITE TRADE AFTER SL BREAK GIVE MORE PROFIT?
# ==============================================================================
print("\n=== 4. ALL 35 STOPPED TRADES IN 98: WHAT HAPPENED WHEN GIFT TREND BROKE SL? ===")
# Check TWO things:
# (a) Actual engine immediate SL-flips / next opposite trade in `rows` right after a `stop`!
# (b) Buying the `sell_symbol` (the option that just broke out against us!) right at `stop`,
#     ONLY when `sell_symbol` has confirmed `Close > SMA50` AND `HMA50 > HMA130`!
all_stops = [r for r in rows if r["exit_reason"] == "stop"]
sl_break_confirmed_buys = []
sl_break_unconfirmed_buys = []

for r in all_stops:
    sd = opt_ind[r["sell_symbol"]]
    exp_d = r["expiry_date"]
    if r["exit_ist"] not in sd["idx"]:
        continue
    ex_i = sd["idx"][r["exit_ist"]]
    sc, ssma, sh5, sh13 = sd["closes"][ex_i], sd["s50"][ex_i], sd["h50"][ex_i], sd["h130"][ex_i]
    confirmed = (None not in (ssma, sh5, sh13)) and (sc > ssma) and (sh5 > sh13)

    rem = [(sd["ists"][k], sd["closes"][k], sd["h50"][k])
           for k in range(ex_i + 1, len(sd["ists"]))
           if sd["ists"][k][:10] <= exp_d]
    if not rem:
        continue
    in_px = sc
    sl_px = in_px * 0.65
    out_px = rem[-1][1]
    peak_px = in_px
    for ist_k, ck, h5k in rem:
        if ck <= sl_px:
            out_px = ck
            break
        peak_px = max(peak_px, ck)
        if peak_px >= in_px * 1.40 and h5k is not None and ck < h5k:
            out_px = ck
            break
    pnl = round(out_px - in_px, 1)
    if confirmed:
        sl_break_confirmed_buys.append((r["trade_no"], r["exit_ist"], r["side"], in_px, out_px, pnl))
    else:
        sl_break_unconfirmed_buys.append((r["trade_no"], r["exit_ist"], r["side"], in_px, out_px, pnl))

for lbl, grp in [
    ("SL Break + Option CONFIRMED (Close > SMA50 & H50 > H130)", sl_break_confirmed_buys),
    ("SL Break + Option NOT Confirmed (Still below SMA50 / chop)", sl_break_unconfirmed_buys),
]:
    if grp:
        w = sum(1 for x in grp if x[5] > 0)
        tot = sum(x[5] for x in grp)
        avg = tot / len(grp)
        print(f"  {lbl:58s}: n={len(grp):2d} | WR={100*w/len(grp):4.1f}% | Net={tot:+7.1f} pts (Rs {tot*LOT:+8,.0f}) | Avg={avg:+5.1f} pts")
