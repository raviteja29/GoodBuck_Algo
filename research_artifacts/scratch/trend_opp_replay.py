import io, contextlib, sys, sqlite3, json, math
from collections import defaultdict
from datetime import datetime, timedelta
sys.path.insert(0, '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch')
with contextlib.redirect_stdout(io.StringIO()):
    import forensic_alignment_study as fas
    import strategy_adherence_audit as saa   # adds cp['p1cls']
aul = fas.aul
camps = aul.campaigns
SCR = '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch/'
c = sqlite3.connect('/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db')
have = set(r[0] for r in c.execute('select distinct symbol from gocharting_option_bars'))
alias = {}
for f in ('user_missing_symbols.json', 'user_opp_symbols.json'):
    try:
        for i in json.load(open(SCR + f)):
            ns = i.split('|')
            for n in ns:
                if n in have: alias[ns[0].replace('NSE:', '')] = n
    except FileNotFoundError: pass

def resolve(sym):
    n = alias.get(sym, sym if sym.startswith('NSE:') else 'NSE:' + sym)
    return n if n in have else None

def flip_name(n): return n[:-2] + ('PE' if n.endswith('CE') else 'CE')

def resolve_opp(main_raw, main_res):
    o = flip_name(main_res)
    if o in have: return o
    o2 = resolve(flip_name(main_raw))
    if o2: return o2
    for k, v in alias.items():
        if v == main_res:
            o3 = 'NSE:' + flip_name(k)
            if o3 in have: return o3
    return None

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

CACHE = {}
def series(name):
    if name in CACHE: return CACHE[name]
    rows = [r for r in c.execute('select ist, open, high, low, close from gocharting_option_bars where symbol=? order by ts_ms', (name,)) if not r[0].endswith('15:30')]
    cl = [r[4] for r in rows]
    s = {'ist': [r[0] for r in rows], 'o': [r[1] for r in rows], 'h': [r[2] if r[2] is not None else r[4] for r in rows],
         'l': [r[3] if r[3] is not None else r[4] for r in rows], 'c': cl,
         'h50': hma(cl, 50), 'h130': hma(cl, 130), 's50': sma(cl, 50)}
    CACHE[name] = s
    return s

def floor15(dt): return dt.replace(minute=dt.minute // 15 * 15, second=0, microsecond=0)
def idx_before(s, dt):
    """index of last COMPLETED bar before dt"""
    t = (floor15(dt) - timedelta(minutes=15)).strftime('%Y-%m-%d %H:%M')
    lo, hi = 0, len(s['ist'])
    while lo < hi:
        m = (lo + hi) // 2
        if s['ist'][m] <= t: lo = m + 1
        else: hi = m
    return lo - 1

def state(s, i):
    if i < 0 or s['h130'][i] is None or s['s50'][i] is None: return None
    up = s['h50'][i] > s['h130'][i]
    above = s['c'][i] > s['s50'][i]
    btw = min(s['h50'][i], s['h130'][i]) <= s['s50'][i] <= max(s['h50'][i], s['h130'][i])
    return {'up': up, 'above': above, 'btw': btw, 'c': s['c'][i], 'h50': s['h50'][i], 'h130': s['h130'][i], 's50': s['s50'][i]}

# ---------------- per-campaign enrichment ----------------
rows = []
for cp in camps:
    legs = defaultdict(lambda: {'bq': 0, 'bv': 0, 'sq': 0, 'sv': 0})
    for e in cp['events']:
        if not e['sym'].startswith('NIFTY'): continue
        L = legs[e['sym']]
        if e['side'] == 'BUY': L['bq'] += e['qty']; L['bv'] += e['val']
        else: L['sq'] += e['qty']; L['sv'] += e['val']
    if not legs: continue
    main = max(legs, key=lambda s: legs[s]['bv'] + legs[s]['sv'])
    m = resolve(main)
    if not m: continue
    o = resolve_opp(main, m)
    # bull leg = CE, bear leg = PE at main strike
    ce, pe = (m, o) if m.endswith('CE') else (o, m)
    want_up = ce if cp['dir'] == 'long' else pe     # option that should be rising
    want_dn = pe if cp['dir'] == 'long' else ce     # option that should be falling
    su = state(series(want_up), idx_before(series(want_up), cp['start_dt'])) if want_up else None
    sd = state(series(want_dn), idx_before(series(want_dn), cp['start_dt'])) if want_dn else None
    cp['main'], cp['opp'] = m, o
    cp['fav'] = su; cp['unf'] = sd
    # favourable leg trending (HMA50>HMA130 & above SMA50), unfavourable leg falling (HMA50<HMA130 & below SMA50)
    cp['fav_ok'] = (su['up'] and su['above']) if su else None
    cp['unf_ok'] = ((not sd['up']) and (not sd['above'])) if sd else None
    # ---- replay on main leg if it is a long option (bought first) ----
    L = legs[main]
    cp['replay'] = None
    if L['bq'] > 0 and cp['struct'] == 'NAKED_OPTION_BUY':
        s = series(m)
        buys = [e for e in cp['events'] if e['sym'] == main and e['side'] == 'BUY']
        p0, q0 = buys[0]['price'], buys[0]['qty']          # FIRST order only = the intended trade
        ext = L['sv'] / L['sq'] if L['sq'] else 0.0
        t0 = floor15(buys[0]['dt']).strftime('%Y-%m-%d %H:%M'); t1 = cp['end_dt'].strftime('%Y-%m-%d %H:%M')
        ix = [i for i, t in enumerate(s['ist']) if t0 <= t <= t1]
        if ix:
            mfe = max(s['h'][i] for i in ix) / p0 - 1
            mae = min(s['l'][i] for i in ix) / p0 - 1
            stop = 0.65 * p0
            peak, rule_px, why = p0, None, 'user exit'
            for i in ix[1:]:
                o_ = s['o'][i] if s['o'][i] is not None else s['c'][i]
                if s['l'][i] <= stop:
                    rule_px, why = (o_ if o_ < stop else stop), '-35% stop'; break
                peak = max(peak, s['h'][i])
                if peak >= 1.35 * p0 and s['h50'][i] and s['c'][i] < s['h50'][i]:
                    rule_px, why = s['c'][i], 'HMA50 trail'; break
            if rule_px is None: rule_px = ext
            cp['replay'] = {'ent': p0, 'ext': ext, 'mfe': mfe, 'mae': mae, 'peak_px': max(s['h'][i] for i in ix),
                            'act': L['sv'] - L['bv'], 'rule': (rule_px - p0) * q0, 'why': why, 'qty': q0,
                            'adds': len(buys) - 1, 'avg_down': any(b['price'] <= 0.95 * p0 for b in buys[1:]),
                            'first_ret': ext / p0 - 1, 'green_then_red': mfe >= 0.20 and ext < p0}
    rows.append(cp)

def fmt(x): return f"{x:+,.0f}"
def agg(lbl, sub):
    if not sub: print(f"  {lbl:62s}    0"); return
    w = sum(1 for x in sub if x['pnl'] > 0); l = sum(1 for x in sub if x['pnl'] < 0)
    gw = sum(x['pnl'] for x in sub if x['pnl'] > 0); gl = -sum(x['pnl'] for x in sub if x['pnl'] < 0)
    print(f"  {lbl:62s} {len(sub):4d} | WR {100*w/max(1,w+l):5.1f}% | PF {gw/max(1,gl):5.2f} | {fmt(sum(x['pnl'] for x in sub)):>12s} | avg {fmt(sum(x['pnl'] for x in sub)/len(sub)):>9s}")

print(f"campaigns analysed: {len(rows)} | opp leg available: {sum(1 for r in rows if r['opp'])}")

print("\n=== A. TREND ALIGNMENT LADDER (GIFT -> own option -> opposite option) ===")
agg("GIFT with trend", [r for r in rows if r['trend_aligned']])
agg("GIFT against trend", [r for r in rows if r['trend_aligned'] is False])
O = [r for r in rows if r['fav_ok'] is not None and r['unf_ok'] is not None]
print(f"  -- subset with both CE & PE charts: {len(O)} --")
agg("L0 GIFT against, option legs also against", [r for r in O if not r['trend_aligned'] and not r['fav_ok'] and not r['unf_ok']])
agg("L0b GIFT against, but option legs aligned (option leads)", [r for r in O if not r['trend_aligned'] and r['fav_ok'] and r['unf_ok']])
agg("L1 GIFT with, option legs NOT confirming", [r for r in O if r['trend_aligned'] and not r['fav_ok'] and not r['unf_ok']])
agg("L2 GIFT with + own option trending, opp NOT falling", [r for r in O if r['trend_aligned'] and r['fav_ok'] and not r['unf_ok']])
agg("L2b GIFT with + opp falling, own option NOT trending", [r for r in O if r['trend_aligned'] and not r['fav_ok'] and r['unf_ok']])
agg("L3 FULL STACK: GIFT with + own up + opp down", [r for r in O if r['trend_aligned'] and r['fav_ok'] and r['unf_ok']])
agg("L3 + outside GIFT chop", [r for r in O if r['trend_aligned'] and r['fav_ok'] and r['unf_ok'] and not r['in_chop_btw']])
agg("Opp leg in SMA50-between chop (opp 'btw')", [r for r in O if r['unf']['btw']])
agg("Opp leg ABOVE its SMA50 (opp still strong)", [r for r in O if r['unf']['above']])
agg("Opp leg BELOW its SMA50 (opp weak)", [r for r in O if not r['unf']['above']])

print("\n=== B. SAME LADDER, NAKED BUYS ONLY ===")
NB = [r for r in O if r['struct'] == 'NAKED_OPTION_BUY']
agg("Naked buys, all (with both charts)", NB)
agg("  full stack", [r for r in NB if r['trend_aligned'] and r['fav_ok'] and r['unf_ok']])
agg("  everything else", [r for r in NB if not (r['trend_aligned'] and r['fav_ok'] and r['unf_ok'])])
agg("  own option BELOW its SMA50 at entry (bought weakness)", [r for r in NB if not r['fav']['above']])
agg("  own option ABOVE SMA50 & HMA50>HMA130 (bought strength)", [r for r in NB if r['fav_ok']])

print("\n=== C. REPLAY OF NAKED OPTION BUYS (main leg) ===")
R = [r for r in rows if r['replay']]
act = sum(r['replay']['act'] for r in R); rule = sum(r['replay']['rule'] for r in R)
print(f"  trades {len(R)} | actual main-leg P&L {fmt(act)} | with -35% stop + HMA50 trail {fmt(rule)} | difference {fmt(rule-act)}")
for why in ('-35% stop', 'HMA50 trail', 'user exit'):
    sub = [r for r in R if r['replay']['why'] == why]
    print(f"    exit by {why:12s}: {len(sub):3d} | actual {fmt(sum(r['replay']['act'] for r in sub)):>12s} | rule {fmt(sum(r['replay']['rule'] for r in sub)):>12s}")
stopcut_winners = [r for r in R if r['replay']['why'] == '-35% stop' and r['replay']['act'] > 0]
print(f"  winners the stop would have cut: {len(stopcut_winners)} | profit lost {fmt(-sum(r['replay']['act'] - r['replay']['rule'] for r in stopcut_winners))}")
gtr = [r for r in R if r['replay']['green_then_red']]
print(f"  green (>= +20%) then closed in loss: {len(gtr)} | P&L {fmt(sum(r['replay']['act'] for r in gtr))}")
W = [r for r in R if r['replay']['act'] > 0]
cap = [ min(1.0, (r['replay']['ext'] - r['replay']['ent']) / max(1e-9, r['replay']['peak_px'] - r['replay']['ent'])) for r in W if r['replay']['peak_px'] > r['replay']['ent']]
print(f"  winners: captured {100*sum(cap)/max(1,len(cap)):.0f}% of the available move on average (median {100*sorted(cap)[len(cap)//2]:.0f}%)")
L_ = [r for r in R if r['replay']['act'] < 0]
print(f"  losers: average MAE {100*sum(r['replay']['mae'] for r in L_)/len(L_):.0f}% | {sum(1 for r in L_ if r['replay']['mfe']>0.10)} were up >10% at some point")

def tline(r):
    q = max(r['max_long_qty'], r['max_short_qty']) / 65
    f, u = r['fav'], r['unf']
    fs = f"own {'UP' if f and f['up'] else 'dn'}/{'>S' if f and f['above'] else '<S'}" if f else 'own n/a'
    us = f"opp {'up' if u and u['up'] else 'DN'}/{'>S' if u and u['above'] else '<S'}" if u else 'opp n/a'
    rp = r['replay']
    rs = f"MFE {100*rp['mfe']:+4.0f}% MAE {100*rp['mae']:+4.0f}% rule {fmt(rp['rule']):>10s} ({rp['why']})" if rp else ''
    return (f"  {r['start_dt']:%Y-%m-%d %H:%M} {r['dir']:5s} {r.get('spread_kind',''):13s} {q:4.0f}L | GIFT {'WITH' if r['trend_aligned'] else 'AGNST'}{' chop' if r['in_chop_btw'] else ''} | {fs} {us} | {r['p1cls'][:1]} | {fmt(r['pnl']):>11s} | {rs} | {r['main'].replace('NSE:','')}")

print("\n=== D. BEST 15 ===")
for r in sorted(rows, key=lambda x: -x['pnl'])[:15]: print(tline(r))
print("\n=== E. WORST 15 ===")
for r in sorted(rows, key=lambda x: x['pnl'])[:15]: print(tline(r))

print("\n=== F. AVERAGING DOWN vs RULE (first order only) ===")
for lbl, sub in (("averaged down", [r for r in R if r['replay']['avg_down']]), ("no averaging down", [r for r in R if not r['replay']['avg_down']])):
    print(f"  {lbl:18s}: {len(sub):3d} | actual {fmt(sum(r['replay']['act'] for r in sub)):>12s} | first-order + rules {fmt(sum(r['replay']['rule'] for r in sub)):>12s}")
print("\n=== G. RULE REPLAY BY ALIGNMENT (naked buys, first order) ===")
for lbl, f in (("GIFT with", lambda r: r['trend_aligned']), ("GIFT against", lambda r: r['trend_aligned'] is False),
               ("full stack (GIFT+own+opp)", lambda r: r['trend_aligned'] and r['fav_ok'] and r['unf_ok']),
               ("own option bought weak (<SMA50)", lambda r: r['fav'] is not None and not r['fav']['above']),
               ("opp leg in SMA50-between chop", lambda r: r['unf'] is not None and r['unf']['btw'])):
    sub = [r for r in R if f(r)]
    if not sub: continue
    w = sum(1 for r in sub if r['replay']['rule'] > 0)
    print(f"  {lbl:32s}: {len(sub):3d} | actual {fmt(sum(r['replay']['act'] for r in sub)):>12s} | rules {fmt(sum(r['replay']['rule'] for r in sub)):>12s} | rule WR {100*w/len(sub):4.1f}%")
