import sqlite3, importlib.machinery, importlib.util
from collections import Counter

DB_MAIN = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
PYC = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/scripts/__pycache__/audit_strategy4_idea_bc.cpython-314.pyc"
l = importlib.machinery.SourcelessFileLoader("v2", PYC)
s = importlib.util.spec_from_loader("v2", l)
v2 = importlib.util.module_from_spec(s)
loader_ok = l.exec_module(v2)

c = sqlite3.connect(DB_MAIN)
bars = [
    (v2.ts_to_ist(ts), o, h, lw, cl)
    for ts, o, h, lw, cl in c.execute(
        "SELECT ts, open, high, low, close FROM candles WHERE instrument_token=291849 AND interval='15minute' ORDER BY ts"
    )
]
gift = v2.load_gift_series(c)
h50, h130, s50 = gift["hma50"], gift["hma130"], gift["sma50"]
N = len(bars)

# Helper: previous stretch stop on GIFT (exact crossPullback.js rule: lowest low / highest high of prior opposite HMA50/130 stretch)
def prev_stretch_stop(idx, side):
    cur_up = (side == "L")
    j = idx
    # walk back while in current HMA50 vs HMA130 sign
    while j >= 0 and h50[j] is not None and h130[j] is not None and ((h50[j] > h130[j]) == cur_up):
        j -= 1
    if j < 0:
        return None
    end_p = j
    while j >= 0 and h50[j] is not None and h130[j] is not None and ((h50[j] > h130[j]) != cur_up):
        j -= 1
    start_p = j + 1
    if start_p > end_p:
        return None
    if side == "L":
        return min(bars[k][3] for k in range(start_p, end_p + 1))
    else:
        return max(bars[k][2] for k in range(start_p, end_p + 1))

def eval_entry(i_ent, ent_px, side, target_r=1.5, max_stop=350.0, min_stop=100.0):
    """
    Fair, apples-to-apples evaluation of a GIFT 15m entry during NSE hours:
      - Stop = prev_stretch_stop (clamped to >= min_stop; skipped if > max_stop, matching v1 Rule 3!)
      - Target = target_r * stop_dist (1.5R and also compute 2.0R & 16-bar / 1-day MFE/MAE)
      - Exit on Stop, Target, or opposite HMA50/130 cross (whichever comes first, conservative: stop checked before target!)
    """
    sl = prev_stretch_stop(i_ent, side)
    if sl is None:
        return None
    dist = (ent_px - sl) if side == "L" else (sl - ent_px)
    if dist <= 0:
        return None
    if dist < min_stop:
        dist = min_stop
        sl = (ent_px - dist) if side == "L" else (ent_px + dist)
    if dist > max_stop:
        return "SKIP_WIDE_STOP"

    tgt = (ent_px + target_r * dist) if side == "L" else (ent_px - target_r * dist)
    mfe_1d = 0.0
    mae_1d = 0.0
    out_pts = None
    reason = "end"

    for k in range(i_ent + 1, min(N, i_ent + 400)):
        ist, o, h, lw, cl = bars[k]
        if k <= i_ent + 25:
            fav = (h - ent_px) if side == "L" else (ent_px - lw)
            adv = (ent_px - lw) if side == "L" else (h - ent_px)
            mfe_1d = max(mfe_1d, fav)
            mae_1d = max(mae_1d, adv)

        # Conservative: check stop first
        if (side == "L" and lw <= sl) or (side == "S" and h >= sl):
            fill = min(o, sl) if side == "L" else max(o, sl)
            out_pts = (fill - ent_px) if side == "L" else (ent_px - fill)
            reason = "stop"
            break
        if (side == "L" and h >= tgt) or (side == "S" and lw <= tgt):
            fill = max(o, tgt) if side == "L" else min(o, tgt)
            out_pts = (fill - ent_px) if side == "L" else (ent_px - fill)
            reason = "target"
            break
        # Opposite HMA50/130 cross
        if h50[k] is not None and h130[k] is not None:
            if (side == "L" and h50[k] < h130[k]) or (side == "S" and h50[k] > h130[k]):
                out_pts = (cl - ent_px) if side == "L" else (ent_px - cl)
                reason = "opp_cross"
                break

    if out_pts is None:
        cl = bars[min(N - 1, i_ent + 400) - 1][4]
        out_pts = (cl - ent_px) if side == "L" else (ent_px - cl)

    return {
        "pts": out_pts,
        "r_mult": out_pts / dist,
        "dist": dist,
        "mfe_1d": mfe_1d,
        "mae_1d": mae_1d,
        "reason": reason,
        "yr": bars[i_ent][0][:4],
    }

def report(name, raw_entries):
    res = []
    skipped_wide = 0
    for i_ent, ent_px, side in raw_entries:
        r = eval_entry(i_ent, ent_px, side, target_r=1.5)
        if r == "SKIP_WIDE_STOP":
            skipped_wide += 1
        elif r is not None:
            res.append(r)
    n = len(res)
    if not n:
        print(f"  {name:58s} | n=0")
        return
    wins = sum(1 for x in res if x["pts"] > 0)
    gw = sum(x["pts"] for x in res if x["pts"] > 0)
    gl = -sum(x["pts"] for x in res if x["pts"] < 0)
    pf = gw / gl if gl > 0 else 999.0
    tot_pts = sum(x["pts"] for x in res)
    tot_r = sum(x["r_mult"] for x in res)
    avg_mfe = sum(x["mfe_1d"] for x in res) / n
    avg_mae = sum(x["mae_1d"] for x in res) / n
    print(f"  {name:56s} | sigs={len(raw_entries):3d} (kept {n:3d}, >350:{skipped_wide:2d}) | WR={100*wins/n:4.1f}% | PF={pf:4.2f} | NetPts={tot_pts:+7.0f} | TotalR={tot_r:+6.1f}R | 1d MFE/MAE={avg_mfe:4.0f}/{avg_mae:4.0f}")

# -------------------------------------------------------------------------
# Build the 5 exact entry generators across 2024-01-01 .. 2026-12-08 (1 entry per setup, NSE 09:15..15:15)
# -------------------------------------------------------------------------

# M0: Baseline Cross-Pullback (HMA50 crosses HMA130 -> lock 1st HMA50 pullback -> 1st NSE touch, NO SMA50 wait)
m0 = []
setup = None
for i in range(145, N):
    ist, o, h, lw, cl = bars[i]
    if None in (h50[i], h130[i], h50[i-1], h130[i-1]): continue
    cross_up = (h50[i-1] <= h130[i-1]) and (h50[i] > h130[i])
    cross_dn = (h50[i-1] >= h130[i-1]) and (h50[i] < h130[i])
    if (cross_up or cross_dn) and ist >= "2024-01-01":
        setup = {"side": "L" if cross_up else "S", "i0": i, "lvl": None, "fired": False}
    elif setup and ((setup["side"] == "L" and h50[i] < h130[i]) or (setup["side"] == "S" and h50[i] > h130[i])):
        setup = None
    if setup and not setup["fired"] and i > setup["i0"]:
        in_nse = ("09:15" <= ist[11:16] <= "15:15")
        if setup["lvl"] is None and lw <= h50[i] <= h:
            setup["lvl"] = h50[i]
            if in_nse:
                m0.append((i, setup["lvl"], setup["side"])); setup["fired"] = True
        elif setup["lvl"] is not None and in_nse and lw <= setup["lvl"] <= h:
            m0.append((i, setup["lvl"], setup["side"])); setup["fired"] = True

# M1: User Question Part 1 — Record 1st HMA50 pullback after HMA50/130 cross, WAIT until HMA130 > SMA50 (mirror short),
#     then enter during NSE hours when price touches that FIRST HMA50 level!
m1 = []
setup = None
for i in range(145, N):
    ist, o, h, lw, cl = bars[i]
    if None in (h50[i], h130[i], s50[i], h50[i-1], h130[i-1]): continue
    cross_up = (h50[i-1] <= h130[i-1]) and (h50[i] > h130[i])
    cross_dn = (h50[i-1] >= h130[i-1]) and (h50[i] < h130[i])
    if (cross_up or cross_dn) and ist >= "2024-01-01":
        setup = {"side": "L" if cross_up else "S", "i0": i, "first_h50_lvl": None, "fired": False}
    elif setup and ((setup["side"] == "L" and h50[i] < h130[i]) or (setup["side"] == "S" and h50[i] > h130[i])):
        setup = None
    if setup and not setup["fired"] and i > setup["i0"]:
        in_nse = ("09:15" <= ist[11:16] <= "15:15")
        h130_ok = (h130[i] > s50[i]) if setup["side"] == "L" else (h130[i] < s50[i])
        if setup["first_h50_lvl"] is None and lw <= h50[i] <= h:
            setup["first_h50_lvl"] = h50[i]
            if in_nse and h130_ok:
                m1.append((i, setup["first_h50_lvl"], setup["side"])); setup["fired"] = True
        elif setup["first_h50_lvl"] is not None and in_nse and h130_ok and lw <= setup["first_h50_lvl"] <= h:
            m1.append((i, setup["first_h50_lvl"], setup["side"])); setup["fired"] = True

# M2: Wait for HMA130 > SMA50 (with HMA50 > HMA130), THEN wait for first pullback to live HMA50 -> enter on NSE touch
m2 = []
prev_st = None; setup = None
for i in range(145, N):
    ist, o, h, lw, cl = bars[i]
    if None in (h50[i], h130[i], s50[i]): continue
    st = "L" if (h50[i] > h130[i] > s50[i]) else ("S" if (h50[i] < h130[i] < s50[i]) else "N")
    if setup and st != setup["side"]:
        setup = None
    if st != "N" and st != prev_st and ist >= "2024-01-01":
        setup = {"side": st, "i0": i, "lvl": None, "fired": False}
    if setup and not setup["fired"] and i > setup["i0"]:
        in_nse = ("09:15" <= ist[11:16] <= "15:15")
        if setup["lvl"] is None and lw <= h50[i] <= h:
            setup["lvl"] = h50[i]
            if in_nse:
                m2.append((i, setup["lvl"], setup["side"])); setup["fired"] = True
        elif setup["lvl"] is not None and in_nse and lw <= setup["lvl"] <= h:
            m2.append((i, setup["lvl"], setup["side"])); setup["fired"] = True
    prev_st = st

# M3: User Question Part 2a — Whenever HMA130 crosses above SMA50 (SMA50 goes below HMA130, with HMA50 > HMA130),
#     enter IMMEDIATELY at that candle's close (if inside NSE hours; if overnight, at 09:15 if still aligned)
m3_imm = []
# M4: User Question Part 2b — Whenever HMA130 crosses above SMA50, lock THAT candle's close (or HMA50) as the entry level,
#     and enter during NSE hours when price touches that level!
m4_lock_cl = []
m4_lock_h50 = []
# M4c: Lock the exact HMA130=SMA50 cross price itself and enter if price pulls back to HMA130/SMA50!
m4_lock_h130 = []

for mode_list, src in [(m3_imm, "imm"), (m4_lock_cl, "cl"), (m4_lock_h50, "h50"), (m4_lock_h130, "h130")]:
    setup = None
    for i in range(145, N):
        ist, o, h, lw, cl = bars[i]
        if None in (h50[i], h130[i], s50[i], h130[i-1], s50[i-1]): continue
        c_up = (h130[i-1] <= s50[i-1]) and (h130[i] > s50[i]) and (h50[i] > h130[i])
        c_dn = (h130[i-1] >= s50[i-1]) and (h130[i] < s50[i]) and (h50[i] < h130[i])
        in_nse = ("09:15" <= ist[11:16] <= "15:15")
        if (c_up or c_dn) and ist >= "2024-01-01":
            side = "L" if c_up else "S"
            if src == "imm":
                if in_nse:
                    mode_list.append((i, cl, side))
                    setup = None
                else:
                    setup = {"side": side, "i0": i, "fired": False}
            else:
                lvl = cl if src == "cl" else (h50[i] if src == "h50" else h130[i])
                setup = {"side": side, "i0": i, "lvl": lvl, "fired": False}
        elif setup:
            still_ok = (h130[i] > s50[i] and h50[i] > h130[i]) if setup["side"] == "L" else (h130[i] < s50[i] and h50[i] < h130[i])
            if not still_ok:
                setup = None
            elif not setup["fired"] and in_nse and i > setup["i0"]:
                if src == "imm":
                    mode_list.append((i, cl, setup["side"])); setup["fired"] = True
                elif lw <= setup["lvl"] <= h:
                    mode_list.append((i, setup["lvl"], setup["side"])); setup["fired"] = True

# M5: Compare HMA50 > HMA130 AND HMA50 > SMA50 -> 1st HMA50 pullback (from last turn) under exact same 1.5R + Stop rules!
m5 = []
prev_st = None; setup = None
for i in range(145, N):
    ist, o, h, lw, cl = bars[i]
    if None in (h50[i], h130[i], s50[i]): continue
    st = "L" if (h50[i] > h130[i] and h50[i] > s50[i]) else ("S" if (h50[i] < h130[i] and h50[i] < s50[i]) else "N")
    if setup and st != setup["side"]:
        setup = None
    if st != "N" and st != prev_st and ist >= "2024-01-01":
        setup = {"side": st, "i0": i, "lvl": None, "fired": False}
    if setup and not setup["fired"] and i > setup["i0"]:
        in_nse = ("09:15" <= ist[11:16] <= "15:15")
        if setup["lvl"] is None and lw <= h50[i] <= h:
            setup["lvl"] = h50[i]
            if in_nse:
                m5.append((i, setup["lvl"], setup["side"])); setup["fired"] = True
        elif setup["lvl"] is not None and in_nse and lw <= setup["lvl"] <= h:
            m5.append((i, setup["lvl"], setup["side"])); setup["fired"] = True
    prev_st = st

print("=== APPLES-TO-APPLES 3-YEAR GIFT 15m COMPARISON (2024-2026, Prev-Stretch Stop 100..350pt, 1.5R Target) ===")
report("M0. HMA50x130 -> 1st HMA50 pullback (no SMA50 wait)", m0)
report("M5. HMA50 > (130 & SMA50) -> 1st HMA50 pullback", m5)
report("M1. Wait HMA130>SMA50 + touch FIRST HMA50 level", m1)
report("M2. Wait HMA130>SMA50 -> 1st HMA50 pullback after", m2)
report("M3. HMA130 crosses SMA50 -> enter IMMEDIATELY", m3_imm)
report("M4a. HMA130xSMA50 -> lock Close, enter on re-touch", m4_lock_cl)
report("M4b. HMA130xSMA50 -> lock HMA50, enter on re-touch", m4_lock_h50)
report("M4c. HMA130xSMA50 -> lock HMA130=SMA50, re-touch", m4_lock_h130)
