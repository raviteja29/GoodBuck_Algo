import math
import sqlite3
import sys
from datetime import datetime

sys.path.insert(0, "/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch")
from eval_user_refined_combo4 import (
    rows, opt_ind, LOT, ev_r1, ev_sbtw_h50, ev_sl_h50, opp_pnl_user_hma50_trail
)

DB_PATH = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
conn = sqlite3.connect(DB_PATH)
conn.row_factory = sqlite3.Row


def portfolio_stats(label, core_evs, extra_evs=None):
    extra_evs = extra_evs or []
    core = sorted(core_evs, key=lambda x: x["entry_ist"])
    kept_core = []
    busy = ""
    for e in core:
        if kept_core and e["entry_ist"] < busy:
            continue
        kept_core.append(e)
        busy = e["exit_ist"]

    def ov_core(e):
        for c in kept_core:
            if not (e["exit_ist"] <= c["entry_ist"] or e["entry_ist"] >= c["exit_ist"]):
                return True
        return False

    kept_ex = []
    ebusy = ""
    for e in sorted(extra_evs, key=lambda x: x["entry_ist"]):
        if ov_core(e):
            continue
        if kept_ex and e["entry_ist"] < ebusy:
            continue
        kept_ex.append(e)
        ebusy = e["exit_ist"]

    all_k = sorted(kept_core + kept_ex, key=lambda x: x["entry_ist"])
    pnls = [e["rupees"] for e in all_k]
    oos = [e["rupees"] for e in all_k if e["entry_ist"] < "2026-09-01"]
    w = [p for p in pnls if p > 0]
    l = [p for p in pnls if p <= 0]
    ow = [p for p in oos if p > 0]
    ol = [p for p in oos if p <= 0]
    net = sum(pnls)
    pf = sum(w) / abs(sum(l)) if l else 999
    opf = sum(ow) / abs(sum(ol)) if ol else 999
    eq = pk = dd = 0.0
    for p in pnls:
        eq += p
        pk = max(pk, eq)
        dd = max(dd, pk - eq)
    print(
        f"{label:62s} | n={len(pnls):2d} | WR={100*len(w)/len(pnls):4.1f}% | "
        f"2Y=Rs {net:+8,.0f} | PF={pf:4.2f} | DD=Rs {dd:6,.0f} ({net/dd:4.1f}x) | "
        f"OOS=Rs {sum(oos):+8,.0f} (PF {opf:4.2f})"
    )
    return all_k


base_extras = ev_sbtw_h50 + ev_sl_h50
print("=== BASELINE REFINED STRATEGY #4 (FOR COMPARISON) ===")
portfolio_stats("Base Refined #4 (41 Core + 13 OppSBTW/OppSL = 54 tr)", ev_r1, base_extras)

# ==============================================================================
# IDEA A: Rescuing the 16 Skewed Trades (57 -> 41) WHEN Sell <= Sell SMA50
#         AND/OR Opp is resting on Opp HMA50 > HMA130 > SMA50!
# ==============================================================================
print("\n=== IDEA A: RESCUING SKEWED TRADES (Opp >= 2.2x Sell) WHEN OPTION STRUCTURE CONFIRMS ===")
skew16 = [r for r in rows if not r["is_0915"] and not r["short_btw"] and r["skew"] >= 2.2]
# On skewed trades, Sell credit is smaller (~52 pts), so check:
# A1: Run Pure 3x Spread ONLY when Sell <= Sell SMA50 & Sell HMA50 < Sell HMA130 (chop/decay ceiling confirmed!)
ev_skew_sp_only = []
# A2: Run 1x Opp Buy ONLY when Opp > Opp SMA50 & Opp HMA50 > Opp HMA130 & DTE >= 4
ev_skew_opp_only = []
# A3: Run full 3x Spread + 1x Buy (DTE>=4) when Sell <= Sell SMA50 & Sell HMA50 < HMA130
ev_skew_full = []

for r in skew16:
    op, ot = opp_pnl_user_hma50_trail(r)
    by_m = 1 if r["dte"] >= 4 else 0
    if r["sell_bearish"]:  # Sell <= SMA50 AND Sell HMA50 < Sell HMA130
        ev_skew_sp_only.append({
            "entry_ist": r["entry_ist"],
            "exit_ist": r["exit_ist"],
            "rupees": 3 * r["actual_spread_pnl"] * LOT,
            "tag": f"SkewSp#{r['trade_no']}",
        })
        ev_skew_full.append({
            "entry_ist": r["entry_ist"],
            "exit_ist": max(r["exit_ist"], ot) if by_m else r["exit_ist"],
            "rupees": (3 * r["actual_spread_pnl"] + by_m * op) * LOT,
            "tag": f"SkewFull#{r['trade_no']}",
        })
    if r["opp_bullish"] and r["dte"] >= 4:
        ev_skew_opp_only.append({
            "entry_ist": r["entry_ist"],
            "exit_ist": ot,
            "rupees": op * LOT,
            "tag": f"SkewOpp#{r['trade_no']}",
        })

portfolio_stats("A1. + Skewed trades (3x Spread ONLY if Sell<=SMA50 & H50<H130)", ev_r1 + ev_skew_sp_only, base_extras)
portfolio_stats("A2. + Skewed trades (1x OppBuy ONLY if Opp>=SMA50 & H50>H130)", ev_r1 + ev_skew_opp_only, base_extras)
portfolio_stats("A3. + Skewed trades (Full 3:1 if Sell<=SMA50 & H50<H130)", ev_r1 + ev_skew_full, base_extras)


# ==============================================================================
# IDEA B: ADDING A 2ND LOT / OTM GAMMA OPTION (`50-OTM` or `2nd Opp` lot) ON MID-TRADE
#         `HMA50` PULLBACK SUPPORT (Pyramiding Winners Using House Money!)
# ==============================================================================
print("\n=== IDEA B: PYRAMIDING +1 LOT ON `OPP` HMA50 PULLBACK SUPPORT DURING ACTIVE TREND ===")
# While a Core DTE>=4 trade is open: if Opp rallies >= +25% above entry (confirming real move),
# and THEN pulls back to touch Opp HMA50 support (0.98*H50 <= close <= 1.06*H50) while Opp > SMA50
# and Opp HMA50 > HMA130 and DTE_remaining >= 2:
# Add +1 Pyramid Opp lot with tight structural stop = min(Opp SMA50, Opp HMA130, 0.75 * add_px),
# riding Opp HMA50 trail along with the runner!
ev_r1_pyramid = []
pyr_details = []
flt41 = [r for r in rows if not r["is_0915"] and not r["short_btw"] and r["skew"] < 2.2]

for r in flt41:
    op, ot = opp_pnl_user_hma50_trail(r)
    by_m = 1 if r["dte"] >= 4 else 0
    base_rs = (3 * r["actual_spread_pnl"] + by_m * op) * LOT
    end_t = max(r["exit_ist"], ot) if by_m else r["exit_ist"]

    pyr_pts = 0.0
    if by_m == 1:
        od = opt_ind[r["opp_symbol"]]
        entry = r["opp_entry_c"]
        rallied = False
        add_i = None
        for idx, (ist, c) in enumerate(zip(od["ists"], od["closes"])):
            if ist <= r["entry_ist"]:
                continue
            if ist >= end_t:
                break
            if c <= entry * 0.65:  # base stopped
                break
            if c >= entry * 1.25:
                rallied = True
            if rallied and ("09:30" <= ist[11:16] <= "15:00"):
                sm, h5, h13 = od["s50"][idx], od["h50"][idx], od["h130"][idx]
                d_cur = datetime.strptime(ist[:10], "%Y-%m-%d").date()
                d_exp = datetime.strptime(r["expiry_date"], "%Y-%m-%d").date()
                if None not in (sm, h5, h13) and (d_exp - d_cur).days >= 2:
                    if c > sm and h5 > h13 and (0.97 * h5 <= c <= 1.06 * h5) and c > entry * 1.05:
                        add_i = idx
                        break
        if add_i is not None:
            add_px = od["closes"][add_i]
            add_ist = od["ists"][add_i]
            pyr_out = add_px
            for k in range(add_i + 1, len(od["ists"])):
                ist_k = od["ists"][k]
                if ist_k > end_t or ist_k[:10] > r["expiry_date"]:
                    break
                ck = od["closes"][k]
                smk, h5k, h13k = od["s50"][k], od["h50"][k], od["h130"][k]
                pyr_out = ck
                struct_sl = max(add_px * 0.72, min(x for x in (smk, h13k) if x is not None) if (smk or h13k) else 0.0)
                if ck <= struct_sl:
                    break
            pyr_pts = round(pyr_out - add_px, 2)
            pyr_details.append((r["trade_no"], add_ist, round(add_px,1), round(pyr_out,1), pyr_pts))

    ev_r1_pyramid.append({
        "entry_ist": r["entry_ist"],
        "exit_ist": end_t,
        "rupees": base_rs + pyr_pts * LOT,
        "tag": f"#{r['trade_no']}",
    })

portfolio_stats("B. + Pyramid +1 Opp Lot on Mid-Trend HMA50 Pullback", ev_r1_pyramid, base_extras)
print(f"   Pyramid triggers: n={len(pyr_details)} | Wins={sum(1 for x in pyr_details if x[4]>0)} | Net={sum(x[4] for x in pyr_details):+.1f} pts (Rs {sum(x[4] for x in pyr_details)*LOT:+,.0f})")
for x in pyr_details:
    print(f"     Trade #{x[0]:2d} @ {x[1]} | Add @ {x[2]} -> {x[3]} | {x[4]:+6.1f} pts (Rs {x[4]*LOT:+7,.0f})")


# ==============================================================================
# IDEA C: ON THE 13 REVERSAL TRADES (OppSBTW & OppSL), CAN WE ALSO SELL THE BROKEN
#         OPPOSITE OPTION (`opp_symbol` NOW TRAPPED BELOW ITS `SMA50` RESISTANCE!)?
# ==============================================================================
print("\n=== IDEA C: FINANCING THE 13 OppSBTW / OppSL TRADES BY SELLING THE BROKEN OPPOSITE LEG (< SMA50) ===")
# Remember: on Short-Between or SL-Break, `sell_symbol` is the option breaking OUT (> SMA50 & HMA50 > HMA130),
# while `opp_symbol` is the option that just FAILED! If `opp_symbol` is now BELOW its SMA50 (and HMA50 < HMA130),
# we have its exact 15m bars in `gocharting_option_bars`! What happens to `opp_symbol` during those 13 trades?!
financed_extras = []
short_leg_gains = []
for e in base_extras:
    # parse original trade_no from tag like OppSL#3(...) or OppSBTW#67(...)
    tno = int(e["tag"].split("#")[1].split("(")[0])
    orig_r = next(r for r in rows if r["trade_no"] == tno)
    # The failed opposite option is `orig_r["opp_symbol"]`!
    fd = opt_ind.get(orig_r["opp_symbol"])
    extra_rs = 0.0
    if fd and e["entry_ist"] in fd["idx"]:
        i_in = fd["idx"][e["entry_ist"]]
        fc_in, fsma, fh5, fh13 = fd["closes"][i_in], fd["s50"][i_in], fd["h50"][i_in], fd["h130"][i_in]
        # Only sell failed leg if it is confirmed under SMA50 resistance (fc_in <= fsma and fh5 < fh13)
        # With capped SL if it reclaims SMA50 * 1.05 (defined stop on the short leg, or 1.45x entry)
        if None not in (fsma, fh5, fh13) and fc_in <= fsma and fh5 < fh13 and 25 <= fc_in <= 180:
            fc_out = fc_in
            for k in range(i_in + 1, len(fd["ists"])):
                ist_k = fd["ists"][k]
                if ist_k > e["exit_ist"]:
                    break
                ck = fd["closes"][k]
                smk = fd["s50"][k]
                fc_out = ck
                if (smk is not None and ck > smk * 1.03) or ck >= fc_in * 1.45:
                    break
            gain = round(fc_in - fc_out, 2)
            extra_rs = gain * LOT
            short_leg_gains.append((tno, orig_r["opp_symbol"][-7:], e["entry_ist"], round(fc_in,1), round(fc_out,1), gain))
    ne = dict(e)
    ne["rupees"] = e["rupees"] + extra_rs
    financed_extras.append(ne)

portfolio_stats("C. + Sell Broken Opposite Option (<SMA50) on Reversal Trades", ev_r1, financed_extras)
if short_leg_gains:
    print(f"   Broken-leg shorts triggered: n={len(short_leg_gains)} | Wins={sum(1 for x in short_leg_gains if x[5]>0)} | Net={sum(x[5] for x in short_leg_gains):+.1f} pts (Rs {sum(x[5] for x in short_leg_gains)*LOT:+,.0f})")
    for x in short_leg_gains:
        print(f"     From #{x[0]:2d} ({x[1]}) @ {x[2]} | Short {x[3]} -> {x[4]} | {x[5]:+6.1f} pts")


# ==============================================================================
# IDEA D: FULL STRIKE-LADDER SCAN ON OUR 196-CONTRACT 5m OPTION CHAINS (Nov-Dec 2026)
#         Which Strike Moneyness (100-ITM, ATM, 50-OTM, 100-OTM, 200-OTM) Obeys User's
#         HMA50/130 Support & SMA50 Resistance Best?
# ==============================================================================
print("\n=== IDEA D: FULL STRIKE-LADDER SCAN (196 CONTRACTS, 2026-11-23 & 2026-12-01 EXPIRIES) ===")
# Check trades in Nov 2026 (#97, #98/#99, #100, #101/#102) across different OTM/ITM strikes in `option_contracts`!
contracts = {
    (r["expiry"], r["strike"], r["instrument_type"]): r["instrument_token"]
    for r in conn.execute("SELECT instrument_token, expiry, strike, instrument_type FROM option_contracts")
}
print(f"  Loaded {len(contracts)} full-chain option contracts across expiries: {sorted(set(k[0] for k in contracts))}")

# Aggregate 5m candles to 15m for Nov-Dec 2026 trades (#99: 2026-11-20 11:45 -> 11-23 15:15 Long; #100: 2026-11-24 12:00 -> 11-25 14:00 Short)
for tno in [99, 100]:
    tr = next(r for r in rows if r["trade_no"] == tno)
    exp = tr["expiry_date"]
    spot = tr["nifty_entry_px"]
    atm = int(round(spot / 50.0) * 50)
    side = tr["side"]
    buy_type = "CE" if side == "long" else "PE"
    sell_type = "PE" if side == "long" else "CE"
    sgn = 1 if side == "long" else -1  # OTM direction for buy_type: atm + sgn*offset
    print(f"\n  Sample Full-Chain Moneyness Comparison on Trade #{tno} ({tr['entry_ist']} -> {tr['exit_ist'][5:]}, {side.upper()}, Spot={spot:.0f}, Expiry={exp}):")
    print("    -- Directional BUY Candidates (CE for Long / PE for Short) --")
    for off_lbl, k_strike in [
        ("150-ITM", atm - sgn * 150),
        ("100-ITM (Current Opp)", atm - sgn * 100),
        (" 50-ITM", atm - sgn * 50),
        ("    ATM", atm),
        (" 50-OTM (Gamma Kicker)", atm + sgn * 50),
        ("100-OTM (Cheap Lotto)", atm + sgn * 100),
    ]:
        tok = contracts.get((exp, k_strike, buy_type))
        if not tok:
            continue
        c_in = conn.execute(
            "SELECT close FROM candles WHERE instrument_token=? AND interval='5minute' AND ts >= strftime('%s', ?)*1000 - 19800000 ORDER BY ts LIMIT 1",
            (tok, tr["entry_ist"])
        ).fetchone()
        # Better: match exact IST via python
        bars5 = conn.execute("SELECT ts, close FROM candles WHERE instrument_token=? AND interval='5minute' ORDER BY ts", (tok,)).fetchall()
        if not bars5:
            continue
        from analyze_3month_300w import ts_to_ist
        b_ist = [(ts_to_ist(b[0]), b[1]) for b in bars5]
        in_c = next((c for t, c in b_ist if t >= tr["entry_ist"]), None)
        out_c = next((c for t, c in reversed(b_ist) if t <= tr["exit_ist"]), None)
        max_c = max((c for t, c in b_ist if tr["entry_ist"] <= t <= tr["exit_ist"]), default=in_c)
        if in_c and out_c:
            pts = out_c - in_c
            roi = 100.0 * pts / in_c
            print(f"      {off_lbl:24s} ({k_strike}{buy_type}): In={in_c:6.1f} -> Out={out_c:6.1f} (Peak={max_c:6.1f}) | Pts={pts:+6.1f} (Rs {pts*LOT:+7,.0f}) | ROI={roi:+5.1f}%")
