import sqlite3, importlib.machinery, importlib.util
from collections import defaultdict

DB_MAIN = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
DB_2024 = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/oos2024.db"
PYC = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/scripts/__pycache__/audit_strategy4_idea_bc.cpython-314.pyc"
loader = importlib.machinery.SourcelessFileLoader("v2", PYC)
spec = importlib.util.spec_from_loader("v2", loader)
v2 = importlib.util.module_from_spec(spec)
loader.exec_module(v2)
v2.INTRABAR_STOPS = True

c_m = sqlite3.connect(DB_MAIN); c_m.row_factory = sqlite3.Row
c_o = sqlite3.connect(DB_2024); c_o.row_factory = sqlite3.Row
gift = v2.load_gift_series(c_m)
oi = {**v2.load_option_bars(c_o, keep_1530=False), **v2.load_option_bars(c_m, keep_1530=False)}

rows_all = sorted(
    v2.prepare_rows(c_o, gift, lot_size=65, trades=(1001, 1050)) +
    v2.prepare_rows(c_m, gift, lot_size=65, trades=(2, 102)),
    key=lambda x: (x["entry_ist"], x["trade_no"])
)

# All Short-Between setups across 3 years
sbtw = [r for r in rows_all if r["short_btw"]]
print(f"Total Short-Between setups (3Y 2024-2026): {len(sbtw)} (non-09:15: {sum(1 for r in sbtw if not r['is_0915'])})")

# Load OHLC for high/low touch checks
def load_ohlc(conn):
    out = {}
    for sym, ist, o, h, l, cl in conn.execute("SELECT symbol, ist, open, high, low, close FROM gocharting_option_bars ORDER BY symbol, ts_ms"):
        if ist.endswith("15:30"): continue
        out.setdefault(sym, {})[ist] = (o if o is not None else cl, h if h is not None else cl, l if l is not None else cl, cl)
    return out
ohlc = {**load_ohlc(c_o), **load_ohlc(c_m)}

LOT = 65
COST = 250.0

def summarize(lbl, vals):
    n = len(vals)
    if not n:
        print(f"  {lbl:50s} | n= 0"); return
    net = sum(vals)
    w = sum(1 for v in vals if v > 0)
    gw = sum(v for v in vals if v > 0); gl = -sum(v for v in vals if v < 0)
    cum = pk = dd = 0.0
    for v in vals:
        cum += v; pk = max(pk, cum); dd = max(dd, pk - cum)
    print(f"  {lbl:50s} | n={n:2d} | WR={100*w/n:4.1f}% | PF={gw/max(1,gl):4.2f} | Net={net:+9,.0f} | DD={dd:6,.0f}")

# 1. Take the SHORT anyway (naked 100-ITM PE buy)
v_short = []
for r in sbtw:
    pts, _ = v2.opp_pnl_split(r, oi)
    v_short.append(pts * LOT - COST)

# 2. Blind flip to opposite side (BUY sell_sym / CE immediately at entry, -35% SL, hold to GIFT exit)
def sim_buy_leg(sym, start_ist, exp_date, end_ist=None, sl_pct=0.65, trail_h50_arm=1.35):
    d = oi.get(sym); om = ohlc.get(sym)
    if not d or not om: return None
    ei = d["idx"].get(start_ist)
    if ei is None: return None
    ent = d["closes"][ei]
    if ent < 30.0: return None
    stop_px = sl_pct * ent
    peak = ent
    exp_str = f"{exp_date} 15:15"
    lim = end_ist if end_ist else exp_str
    for j in range(ei + 1, len(d["ists"])):
        ist = d["ists"][j]
        if ist > lim: break
        if not d["trad"][j]: continue
        bo, bh, bl, bc = om.get(ist, (d["opens"][j], d["closes"][j], d["lows"][j], d["closes"][j]))
        if bl <= stop_px:
            fill = bo if bo < stop_px else stop_px
            return (fill - ent) * LOT - COST
        peak = max(peak, bh)
        if trail_h50_arm and peak >= trail_h50_arm * ent and d["h50"][j] is not None and bc < d["h50"][j]:
            return (bc - ent) * LOT - COST
        if end_ist and ist == end_ist:
            return (bc - ent) * LOT - COST
    return (d["closes"][min(len(d["closes"]) - 1, ei + 1)] - ent) * LOT - COST

v_blind = [x for r in sbtw if (x := sim_buy_leg(r["sell_symbol"], r["entry_ist"], r["expiry_date"], r["exit_ist"], 0.65, None)) is not None]

# 3. OppSBTW (existing v2 rule: wait for sell_sym > SMA50, HMA50 > HMA130, 0.96..1.18 x HMA50)
v_oppsbtw = []
for r in sbtw:
    t = v2.build_reversal_trade(r, r["entry_ist"], "OppSBTW", oi, LOT)
    if t:
        v_oppsbtw.append(t["rupees"] - COST)

# 4. Option (sell_sym / CE) touches/pulls back to RISING HMA130 after Short-Between trigger
def sim_hma130_touch(r, require_above_s50=False):
    sym = r["sell_symbol"]
    d = oi.get(sym); om = ohlc.get(sym)
    if not d or not om: return None
    ei = d["idx"].get(r["entry_ist"])
    if ei is None: return None
    exp_str = f"{r['expiry_date']} 15:15"
    for j in range(ei, len(d["ists"])):
        ist = d["ists"][j]
        if ist > exp_str or ist[:10] == r["expiry_date"]: break
        if not d["trad"][j] or not ("09:30" <= ist[11:16] <= "15:00"): continue
        h130, h50, s50 = d["h130"][j], d["h50"][j], d["s50"][j]
        if h130 is None or j < 1 or d["h130"][j-1] is None: continue
        rising = h130 > d["h130"][j-1]
        bo, bh, bl, bc = om.get(ist, (d["opens"][j], d["closes"][j], d["lows"][j], d["closes"][j]))
        touched = (bl <= h130 * 1.03 and bc >= h130 * 0.97)
        s50_ok = (not require_above_s50) or (s50 is not None and bc > s50)
        if rising and touched and s50_ok and bc >= 30.0:
            return sim_buy_leg(sym, ist, r["expiry_date"], None, 0.65, 1.35)
    return None

v_h130 = [x for r in sbtw if (x := sim_hma130_touch(r, False)) is not None]
v_h130_s50 = [x for r in sbtw if (x := sim_hma130_touch(r, True)) is not None]

# 5. GIFT itself touches rising HMA130 -> buy CE (sell_sym) at that bar
gift_rows = {v2.ts_to_ist(ts): (o, h, l, cl) for ts, o, h, l, cl in c_m.execute("SELECT ts, open, high, low, close FROM candles WHERE instrument_token=291849 AND interval='15minute' ORDER BY ts")}
gift_ists = sorted(gift["idx_by_ist"].keys())

def sim_gift_h130_touch(r):
    g_start = gift["idx_by_ist"].get(r["entry_ist"])
    if g_start is None: return None
    exp_str = f"{r['expiry_date']} 15:15"
    for k in range(g_start, len(gift_ists)):
        ist = gift_ists[k]
        if ist > exp_str or ist[:10] == r["expiry_date"]: break
        if not ("09:30" <= ist[11:16] <= "15:00"): continue
        h130_now = gift["hma130"][k]
        h130_prev = gift["hma130"][k-1] if k > 0 else None
        if h130_now is None or h130_prev is None or h130_now <= h130_prev: continue
        go, gh, gl, gc = gift_rows.get(ist, (0,0,0,0))
        if gl <= h130_now <= gh or (abs(gc - h130_now) / h130_now <= 0.001):
            return sim_buy_leg(r["sell_symbol"], ist, r["expiry_date"], None, 0.65, 1.35)
    return None

v_gh130 = [x for r in sbtw if (x := sim_gift_h130_touch(r)) is not None]

print("\n=== SHORT-BETWEEN OPTIONS COMPARISON (3Y 2024-2026, 1 Lot=65, ₹250/tr cost, Intrabar -35% SL) ===")
summarize("0. Skip & do nothing (N5 default)", [0.0]*len(sbtw))
summarize("1. Take the SHORT anyway (ignore skip)", v_short)
summarize("2. Blind flip: BUY CE immediately at entry", v_blind)
summarize("3. OppSBTW: BUY CE on HMA50 pullback (>SMA50, UP)", v_oppsbtw)
summarize("4. BUY CE on CE rising HMA130 touch", v_h130)
summarize("5. BUY CE on CE rising HMA130 touch (>SMA50)", v_h130_s50)
summarize("6. BUY CE on GIFT rising HMA130 touch", v_gh130)

print("\n  OppSBTW trades detail:")
for r in sbtw:
    t = v2.build_reversal_trade(r, r["entry_ist"], "OppSBTW", oi, LOT)
    if t:
        print(f"    #{r['trade_no']:4d} {t['entry_ist']} -> {t['exit_ist']} | {r['sell_symbol']} | {t['rupees']-COST:+8,.0f}")
