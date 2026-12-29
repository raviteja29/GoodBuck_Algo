import json
import sqlite3
from pathlib import Path
from analyze_3month_300w import load_series, ts_to_ist, bar_ind
from analyze_weekly_levels_db import load_opt_15m, round50

SCRATCH = Path("/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch")
DB_PATH = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"


def main():
    conn = sqlite3.connect(DB_PATH)
    gift = load_series(conn, 291849)
    nifty = load_series(conn, 256265)
    trades = json.loads((SCRATCH / "merged_17_300w.json").read_text())

    # Print detailed comparison of winners vs losers on ALL indicators
    print("Detailed Option + GIFT + NIFTY anatomy of all 17 trades:")
    print("-" * 135)
    for t in trades:
        se = t["sellEntry"]
        oe = t["oppEntry"] or {}
        ge = t["giftEntry"]
        ne = t["niftyEntry"]
        # Weekly prior H/M/L for GIFT & NIFTY around entryTs
        ent_dt = t["entryTs"][:10]
        # Simple check: c vs hma50 on Sell & Opp
        sell_c_lt_50 = se["c"] < se["hma50"]
        sell_50_lt_130 = se["hma50"] < se["hma130"]
        sell_50_lt_sma = se["hma50"] < se["sma50"]
        opp_c_gt_50 = (oe.get("c", 0) > oe.get("hma50", 1e9)) if oe else None
        opp_50_gt_130 = (oe.get("hma50", 0) > oe.get("hma130", 1e9)) if oe else None
        opp_50_gt_sma = (oe.get("hma50", 0) > oe.get("sma50", 1e9)) if oe else None
        g_up = ge["sma50"] < ge["hma130"]
        g_ok = (t["side"] == "long" and g_up) or (t["side"] == "short" and not g_up)
        n_50_130_ok = (t["side"] == "long" and ne["hma50"] > ne["hma130"]) or (t["side"] == "short" and ne["hma50"] < ne["hma130"])
        n_sma_ok = (t["side"] == "long" and ne["sma50"] < ne["hma130"]) or (t["side"] == "short" and ne["sma50"] > ne["hma130"])
        tag = "WIN " if t["pnl"] > 0 else "LOSS"
        print(
            f"#{t['no']:2d} {tag} {t['pnl']:+7.2f} | {t['entryTs']} {t['side']:5s} {t['sellSymbol'][-7:]} Cr={t['credit']:5.1f} | "
            f"Sell[c={se['c']:6.2f},h50={se['hma50']:6.2f},h130={se['hma130']:6.2f},s50={se['sma50']:6.2f}] | "
            f"Opp[c={oe.get('c',-1):6.2f},h50={oe.get('hma50',-1):6.2f},h130={oe.get('hma130',-1):6.2f}] | "
            f"G_ok={str(g_ok):5s} N_50/130={str(n_50_130_ok):5s} N_sma={str(n_sma_ok):5s}"
        )

    # Check Dec 01 -> Dec 08 GIFT signals cleanly using simple cross+pullback scan
    print("\n--- Checking GIFT signals & Dec 01–08 NIFTY option 300w outcome in render.db ---")
    # Scan GIFT bars from 2026-12-01 to 2026-12-08 for cross / SMA50 state
    for i in range(len(gift["ts"])):
        ist = ts_to_ist(gift["ts"][i])
        if not ("2026-12-01 09:00" <= ist <= "2026-12-08 09:30"):
            continue
        c = gift["closes"][i]
        h50 = gift["hma50"][i]
        h130 = gift["hma130"][i]
        s50 = gift["sma50"][i]
        ph50 = gift["hma50"][i-1]
        ph130 = gift["hma130"][i-1]
        if (ph50 >= ph130 and h50 < h130) or (ph50 <= ph130 and h50 > h130):
            print(f"GIFT Cross @ {ist}: C={c:.1f} H50={h50:.1f} H130={h130:.1f} SMA50={s50:.1f} ({'DOWN' if h50<h130 else 'UP'})")

    # Also check ALL NIFTY26NOV, NIFTY26D01, NIFTY26D08 contracts around ATM/Weekly levels to see which expired at 0
    for exp, prefix, wk_open_d, exp_d in [
        ("2026-11-23", "NIFTY26NOV", "2026-11-17 09:15", "2026-11-23 15:15"),
        ("2026-12-01", "NIFTY26D01", "2026-11-24 09:15", "2026-12-01 15:15"),
    ]:
        # Print NIFTY close at start vs expiry
        st_b = bar_ind(nifty, wk_open_d)
        en_b = bar_ind(nifty, exp_d)
        print(f"\nWeek {exp}: NIFTY Open={st_b['c']} -> ExpClose={en_b['c']} (Move={en_b['c']-st_b['c']:+.1f})")


if __name__ == "__main__":
    main()
