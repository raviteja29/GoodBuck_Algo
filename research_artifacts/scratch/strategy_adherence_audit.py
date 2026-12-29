import sys, io, contextlib, sqlite3, bisect, importlib.machinery, importlib.util
from collections import defaultdict
from datetime import datetime, timedelta
sys.path.insert(0, '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch')
with contextlib.redirect_stdout(io.StringIO()):
    import forensic_alignment_study as fas   # campaigns annotated with dir/trend/chop
aul, v2 = fas.aul, fas.v2
camps = aul.campaigns

# ---------- Phase-1 events & raw Layer-1 setups ----------
P1 = [e for e in fas.pf_65_all if e['entry_ist'] >= '2024-08-22']
print("event keys:", sorted(P1[0].keys()))
RAW = [r for r in fas.all_rows_65 if r['entry_ist'] >= '2024-08-22']

def dt(s): return datetime.strptime(s[:16], '%Y-%m-%d %H:%M')
def fmt(x): return f"{x:+,.0f}"

for e in P1:
    e['_s'], e['_e'] = dt(e['entry_ist']), dt(e['exit_ist'])
    e['_dir'] = e.get('side') or ''
for r in RAW:
    r['_s'], r['_e'] = dt(r['entry_ist']), dt(r['exit_ist'])

def active_events(t, evs, pad=15):
    return [e for e in evs if e['_s'] - timedelta(minutes=pad) <= t <= e['_e']]

# ---------- Classify each user campaign ----------
cls = defaultdict(list)
for cp in camps:
    t = cp['start_dt']
    if t > datetime(2026, 12, 8, 15, 30):
        cp['p1cls'] = 'Z. After data end (Dec 9+)'
        cls[cp['p1cls']].append(cp); continue
    a1 = [e for e in active_events(t, P1) if e.get('kind') == 'CORE']
    ar = active_events(t, RAW)
    if a1 and any(e['_dir'] == cp['dir'] for e in a1):
        k = 'A. ON Phase-1 signal, SAME direction'
    elif a1:
        k = 'B. ON Phase-1 signal, OPPOSITE direction'
    elif ar and any(r['side'] == cp['dir'] for r in ar):
        k = 'C. Raw Layer-1 setup that Phase-1 FILTERS OUT (09:15/ShortBtw/Skew)'
    elif ar:
        k = 'D. Against an active raw Layer-1 setup'
    else:
        k = 'E. NO GIFT setup active (pure discretionary)'
    cp['p1cls'] = k
    cls[k].append(cp)

def line(lbl, sub):
    w = sum(1 for x in sub if x['pnl'] > 0); l = sum(1 for x in sub if x['pnl'] < 0)
    gw = sum(x['pnl'] for x in sub if x['pnl'] > 0); gl = -sum(x['pnl'] for x in sub if x['pnl'] < 0)
    print(f"  {lbl:70s} {len(sub):4d} | WR {100*w/max(1,w+l):5.1f}% | PF {gw/max(1,gl):5.2f} | {fmt(sum(x['pnl'] for x in sub)):>13s}")

print("\n=== 1. DID YOUR TRADES FOLLOW THE STRATEGY? (541 campaigns) ===")
for k in sorted(cls): line(k, cls[k])

# Structure inside each class
print("\n  -- by structure --")
for k in sorted(cls):
    for st in ('NAKED_BUY', 'CREDIT_SPREAD', 'DEBIT_SPREAD'):
        sub = [x for x in cls[k] if x.get('spread_kind') == st]
        if sub: line(f"{k[:2]} {st}", sub)

# ---------- Phase-1 events: taken vs missed ----------
print(f"\n=== 2. THE {sum(1 for e in P1 if e.get('kind')=='CORE')} PHASE-1 CORE SIGNALS IN YOUR WINDOW: TAKEN OR MISSED? ===")
taken, opp, missed = [], [], []
for e in P1:
    if e.get('kind') != 'CORE' or e['_s'] > datetime(2026, 12, 8): continue
    win = [cp for cp in camps if e['_s'] - timedelta(minutes=15) <= cp['start_dt'] <= e['_e']]
    same = [cp for cp in win if cp['dir'] == e['_dir']]
    oppo = [cp for cp in win if cp['dir'] != e['_dir']]
    e['_user_same'] = sum(cp['pnl'] for cp in same)
    e['_user_opp'] = sum(cp['pnl'] for cp in oppo)
    if same: taken.append(e)
    elif oppo: opp.append(e)
    else: missed.append(e)
for lbl, sub in (('Taken in same direction', taken), ('Traded AGAINST the signal', opp), ('Missed (no trade)', missed)):
    print(f"  {lbl:28s}: {len(sub):3d} signals | Phase-1 made {fmt(sum(x['rupees'] for x in sub)):>10s} | You made {fmt(sum(x['_user_same']+x['_user_opp'] for x in sub)):>12s}")

print("\n  Signals you traded AGAINST (worst first):")
for e in sorted(opp, key=lambda x: x['_user_opp'])[:12]:
    print(f"    {e['entry_ist']} {e['_dir']:5s} {e['tag']:6s} P1 {fmt(e['rupees']):>9s} | you (opposite) {fmt(e['_user_opp']):>11s}")
print("  Signals taken same direction (P1 vs you):")
for e in sorted(taken, key=lambda x: x['_user_same'])[:12]:
    print(f"    {e['entry_ist']} {e['_dir']:5s} {e['tag']:6s} P1 {fmt(e['rupees']):>9s} | you {fmt(e['_user_same']):>11s} | opp-dir {fmt(e['_user_opp']):>10s}")

# ---------- Counterfactuals on YOUR OWN trades ----------
print("\n=== 3. YOUR SAME TRADES WITH RULES APPLIED (counterfactual) ===")
base = sum(cp['pnl'] for cp in camps)
def capped(cp, cap_qty):
    q = max(cp['max_long_qty'], cp['max_short_qty']) or 1
    return cp['pnl'] * min(1.0, cap_qty / q)
rules = [
    ('Actual', lambda cp: cp['pnl']),
    ('R1 Skip counter-trend (vs GIFT HMA50/130)', lambda cp: cp['pnl'] if cp['trend_aligned'] else 0.0),
    ('R2 Cap size at 20 lots (1,300 qty)', lambda cp: capped(cp, 1300)),
    ('R3 Skip 100w credit spreads', lambda cp: 0.0 if (cp.get('spread_kind') == 'CREDIT_SPREAD' and cp.get('spread_width') == 100) else cp['pnl']),
    ('R1+R2', lambda cp: capped(cp, 1300) if cp['trend_aligned'] else 0.0),
    ('R1+R2+R3', lambda cp: 0.0 if (cp.get('spread_kind') == 'CREDIT_SPREAD' and cp.get('spread_width') == 100) else (capped(cp, 1300) if cp['trend_aligned'] else 0.0)),
]
for lbl, f in rules:
    vals = [f(cp) for cp in camps]
    cum = pk = dd = 0.0
    for v in vals:
        cum += v; pk = max(pk, cum); dd = max(dd, pk - cum)
    gw = sum(v for v in vals if v > 0); gl = -sum(v for v in vals if v < 0)
    n = sum(1 for v in vals if v != 0)
    print(f"  {lbl:45s}: trades {n:3d} | Gross {fmt(sum(vals)):>12s} | PF {gw/max(1,gl):4.2f} | MaxDD {dd:12,.0f} | ex-9Nov-23750CE {fmt(sum(vals) - sum(f(cp) for cp in camps if any('26N0923750CE' in s for s in cp['syms']))):>12s}")

# ---------- Monthly leak table ----------
print("\n=== 4. WORST 12 CAMPAIGNS: what went wrong ===")
for cp in sorted(camps, key=lambda x: x['pnl'])[:12]:
    q = max(cp['max_long_qty'], cp['max_short_qty'])
    print(f"  {cp['start_dt']:%Y-%m-%d %H:%M} {cp['dir']:5s} {cp.get('spread_kind',''):13s} lots {q/65:5.0f} | trend {'WITH' if cp['trend_aligned'] else 'AGAINST':7s} chop {str(cp['in_chop_btw'])[:1]} | {cp['p1cls'][:2]} | {fmt(cp['pnl']):>11s} | {', '.join(sorted(cp['syms']))[:60]}")
