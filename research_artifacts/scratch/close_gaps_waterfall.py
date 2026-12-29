import io, contextlib, sys, sqlite3, json, math, bisect
from collections import defaultdict
from datetime import datetime, timedelta

sys.path.insert(0, '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch')
with contextlib.redirect_stdout(io.StringIO()):
    import validate_v1_naked_rules as vv

# Reuse exact helpers and data from validate_v1_naked_rules
ideas = vv.ideas
gift_bars = vv.gift_bars
gift_ists = vv.gift_ists
gift_live = vv.gift_live
v2 = vv.v2
c = vv.c
resolve = vv.resolve
gift_idx_before = vv.gift_idx_before
gift_prev_stretch_stop = vv.gift_prev_stretch_stop

# Indicator helpers on option 15m bars (cached)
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
    out = [None] * len(v); s = 0
    for i, x in enumerate(v):
        s += x
        if i >= p: s -= v[i - p]
        if i >= p - 1: out[i] = s / p
    return out

OPT_SER = {}
def opt_series(sym):
    rn = resolve(sym)
    if not rn: return None
    if rn not in OPT_SER:
        rows = [r for r in c.execute('SELECT ist, open, high, low, close FROM gocharting_option_bars WHERE symbol=? ORDER BY ts_ms', (rn,)) if not r[0].endswith('15:30')]
        cl = [r[4] for r in rows]
        OPT_SER[rn] = {
            'ist': [r[0] for r in rows],
            'o': [r[1] if r[1] is not None else r[4] for r in rows],
            'h': [r[2] if r[2] is not None else r[4] for r in rows],
            'l': [r[3] if r[3] is not None else r[4] for r in rows],
            'c': cl,
            'h50': hma(cl, 50),
            'h130': hma(cl, 130),
            's50': sma(cl, 50),
        }
    return OPT_SER[rn]

def flip_sym(sym):
    return sym[:-2] + ('PE' if sym.endswith('CE') else 'CE')

def floor15_str(dt):
    return dt.replace(minute=dt.minute // 15 * 15, second=0, microsecond=0).strftime('%Y-%m-%d %H:%M')

def opt_state_before(sym, dt):
    s = opt_series(sym)
    if not s: return None
    prev = (dt - timedelta(minutes=15)).replace(minute=((dt - timedelta(minutes=15)).minute // 15) * 15, second=0, microsecond=0).strftime('%Y-%m-%d %H:%M')
    i = bisect.bisect_right(s['ist'], prev) - 1
    if i < 0 or s['h130'][i] is None or s['s50'][i] is None:
        return None
    return {
        'up': s['h50'][i] > s['h130'][i],
        'above': s['c'][i] > s['s50'][i],
    }

# Precompute v1-eligible ideas (Rule 1 GIFT trend + Rule 3 stop 100..350)
eligible = []
for idea in ideas:
    t0 = idea['start_dt']; t1 = idea['end_dt']; d = idea['dir']
    gi = gift_idx_before(t0)
    if gi < 140: continue
    b_ist, bo, bh, bl, bc = gift_bars[gi]
    ind = v2.gift_bar_ind(gift_live, b_ist)
    if not ind or ind['hma50'] is None or ind['hma130'] is None: continue
    gift_dir = 'long' if ind['hma50'] > ind['hma130'] else 'short'
    if d != gift_dir: continue
    stop_lvl = gift_prev_stretch_stop(gi, d)
    if stop_lvl is None: continue
    dist = (bc - stop_lvl) if d == 'long' else (stop_lvl - bc)
    if dist < 100.0:
        stop_lvl = (bc - 100.0) if d == 'long' else (bc + 100.0)
        dist = 100.0
    if dist > 350.0:
        continue

    # Find GIFT breach bar (if any) during NSE hours
    start_scan = bisect.bisect_left(gift_ists, t0.strftime('%Y-%m-%d %H:%M')) + 1
    end_scan = bisect.bisect_right(gift_ists, t1.strftime('%Y-%m-%d %H:%M'))
    breach_ist = None
    for j in range(start_scan, min(end_scan + 1, len(gift_bars))):
        jist, jo, jh, jl, jc = gift_bars[j]
        if (d == 'long' and jl <= stop_lvl) or (d == 'short' and jh >= stop_lvl):
            hm = jist[11:16]
            if '09:15' <= hm <= '15:15':
                breach_ist = jist; break
            else:
                for k in range(j, len(gift_bars)):
                    kist = gift_bars[k][0]
                    if '09:15' <= kist[11:16] <= '15:15':
                        breach_ist = kist; break
                break

    # Primary bought contract (first buy event)
    buy_evs = [e for e in idea['events'] if e['side'] == 'BUY' and e['oid'] != 'EXPIRY_SETTLE']
    if not buy_evs: continue
    main_sym = buy_evs[0]['sym']
    p0 = buy_evs[0]['price']
    q0 = buy_evs[0]['qty']
    # Total actual qty bought on main_sym and weighted avg exit on main_sym
    m_buys = [e for e in idea['events'] if e['sym'] == main_sym and e['side'] == 'BUY']
    m_sells = [e for e in idea['events'] if e['sym'] == main_sym and e['side'] == 'SELL']
    tot_bq = sum(e['qty'] for e in m_buys)
    avg_ext = (sum(e['val'] for e in m_sells) / sum(e['qty'] for e in m_sells)) if m_sells and sum(e['qty'] for e in m_sells) > 0 else 0.0

    # Option confirmation state at entry
    own_st = opt_state_before(main_sym, t0)
    opp_st = opt_state_before(flip_sym(main_sym), t0)
    own_ok = bool(own_st and own_st['up'] and own_st['above'])
    opp_ok = bool(opp_st and (not opp_st['up']) and (not opp_st['above']))
    has_both = (own_st is not None and opp_st is not None)
    confirm_1 = (own_ok or opp_ok) if has_both else True  # don't drop if option too new for HMA130

    # Simulate exits cleanly on main_sym (either total-idea held qty OR first-order qty only!)
    s = opt_series(main_sym)
    eligible.append({
        'idea': idea, 'fy': idea['fy'], 'main_sym': main_sym, 'p0': p0, 'q0': q0,
        'tot_bq': tot_bq, 'avg_ext': avg_ext, 'stop_lvl': stop_lvl, 'dist': dist,
        'breach_ist': breach_ist, 'ser': s, 't0': t0, 't1': t1,
        'confirm_1': confirm_1, 'own_ok': own_ok, 'opp_ok': opp_ok,
    })

print(f"Eligible v1 ideas (Rule 1 + Rule 3 100..350pt): {len(eligible)}")

def eval_idea(x, mech_exit=False, be_arm=None, cat_sl=None, no_avg=False, risk_mode=None):
    """
    mech_exit: if True, use HMA50 trail after +60% peak
    cat_sl: e.g. 0.60 (-40% resting catastrophe SL on option low)
    no_avg: if True, only first order q0 (no averaging down!)
    risk_mode: None (actual qty), 'old50k' (min(0.9*p0, 0.5*dist)), 'new50k' (max(0.5*dist, 0.5*p0))
    """
    s = x['ser']; p0 = x['p0']; t0 = x['t0']; t1 = x['t1']
    b_ist = x['breach_ist']
    # Quantity scaling
    if risk_mode == 'old50k':
        rpl = min(0.9 * p0, 0.5 * x['dist']) * 65.0
        lots = max(1, int(50000.0 // max(1.0, rpl)))
        qty = lots * 65.0
    elif risk_mode == 'new50k':
        rpl = max(0.5 * x['dist'], 0.5 * p0) * 65.0
        lots = max(1, int(50000.0 // max(1.0, rpl)))
        qty = lots * 65.0
    else:
        qty = x['q0'] if no_avg else None  # None -> replay actual held qty at exit bar

    # Find bar range on main_sym
    if not s:
        return x['idea']['actual_pnl'] if qty is None else (x['avg_ext'] - p0) * qty
    start_s = floor15_str(t0)
    end_s = min(b_ist, floor15_str(t1)) if b_ist else floor15_str(t1)
    ix = [i for i, st in enumerate(s['ist']) if start_s <= st <= end_s]
    if not ix:
        return x['idea']['actual_pnl'] if qty is None else (x['avg_ext'] - p0) * qty

    # Walk bars after entry bar to check catastrophe SL, BE floor, and HMA50@+60% trail
    peak = p0
    be_on = False
    exit_ist = None
    exit_px = None

    for i in ix[1:]:
        o_, h_, l_, cl_ = s['o'][i], s['h'][i], s['l'][i], s['c'][i]
        eff_sl = (cat_sl * p0) if cat_sl is not None else None
        if be_on:
            eff_sl = max(eff_sl, p0) if eff_sl is not None else p0
        if eff_sl is not None and l_ <= eff_sl:
            exit_ist = s['ist'][i]
            exit_px = o_ if o_ < eff_sl else eff_sl
            break
        peak = max(peak, h_)
        if be_arm is not None and peak >= be_arm * p0:
            be_on = True
        if mech_exit and peak >= 1.60 * p0 and s['h50'][i] is not None and cl_ < s['h50'][i]:
            exit_ist = s['ist'][i]
            exit_px = cl_
            break

    # If neither cat_sl nor mech_exit fired, fall back to GIFT breach bar (if any)
    if exit_ist is None and b_ist is not None:
        exit_ist = b_ist
        j = bisect.bisect_right(s['ist'], b_ist) - 1
        exit_px = s['c'][j] if j >= 0 else x['avg_ext']

    if qty is not None:
        px_out = exit_px if exit_px is not None else x['avg_ext']
        return (px_out - p0) * qty

    # Actual variable qty held at exit_ist (exact v1 accounting!)
    if exit_ist is None:
        return x['idea']['actual_pnl']
    b_dt = datetime.strptime(exit_ist, '%Y-%m-%d %H:%M')
    pos = defaultdict(float)
    pnl = 0.0
    for e in x['idea']['events']:
        if e['dt'] <= b_dt and e['oid'] != 'EXPIRY_SETTLE':
            if e['side'] == 'BUY':
                pnl -= e['val']; pos[e['sym']] += e['qty']
            else:
                pnl += e['val']; pos[e['sym']] -= e['qty']
    for sym, q in pos.items():
        if abs(q) < 1e-6: continue
        ss = opt_series(sym)
        if not ss: return x['idea']['actual_pnl']
        j = bisect.bisect_right(ss['ist'], exit_ist) - 1
        px_ = exit_px if (sym == x['main_sym'] and exit_px is not None) else (ss['c'][j] if j >= 0 else 0.0)
        pnl += q * px_
    return pnl

def run_step(lbl, subset, **kw):
    by_yr = defaultdict(list)
    all_v = []
    for x in subset:
        v = eval_idea(x, **kw)
        by_yr[x['fy']].append(v)
        all_v.append(v)
    n = len(all_v)
    tot = sum(all_v)
    w = sum(1 for v in all_v if v > 0)
    gw = sum(v for v in all_v if v > 0); gl = -sum(v for v in all_v if v < 0)
    cum = pk = dd = 0.0
    for v in all_v:
        cum += v; pk = max(pk, cum); dd = max(dd, pk - cum)
    worst = min(all_v) if all_v else 0.0
    print(f"  {lbl:44s} | n={n:3d} | WR={100*w/n:4.1f}% | PF={gw/max(1,gl):4.2f} | 3Y={tot:+10,.0f} | DD={dd:8,.0f} | Worst={worst:+9,.0f} | FY24:{sum(by_yr['FY24-25']):+8,.0f} FY25:{sum(by_yr['FY25-26']):+8,.0f} FY26:{sum(by_yr['FY26-27']):+9,.0f}")

print("\n=== WATERFALL: CLOSING ALL 5 GAPS ONE BY ONE (Gross, 3 Years FYERS + Zerodha) ===")
run_step("0. Baseline v1 (your lots, discretionary R8)", eligible)
run_step("1. + Gap1: Auto exit (HMA50 @ +60%)", eligible, mech_exit=True)
run_step("1b. + Gap1: Auto exit (+BE@+20% + HMA50@60)", eligible, mech_exit=True, be_arm=1.20)
run_step("2. + Gap2: + Resting -40% Catastrophe SL", eligible, mech_exit=True, cat_sl=0.60)
run_step("3. + Gap4: + No Avg Down (Rule 4b, 1st qty)", eligible, mech_exit=True, cat_sl=0.60, no_avg=True)
run_step("4. + Gap5: + >=1 Opt Leg Confirms (in chop)", [x for x in eligible if x['confirm_1']], mech_exit=True, cat_sl=0.60, no_avg=True)

print("\n=== GAP 3: RISK SIZING COMPARISON (on Step 2 & Step 4 — Fixed ₹50k Risk/Idea) ===")
run_step("3A. Step 2 w/ OLD ₹50k min(0.9p, 0.5d)", eligible, mech_exit=True, cat_sl=0.60, risk_mode='old50k')
run_step("3B. Step 2 w/ NEW ₹50k max(0.5d, 0.5p)", eligible, mech_exit=True, cat_sl=0.60, risk_mode='new50k')
run_step("4A. Step 4 w/ OLD ₹50k min(0.9p, 0.5d)", [x for x in eligible if x['confirm_1']], mech_exit=True, cat_sl=0.60, risk_mode='old50k')
run_step("4B. Step 4 w/ NEW ₹50k max(0.5d, 0.5p)", [x for x in eligible if x['confirm_1']], mech_exit=True, cat_sl=0.60, risk_mode='new50k')
run_step("4C. ALL 5 GAPS + BE@+20% (NEW ₹50k risk)", [x for x in eligible if x['confirm_1']], mech_exit=True, be_arm=1.20, cat_sl=0.60, risk_mode='new50k')
