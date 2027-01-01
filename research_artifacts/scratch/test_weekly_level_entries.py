import sqlite3
from analyze_3month_300w import load_series, ts_to_ist, bar_ind
from analyze_weekly_levels_db import load_opt_15m, round50

DB_PATH = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"


def get_contract(conn, tok_cache, sym):
    if sym not in tok_cache:
        row = conn.execute("SELECT instrument_token FROM option_contracts WHERE tradingsymbol=?", (sym,)).fetchone()
        tok_cache[sym] = load_opt_15m(conn, row[0]) if row else None
    return tok_cache[sym]


def main():
    conn = sqlite3.connect(DB_PATH)
    gift = load_series(conn, 291849)
    nifty = load_series(conn, 256265)
    cache = {}

    weeks = [
        ("2026-11-23", "2026-11-10 09:15", "2026-11-16 15:30", "2026-11-17 09:15", "2026-11-23 15:15", "NIFTY26NOV"),
        ("2026-12-01", "2026-11-17 09:15", "2026-11-23 15:30", "2026-11-24 09:15", "2026-12-01 15:15", "NIFTY26D01"),
        ("2026-12-08", "2026-11-24 09:15", "2026-12-01 15:30", "2026-12-02 09:15", "2026-12-08 09:15", "NIFTY26D08"),
    ]

    for exp, p_start, p_end, c_start, c_end, prefix in weeks:
        p_bars = [r for r in nifty["rows"] if p_start <= ts_to_ist(r[0]) <= p_end]
        w_high = max(r[2] for r in p_bars)
        w_low = min(r[3] for r in p_bars)
        w_mid = (w_high + w_low) / 2.0
        c_bars = [r for r in nifty["rows"] if c_start <= ts_to_ist(r[0]) <= c_end]
        exp_close = c_bars[-1][4]
        levels = [("HIGH", round50(w_high)), ("MID", round50(w_mid)), ("LOW", round50(w_low))]
        print(f"\n=== EXPIRY {exp} | Weekly Levels: H={levels[0][1]} ({w_high:.0f}) M={levels[1][1]} ({w_mid:.0f}) L={levels[2][1]} ({w_low:.0f}) | Close={exp_close:.1f} ===")

        # Check PE at k and CE at k (and k-50 CE like user example 26000PE / 25950CE)
        for lbl, k in levels:
            for side_opt in [("CE", k), ("PE", k)]:
                opt_type, strike = side_opt
                sym = f"{prefix}{strike}{opt_type}"
                s = get_contract(conn, cache, sym)
                if not s:
                    print(f"  {lbl:4s} {sym}: missing")
                    continue
                hedge_k = strike + 300 if opt_type == "CE" else strike - 300
                hs = get_contract(conn, cache, f"{prefix}{hedge_k}{opt_type}")
                opp_type = "PE" if opt_type == "CE" else "CE"
                opp_k = strike - 50 if opp_type == "CE" else strike + 50
                os_same = get_contract(conn, cache, f"{prefix}{strike}{opp_type}")
                os_shift = get_contract(conn, cache, f"{prefix}{opp_k}{opp_type}")

                wk_indices = [i for i, t in enumerate(s["ts"]) if c_start <= ts_to_ist(t) <= c_end]
                if not wk_indices:
                    continue
                end_px = s["closes"][wk_indices[-1]]
                end_h = hs["closes"][-1] if (hs and hs["closes"]) else None
                zero_flag = "ZERO (0)" if end_px <= 1.0 else f"End={end_px:.1f}"

                # Look for two types of signals inside the week:
                # Sig A: HMA50 crosses below HMA130 on this option
                # Sig B: HMA50 already < HMA130 AND price bounces UP to touch HMA50 and closes back <= HMA50 (pullback short on option)
                sigs = []
                for idx in wk_indices:
                    ist_s = ts_to_ist(s["ts"][idx])
                    h50, h130, s50 = s["hma50"][idx], s["hma130"][idx], s["sma50"][idx]
                    if h50 is None or h130 is None or s50 is None or idx == 0:
                        continue
                    ph50, ph130 = s["hma50"][idx - 1], s["hma130"][idx - 1]
                    c_px = s["closes"][idx]
                    h_px = s["rows"][idx][2]
                    is_cross = (ph50 is not None and ph130 is not None and ph50 >= ph130 and h50 < h130)
                    is_pb = (h50 < h130 and h50 < s50 and h_px >= h50 and c_px <= h50 and s["closes"][idx - 1] < h50)
                    if is_cross or is_pb:
                        hb = bar_ind(hs, ist_s) if hs else None
                        ob = bar_ind(os_same, ist_s) if os_same else None
                        gi = bar_ind(gift, ist_s)
                        ni = bar_ind(nifty, ist_s)
                        if hb and hb["ist"] == ist_s:
                            cr = round(c_px - hb["c"], 2)
                            deb = round(end_px - end_h, 2) if end_h is not None else None
                            pnl = round(cr - deb, 2) if deb is not None else None
                            opp_ok = bool(ob and ob["hma50"] and ob["hma130"] and ob["hma50"] > ob["hma130"])
                            # Directional match with GIFT / NIFTY
                            want = "short" if opt_type == "CE" else "long"
                            g_ok = (want == "long" and gi["sma50"] < gi["hma130"]) or (want == "short" and gi["sma50"] > gi["hma130"])
                            n_ok = (want == "long" and ni["hma50"] > ni["hma130"]) or (want == "short" and ni["hma50"] < ni["hma130"])
                            sigs.append((ist_s, "CROSS" if is_cross else "PB_50", cr, pnl, opp_ok, g_ok, n_ok, ni["c"]))
                print(f"  {lbl:4s} {sym} -> {zero_flag:10s} | Signals found: {len(sigs)}")
                for sig in sigs[:3]:
                    ist_s, kind, cr, pnl, opp_ok, g_ok, n_ok, nc = sig
                    print(f"     {ist_s} [{kind:5s}] Cr={cr:6.2f} HoldExpPnL={str(pnl):>7s} | Opp>={str(opp_ok):5s} G_sma={str(g_ok):5s} N_hma={str(n_ok):5s} | NIFTY={nc:.1f}")


if __name__ == "__main__":
    main()
