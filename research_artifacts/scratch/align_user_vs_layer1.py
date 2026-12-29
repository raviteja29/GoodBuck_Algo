import os, sys, sqlite3, math, re
from collections import defaultdict
from datetime import datetime, timedelta

sys.path.insert(0, '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch')
import deep_portfolio_audit as dpa
import reconstruct_chronological_trades as rct

RENDER_DB = '/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db'
OOS_DB = '/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/oos2024.db'

# Fix the official settlement values for any unmatched/cash-settled contracts
off_map = defaultdict(lambda: {'bval':0.0, 'sval':0.0, 'gpnl':0.0})
for r in dpa.pnl_records:
    k = (r['broker'], r['symbol'])
    off_map[k]['bval'] += r['bval']
    off_map[k]['sval'] += r['sval']
    off_map[k]['gpnl'] += r['gpnl']

# Re-adjust episodes where expired_zero was flagged so ITM cash settlement is credited accurately!
for ep in rct.episodes:
    if ep.get('expired_zero'):
        k = (ep['broker'], ep['sym'])
        # Compare sum of all episodes for k vs off_map[k]
        tb_pnl = sum(e['sell_val'] - e['buy_val'] for e in rct.episodes if (e['broker'], e['sym']) == k)
        diff = off_map[k]['gpnl'] - tb_pnl
        if abs(diff) > 10:
            ep['pnl'] += diff
            ep['itm_settled'] = True

print(f"Adjusted Total Reconstructed Gross P&L: {sum(e['pnl'] for e in rct.episodes):+12,.2f} (Official: +1,972,124.00)")
# Check remaining tiny diff if any (from open Dec22 or pre-Apr2024)
tb_tot = sum(e['pnl'] for e in rct.episodes)
print(f"Diff vs Official: {1972124.00 - tb_tot:+.2f}")

# Check why there was ~18.5k diff: let's check per-FY reconstructed vs official!
for broker in ['FYERS', 'ZERODHA']:
    s_ep = sum(e['pnl'] for e in rct.episodes if e['broker']==broker)
    s_off = sum(r['gpnl'] for r in dpa.pnl_records if r['broker']==broker)
    print(f"  {broker:7s}: Episodes={s_ep:+12,.2f} vs Official={s_off:+12,.2f} (diff={s_off-s_ep:+.2f})")

# --- Inspect what kind of structures user traded: Spreads vs Naked Option Buying vs Naked Selling! ---
# Group orders within 3 minutes on same date/underlying to detect multi-leg spreads vs single-leg naked trades!
orders = [o for o in rct.orders if '26D2225850CE' not in o['sym']] # exclude still-open Dec22 CE or inspect separately

# Better yet: group by (broker, date, underlying) or track concurrent open legs per (broker, underlying)!
# Let's track exact concurrent open legs at every point in time across BOTH brokers!
def parse_sym_details(sym):
    s = sym.replace('NSE:','')
    opt = 'CE' if s.endswith('CE') else ('PE' if s.endswith('PE') else 'FUT')
    und = 'BANKNIFTY' if s.startswith('BANKNIFTY') else ('NIFTY' if s.startswith('NIFTY') else 'OTHER')
    m = re.search(r'(\d{4,5})(CE|PE)$', s)
    strike = int(m.group(1)) if m else 0
    return und, opt, strike

# Track clusters: a cluster on an underlying starts when flat -> non-flat across all strikes of that underlying, and ends when ALL strikes return to flat (or expire)!
# Wait: since some options expire without a closing order, let's inject synthetic expiry-close events at 15:30 on expiry date (or last trade date + 5 days if unmatched)!
all_events = []
pos_check = defaultdict(float)
last_dt_sym = {}
for o in rct.orders:
    all_events.append(dict(o))
    k = (o['broker'], o['sym'])
    pos_check[k] += o['qty'] if o['side']=='BUY' else -o['qty']
    last_dt_sym[k] = o['dt']

# Parse expiry date from symbol if missing
MONTH_MAP = {'JAN':1,'FEB':2,'MAR':3,'APR':4,'MAY':5,'JUN':6,'JUL':7,'AUG':8,'SEP':9,'OCT':10,'NOV':11,'DEC':12}
W_MONTH = {'1':1,'2':2,'3':3,'4':4,'5':5,'6':6,'7':7,'8':8,'9':9,'O':10,'N':11,'D':12}

def infer_expiry(sym, fallback_dt):
    s = re.sub(r'^(BANKNIFTY|NIFTY)', '', sym)
    s = re.sub(r'\d{4,5}(CE|PE)$', '', s)
    # e.g. 26N09 -> 2026-11-09; 26OCT -> last thu/tue of Oct 2026
    m = re.match(r'^(\d{2})([1-9OND])(\d{2})$', s)
    if m:
        yy, mm, dd = 2000+int(m.group(1)), W_MONTH[m.group(2)], int(m.group(3))
        return datetime(yy, mm, dd, 15, 30)
    m2 = re.match(r'^(\d{2})([A-Z]{3})$', s)
    if m2:
        yy, mm = 2000+int(m2.group(1)), MONTH_MAP[m2.group(2)]
        # approx end of month
        if mm == 12: last_d = datetime(yy, 12, 31, 15, 30)
        else: last_d = datetime(yy, mm+1, 1, 15, 30) - timedelta(days=1)
        return max(fallback_dt + timedelta(minutes=1), last_d)
    return fallback_dt + timedelta(hours=6)

for k, net in pos_check.items():
    if abs(net) > 1e-6 and '26D2225850CE' not in k[1]:
        # find settlement value
        tb_b = sum(o['val'] for o in rct.orders if (o['broker'],o['sym'])==k and o['side']=='BUY')
        tb_s = sum(o['val'] for o in rct.orders if (o['broker'],o['sym'])==k and o['side']=='SELL')
        off_p = off_map[k]['gpnl']
        # off_p = (tb_s + settle_s) - (tb_b + settle_b)
        if net > 0:
            settle_val = max(0.0, off_p + tb_b - tb_s)
            side = 'SELL'
        else:
            settle_val = max(0.0, tb_s - tb_b - off_p)
            side = 'BUY'
        exp_dt = infer_expiry(k[1], last_dt_sym[k])
        all_events.append({
            'broker': k[0], 'dt': exp_dt, 'sym': k[1], 'side': side,
            'qty': abs(net), 'val': settle_val, 'price': settle_val/abs(net),
            'oid': 'EXPIRY_SETTLE', 'expiry': exp_dt.strftime('%Y-%m-%d')
        })

all_events.sort(key=lambda x: x['dt'])

# Build Strategy Campaigns (flat-to-flat across ALL active legs per underlying, across BOTH brokers!)
campaigns = []
active = {} # (broker, sym) -> net_qty
cur_camp = None
for ev in all_events:
    if '26D2225850CE' in ev['sym']: continue
    und, opt, strike = parse_sym_details(ev['sym'])
    if cur_camp is None:
        cur_camp = {
            'start_dt': ev['dt'], 'end_dt': ev['dt'], 'events': [],
            'brokers': set(), 'unds': set(), 'syms': set(),
            'buy_val': 0.0, 'sell_val': 0.0,
            'has_short_open': False, 'has_long_open': False,
            'concurrent_short_and_long_same_opt': False,
            'concurrent_ce_and_pe': False,
            'max_long_qty': 0.0, 'max_short_qty': 0.0,
            'first_event': ev,
        }
    c = cur_camp
    c['end_dt'] = ev['dt']
    c['events'].append(ev)
    c['brokers'].add(ev['broker'])
    c['unds'].add(und)
    c['syms'].add(ev['sym'])
    if ev['side'] == 'BUY': c['buy_val'] += ev['val']
    else: c['sell_val'] += ev['val']

    k = (ev['broker'], ev['sym'])
    active[k] = active.get(k, 0.0) + (ev['qty'] if ev['side']=='BUY' else -ev['qty'])
    if abs(active[k]) < 1e-6:
        del active[k]

    # Inspect current open snapshot
    long_ce, short_ce, long_pe, short_pe = 0, 0, 0, 0
    for (b, s), q in active.items():
        _, op, _ = parse_sym_details(s)
        if q > 0:
            c['has_long_open'] = True
            if op == 'CE': long_ce += q
            elif op == 'PE': long_pe += q
        elif q < 0:
            c['has_short_open'] = True
            if op == 'CE': short_ce += abs(q)
            elif op == 'PE': short_pe += abs(q)
    c['max_long_qty'] = max(c['max_long_qty'], long_ce + long_pe)
    c['max_short_qty'] = max(c['max_short_qty'], short_ce + short_pe)
    if (long_ce > 0 and short_ce > 0) or (long_pe > 0 and short_pe > 0):
        c['concurrent_short_and_long_same_opt'] = True
    if (long_ce + short_ce > 0) and (long_pe + short_pe > 0):
        c['concurrent_ce_and_pe'] = True

    if not active:
        c['pnl'] = c['sell_val'] - c['buy_val']
        campaigns.append(c)
        cur_camp = None

if cur_camp is not None:
    cur_camp['pnl'] = cur_camp['sell_val'] - cur_camp['buy_val']
    campaigns.append(cur_camp)

print(f"\nTotal flat-to-flat Campaigns: {len(campaigns)} | Sum Gross P&L: {sum(c['pnl'] for c in campaigns):+12,.2f}")

# Classify campaigns by structure!
by_struct = defaultdict(lambda: [0, 0.0, 0, 0])
for c in campaigns:
    if c['concurrent_short_and_long_same_opt']:
        st = 'VERTICAL_SPREAD (Credit/Debit Spread)'
    elif c['has_short_open'] and not c['has_long_open']:
        st = 'NAKED_OPTION_SELL'
    elif c['has_long_open'] and not c['has_short_open']:
        st = 'NAKED_OPTION_BUY'
    else:
        st = 'MIXED_LONG_SHORT'
    c['struct'] = st
    by_struct[st][0] += 1
    by_struct[st][1] += c['pnl']
    if c['pnl'] > 0: by_struct[st][2] += 1
    elif c['pnl'] < 0: by_struct[st][3] += 1

print("\n=== CAMPAIGNS BY STRUCTURE ===")
for st, (cnt, gp, w, l) in sorted(by_struct.items(), key=lambda x: -x[1][0]):
    print(f"  {st:38s}: {cnt:3d} campaigns | W/L={w:3d}/{l:3d} ({100*w/max(1,w+l):4.1f}%) | Gross={gp:+12,.2f}")

# Also break down by Era!
print("\n=== CAMPAIGNS BY ERA & STRUCTURE ===")
def get_era(dt):
    if dt < datetime(2025, 4, 1): return 'Era 1: FY24-25 (Aug24-Mar25, FYERS)'
    elif dt < datetime(2026, 4, 1): return 'Era 2: FY25-26 (Apr25-Mar26, Zerodha+FYERS)'
    elif dt < datetime(2026, 10, 1): return 'Era 3: H1 FY26-27 (Apr26-Sep26, Zerodha)'
    else: return 'Era 4: Q3 FY26-27 (Oct26-Dec26, FYERS+Zerodha)'

era_st = defaultdict(lambda: [0, 0.0, 0, 0])
for c in campaigns:
    k = (get_era(c['start_dt']), c['struct'])
    era_st[k][0] += 1
    era_st[k][1] += c['pnl']
    if c['pnl'] > 0: era_st[k][2] += 1
    elif c['pnl'] < 0: era_st[k][3] += 1

for k in sorted(era_st):
    cnt, gp, w, l = era_st[k]
    print(f"  {k[0]:47s} | {k[1]:37s} | {cnt:3d} | W/L={w:2d}/{l:2d} | Gross={gp:+12,.0f}")
