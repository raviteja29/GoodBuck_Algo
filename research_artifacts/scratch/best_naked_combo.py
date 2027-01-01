import io, contextlib, sys, sqlite3, importlib.machinery, importlib.util
from collections import defaultdict

# 1. Test combinations on USER'S 390 FIRST-ORDER NAKED BUYS
sys.path.insert(0, '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch')
with contextlib.redirect_stdout(io.StringIO()):
    import trend_opp_replay as t

R = [r for r in t.rows if r['replay']]

def sim_first(r, stop=0.65, trail=None, arm=1.60, be_arm=None):
    s = t.series(r['main']); rp = r['replay']; p0, q0 = rp['ent'], rp['qty']
    t0 = t.floor15(r['start_dt']).strftime('%Y-%m-%d %H:%M')
    t1 = r['end_dt'].strftime('%Y-%m-%d %H:%M')
    ix = [i for i, x in enumerate(s['ist']) if t0 <= x <= t1]
    peak = p0
    be_on = False
    for i in ix[1:]:
        o_ = s['o'][i] if s['o'][i] is not None else s['c'][i]
        eff_sl = (stop * p0) if stop else None
        if be_on:
            eff_sl = max(eff_sl, p0) if eff_sl else p0
        if eff_sl and s['l'][i] <= eff_sl:
            return ((o_ if o_ < eff_sl else eff_sl) - p0) * q0
        peak = max(peak, s['h'][i])
        if be_arm and peak >= be_arm * p0:
            be_on = True
        if trail and peak >= arm * p0:
            ref = s[trail][i]
            if ref and s['c'][i] < ref:
                return (s['c'][i] - p0) * q0
    return (rp['ext'] - p0) * q0

def show_user(lbl, sub, **kw):
    vals = [sim_first(r, **kw) for r in sub]
    n = len(vals)
    gw = sum(v for v in vals if v > 0); gl = -sum(v for v in vals if v < 0)
    wr = 100 * sum(1 for v in vals if v > 0) / max(1, n)
    cum = pk = dd = 0.0
    for v in vals:
        cum += v; pk = max(pk, cum); dd = max(dd, pk - cum)
    print(f"  {lbl:50s} | n={n:3d} | WR={wr:4.1f}% | PF={gw/max(1,gl):4.2f} | P&L={sum(vals):+11,.0f} | DD={dd:10,.0f}")

print("=== A. YOUR ORDER BOOK: NAKED BUYS ONLY (First-order qty, no averaging down) ===")
show_user("0. Actual (all 390, incl. avg-down) [ref]", R, stop=None)
w_gift = [r for r in R if r['trend_aligned']]
w_opt1 = [r for r in w_gift if r['fav_ok'] or r['unf_ok']]
w_own  = [r for r in w_gift if r['fav_ok']]
w_full = [r for r in w_gift if r['fav_ok'] and r['unf_ok']]
w_120  = [r for r in w_gift if 120 <= r['replay']['ent'] <= 280]
w_opt1_120 = [r for r in w_opt1 if 120 <= r['replay']['ent'] <= 280]

show_user("1. GIFT WITH + -35% SL + HMA50@+60%", w_gift, stop=0.65, trail='h50', arm=1.60)
show_user("2. GIFT WITH + (>=1 opt leg) + -35% + HMA50@+60%", w_opt1, stop=0.65, trail='h50', arm=1.60)
show_user("3. GIFT WITH + own UP/>SMA50 + -35% + HMA50@+60%", w_own, stop=0.65, trail='h50', arm=1.60)
show_user("4. GIFT WITH + full stack + -35% + HMA50@+60%", w_full, stop=0.65, trail='h50', arm=1.60)
show_user("5. GIFT WITH + prem 120-280 + -35% + HMA50@+60%", w_120, stop=0.65, trail='h50', arm=1.60)
show_user("6. GIFT WITH + >=1 opt + 120-280 + -35%+HMA50@+60%", w_opt1_120, stop=0.65, trail='h50', arm=1.60)
show_user("7. #2 + BE@+20%", w_opt1, stop=0.65, trail='h50', arm=1.60, be_arm=1.20)
show_user("8. #3 + BE@+20%", w_own, stop=0.65, trail='h50', arm=1.60, be_arm=1.20)

# 2. Test NAKED 100-ITM BUY ONLY on 3-YEAR GIFT TREND PICKER (2024-2026, Lot=65, 1 lot, Rs 250/tr cost)
DB_MAIN = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
DB_2024 = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/oos2024.db"
PYC = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/scripts/__pycache__/audit_strategy4_idea_bc.cpython-314.pyc"
loader = importlib.machinery.SourcelessFileLoader("v2", PYC)
spec = importlib.util.spec_from_loader("v2", loader)
v2 = importlib.util.module_from_spec(spec)
loader.exec_module(v2)
v2.INTRABAR_STOPS = True

c_main = sqlite3.connect(DB_MAIN); c_main.row_factory = sqlite3.Row
c_oos = sqlite3.connect(DB_2024); c_oos.row_factory = sqlite3.Row
gift = v2.load_gift_series(c_main)
oi = {**v2.load_option_bars(c_oos, keep_1530=False), **v2.load_option_bars(c_main, keep_1530=False)}
rows_all = sorted(
    v2.prepare_rows(c_oos, gift, lot_size=65, trades=(1001, 1050)) +
    v2.prepare_rows(c_main, gift, lot_size=65, trades=(2, 102)),
    key=lambda x: (x["entry_ist"], x["trade_no"])
)

COST_NAKED = 250.0
LOT = 65

def ind_at(sym, ist):
    d = oi.get(sym)
    if not d: return None
    idx = d["idx"].get(ist)
    if idx is None: return None
    return {"c": d["closes"][idx], "h50": d["h50"][idx], "h130": d["h130"][idx], "s50": d["s50"][idx]}

def show_p1(lbl, rows_sub, with_b=False, min_dte=0):
    sub = [r for r in rows_sub if r["dte"] >= min_dte]
    evs = []
    for r in sub:
        pts, xist = v2.opp_pnl_split(r, oi)
        p_pts = 0.0
        if with_b:
            pyr = v2.sim_pyramid_b(r, xist, oi, rally=1.25, lo=0.97, hi=1.06, cap=400.0, strict=False)
            if pyr: p_pts = pyr["pts"]
        rs = (pts + p_pts) * LOT - COST_NAKED * (2 if p_pts != 0 else 1)
        evs.append((r["entry_ist"], rs))
    n = len(evs)
    if not n: return
    tot = sum(v for _, v in evs)
    wins = sum(1 for _, v in evs if v > 0)
    gw = sum(v for _, v in evs if v > 0); gl = -sum(v for _, v in evs if v < 0)
    cum = pk = dd = 0.0
    yr = defaultdict(float)
    for dt, v in evs:
        cum += v; pk = max(pk, cum); dd = max(dd, pk - cum)
        yr[dt[:4]] += v
    print(f"  {lbl:50s} | n={n:2d} | WR={100*wins/n:4.1f}% | PF={gw/max(1,gl):4.2f} | Net={tot:+9,.0f} | DD={dd:7,.0f} | 24:{yr['2024']:+7,.0f} 25:{yr['2025']:+8,.0f} 26:{yr['2026']:+8,.0f}")

flt = [r for r in rows_all if (not r["is_0915"]) and (not r["short_btw"]) and (r["skew"] < 2.2)]
for r in flt:
    si = ind_at(r["sell_symbol"], r["entry_ist"])
    oi_ = ind_at(r["opp_symbol"], r["entry_ist"])
    r["s_le_s50"] = (si["c"] <= si["s50"]) if (si and si["s50"] is not None) else False
    r["o_gt_s50"] = (oi_["c"] > oi_["s50"]) if (oi_ and oi_["s50"] is not None) else False

print("\n=== B. GIFT TREND PICKER: NAKED 100-ITM BUY ONLY (3Y 2024-2026, 1 Lot=65, Rs 250/tr cost, Intrabar -35% SL) ===")
show_p1("N1. Phase-1 Core, ALL DTE (Split-Exit)", flt, with_b=False, min_dte=0)
show_p1("N2. Phase-1 Core, DTE>=4 (Split-Exit)", flt, with_b=False, min_dte=4)
show_p1("N3. Phase-1 Core, DTE>=4 + Idea B pyramid", flt, with_b=True, min_dte=4)
show_p1("N4. N2 + Sell <= Sell SMA50", [r for r in flt if r["s_le_s50"]], with_b=False, min_dte=4)
show_p1("N5. N3 + Sell <= Sell SMA50 (+ Idea B)", [r for r in flt if r["s_le_s50"]], with_b=True, min_dte=4)
show_p1("N6. N5 + Opp > Opp SMA50", [r for r in flt if r["s_le_s50"] and r["o_gt_s50"]], with_b=True, min_dte=4)
