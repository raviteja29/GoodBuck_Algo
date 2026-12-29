import os, sys, io, contextlib, sqlite3, math, re, bisect, importlib.machinery, importlib.util
from collections import defaultdict
from datetime import datetime, timedelta

sys.path.insert(0, '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch')
with contextlib.redirect_stdout(io.StringIO()):
    import align_user_vs_layer1 as aul
    import reconstruct_chronological_trades as rct

RENDER_DB = '/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db'
OOS_DB = '/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/oos2024.db'
LIVE_DB = '/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/live.db'

pyc = '/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/scripts/__pycache__/audit_strategy4_idea_bc.cpython-314.pyc'
loader = importlib.machinery.SourcelessFileLoader('v2', pyc)
spec = importlib.util.spec_from_loader('v2', loader)
v2 = importlib.util.module_from_spec(spec)
loader.exec_module(v2)
v2.INTRABAR_STOPS = True

c_main = sqlite3.connect(RENDER_DB); c_main.row_factory = sqlite3.Row
c_oos = sqlite3.connect(OOS_DB); c_oos.row_factory = sqlite3.Row
c_live = sqlite3.connect(LIVE_DB); c_live.row_factory = sqlite3.Row

# Load GIFT series from live.db (covers 2023-11-20 through 2026-12-19 02:45!)
gift_live = v2.load_gift_series(c_live)
gift_main = v2.load_gift_series(c_main)
# Also load close price map for GIFT from live.db
gift_close_by_ist = {}
for ts, cl in c_live.execute("SELECT ts, close FROM candles WHERE instrument_token=291849 AND interval='15minute' ORDER BY ts"):
    gift_close_by_ist[v2.ts_to_ist(ts)] = cl

print(f"GIFT 15m bars loaded from live.db: {len(gift_live['idx_by_ist'])} bars")

# Load v2 Phase-1 portfolios
oi = v2.load_option_bars(c_main, keep_1530=False)
oi_oos = v2.load_option_bars(c_oos, keep_1530=False)
oi_all = {**oi_oos, **oi}

rows_24_65 = v2.prepare_rows(c_oos, gift_main, lot_size=65, trades=(1001, 1050))
rows_25_65 = v2.prepare_rows(c_main, gift_main, lot_size=65, trades=(2, 102))
all_rows_65 = sorted(rows_24_65 + rows_25_65, key=lambda x: (x['entry_ist'], x['trade_no']))

rows_24_real = v2.prepare_rows(c_oos, gift_main, lot_size=None, trades=(1001, 1050))
rows_25_real = v2.prepare_rows(c_main, gift_main, lot_size=None, trades=(2, 102))
all_rows_real = sorted(rows_24_real + rows_25_real, key=lambda x: (x['entry_ist'], x['trade_no']))

cfg = {'short_btw_filter': True, 'skew_max': 2.2, 'spread_lots': 3, 'buy_lots': 1, 'rally': 1.25, 'lo': 0.97, 'hi': 1.06, 'cap': 400.0, 'raw': False}
pf_65_all = v2.build_portfolios(all_rows_65, oi_all, cfg)['p3']
pf_real_all = v2.build_portfolios(all_rows_real, oi_all, cfg)['p3']

pf_65_win = [e for e in pf_65_all if e['entry_ist'] >= '2024-08-22']
pf_real_win = [e for e in pf_real_all if e['entry_ist'] >= '2024-08-22']
st_65 = v2.stats(pf_65_win, oi_all)
st_real = v2.stats(pf_real_win, oi_all)

print("\n=== BENCHMARK: PHASE-1 IN USER'S ACTIVE WINDOW (2024-08-22 to 2026-12-08) ===")
print(f"  Phase-1 (1 Unit, Normalized Lot=65): {st_65['n']} trades | WR={st_65['wr']:.1f}% | Gross={st_65['net']:+10,.0f} | Net(-1100/tr)={st_65['net']-1100*st_65['n']:+10,.0f} | PF={st_65['pf']:.2f} | Open MTM DD={st_65['mtm_dd']:,.0f}")
print(f"  Phase-1 (1 Unit, Real Hist Lots)   : {st_real['n']} trades | WR={st_real['wr']:.1f}% | Gross={st_real['net']:+10,.0f} | Net(-1100/tr)={st_real['net']-1100*st_real['n']:+10,.0f} | PF={st_real['pf']:.2f} | Open MTM DD={st_real['mtm_dd']:,.0f}")

# User's actual equity curve & peak-to-trough drawdown across all 541 campaigns
cum = 0.0
peak = 0.0
max_dd_gross = 0.0
peak_dt, trough_dt, cur_peak_dt = None, None, None
gw_user = sum(c['pnl'] for c in aul.campaigns if c['pnl'] > 0)
gl_user = abs(sum(c['pnl'] for c in aul.campaigns if c['pnl'] < 0))
for c in aul.campaigns:
    cum += c['pnl']
    if cum > peak:
        peak = cum
        cur_peak_dt = c['end_dt']
    dd = peak - cum
    if dd > max_dd_gross:
        max_dd_gross = dd
        peak_dt = cur_peak_dt
        trough_dt = c['end_dt']
print(f"  User Actual (541 Campaigns, Both Brokers): 541 camps | WR={100*sum(1 for c in aul.campaigns if c['pnl']>0)/541:.1f}% | Gross=+1,972,124 | Net(after ₹3.45L chg)=+1,627,069 | PF={gw_user/gl_user:.2f} | Closed Gross MaxDD={max_dd_gross:,.0f} ({peak_dt.strftime('%Y-%m-%d')} -> {trough_dt.strftime('%Y-%m-%d')})")

# --- 2. Classify every User Campaign's Direction, Spread Type, Width, and GIFT 15m Indicator State ---
def floor_15m(dt):
    m = (dt.minute // 15) * 15
    return dt.replace(minute=m, second=0, microsecond=0).strftime('%Y-%m-%d %H:%M')

gift_ists = sorted(gift_live['idx_by_ist'].keys())
def lookup_gift_at(dt):
    # Note: strictly causal — use the PREVIOUS completed 15m bar (dt - 15m floored), OR current bar?
    # Wait: let's check both previous completed 15m bar and current forming 15m bar; HMA50/130 & SMA50 barely shift across 1 bar, using last completed 15m bar is 100% causal!
    prev_bar_dt = dt - timedelta(minutes=15)
    target = floor_15m(prev_bar_dt)
    idx = bisect.bisect_right(gift_ists, target) - 1
    if idx < 0: return None, None
    b_ist = gift_ists[idx]
    gi = v2.gift_bar_ind(gift_live, b_ist)
    if gi:
        gi = dict(gi)
        gi['c'] = gift_close_by_ist.get(b_ist)
    return b_ist, gi

spread_details = []
for c in aul.campaigns:
    evs = c['events']
    e0 = evs[0]
    t0 = e0['dt']
    init_evs = [e for e in evs if (e['dt'] - t0).total_seconds() <= 180 and e['oid'] != 'EXPIRY_SETTLE']
    
    if c['struct'].startswith('VERTICAL_SPREAD'):
        buys = [e for e in init_evs if e['side'] == 'BUY']
        sells = [e for e in init_evs if e['side'] == 'SELL']
        if buys and sells:
            b_und, b_opt, b_str = aul.parse_sym_details(buys[0]['sym'])
            s_und, s_opt, s_str = aul.parse_sym_details(sells[0]['sym'])
            width = abs(b_str - s_str)
            is_credit = sells[0]['price'] > buys[0]['price']
            if s_opt == 'PE':
                direction = 'long' if s_str > b_str else 'short'
            else:
                direction = 'short' if s_str < b_str else 'long'
            c['spread_kind'] = ('CREDIT_SPREAD' if is_credit else 'DEBIT_SPREAD')
            c['spread_width'] = width
            c['dir'] = direction
        else:
            _, op0, _ = aul.parse_sym_details(e0['sym'])
            if e0['side'] == 'BUY':
                c['dir'] = 'long' if op0 == 'CE' else 'short'
            else:
                c['dir'] = 'short' if op0 == 'CE' else 'long'
            c['spread_kind'] = 'LEGGED_OR_ROLL_SPREAD'
            c['spread_width'] = 0
        spread_details.append(c)
    else:
        _, op0, _ = aul.parse_sym_details(e0['sym'])
        c['dir'] = 'long' if op0 == 'CE' else 'short'
        c['spread_kind'] = 'NAKED_BUY'
        c['spread_width'] = 0

    b_ist, gi = lookup_gift_at(t0)
    c['gift_ist'] = b_ist
    c['gift_ind'] = gi
    if gi and gi['hma50'] and gi['hma130'] and gi['sma50']:
        gift_trend = 'long' if gi['hma50'] > gi['hma130'] else 'short'
        c['trend_aligned'] = (c['dir'] == gift_trend)
        c['in_chop_btw'] = (min(gi['hma50'], gi['hma130']) <= gi['sma50'] <= max(gi['hma50'], gi['hma130']))
        c['short_btw'] = (c['dir'] == 'short' and c['in_chop_btw'])
    else:
        c['trend_aligned'] = None
        c['in_chop_btw'] = None
        c['short_btw'] = None

print("\n=== 1. VERTICAL SPREAD AUTOPSY (140 Spread Campaigns) ===")
sp_grp = defaultdict(lambda: [0, 0.0, 0, 0])
for c in spread_details:
    w_bucket = f"{c['spread_width']}w" if c['spread_width'] in (50,100,150,200,250,300) else (f"{c['spread_width']}w_other" if c['spread_width']>0 else "legged")
    k = (c['spread_kind'], w_bucket)
    sp_grp[k][0] += 1
    sp_grp[k][1] += c['pnl']
    if c['pnl'] > 0: sp_grp[k][2] += 1
    elif c['pnl'] < 0: sp_grp[k][3] += 1
for k, (cnt, gp, w, l) in sorted(sp_grp.items(), key=lambda x: -x[1][0]):
    print(f"  {k[0]:22s} {k[1]:12s}: {cnt:3d} camps | W/L={w:2d}/{l:2d} ({100*w/max(1,w+l):4.1f}%) | Gross={gp:+12,.0f}")

matched_c = [c for c in aul.campaigns if c['trend_aligned'] is not None]
print(f"\n=== 2. GIFT NIFTY 15m HMA(50/130) & SMA(50) ALIGNMENT ({len(matched_c)} / {len(aul.campaigns)} Campaigns) ===")
for label, pred in [
    ("WITH GIFT HMA50/130 Trend", lambda c: c['trend_aligned'] is True),
    ("COUNTER-TREND (Fighting GIFT HMA50/130)", lambda c: c['trend_aligned'] is False),
    ("Clean Trend (Aligned + NOT SMA50-Between)", lambda c: c['trend_aligned'] is True and not c['in_chop_btw']),
    ("Chop Zone (SMA50 trapped between HMA50 & HMA130)", lambda c: c['in_chop_btw'] is True),
    ("Short inside SMA50-Between (Phase-1 Short-Btw skip!)", lambda c: c['short_btw'] is True),
    ("Aligned & Outside Chop + Entered >= 09:30 (Phase-1 Regime)", lambda c: c['trend_aligned'] and not c['in_chop_btw'] and c['start_dt'].strftime('%H:%M') >= '09:30'),
    ("Violated Phase-1 Regime (Counter-Trend OR Chop OR <09:30)", lambda c: (not c['trend_aligned']) or c['in_chop_btw'] or c['start_dt'].strftime('%H:%M') < '09:30'),
]:
    sub = [c for c in matched_c if pred(c)]
    w = sum(1 for c in sub if c['pnl'] > 0)
    l = sum(1 for c in sub if c['pnl'] < 0)
    gp = sum(c['pnl'] for c in sub)
    gw = sum(c['pnl'] for c in sub if c['pnl'] > 0)
    gl = abs(sum(c['pnl'] for c in sub if c['pnl'] < 0))
    pf = gw / gl if gl > 0 else 999.0
    print(f"  {label:57s}: {len(sub):3d} | WR={100*w/max(1,w+l):4.1f}% ({w:3d}/{l:3d}) | PF={pf:4.2f} | Gross={gp:+13,.0f}")

print("\n=== 3. ENTRY TIME-OF-DAY AUTOPSY (ALL 541 CAMPAIGNS) ===")
def tod_bucket(dt):
    hm = dt.strftime('%H:%M')
    if hm < '09:30': return '1. 09:15 - 09:29 (Opening 15m Noise — Skipped in Phase-1!)'
    elif hm < '11:30': return '2. 09:30 - 11:29 (Morning Trend Window)'
    elif hm < '14:00': return '3. 11:30 - 13:59 (Midday Window)'
    else: return '4. 14:00 - 15:30 (Late Afternoon / Expiry Lotto)'

tod_grp = defaultdict(list)
for c in aul.campaigns:
    tod_grp[tod_bucket(c['start_dt'])].append(c)
for k in sorted(tod_grp):
    sub = tod_grp[k]
    w = sum(1 for c in sub if c['pnl'] > 0)
    l = sum(1 for c in sub if c['pnl'] < 0)
    gp = sum(c['pnl'] for c in sub)
    gw = sum(c['pnl'] for c in sub if c['pnl'] > 0)
    gl = abs(sum(c['pnl'] for c in sub if c['pnl'] < 0))
    pf = gw / gl if gl > 0 else 999.0
    print(f"  {k:58s}: {len(sub):3d} | WR={100*w/max(1,w+l):4.1f}% | PF={pf:4.2f} | Gross={gp:+13,.0f}")

# --- 4. Behavioural Forensics on All 634 Buy-First Option Episodes ---
buy_eps = [e for e in rct.episodes if e['first_side'] == 'BUY' and '26D2225850CE' not in e['sym']]
print(f"\n=== 4. OPTION BUYING BEHAVIOURAL AUTOPSY ({len(buy_eps)} Individual Long Option Episodes) ===")

# A. Return % distribution (especially holding past -35% SL!)
ret_buckets = defaultdict(list)
excess_loss_past_35 = 0.0
count_past_35 = 0
for e in buy_eps:
    pct = 100.0 * e['pnl'] / e['buy_val'] if e['buy_val'] > 0 else 0.0
    e['ret_pct'] = pct
    if pct <= -70: b = '1. Wipeout (-70% to -100%)'
    elif pct <= -35: b = '2. Deep Loss (-35% to -70%, breached -35% SL!)'
    elif pct < 0: b = '3. Controlled Loss (0% to -35%, within SL)'
    elif pct < 35: b = '4. Small Win (0% to +35%)'
    elif pct < 100: b = '5. Solid Win (+35% to +100%)'
    else: b = '6. Home Run (> +100%)'
    ret_buckets[b].append(e)
    if pct < -35.0:
        count_past_35 += 1
        # Excess loss beyond -35% of total buy_val
        excess_loss_past_35 += abs(e['pnl']) - (0.35 * e['buy_val'])

for b in sorted(ret_buckets):
    sub = ret_buckets[b]
    print(f"  {b:47s}: {len(sub):3d} eps | AvgBuyVal={sum(x['buy_val'] for x in sub)/len(sub):9,.0f} | Total P&L={sum(x['pnl'] for x in sub):+13,.0f}")
print(f"  --> Episodes held past -35% loss: {count_past_35} / {len(buy_eps)} | Excess rupee damage beyond -35% threshold = ₹{excess_loss_past_35:,.0f}!")

# B. Averaging Down vs Pyramiding Up vs Single Entry!
avg_down_eps, pyr_up_eps, single_eps = [], [], []
for e in buy_eps:
    b_orders = [o for o in e['orders'] if o['side'] == 'BUY']
    if len(b_orders) == 1:
        single_eps.append(e)
    else:
        p0 = b_orders[0]['price']
        min_later = min(o['price'] for o in b_orders[1:])
        max_later = max(o['price'] for o in b_orders[1:])
        if min_later <= 0.95 * p0:
            avg_down_eps.append(e)
        elif max_later >= 1.05 * p0:
            pyr_up_eps.append(e)
        else:
            single_eps.append(e) # split fills at ~same price

print("\n  [Averaging Down vs Pyramiding Winners on Long Options]")
for lbl, sub in [
    ("Single-Entry / Same-Price Fills", single_eps),
    ("Pyramided UP into Winners (>= +5% higher add)", pyr_up_eps),
    ("Averaged DOWN into Losers (<= -5% lower add!)", avg_down_eps),
]:
    w = sum(1 for x in sub if x['pnl'] > 0)
    l = sum(1 for x in sub if x['pnl'] < 0)
    gp = sum(x['pnl'] for x in sub)
    print(f"  {lbl:47s}: {len(sub):3d} eps | WR={100*w/max(1,w+l):4.1f}% | AvgQty={sum(x['max_abs_qty'] for x in sub)/max(1,len(sub)):6.0f} | Gross={gp:+13,.0f}")

# C. Cheap OTM Lottos (< ₹80) vs Core ATM/ITM Options (₹80 - ₹250) vs Deep ITM (> ₹250)
print("\n  [Option Entry Premium Tier (Cheap OTM Lotto vs ATM/100-ITM)]")
px_grp = defaultdict(list)
for e in buy_eps:
    p0 = e['orders'][0]['price']
    if p0 < 60: k = '1. Cheap OTM Lotto (< ₹60)'
    elif p0 < 120: k = '2. Slight OTM / Low ATM (₹60 - ₹120)'
    elif p0 <= 280: k = '3. Sweet-Spot ATM / 100-ITM (₹120 - ₹280 — Phase-1 Zone!)'
    else: k = '4. Deep ITM (> ₹280)'
    px_grp[k].append(e)
for k in sorted(px_grp):
    sub = px_grp[k]
    w = sum(1 for x in sub if x['pnl'] > 0)
    l = sum(1 for x in sub if x['pnl'] < 0)
    gp = sum(x['pnl'] for x in sub)
    gw = sum(x['pnl'] for x in sub if x['pnl'] > 0)
    gl = abs(sum(x['pnl'] for x in sub if x['pnl'] < 0))
    print(f"  {k:57s}: {len(sub):3d} eps | WR={100*w/max(1,w+l):4.1f}% | PF={gw/max(1,gl):4.2f} | Gross={gp:+13,.0f}")

# D. Position Sizing Tiers (in NIFTY-equivalent lots of 65)
print("\n  [Position Sizing Discipline (Peak Lots Held in Episode)]")
sz_grp = defaultdict(list)
for c in aul.campaigns:
    mx_q = max(c['max_long_qty'], c['max_short_qty'])
    lots = mx_q / 65.0
    if lots <= 5: k = '1. Small (1 - 5 lots)'
    elif lots <= 20: k = '2. Medium (6 - 20 lots)'
    elif lots <= 50: k = '3. Large (21 - 50 lots)'
    elif lots <= 100: k = '4. Oversized (51 - 100 lots)'
    else: k = '5. Blowout / Tilt Size (> 100 lots, up to 285 lots!)'
    sz_grp[k].append(c)
for k in sorted(sz_grp):
    sub = sz_grp[k]
    w = sum(1 for x in sub if x['pnl'] > 0)
    l = sum(1 for x in sub if x['pnl'] < 0)
    gp = sum(x['pnl'] for x in sub)
    gw = sum(x['pnl'] for x in sub if x['pnl'] > 0)
    gl = abs(sum(x['pnl'] for x in sub if x['pnl'] < 0))
    print(f"  {k:57s}: {len(sub):3d} camps | WR={100*w/max(1,w+l):4.1f}% | PF={gw/max(1,gl):4.2f} | Gross={gp:+13,.0f}")

# E. Whipsaw / Same-Day Bull+Bear Flipping Autopsy!
by_day = defaultdict(list)
for c in aul.campaigns:
    by_day[c['start_dt'].strftime('%Y-%m-%d')].append(c)
one_dir_days, flip_days = [], []
for d, cs in by_day.items():
    dirs = set(c['dir'] for c in cs)
    if len(dirs) == 1 and len(cs) <= 2:
        one_dir_days.append((d, cs))
    elif len(dirs) > 1:
        flip_days.append((d, cs))
print("\n  [Daily Discipline: Single-Direction Days vs Intraday Bull/Bear Flip Days]")
for lbl, dlist in [
    ("Clean Single-Direction Days (<= 2 campaigns, 1 bias)", one_dir_days),
    ("Intraday Bull+Bear Flip Days (Traded BOTH Long & Short!)", flip_days),
    ("Heavy Overtrading Days (>= 4 campaigns in one day)", [(d,cs) for d,cs in by_day.items() if len(cs)>=4]),
]:
    day_pnls = [sum(c['pnl'] for c in cs) for _, cs in dlist]
    w = sum(1 for p in day_pnls if p > 0)
    l = sum(1 for p in day_pnls if p < 0)
    tot = sum(day_pnls)
    print(f"  {lbl:57s}: {len(dlist):3d} days | WinDays={100*w/max(1,w+l):4.1f}% ({w}/{l}) | Gross={tot:+13,.0f}")
