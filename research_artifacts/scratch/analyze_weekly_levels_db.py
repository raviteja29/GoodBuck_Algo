import sqlite3
from datetime import datetime, timezone, timedelta
from analyze_3month_300w import load_series, compute_hma_series, compute_sma_series, ts_to_ist, bar_ind

DB_PATH = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
IST = timezone(timedelta(hours=5, minutes=30))


def round50(x):
    return int(round(x / 50.0) * 50)


def load_opt_15m(conn, token):
    # First check 15minute directly
    rows = conn.execute(
        "SELECT ts, open, high, low, close FROM candles WHERE instrument_token=? AND interval='15minute' ORDER BY ts",
        (token,),
    ).fetchall()
    if not rows:
        # Resample 5minute into 15minute buckets starting 09:15 IST (3 bars per 15m)
        r5 = conn.execute(
            "SELECT ts, open, high, low, close FROM candles WHERE instrument_token=? AND interval='5minute' ORDER BY ts",
            (token,),
        ).fetchall()
        buckets = {}
        order = []
        for ts_ms, o, h, l, c in r5:
            dt = datetime.fromtimestamp(ts_ms / 1000.0, tz=IST)
            b_min = (dt.minute // 15) * 15
            b_dt = dt.replace(minute=b_min, second=0, microsecond=0)
            b_ts = int(b_dt.timestamp() * 1000)
            if b_ts not in buckets:
                buckets[b_ts] = [b_ts, o, h, l, c]
                order.append(b_ts)
            else:
                b = buckets[b_ts]
                b[2] = max(b[2], h)
                b[3] = min(b[3], l)
                b[4] = c
        rows = [tuple(buckets[k]) for k in order]
    ts_list = [r[0] for r in rows]
    closes = [r[4] for r in rows]
    hma50 = compute_hma_series(closes, 50) if closes else []
    hma130 = compute_hma_series(closes, 130) if closes else []
    sma50 = compute_sma_series(closes, 50) if closes else []
    idx_by_ist = {ts_to_ist(r[0]): i for i, r in enumerate(rows)}
    return {
        "rows": rows,
        "ts": ts_list,
        "closes": closes,
        "hma50": hma50,
        "hma130": hma130,
        "sma50": sma50,
        "idx_by_ist": idx_by_ist,
    }


def main():
    conn = sqlite3.connect(DB_PATH)
    gift = load_series(conn, 291849)
    nifty = load_series(conn, 256265)

    # Check 18 Nov & 20 Nov opp options & match against option_pilot_trades
    for sym in ["NIFTY26NOV25350CE", "NIFTY26NOV25400PE", "NIFTY26NOV25550PE", "NIFTY26NOV25500CE", "NIFTY26D0126000PE", "NIFTY26D0126050CE", "NIFTY26D0126000CE"]:
        row = conn.execute("SELECT instrument_token FROM option_contracts WHERE tradingsymbol=?", (sym,)).fetchone()
        if not row:
            continue
        s = load_opt_15m(conn, row[0])
        print(f"{sym}: 15m bars={len(s['rows'])}, start={ts_to_ist(s['ts'][0])}")
        for ts_check in ["2026-11-18 09:15", "2026-11-20 11:45", "2026-11-25 12:30", "2026-11-26 10:15"]:
            b = bar_ind(s, ts_check)
            if b and b["ist"] == ts_check:
                print("  @", ts_check, b)

    # Weekly H/M/L levels scan on cached weeks:
    # Wk 2026-11-23: Prior wk 2026-11-10..16; Current wk 2026-11-17..23
    # Wk 2026-12-01: Prior wk 2026-11-17..23; Current wk 2026-11-24..12-01
    # Wk 2026-12-08: Prior wk 2026-11-24..12-01; Current wk 2026-12-02..12-08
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
        exp_close = c_bars[-1][4] if c_bars else None
        print(f"\n=== Week Exp {exp} | NIFTY Prior H={w_high:.2f} M={w_mid:.2f} L={w_low:.2f} | Week Close={exp_close} ===")

        levels = [("HIGH", round50(w_high)), ("MID", round50(w_mid)), ("LOW", round50(w_low))]
        for lbl, k in levels:
            for opt_type in ["CE", "PE"]:
                opt_sym = f"{prefix}{k}{opt_type}"
                tok_row = conn.execute("SELECT instrument_token FROM option_contracts WHERE tradingsymbol=?", (opt_sym,)).fetchone()
                if not tok_row:
                    continue
                os = load_opt_15m(conn, tok_row[0])
                wk_bars = [(i, ts_to_ist(os["ts"][i])) for i in range(len(os["ts"])) if c_start <= ts_to_ist(os["ts"][i]) <= c_end]
                if not wk_bars:
                    continue
                first_i, last_i = wk_bars[0][0], wk_bars[-1][0]
                hedge_k = k + 300 if opt_type == "CE" else k - 300
                hedge_sym = f"{prefix}{hedge_k}{opt_type}"
                h_row = conn.execute("SELECT instrument_token FROM option_contracts WHERE tradingsymbol=?", (hedge_sym,)).fetchone()
                h_s = load_opt_15m(conn, h_row[0]) if h_row else None
                opp_type = "PE" if opt_type == "CE" else "CE"
                opp_sym = f"{prefix}{k}{opp_type}"
                o_row = conn.execute("SELECT instrument_token FROM option_contracts WHERE tradingsymbol=?", (opp_sym,)).fetchone()
                o_s = load_opt_15m(conn, o_row[0]) if o_row else None

                end_px = os["closes"][last_i]
                end_h_px = h_s["closes"][last_i] if (h_s and last_i < len(h_s["closes"])) else (h_s["closes"][-1] if (h_s and h_s["closes"]) else None)
                print(f"  {lbl:4s} K={k} | {opt_sym} | WkOpen={os['closes'][first_i]:6.2f} -> End={end_px:6.2f} ({'ZERO' if end_px<=1.5 else 'ITM/OPEN'})")
                # Check cross downs of HMA50 below HMA130 OR pullback under HMA50 while HMA50 < HMA130
                seen = 0
                for idx, ist_s in wk_bars:
                    if idx < 1 or os["hma50"][idx] is None or os["hma130"][idx] is None or os["hma50"][idx-1] is None or os["hma130"][idx-1] is None:
                        continue
                    crossed_down = (os["hma50"][idx-1] >= os["hma130"][idx-1] and os["hma50"][idx] < os["hma130"][idx])
                    if crossed_down and seen < 4:
                        seen += 1
                        hb = bar_ind(h_s, ist_s) if h_s else None
                        ob = bar_ind(o_s, ist_s) if o_s else None
                        gi = bar_ind(gift, ist_s)
                        ni = bar_ind(nifty, ist_s)
                        cr = round(os["closes"][idx] - hb["c"], 2) if (hb and hb["ist"] == ist_s) else None
                        deb = round(end_px - end_h_px, 2) if (end_h_px is not None) else None
                        pnl = round(cr - deb, 2) if (cr is not None and deb is not None) else None
                        opp_up = (ob and ob["hma50"] is not None and ob["hma130"] is not None and ob["hma50"] > ob["hma130"])
                        print(f"     CrossDown @ {ist_s} | Sell={os['closes'][idx]:6.2f} (SMA50={os['sma50'][idx]}) | OppH50>H130={opp_up} | 300wCr={cr} -> ExpPnL={pnl} | NIFTY={ni['c']} GIFT_H50/130/S={gi['hma50']}/{gi['hma130']}/{gi['sma50']}")


if __name__ == "__main__":
    main()
