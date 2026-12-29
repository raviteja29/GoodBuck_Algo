import json
import math
import sqlite3
from pathlib import Path
from datetime import datetime, timezone, timedelta

IST = timezone(timedelta(hours=5, minutes=30))
DB_PATH = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
SCRATCH = Path("/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch")


def wma(vals, period, end_idx):
    if end_idx + 1 < period:
        return None
    wsum = period * (period + 1) / 2.0
    acc = 0.0
    w = 1
    for i in range(end_idx - period + 1, end_idx + 1):
        acc += vals[i] * w
        w += 1
    return acc / wsum


def compute_hma_series(closes, period):
    half = period // 2
    sqrt_p = max(1, int(math.floor(math.sqrt(period))))
    diff_series = [None] * len(closes)
    valid_diffs = []
    valid_cnt = [0] * len(closes)
    for i in range(len(closes)):
        full = wma(closes, period, i)
        hv = wma(closes, half, i)
        d = None if (full is None or hv is None) else (2.0 * hv - full)
        diff_series[i] = d
        if d is not None:
            valid_diffs.append(d)
        valid_cnt[i] = len(valid_diffs)
    out = [None] * len(closes)
    warmup = period + sqrt_p - 1
    for i in range(len(closes)):
        if diff_series[i] is None or i + 1 < warmup:
            continue
        out[i] = wma(valid_diffs, sqrt_p, valid_cnt[i] - 1)
    return out


def compute_sma_series(closes, period):
    out = [None] * len(closes)
    for i in range(period - 1, len(closes)):
        out[i] = sum(closes[i - period + 1 : i + 1]) / period
    return out


def ts_to_ist(ts_ms):
    return datetime.fromtimestamp(ts_ms / 1000.0, tz=IST).strftime("%Y-%m-%d %H:%M")


def ist_to_ts(ist_str):
    dt = datetime.strptime(ist_str, "%Y-%m-%d %H:%M").replace(tzinfo=IST)
    return int(dt.timestamp() * 1000)


def load_series(conn, token):
    rows = conn.execute(
        "SELECT ts, open, high, low, close FROM candles WHERE instrument_token=? AND interval='15minute' ORDER BY ts",
        (token,),
    ).fetchall()
    ts_list = [r[0] for r in rows]
    closes = [r[4] for r in rows]
    hma50 = compute_hma_series(closes, 50)
    hma130 = compute_hma_series(closes, 130)
    sma50 = compute_sma_series(closes, 50)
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


def bar_ind(series, ist_str):
    idx = series["idx_by_ist"].get(ist_str)
    if idx is None:
        # fallback to nearest <= target within 60 min
        target = ist_to_ts(ist_str)
        best = None
        for i, t in enumerate(series["ts"]):
            if abs(t - target) <= 3600_000:
                if best is None or abs(t - target) < abs(series["ts"][best] - target):
                    best = i
        idx = best
    if idx is None:
        return None
    r = series["rows"][idx]
    return {
        "ist": ts_to_ist(r[0]),
        "o": r[1],
        "h": r[2],
        "l": r[3],
        "c": r[4],
        "hma50": round(series["hma50"][idx], 2) if series["hma50"][idx] is not None else None,
        "hma130": round(series["hma130"][idx], 2) if series["hma130"][idx] is not None else None,
        "sma50": round(series["sma50"][idx], 2) if series["sma50"][idx] is not None else None,
    }


def main():
    conn = sqlite3.connect(DB_PATH)
    gift = load_series(conn, 291849)
    nifty = load_series(conn, 256265)

    # Load Batches 1-3
    trades = []
    for fname in ["batch1_sep2026.json", "batch2_oct2026.json", "batch3_nov2026.json"]:
        trades.extend(json.loads((SCRATCH / fname).read_text()))

    # Load option_pilot_trades for #13, #15, #16 (25 Nov), #17 (26 Nov)
    opt_rows = conn.execute("SELECT * FROM option_pilot_trades ORDER BY trade_no").fetchall()
    opt_cols = [d[0] for d in conn.execute("SELECT * FROM option_pilot_trades LIMIT 0").description]
    # Also map instrument tokens for option_contracts
    tok_map = {
        "NSE:" + r[1]: r[0]
        for r in conn.execute("SELECT instrument_token, tradingsymbol FROM option_contracts")
    }
    opt_cache = {}

    def get_opt(sym):
        if sym not in opt_cache:
            tok = tok_map.get(sym)
            if tok:
                opt_cache[sym] = load_series(conn, tok)
            else:
                opt_cache[sym] = None
        return opt_cache[sym]

    # Map option_pilot_trades to unified structure
    # Note: in option_pilot_trades: trade_no 1 = #13 (18 Nov), trade_no 3 = #15 (20 Nov 11:45), trade_no 4 = #16 (25 Nov), trade_no 5 = #17 (26 Nov)
    pilot_map = {1: 13, 3: 15, 4: 16, 5: 17}
    for row in opt_rows:
        d = dict(zip(opt_cols, row))
        if d["trade_no"] not in pilot_map:
            continue
        no = pilot_map[d["trade_no"]]
        opp_strike = d["sell_strike"] + (50 if d["option_type"] == "CE" else -50)
        opp_type = "PE" if d["option_type"] == "CE" else "CE"
        prefix = d["sell_symbol"].replace(f"{d['sell_strike']}{d['option_type']}", "")
        opp_sym = f"{prefix}{opp_strike}{opp_type}"
        opp_s = get_opt(opp_sym)
        opp_entry = bar_ind(opp_s, d["entry_ist"]) if opp_s else None
        opp_exit = bar_ind(opp_s, d["exit_ist"]) if opp_s else None
        trades.append({
            "no": no,
            "expiry": d["expiry_date"],
            "entryTs": d["entry_ist"],
            "exitTs": d["exit_ist"],
            "sellSymbol": d["sell_symbol"],
            "buySymbol": d["buy_symbol"],
            "oppSymbol": opp_sym,
            "sellEntry": {"c": d["sell_entry_c"], "hma50": d["sell_entry_hma50"], "hma130": d["sell_entry_hma130"], "sma50": d["sell_entry_sma50"]},
            "buyEntry": {"c": d["buy_entry_c"], "hma50": d["buy_entry_hma50"], "hma130": d["buy_entry_hma130"], "sma50": d["buy_entry_sma50"]},
            "oppEntry": opp_entry,
            "sellExit": {"c": d["sell_exit_c"], "hma50": d["sell_exit_hma50"], "hma130": d["sell_exit_hma130"], "sma50": d["sell_exit_sma50"]},
            "buyExit": {"c": d["buy_exit_c"], "hma50": d["buy_exit_hma50"], "hma130": d["buy_exit_hma130"], "sma50": d["buy_exit_sma50"]},
            "oppExit": opp_exit,
            "credit": d["actual_net_credit"],
            "debit": d["actual_exit_debit"],
            "pnl": d["actual_spread_pnl"],
            "exitReason": d["exit_reason"],
            "setupName": d["setup_name"],
        })

    trades.sort(key=lambda x: x["no"])

    # Enrich all 17 trades with GIFT & NIFTY indicators
    for t in trades:
        t["side"] = "short" if t["sellSymbol"].endswith("CE") else "long"
        t["giftEntry"] = bar_ind(gift, t["entryTs"])
        t["niftyEntry"] = bar_ind(nifty, t["entryTs"])
        t["niftyExit"] = bar_ind(nifty, t["exitTs"])
        se = t["sellEntry"]
        oe = t["oppEntry"]
        ge = t["giftEntry"]
        ne = t["niftyEntry"]
        t["sell_h50_lt_h130"] = (se["hma50"] < se["hma130"]) if se else None
        t["sell_h50_lt_sma50"] = (se["hma50"] < se["sma50"]) if se else None
        t["sell_c_lt_h50"] = (se["c"] < se["hma50"]) if se else None
        t["opp_h50_gt_h130"] = (oe["hma50"] > oe["hma130"]) if oe else None
        t["opp_h50_gt_sma50"] = (oe["hma50"] > oe["sma50"]) if oe else None
        if ge:
            t["gift_trend"] = "up" if ge["sma50"] < ge["hma130"] else "down"
            t["gift_trend_align"] = (t["side"] == "long" and ge["sma50"] < ge["hma130"]) or (t["side"] == "short" and ge["sma50"] > ge["hma130"])
            lo_mid = min(ge["hma50"], ge["hma130"])
            hi_mid = max(ge["hma50"], ge["hma130"])
            t["gift_sma_between"] = lo_mid <= ge["sma50"] <= hi_mid
        if ne:
            t["nifty_trend"] = "up" if ne["sma50"] < ne["hma130"] else "down"
            t["nifty_align"] = (t["side"] == "long" and ne["hma50"] > ne["hma130"]) or (t["side"] == "short" and ne["hma50"] < ne["hma130"])

    print(f"Total merged 300w trades (Aug 27 – Nov 30): {len(trades)}")
    print("=" * 120)
    for t in trades:
        print(
            f"#{t['no']:2d} | {t['entryTs']} -> {t['exitTs']} | {t['side']:5s} | "
            f"{t['sellSymbol'][-7:]} | Cr={t['credit']:6.2f} Db={t['debit']:6.2f} PnL={t['pnl']:+7.2f} | "
            f"Sell(50<130={str(t['sell_h50_lt_h130']):5s},50<S={str(t['sell_h50_lt_sma50']):5s}) | "
            f"Opp(50>130={str(t['opp_h50_gt_h130']):5s}) | "
            f"GIFT_align={str(t.get('gift_trend_align')):5s} GIFT_btw={str(t.get('gift_sma_between')):5s} NIFTY_align={str(t.get('nifty_align')):5s}"
        )

    def summarize(name, subset):
        n = len(subset)
        wins = [x for x in subset if x["pnl"] > 0]
        losses = [x for x in subset if x["pnl"] <= 0]
        tot = sum(x["pnl"] for x in subset)
        gp = sum(x["pnl"] for x in wins)
        gl = abs(sum(x["pnl"] for x in losses))
        pf = (gp / gl) if gl > 0 else float("inf")
        wr = (100.0 * len(wins) / n) if n else 0.0
        zero_exp = sum(1 for x in subset if x["sellExit"]["c"] <= 2.5)
        print(f"{name:48s} | n={n:2d} | W/L={len(wins):2d}/{len(losses):2d} ({wr:5.1f}%) | Net={tot:+7.2f} | PF={pf:5.2f} | NearZero(<=2.5)={zero_exp}")

    print("\n--- Filter Summary on ALL Real GoCharting/Kite 300w Trades ---")
    summarize("ALL (Baseline Signal)", trades)
    summarize("Skip Opp H50 < H130 (Keep Opp H50 > H130)", [t for t in trades if t["opp_h50_gt_h130"]])
    summarize("Sell H50 < H130 ONLY", [t for t in trades if t["sell_h50_lt_h130"]])
    summarize("Sell H50 < H130 AND Opp H50 > H130 (Dual Conf)", [t for t in trades if t["sell_h50_lt_h130"] and t["opp_h50_gt_h130"]])
    summarize("NOT (Sell H50 > H130 AND Opp H50 < H130)", [t for t in trades if not (not t["sell_h50_lt_h130"] and not t["opp_h50_gt_h130"])])
    summarize("GIFT SMA50 Trend Aligned (up=SMA<H130)", [t for t in trades if t.get("gift_trend_align")])
    summarize("Skip GIFT SMA50 Between H50/H130", [t for t in trades if not t.get("gift_sma_between")])
    summarize("Skip Short-Between ONLY", [t for t in trades if not (t["side"] == "short" and t.get("gift_sma_between"))])
    summarize("NIFTY HMA50 aligned with side", [t for t in trades if t.get("nifty_align")])
    summarize("GIFT Aligned + NOT Bad Option Pair", [t for t in trades if t.get("gift_trend_align") and not (not t["sell_h50_lt_h130"] and not t["opp_h50_gt_h130"])])

    (SCRATCH / "merged_17_300w.json").write_text(json.dumps(trades, indent=2))


if __name__ == "__main__":
    main()
