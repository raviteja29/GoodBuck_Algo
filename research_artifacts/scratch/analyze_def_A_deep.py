import sqlite3, importlib.machinery, importlib.util, re
from collections import Counter, defaultdict
from datetime import datetime, date, timedelta

DB_MAIN = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
PYC = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/scripts/__pycache__/audit_strategy4_idea_bc.cpython-314.pyc"
l = importlib.machinery.SourcelessFileLoader("v2", PYC)
s = importlib.util.spec_from_loader("v2", l)
v2 = importlib.util.module_from_spec(s)
l.exec_module(v2)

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

def prev_stretch_stop(i_cross, side):
    # At i_cross, h50 just crossed h130: walk back through the entire preceding opposite stretch (<= i_cross-1)
    opp_up = (side != "L")
    j = i_cross - 1
    if j < 0: return None
    end_p = j
    while j >= 0 and h50[j] is not None and h130[j] is not None and ((h50[j] > h130[j]) == opp_up):
        j -= 1
    start_p = j + 1
    if start_p > end_p: return None
    if side == "L":
        return min(bars[k][3] for k in range(start_p, end_p + 1))
    else:
        return max(bars[k][2] for k in range(start_p, end_p + 1))

# Collect ALL Definition A setups & signals (2024-01-01 .. 2026-12-08)
setups_A = []
setup = None
for i in range(145, N):
    ist, o, h, lw, cl = bars[i]
    if None in (h50[i], h130[i], s50[i], h50[i-1], h130[i-1]):
        continue
    cu = (h50[i-1] <= h130[i-1]) and (h50[i] > h130[i])
    cd = (h50[i-1] >= h130[i-1]) and (h50[i] < h130[i])

    # Check if existing setup ends on opposite HMA50/130 cross
    if setup and ((setup["side"] == "L" and h50[i] < h130[i]) or (setup["side"] == "S" and h50[i] > h130[i])):
        setups_A.append(setup)
        setup = None

    if (cu or cd) and ist >= "2024-01-01":
        if setup:
            setups_A.append(setup)
        side = "L" if cu else "S"
        sl = prev_stretch_stop(i, side)
        setup = {
            "side": side, "i_cross": i, "cross_ist": ist,
            "stop_raw": sl, "stop_broken_before_sig": False,
            "i_pb": None, "pb_ist": None, "lvl": None, "pb_sloping": None,
            "i_s50": None, "s50_ist": None,
            "signals": [],  # list of (i, ist, stop_already_broken)
        }
        continue

    if setup and i > setup["i_cross"]:
        # Track if raw stop breached at ANY hour before first NSE signal
        sl = setup["stop_raw"]
        if sl is not None:
            if (setup["side"] == "L" and lw <= sl) or (setup["side"] == "S" and h >= sl):
                if not setup["signals"]:
                    setup["stop_broken_before_sig"] = True

        h130_ok = (h130[i] > s50[i]) if setup["side"] == "L" else (h130[i] < s50[i])
        if h130_ok and setup["i_s50"] is None:
            setup["i_s50"] = i; setup["s50_ist"] = ist

        in_nse = ("09:15" <= ist[11:16] <= "15:15")
        if setup["lvl"] is None and lw <= h50[i] <= h:
            setup["lvl"] = h50[i]
            setup["i_pb"] = i
            setup["pb_ist"] = ist
            setup["pb_sloping"] = (h50[i] > h50[i-1]) if setup["side"] == "L" else (h50[i] < h50[i-1])
            if h130_ok and in_nse:
                setup["signals"].append((i, ist, setup["stop_broken_before_sig"]))
        elif setup["lvl"] is not None and h130_ok and in_nse and lw <= setup["lvl"] <= h:
            setup["signals"].append((i, ist, setup["stop_broken_before_sig"]))

if setup:
    setups_A.append(setup)

with_sig = [s for s in setups_A if s["signals"]]
clean_sig = [s for s in with_sig if not s["signals"][0][2]]  # stop NOT broken prior to 1st NSE signal!
print(f"Total HMA50x130 crosses (2024-2026): {len(setups_A)}")
print(f"  1. Had 1st HMA50 pullback:                  {sum(1 for s in setups_A if s['lvl'] is not None)}")
print(f"  2. Also reached HMA130 > SMA50 (mirror S):  {sum(1 for s in setups_A if s['lvl'] is not None and s['i_s50'] is not None)}")
print(f"  3. Touched 1st HMA50 level in NSE hours:    {len(with_sig)} {dict(sorted(Counter(s['signals'][0][1][:4] for s in with_sig).items()))}")
print(f"  4. Stop NOT broken before 1st NSE touch:    {len(clean_sig)} {dict(sorted(Counter(s['signals'][0][1][:4] for s in clean_sig).items()))}")
print(f"     - Sub-case A1 (HMA130>SMA50 ALREADY true at 1st HMA50 touch): {sum(1 for s in clean_sig if s['signals'][0][0] == s['i_pb'])}")
print(f"     - Sub-case A2 (1st touch earlier, HMA130>SMA50 later, then re-touched): {sum(1 for s in clean_sig if s['signals'][0][0] > s['i_pb'])}")

# Evaluate GIFT index outcome across multiple exit methods on clean_sig!
def sim_gift(sp, target_r=2.0, min_stop=100.0, max_stop=350.0, trail_h50=False):
    i_ent = sp["signals"][0][0]
    ent = sp["lvl"]
    side = sp["side"]
    sl = sp["stop_raw"]
    if sl is None: return None
    dist = (ent - sl) if side == "L" else (sl - ent)
    if dist <= 0: return None
    if dist < min_stop:
        dist = min_stop
        sl = (ent - dist) if side == "L" else (ent + dist)
    if max_stop and dist > max_stop:
        return None
    tgt = (ent + target_r * dist) if (target_r and side == "L") else ((ent - target_r * dist) if target_r else None)

    for k in range(i_ent + 1, min(N, i_ent + 500)):
        ist, o, h, lw, cl = bars[k]
        if (side == "L" and lw <= sl) or (side == "S" and h >= sl):
            fill = min(o, sl) if side == "L" else max(o, sl)
            return ((fill - ent) if side == "L" else (ent - fill)), "stop", dist
        if tgt is not None:
            if (side == "L" and h >= tgt) or (side == "S" and lw <= tgt):
                fill = max(o, tgt) if side == "L" else min(o, tgt)
                return ((fill - ent) if side == "L" else (ent - fill)), "target", dist
        if trail_h50 and h50[k] is not None:
            # Trail after +1R move
            fav = (h - ent) if side == "L" else (ent - lw)
            if fav >= 1.0 * dist:
                if (side == "L" and cl < h50[k]) or (side == "S" and cl > h50[k]):
                    return ((cl - ent) if side == "L" else (ent - cl)), "trail", dist
        # Opposite cross exit
        if h50[k] is not None and h130[k] is not None:
            if (side == "L" and h50[k] < h130[k]) or (side == "S" and h50[k] > h130[k]):
                return ((cl - ent) if side == "L" else (ent - cl)), "opp_cross", dist
    cl = bars[min(N - 1, i_ent + 500) - 1][4]
    return ((cl - ent) if side == "L" else (ent - cl)), "timeout", dist

def show_gift(lbl, subset, **kw):
    out = [r for sp in subset if (r := sim_gift(sp, **kw)) is not None]
    n = len(out)
    if not n:
        print(f"  {lbl:54s} | n=0"); return
    pts = [x[0] for x in out]
    rs = [x[0] / x[2] for x in out]
    w = sum(1 for p in pts if p > 0)
    gw = sum(p for p in pts if p > 0); gl = -sum(p for p in pts if p < 0)
    print(f"  {lbl:54s} | n={n:3d} | WR={100*w/n:4.1f}% | PF={gw/max(1,gl):4.2f} | NetPts={sum(pts):+7.0f} | TotalR={sum(rs):+6.1f}R")

print("\n=== GIFT 15m PERFORMANCE OF CLEAN DEFINITION A SIGNALS (Stop NOT broken before entry) ===")
show_gift("All clean Def A (1.5R target, stop 100..350)", clean_sig, target_r=1.5)
show_gift("All clean Def A (2.0R target, stop 100..350)", clean_sig, target_r=2.0)
show_gift("All clean Def A (3.0R target, stop 100..350)", clean_sig, target_r=3.0)
show_gift("All clean Def A (No cap target, hold to opp cross)", clean_sig, target_r=None)
show_gift("Sub-case A1: HMA130>SMA50 already true at 1st touch (2R)", [s for s in clean_sig if s["signals"][0][0] == s["i_pb"]], target_r=2.0)
show_gift("Sub-case A2: 1st touch earlier, re-touched later (2R)", [s for s in clean_sig if s["signals"][0][0] > s["i_pb"]], target_r=2.0)
show_gift("Skip 09:15 candle (09:30..15:15 only, 2R)", [s for s in clean_sig if not s["signals"][0][1].endswith("09:15")], target_r=2.0)
show_gift("Entry level STILL >= SMA50 (Long) / <= SMA50 (Short) (2R)", [
    s for s in clean_sig
    if (s["lvl"] >= s50[s["signals"][0][0]] if s["side"] == "L" else s["lvl"] <= s50[s["signals"][0][0]])
], target_r=2.0)
show_gift("Entry level BELOW SMA50 (Long) / ABOVE SMA50 (Short) (2R)", [
    s for s in clean_sig
    if (s["lvl"] < s50[s["signals"][0][0]] if s["side"] == "L" else s["lvl"] > s50[s["signals"][0][0]])
], target_r=2.0)
show_gift("HMA50 still sloping with trend at NSE touch (2R)", [
    s for s in clean_sig
    if (h50[s["signals"][0][0]] > h50[s["signals"][0][0]-1] if s["side"] == "L" else h50[s["signals"][0][0]] < h50[s["signals"][0][0]-1])
], target_r=2.0)
show_gift("LONG only (2R)", [s for s in clean_sig if s["side"] == "L"], target_r=2.0)
show_gift("SHORT only (2R)", [s for s in clean_sig if s["side"] == "S"], target_r=2.0)

# --- Also match against our 1,543 NIFTY option contracts in render.db! ---
# Map NIFTY spot at signal timestamp + available option strikes for nearest weekly expiry >= 2 DTE
nifty_spot = {
    v2.ts_to_ist(ts): cl
    for ts, cl in c.execute("SELECT ts, close FROM candles WHERE instrument_token=256265 AND interval='15minute'")
}
W_MAP = {'1':1,'2':2,'3':3,'4':4,'5':5,'6':6,'7':7,'8':8,'9':9,'O':10,'N':11,'D':12}
MON_MAP = {'JAN':1,'FEB':2,'MAR':3,'APR':4,'MAY':5,'JUN':6,'JUL':7,'AUG':8,'SEP':9,'OCT':10,'NOV':11,'DEC':12}

by_exp = defaultdict(list)  # exp_date -> list of (strike, opt_type, symbol)
for (sym,) in c.execute("SELECT DISTINCT symbol FROM gocharting_option_bars WHERE symbol LIKE 'NSE:NIFTY%'"):
    s_clean = sym.replace("NSE:NIFTY", "")
    m = re.match(r"^(\d{2})([1-9OND])(\d{2})(\d{4,5})(CE|PE)$", s_clean)
    if m:
        try:
            ed = date(2000 + int(m.group(1)), W_MAP[m.group(2)], int(m.group(3)))
            by_exp[ed].append((int(m.group(4)), m.group(5), sym))
        except ValueError:
            pass

# Check how many clean_sig match an ATM / 100-ITM option in our DB!
matched_opts = []
for sp in clean_sig:
    i_ent, ist, _ = sp["signals"][0]
    spot = nifty_spot.get(ist)
    if not spot:
        continue
    d0 = datetime.strptime(ist[:10], "%Y-%m-%d").date()
    cand_exps = sorted(ed for ed in by_exp if 1 <= (ed - d0).days <= 9)
    if not cand_exps:
        continue
    atm = int(round(spot / 50.0) * 50)
    want_type = "CE" if sp["side"] == "L" else "PE"
    want_strike = atm - 100 if sp["side"] == "L" else atm + 100
    found = None
    for ed in cand_exps:
        # Try exact ATM or 100-ITM or within 100 pts
        best = sorted(
            [(abs(st - atm), st, sym) for st, tp, sym in by_exp[ed] if tp == want_type and abs(st - atm) <= 100]
        )
        if best:
            found = (ed, best[0][1], best[0][2])
            break
    if found:
        matched_opts.append((sp, ist, spot, found[0], found[1], found[2]))

print(f"\nMatched clean Def A signals with real ATM±100 weekly NIFTY options in DB: {len(matched_opts)} / {len(clean_sig)}")
