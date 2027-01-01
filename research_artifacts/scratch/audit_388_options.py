import io, contextlib, sys, sqlite3, re, math, json
from datetime import datetime, date, timedelta
from collections import defaultdict, Counter

sys.path.insert(0, "/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch")
with contextlib.redirect_stdout(io.StringIO()):
    import analyze_def_A_deep as ad

DB_MAIN = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
DB_OOS = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/oos2024.db"

W_MAP = {'1':1,'2':2,'3':3,'4':4,'5':5,'6':6,'7':7,'8':8,'9':9,'O':10,'N':11,'D':12}
MON_MAP = {'JAN':1,'FEB':2,'MAR':3,'APR':4,'MAY':5,'JUN':6,'JUL':7,'AUG':8,'SEP':9,'OCT':10,'NOV':11,'DEC':12}
W_REV = {v: k for k, v in W_MAP.items()}
MON_REV = {v: k for k, v in MON_MAP.items()}

def wma(v, p):
    out = [None] * len(v); d = p * (p + 1) / 2
    for i in range(p - 1, len(v)):
        w = v[i - p + 1:i + 1]
        if None in w: continue
        out[i] = sum(x * (j + 1) for j, x in enumerate(w)) / d
    return out

def hma(v, p):
    a, b = wma(v, p // 2), wma(v, p)
    dd = [2 * x - y if x is not None and y is not None else None for x, y in zip(a, b)]
    return wma(dd, int(round(math.sqrt(p))))

def sma(v, p):
    out = [None] * len(v); s = 0.0
    for i, x in enumerate(v):
        s += x
        if i >= p: s -= v[i - p]
        if i >= p - 1: out[i] = s / p
    return out

conn = sqlite3.connect(DB_MAIN)

# Also check if option_contracts + candles in render.db/oos2024.db has any extra contracts not in gocharting_option_bars
all_syms = {}  # sym -> (ed, st, tp, mn, mx, cnt)
rows = conn.execute(
    "SELECT symbol, MIN(ist), MAX(ist), COUNT(*) FROM gocharting_option_bars WHERE symbol LIKE 'NSE:NIFTY%' GROUP BY symbol"
).fetchall()

for sym, mn, mx, cnt in rows:
    s_clean = sym.replace("NSE:NIFTY", "")
    ed, st, tp = None, None, None
    m1 = re.match(r"^(\d{2})([1-9OND])(\d{2})(\d{4,5})(CE|PE)$", s_clean)
    m2 = re.match(r"^(\d{2})([A-Z]{3})(\d{4,5})(CE|PE)$", s_clean)
    if m1:
        try:
            ed = date(2000 + int(m1.group(1)), W_MAP[m1.group(2)], int(m1.group(3)))
            st, tp = int(m1.group(4)), m1.group(5)
        except ValueError:
            pass
    elif m2:
        mon = MON_MAP.get(m2.group(2))
        if mon and mx:
            ed = datetime.strptime(mx[:10], "%Y-%m-%d").date()
            st, tp = int(m2.group(3)), m2.group(4)
    if ed and mn and mx:
        all_syms[sym] = (ed, st, tp, mn, mx, cnt)

by_exp = defaultdict(list)
for sym, (ed, st, tp, mn, mx, cnt) in all_syms.items():
    by_exp[ed].append((st, tp, sym, mn, mx, cnt))

OPT_CACHE = {}
def load_opt(sym):
    if sym in OPT_CACHE:
        return OPT_CACHE[sym]
    rws = [
        r for r in conn.execute(
            "SELECT ist, open, high, low, close FROM gocharting_option_bars WHERE symbol=? ORDER BY ts_ms", (sym,)
        )
        if not r[0].endswith("15:30")
    ]
    cl = [r[4] for r in rws]
    op = [r[1] if r[1] is not None else r[4] for r in rws]
    hi = [r[2] if r[2] is not None else r[4] for r in rws]
    lo = [r[3] if r[3] is not None else r[4] for r in rws]
    ists = [r[0] for r in rws]
    d = {
        "ist": ists,
        "idx": {t: i for i, t in enumerate(ists)},
        "o": op, "h": hi, "l": lo, "c": cl,
        "h50": hma(cl, 50), "h130": hma(cl, 130), "s50": sma(cl, 50),
    }
    OPT_CACHE[sym] = d
    return d

def opt_ind(sym, ist):
    d = load_opt(sym)
    i = d["idx"].get(ist)
    if i is None:
        # try most recent bar on same day <= ist
        cands = [k for k, t in enumerate(d["ist"]) if t[:10] == ist[:10] and t <= ist]
        if not cands:
            return None
        i = cands[-1]
    c, o, h, lw = d["c"][i], d["o"][i], d["h"][i], d["l"][i]
    h50, h130, s50 = d["h50"][i], d["h130"][i], d["s50"][i]
    if None in (h50, h130, s50):
        return None
    h50_prev = d["h50"][i-1] if i > 0 and d["h50"][i-1] is not None else h50
    h130_prev = d["h130"][i-1] if i > 0 and d["h130"][i-1] is not None else h130
    btw = min(h50, h130) <= s50 <= max(h50, h130)
    # Previous stretch high & low on option itself
    up_now = (h50 > h130)
    j = i - 1
    while j >= 0 and d["h50"][j] is not None and d["h130"][j] is not None and ((d["h50"][j] > d["h130"][j]) == up_now):
        j -= 1
    end_p = j
    while j >= 0 and d["h50"][j] is not None and d["h130"][j] is not None and ((d["h50"][j] > d["h130"][j]) != up_now):
        j -= 1
    start_p = j + 1
    prev_hi = max(d["h"][start_p:end_p+1]) if start_p <= end_p else None
    prev_lo = min(d["l"][start_p:end_p+1]) if start_p <= end_p else None
    return {
        "i": i, "ist": d["ist"][i], "o": o, "h": h, "l": lw, "c": c,
        "h50": h50, "h130": h130, "s50": s50,
        "up": h50 > h130,
        "dn": h50 < h130,
        "above_s50": c > s50,
        "le_s50": c <= s50,
        "h130_gt_s50": h130 > s50,
        "h130_lt_s50": h130 < s50,
        "btw": btw,
        "h50_rising": h50 > h50_prev,
        "h50_falling": h50 < h50_prev,
        "h130_rising": h130 > h130_prev,
        "touch_h50": (lw <= h50 * 1.02 and h >= h50 * 0.98),
        "near_h50_up": (0.95 * h50 <= c <= 1.18 * h50),
        "prev_hi": prev_hi, "prev_lo": prev_lo,
    }

# Match each of the 388 signals to best available ATM / 100-ITM bought option + opposite option!
records = []
missing_signals = []

for idx, sp in enumerate(ad.clean_sig, 1):
    i_ent, ist, _ = sp["signals"][0]
    if sp["i_s50"] is not None and sp["i_pb"] < sp["i_s50"] <= i_ent:
        subcase = "A2"
    elif i_ent == sp["i_pb"]:
        subcase = "A1"
    else:
        subcase = "A1b"
    spot = ad.nifty_spot.get(ist) or sp["lvl"]
    d0 = datetime.strptime(ist[:10], "%Y-%m-%d").date()
    atm = int(round(spot / 50.0) * 50)
    b_tp = "CE" if sp["side"] == "L" else "PE"
    o_tp = "PE" if sp["side"] == "L" else "CE"
    target_buy_strike = atm - 50 if sp["side"] == "L" else atm + 50  # ATM / slight ITM preference

    # Prefer nearest expiry with DTE >= 1 (if DTE==0 after 13:00 prefer next expiry if available, else >=1, fallback 0)
    cand_exps = sorted(ed for ed in by_exp if 1 <= (ed - d0).days <= 12) + sorted(ed for ed in by_exp if (ed - d0).days == 0)
    chosen = None
    for ed in cand_exps:
        # Prefer same strike ATM pair first, or tightest ATM±200 buy & ATM±250 opp where BOTH have warmed-up indicators!
        b_cands = []
        for st, tp, sym, mn, mx, cnt in by_exp[ed]:
            if tp == b_tp and mn <= ist <= mx and abs(st - atm) <= 250:
                ind = opt_ind(sym, ist)
                if ind and ind["c"] >= 15.0:
                    b_cands.append((abs(st - atm), st, sym, ind))
        o_cands = []
        for st, tp, sym, mn, mx, cnt in by_exp[ed]:
            if tp == o_tp and mn <= ist <= mx and abs(st - atm) <= 300:
                ind = opt_ind(sym, ist)
                if ind:
                    o_cands.append((abs(st - atm), st, sym, ind))
        if b_cands and o_cands:
            b_cands.sort(key=lambda x: x[0])
            b_best = b_cands[0]
            # Try matching exact same strike for opposite option first, else closest to ATM
            same_st = [x for x in o_cands if x[1] == b_best[1]]
            o_best = same_st[0] if same_st else sorted(o_cands, key=lambda x: x[0])[0]
            chosen = (ed, b_best, o_best)
            break

    if not chosen:
        missing_signals.append((idx, subcase, sp["side"], ist, atm))
        continue

    ed, (_, b_st, b_sym, b_ind), (_, o_st, o_sym, o_ind) = chosen
    dte = (ed - d0).days
    records.append({
        "idx": idx, "sp": sp, "subcase": subcase, "side": sp["side"],
        "ist": ist, "year": ist[:4], "spot": spot, "atm": atm,
        "exp": ed, "dte": dte,
        "b_st": b_st, "b_sym": b_sym, "b": b_ind,
        "o_st": o_st, "o_sym": o_sym, "o": o_ind,
    })

print(f"Locked Def A signals: {len(ad.clean_sig)}")
print(f"  Matched with BOTH warmed-up bought + opposite option indicators: {len(records)} / {len(ad.clean_sig)}")
print(f"  By year: {dict(sorted(Counter(r['year'] for r in records).items()))}")
print(f"  Same-strike CE/PE pair: {sum(1 for r in records if r['b_st'] == r['o_st'])} | Buy within ATM±100: {sum(1 for r in records if abs(r['b_st']-r['atm'])<=100)}")
print(f"  Missing / insufficient warmup: {len(missing_signals)} -> {dict(sorted(Counter(x[3][:4] for x in missing_signals).items()))}")

# Simulation functions on REAL 15m option bars!
LOT = 65
COST = 250.0  # per 1-lot trade (or scaled per lot)

def sim_trade(rec, mode="v1_gift_stop", sl_opt_pct=0.50, trail_arm=1.60, max_gift_stop=350.0, risk_50k=False):
    sp = rec["sp"]
    side = rec["side"]
    i_gift_ent = sp["signals"][0][0]
    gift_ent = sp["lvl"]
    sl_raw = sp["stop_raw"]
    if sl_raw is None:
        return None
    dist = (gift_ent - sl_raw) if side == "L" else (sl_raw - gift_ent)
    if dist <= 0:
        return None
    if dist < 100.0:
        dist = 100.0
        sl_gift = (gift_ent - 100.0) if side == "L" else (gift_ent + 100.0)
    else:
        sl_gift = sl_raw
    if max_gift_stop and dist > max_gift_stop:
        return None

    bd = load_opt(rec["b_sym"])
    od = load_opt(rec["o_sym"])
    ei = rec["b"]["i"]
    ent_px = bd["c"][ei]
    if ent_px < 15.0:
        return None

    if risk_50k:
        risk_per_pt = max(0.5 * dist, 0.5 * ent_px)
        lots = max(1, int(50000.0 // (risk_per_pt * LOT)))
    else:
        lots = 1
    qty = lots * LOT
    fee = lots * 70.0 + 180.0 if risk_50k else COST

    # Build map of GIFT stop / opposite cross events from i_gift_ent+1 onwards
    gift_exit_ist = None
    gift_exit_rsn = None
    for k in range(i_gift_ent + 1, min(ad.N, i_gift_ent + 600)):
        g_ist, go, gh, gl, gc = ad.bars[k]
        if (side == "L" and gl <= sl_gift) or (side == "S" and gh >= sl_gift):
            gift_exit_ist = g_ist
            gift_exit_rsn = "gift_stop"
            break
        if ad.h50[k] is not None and ad.h130[k] is not None:
            if (side == "L" and ad.h50[k] < ad.h130[k]) or (side == "S" and ad.h50[k] > ad.h130[k]):
                gift_exit_ist = g_ist
                gift_exit_rsn = "gift_opp_cross"
                break

    exp_lim = f"{rec['exp'].strftime('%Y-%m-%d')} 15:15"
    opt_sl = (1.0 - sl_opt_pct) * ent_px if sl_opt_pct else None
    opp_prev_hi = rec["o"]["prev_hi"]
    peak = ent_px

    for j in range(ei + 1, len(bd["ist"])):
        t = bd["ist"][j]
        if t > exp_lim:
            break
        bo, bh, bl, bc = bd["o"][j], bd["h"][j], bd["l"][j], bd["c"][j]

        # 1. Check GIFT overnight or intrabar stop / cross that happened <= t
        if mode in ("v1_gift_stop", "hybrid_opp_hi") and gift_exit_ist and t >= gift_exit_ist:
            # If GIFT breached overnight before 09:15, exit at 09:15 open; if during NSE bar t, exit at bar close (or opt_sl if worse)
            px = bo if gift_exit_ist < t else bc
            if opt_sl and bl <= opt_sl:
                px = min(px, bo if bo < opt_sl else opt_sl)
            return (px - ent_px) * qty - fee, gift_exit_rsn, lots

        # 2. Resting option percentage stop (e.g. -35% pure option mode, or -50% disaster stop in v1)
        if opt_sl and bl <= opt_sl:
            fill = bo if bo < opt_sl else opt_sl
            return (fill - ent_px) * qty - fee, "opt_sl", lots

        # 3. Opposite option breaking its previous stretch high (if enabled)
        if mode in ("opp_stretch_hi", "hybrid_opp_hi") and opp_prev_hi is not None:
            oi_j = od["idx"].get(t)
            if oi_j is not None and od["h"][oi_j] >= opp_prev_hi:
                return (bc - ent_px) * qty - fee, "opp_prev_hi", lots

        peak = max(peak, bh)
        # 4. Trail bought option HMA 50 once +60% peak reached
        if trail_arm and peak >= trail_arm * ent_px and bd["h50"][j] is not None and bc < bd["h50"][j]:
            return (bc - ent_px) * qty - fee, "hma50_trail", lots

        # 5. Pure option mode exit on bought option HMA50 < HMA130 cross or GIFT cross
        if mode in ("opt_35_hma", "opp_stretch_hi") and gift_exit_ist and t >= gift_exit_ist and gift_exit_rsn == "gift_opp_cross":
            return (bc - ent_px) * qty - fee, "gift_opp_cross", lots

        if t == exp_lim:
            return (bc - ent_px) * qty - fee, "expiry", lots

    last_px = bd["c"][min(len(bd["c"]) - 1, j if 'j' in locals() else ei)]
    return (last_px - ent_px) * qty - fee, "end", lots

def report(title, recs, **sim_kw):
    print(f"\n=== {title} ===")
    print(f"  {'Filter / Entry Condition on Option + Opp Option':52s} | {'N':>3s} | {'WR':>5s} | {'PF':>5s} | {'Net P&L':>10s} | {'Max DD':>8s} | {'2024':>8s} {'2025':>9s} {'2026':>9s} | {'L / S Net':>18s}")
    print("  " + "-" * 138)

    filters = [
        ("0. All matched locked Def A (no option filter)", lambda r: True),
        ("1. Buy Opt: HMA50 > HMA130", lambda r: r["b"]["up"]),
        ("2. Buy Opt: Close > SMA50", lambda r: r["b"]["above_s50"]),
        ("3. Buy Opt: HMA130 > SMA50 (your trend rule)", lambda r: r["b"]["h130_gt_s50"]),
        ("4. Buy Opt: HMA50 > HMA130 & Close > SMA50", lambda r: r["b"]["up"] and r["b"]["above_s50"]),
        ("5. Buy Opt: Full stack (H50 > H130 > SMA50 & C>S50)", lambda r: r["b"]["up"] and r["b"]["h130_gt_s50"] and r["b"]["above_s50"]),
        ("6. Buy Opt: Coiled (SMA50 between HMA50 & HMA130)", lambda r: r["b"]["btw"]),
        ("7. Buy Opt: HMA50>130 & Pullback near HMA50", lambda r: r["b"]["up"] and r["b"]["near_h50_up"]),
        ("8. Opp Opt: HMA50 < HMA130", lambda r: r["o"]["dn"]),
        ("9. Opp Opt: Close <= SMA50", lambda r: r["o"]["le_s50"]),
        ("10. Opp Opt: HMA130 < SMA50 (mirror trend rule)", lambda r: r["o"]["h130_lt_s50"]),
        ("11. Opp Opt: HMA50 < HMA130 & Close <= SMA50", lambda r: r["o"]["dn"] and r["o"]["le_s50"]),
        ("12. Opp Opt: NOT SMA50-between on SHORT", lambda r: not (r["side"] == "S" and r["o"]["btw"])),
        ("13. BOTH: Buy (H50>130 & >S50) + Opp (<=S50)", lambda r: r["b"]["up"] and r["b"]["above_s50"] and r["o"]["le_s50"]),
        ("14. BOTH: Buy (H50>130 & >S50) + Opp (H50<130 & <=S50)", lambda r: r["b"]["up"] and r["b"]["above_s50"] and r["o"]["dn"] and r["o"]["le_s50"]),
        ("15. BOTH: Buy (H130>S50 & H50>130) + Opp (H130<S50)", lambda r: r["b"]["up"] and r["b"]["h130_gt_s50"] and r["o"]["h130_lt_s50"]),
        ("16. BOTH: #14 + Skip Opp SMA50-between", lambda r: r["b"]["up"] and r["b"]["above_s50"] and r["o"]["dn"] and r["o"]["le_s50"] and not r["o"]["btw"]),
        ("17. OPPOSITE-STATE: Buy DOWN (<S50) & Opp UP (>S50)", lambda r: r["b"]["dn"] and (not r["b"]["above_s50"]) and r["o"]["up"] and r["o"]["above_s50"]),
        ("18. DISAGREE: GIFT signal vs Option trend opposite", lambda r: r["b"]["dn"] or r["o"]["up"]),
    ]

    for lbl, fn in filters:
        sub = [r for r in recs if fn(r)]
        evs = []
        for r in sub:
            out = sim_trade(r, **sim_kw)
            if out is not None:
                evs.append((r, out[0], out[1]))
        n = len(evs)
        if not n:
            print(f"  {lbl:52s} |   0 |")
            continue
        vals = [x[1] for x in evs]
        w = sum(1 for v in vals if v > 0)
        gw = sum(v for v in vals if v > 0); gl = -sum(v for v in vals if v < 0)
        pf = gw / gl if gl > 0 else 99.9
        cum = pk = dd = 0.0
        yr = defaultdict(float)
        ls = defaultdict(float)
        for r, v, _ in evs:
            cum += v; pk = max(pk, cum); dd = max(dd, pk - cum)
            yr[r["year"]] += v
            ls[r["side"]] += v
        print(
            f"  {lbl:52s} | {n:3d} | {100*w/n:4.1f}% | {pf:5.2f} | {sum(vals):+10,.0f} | {dd:8,.0f} | "
            f"{yr['2024']:+8,.0f} {yr['2025']:+9,.0f} {yr['2026']:+9,.0f} | L:{ls['L']:+7,.0f} S:{ls['S']:+7,.0f}"
        )

report("MODE A: V1-A EXIT (GIFT Prev-Stretch Stop 100-350pt + -50% Disaster SL + Option HMA50 Trail @ +60%) — 1 Lot (65)", records, mode="v1_gift_stop", sl_opt_pct=0.50, trail_arm=1.60, risk_50k=False)
report("MODE B: OPTION -35% SL + Option HMA50 Trail @ +60% + GIFT Cross Exit — 1 Lot (65)", records, mode="opt_35_hma", sl_opt_pct=0.35, trail_arm=1.60, risk_50k=False)
report("MODE C: OPPOSITE OPTION PREV-STRETCH HIGH BREAK SL (-50% cap) + HMA50 Trail @ +60% — 1 Lot (65)", records, mode="opp_stretch_hi", sl_opt_pct=0.50, trail_arm=1.60, risk_50k=False)
report("MODE D: V1-A EXIT AT FIXED ₹50k TRUE RISK SIZING (max(0.5*d, 0.5*p))", records, mode="v1_gift_stop", sl_opt_pct=0.50, trail_arm=1.60, risk_50k=True)
