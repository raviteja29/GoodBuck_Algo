import sqlite3
import sys
from datetime import datetime

sys.path.insert(0, "/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch")
from analyze_0915_and_short_between_deep import rows, opt_ind, gift, nifty, LOT
from analyze_3month_300w import bar_ind

# Let's check exact portfolio results of Combination #4 BEFORE any user indicator rules
# vs AFTER each of the user's 4 rules (and combined), strictly sorted chronologically and non-overlapping!

def opp_pnl_base(r):
    """Original -35% SL, exit flat at GIFT signal (BEFORE user's HMA50 Split-Exit rule)."""
    od = opt_ind[r["opp_symbol"]]
    oc = r["opp_entry_c"]
    sl = oc * 0.65
    for ist, c in zip(od["ists"], od["closes"]):
        if r["entry_ist"] < ist <= r["exit_ist"]:
            if c <= sl:
                return round(c - oc, 2), ist
    return round(r["opp_exit_c"] - oc, 2), r["exit_ist"]


def opp_pnl_user_hma50_trail(r):
    """User Rule 1: At Fib touch, if Opp > SMA50 and Opp HMA50 > HMA130, ride Opp HMA50 support (0.85x Fib lock)."""
    base_p, base_t = opp_pnl_base(r)
    if base_t != r["exit_ist"] or r["exit_reason"] != "target":
        return base_p, base_t
    od = opt_ind[r["opp_symbol"]]
    if r["exit_ist"] not in od["idx"]:
        return base_p, base_t
    ex_i = od["idx"][r["exit_ist"]]
    oc_fib, osm, oh5, oh13 = od["closes"][ex_i], od["s50"][ex_i], od["h50"][ex_i], od["h130"][ex_i]
    if None not in (osm, oh5, oh13) and oc_fib > osm and oh5 > oh13:
        fl = oc_fib * 0.85
        last_p, last_t = base_p, base_t
        for k in range(ex_i + 1, len(od["ists"])):
            if od["ists"][k][:10] > r["expiry_date"]:
                break
            ck = od["closes"][k]
            h5k = od["h50"][k]
            last_p = round(ck - r["opp_entry_c"], 2)
            last_t = od["ists"][k]
            if ck < max(h5k or 0.0, fl):
                break
        return last_p, last_t
    return base_p, base_t


def sim_wait_for_sell_sma_res(r, use_split=True):
    """
    User Rule 2: If at GIFT entry, Sell option is ABOVE its SMA50 (fighting GIFT trend),
    do NOT enter against option momentum! Wait for Sell option to reject back <= Sell SMA50
    (SMA50 acting as resistance/ceiling) while Opp >= Opp HMA50 (or Opp H50 > H130).
    If it never confirms before exit_ist, skip!
    """
    if r["sell_entry_sma50"] is None or r["sell_entry_c"] <= r["sell_entry_sma50"]:
        op, ot = opp_pnl_user_hma50_trail(r) if use_split else opp_pnl_base(r)
        return True, r["entry_ist"], max(r["exit_ist"], ot), r["actual_spread_pnl"], op

    # Sell > SMA50 at entry: scan forward bars between entry_ist and exit_ist
    sd = opt_ind[r["sell_symbol"]]
    bd = opt_ind[r["buy_symbol"]]
    od = opt_ind[r["opp_symbol"]]
    b_map = dict(zip(bd["ists"], bd["closes"]))
    o_idx = od["idx"]
    for i, ist in enumerate(sd["ists"]):
        if ist <= r["entry_ist"]:
            continue
        if ist >= r["exit_ist"]:
            break
        hhmm = ist[11:16]
        if not ("09:30" <= hhmm <= "15:15"):
            continue
        sm = sd["s50"][i]
        sc = sd["closes"][i]
        if sm is not None and sc <= sm and ist in b_map and ist in o_idx:
            bc = b_map[ist]
            oi = o_idx[ist]
            oc = od["closes"][oi]
            if oc / sc >= 2.2:
                continue
            sp_pnl = (sc - bc) - (r["sell_exit_c"] - r["buy_exit_c"])
            # Opp from ist -> exit_ist
            sl = oc * 0.65
            op_pnl = r["opp_exit_c"] - oc
            op_end = r["exit_ist"]
            stopped = False
            for k in range(oi + 1, len(od["ists"])):
                ist_k = od["ists"][k]
                if ist_k > r["exit_ist"]:
                    break
                if od["closes"][k] <= sl:
                    op_pnl = od["closes"][k] - oc
                    op_end = ist_k
                    stopped = True
                    break
            return True, ist, max(r["exit_ist"], op_end), round(sp_pnl, 2), round(op_pnl, 2)
    return False, None, None, 0.0, 0.0


def build_breakout_option_trade(sym, start_ist, expiry_date, require_pullback_to_h50=False):
    """
    On an SL-break or Short-Between setup, look for the breakout option (`sym` = Call on Short-Btw / Short-Stop,
    Put on Long-Stop) to confirm User's Trend Support structure:
      - Option Close > SMA50 AND HMA50 > HMA130
      - If require_pullback_to_h50: not overextended (0.97 <= Close / HMA50 <= 1.18, i.e. resting on HMA50 support!)
    Exit: -35% hard SL, or once up >= +35%, trail on HMA50 support until expiry!
    """
    d = opt_ind.get(sym)
    if not d:
        return None
    n = len(d["ists"])
    conf_i = None
    for i in range(n):
        ist = d["ists"][i]
        if ist < start_ist or ist[:10] > expiry_date:
            continue
        hhmm = ist[11:16]
        if not ("09:30" <= hhmm <= "15:00"):
            continue
        c, sm, h5, h13 = d["closes"][i], d["s50"][i], d["h50"][i], d["h130"][i]
        if None in (sm, h5, h13) or c < 30:
            continue
        if c > sm and h5 > h13:
            if require_pullback_to_h50 and not (0.96 * h5 <= c <= 1.18 * h5):
                continue
            conf_i = i
            break
    if conf_i is None or conf_i + 1 >= n:
        return None
    rem = [(d["ists"][k], d["closes"][k], d["h50"][k]) for k in range(conf_i + 1, n) if d["ists"][k][:10] <= expiry_date]
    if not rem:
        return None
    in_ist = d["ists"][conf_i]
    in_px = d["closes"][conf_i]
    d_in = datetime.strptime(in_ist[:10], "%Y-%m-%d").date()
    d_exp = datetime.strptime(expiry_date, "%Y-%m-%d").date()
    dte = (d_exp - d_in).days
    if dte < 2:  # avoid 0-1 DTE theta burn on option buy
        return None
    sl_px = in_px * 0.65
    out_px = rem[-1][1]
    out_ist = rem[-1][0]
    peak = in_px
    for ist_k, ck, h5k in rem:
        if ck <= sl_px:
            out_px = ck
            out_ist = ist_k
            break
        peak = max(peak, ck)
        if peak >= in_px * 1.35 and h5k is not None and ck < h5k:
            out_px = ck
            out_ist = ist_k
            break
    return {
        "entry_ist": in_ist,
        "exit_ist": out_ist,
        "rupees": round((out_px - in_px) * LOT, 2),
        "pts": round(out_px - in_px, 2),
        "desc": f"{sym[-7:]} {in_px:.1f}->{out_px:.1f}",
    }


def eval_portfolio(label, trade_events):
    """Sort trade_events by entry_ist, enforce strict non-overlap, report 2Y & OOS metrics."""
    evs = sorted(trade_events, key=lambda x: x["entry_ist"])
    kept = []
    busy_until = ""
    for e in evs:
        if kept and e["entry_ist"] < busy_until:
            continue
        kept.append(e)
        busy_until = e["exit_ist"]

    pnls = [e["rupees"] for e in kept]
    oos = [e["rupees"] for e in kept if e["entry_ist"] < "2026-09-01"]
    w = [p for p in pnls if p > 0]
    l = [p for p in pnls if p <= 0]
    ow = [p for p in oos if p > 0]
    ol = [p for p in oos if p <= 0]
    net = sum(pnls)
    pf = sum(w) / abs(sum(l)) if l and sum(l) != 0 else 999.0
    opf = sum(ow) / abs(sum(ol)) if ol and sum(ol) != 0 else 999.0
    eq = pk = dd = 0.0
    for p in pnls:
        eq += p
        pk = max(pk, eq)
        dd = max(dd, pk - eq)
    print(
        f"{label:58s} | n={len(pnls):2d} | WR={100*len(w)/len(pnls):4.1f}% | "
        f"2Y=Rs {net:+8,.0f} | PF={pf:4.2f} | DD=Rs {dd:6,.0f} (Ret/DD {net/dd:4.1f}x) | "
        f"OOS=Rs {sum(oos):+8,.0f} (PF {opf:4.2f})"
    )
    return kept


flt41 = [r for r in rows if not r["is_0915"] and not r["short_btw"] and r["skew"] < 2.2]

# 0. BASELINE Combo #4 BEFORE ANY of User's Indicator Refinements (3x Spread + 1x Buy DTE>=4, flat exit at Fib)
ev_base = []
for r in flt41:
    op, _ = opp_pnl_base(r)
    by_mult = 1 if r["dte"] >= 4 else 0
    ev_base.append({
        "entry_ist": r["entry_ist"],
        "exit_ist": r["exit_ist"],
        "rupees": (3 * r["actual_spread_pnl"] + by_mult * op) * LOT,
        "tag": f"#{r['trade_no']}",
    })

# 1. + User Rule 1: Ride Opp HMA50 Support past Fib Target (when Opp > SMA50 & Opp H50 > H130)
ev_r1 = []
for r in flt41:
    op, ot = opp_pnl_user_hma50_trail(r)
    by_mult = 1 if r["dte"] >= 4 else 0
    ev_r1.append({
        "entry_ist": r["entry_ist"],
        "exit_ist": max(r["exit_ist"], ot) if by_mult else r["exit_ist"],
        "rupees": (3 * r["actual_spread_pnl"] + by_mult * op) * LOT,
        "tag": f"#{r['trade_no']}",
    })

# 2. + User Rule 2: Require Sell <= Sell SMA50 (Chop Resistance Ceiling intact; wait for confirmation if > SMA50)
ev_r2 = []
for r in flt41:
    ok, tin, tout, sp, op = sim_wait_for_sell_sma_res(r, use_split=True)
    if not ok:
        continue
    d_in = datetime.strptime(tin[:10], "%Y-%m-%d").date()
    d_exp = datetime.strptime(r["expiry_date"], "%Y-%m-%d").date()
    by_mult = 1 if (d_exp - d_in).days >= 4 else 0
    ev_r2.append({
        "entry_ist": tin,
        "exit_ist": tout if by_mult else r["exit_ist"],
        "rupees": (3 * sp + by_mult * op) * LOT,
        "tag": f"#{r['trade_no']}",
    })

# 3. + User Rule 3: On Short-Between (SMA50 between HMA50 & HMA130), take Opposite LONG CE when resting on CE HMA50 support (>SMA50, H50>H130)
ev_sbtw_h50 = []
for r in rows:
    if r["short_btw"]:
        tr = build_breakout_option_trade(r["sell_symbol"], r["entry_ist"], r["expiry_date"], require_pullback_to_h50=True)
        if tr:
            tr["tag"] = f"OppSBTW#{r['trade_no']}({tr['desc']})"
            ev_sbtw_h50.append(tr)

# 4. + User Rule 4: On SL-Break (`stop`), take Opposite Option Buy when breakout option rests on HMA50 support (>SMA50, H50>H130)
ev_sl_h50 = []
for r in rows:
    if r["exit_reason"] == "stop":
        tr = build_breakout_option_trade(r["sell_symbol"], r["exit_ist"], r["expiry_date"], require_pullback_to_h50=True)
        if tr:
            tr["tag"] = f"OppSL#{r['trade_no']}({tr['desc']})"
            ev_sl_h50.append(tr)

# Also check without strict pullback cap (any Close > SMA50 & H50 > H130, DTE >= 2)
ev_sbtw_any = []
for r in rows:
    if r["short_btw"]:
        tr = build_breakout_option_trade(r["sell_symbol"], r["entry_ist"], r["expiry_date"], require_pullback_to_h50=False)
        if tr:
            tr["tag"] = f"OppSBTW#{r['trade_no']}({tr['desc']})"
            ev_sbtw_any.append(tr)

ev_sl_any = []
for r in rows:
    if r["exit_reason"] == "stop":
        tr = build_breakout_option_trade(r["sell_symbol"], r["exit_ist"], r["expiry_date"], require_pullback_to_h50=False)
        if tr:
            tr["tag"] = f"OppSL#{r['trade_no']}({tr['desc']})"
            ev_sl_any.append(tr)

print("=== STEP-BY-STEP IMPACT OF USER'S ANALYSIS ON STRATEGY #4 (STRICT NON-OVERLAPPING PORTFOLIO) ===")
k0 = eval_portfolio("0. Strategy #4 BEFORE User Analysis (Exit all @ Fib)", ev_base)
k1 = eval_portfolio("1. + User Rule 1 (Opp HMA50 Support Trail past Fib)", ev_r1)
k2 = eval_portfolio("2. + User Rule 2 (Sell <= SMA50 Resistance Check/Wait)", ev_r2)
k3 = eval_portfolio("3. + User Rule 3 (Short-Btw Opposite Long @ HMA50 Sup)", ev_r1 + ev_sbtw_h50)
k4 = eval_portfolio("4. + User Rule 4 (SL-Break Opposite Buy @ HMA50 Sup)", ev_r1 + ev_sl_h50)
k5 = eval_portfolio("5. ALL USER RULES (R1 + R3 + R4 @ HMA50 Support)", ev_r1 + ev_sbtw_h50 + ev_sl_h50)
k6 = eval_portfolio("6. ALL USER RULES (R1 + R2 + R3 + R4 @ HMA50 Support)", ev_r2 + ev_sbtw_h50 + ev_sl_h50)
k7 = eval_portfolio("7. R1 + R3 + R4 (Breakout >SMA50 & H50>H130, no H50 cap)", ev_r1 + ev_sbtw_any + ev_sl_any)

print("\nNew trades added in #5 (R1 + R3 + R4 @ HMA50 Support):")
base_tags = {e["tag"] for e in k1}
for e in k5:
    if e["tag"] not in base_tags:
        print(f"  + {e['tag']:35s} | {e['entry_ist']} -> {e['exit_ist'][5:]} | Rs {e['rupees']:+8,.0f}")
