import sqlite3, statistics
from analyze_3month_300w import ts_to_ist
from analyze_weekly_levels_db import load_opt_15m

conn = sqlite3.connect("/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db")
conn.row_factory = sqlite3.Row
rows = [dict(r) for r in conn.execute("SELECT * FROM option_trades_300w WHERE trade_no BETWEEN 2 AND 102 ORDER BY trade_no")]

wins = [r for r in rows if r["actual_spread_pnl"] > 0]
losses = [r for r in rows if r["actual_spread_pnl"] <= 0]
LOT = 65

avg_cr = statistics.mean(r["actual_net_credit"] for r in rows)
print(f"=== ALL 98 TRADES (Lot = {LOT}) ===")
print(f"Avg Credit: {avg_cr:.2f} pts (Rs {avg_cr * LOT:,.0f})")
w_pnls = [r["actual_spread_pnl"] for r in wins]
w_pct_cr = [100 * r["actual_spread_pnl"] / r["actual_net_credit"] for r in wins if r["actual_net_credit"] > 0]
print(f"Winners ({len(wins)}/98 = {100 * len(wins) / len(rows):.1f}%):")
print(f"  Mean Win  : +{statistics.mean(w_pnls):.2f} pts = Rs {statistics.mean(w_pnls) * LOT:,.0f} ({statistics.mean(w_pct_cr):.1f}% of credit)")
print(f"  Median Win: +{statistics.median(w_pnls):.2f} pts = Rs {statistics.median(w_pnls) * LOT:,.0f}")
for rs_tgt in [1500, 2000, 2500, 3000, 3250]:
    pts_tgt = rs_tgt / LOT
    cnt_w = sum(1 for p in w_pnls if p >= pts_tgt)
    cnt_all = sum(1 for r in rows if r["actual_spread_pnl"] >= pts_tgt)
    print(f"  >= Rs {rs_tgt:,} ({pts_tgt:.1f} pts): {cnt_w}/{len(wins)} winners ({100 * cnt_w / len(wins):.1f}%), {cnt_all}/98 all trades ({100 * cnt_all / len(rows):.1f}%)")

l_pnls = [r["actual_spread_pnl"] for r in losses]
print(f"Losers ({len(losses)}/98):")
print(f"  Mean Loss  : {statistics.mean(l_pnls):.2f} pts = Rs {statistics.mean(l_pnls) * LOT:,.0f}")
print(f"  Median Loss: {statistics.median(l_pnls):.2f} pts = Rs {statistics.median(l_pnls) * LOT:,.0f}")
print(f"  Worst Loss : {min(l_pnls):.2f} pts = Rs {min(l_pnls) * LOT:,.0f}")

print("\n=== Bar-by-Bar Peak Unrealized Profit (MFE) on #97-#102 (cached 15m option bars) ===")
for r in rows:
    if r["trade_no"] < 97:
        continue
    s_tok = conn.execute("SELECT instrument_token FROM option_contracts WHERE tradingsymbol=?", (r["sell_symbol"].replace("NSE:", ""),)).fetchone()
    b_tok = conn.execute("SELECT instrument_token FROM option_contracts WHERE tradingsymbol=?", (r["buy_symbol"].replace("NSE:", ""),)).fetchone()
    if not s_tok or not b_tok:
        print(f"  #{r['trade_no']}: missing token")
        continue
    ss = load_opt_15m(conn, s_tok[0])
    bs = load_opt_15m(conn, b_tok[0])
    b_map = {ts_to_ist(bs["ts"][i]): bs["closes"][i] for i in range(len(bs["ts"]))}
    cr = r["actual_net_credit"]
    mfe = -999
    mae = 999
    mfe_ts = ""
    for i in range(len(ss["ts"])):
        ist = ts_to_ist(ss["ts"][i])
        if r["entry_ist"] <= ist <= r["exit_ist"] and ist in b_map:
            u_pnl = cr - (ss["closes"][i] - b_map[ist])
            if u_pnl > mfe:
                mfe = u_pnl
                mfe_ts = ist
            if u_pnl < mae:
                mae = u_pnl
    print(f"  #{r['trade_no']} ({r['entry_ist']} -> {r['exit_ist']}) | Cr={cr:6.2f} | RealPnL={r['actual_spread_pnl']:+6.2f} (Rs {r['actual_spread_pnl']*LOT:+6,.0f}) | PeakMFE={mfe:+6.2f} (Rs {mfe*LOT:+6,.0f} @ {mfe_ts}) | WorstMAE={mae:+6.2f}")
