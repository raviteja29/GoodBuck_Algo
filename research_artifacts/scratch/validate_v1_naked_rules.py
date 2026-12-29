import io, contextlib, sys, sqlite3, json, math, bisect
from collections import defaultdict
from datetime import datetime, timedelta

sys.path.insert(0, '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch')
with contextlib.redirect_stdout(io.StringIO()):
    import forensic_alignment_study as fas
    import reconstruct_chronological_trades as rct
    import deep_portfolio_audit as dpa

aul, v2 = fas.aul, fas.v2
SCR = '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch/'

c = sqlite3.connect('/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db')
c_live = sqlite3.connect('/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/live.db')
have = set(r[0] for r in c.execute('SELECT DISTINCT symbol FROM gocharting_option_bars'))
alias = {}
for fn in ('user_missing_symbols.json', 'user_opp_symbols.json'):
    try:
        for i in json.load(open(SCR + fn)):
            ns = i.split('|')
            for n in ns:
                if n in have:
                    alias[ns[0].replace('NSE:', '')] = n
    except FileNotFoundError:
        pass

def resolve(sym):
    n = alias.get(sym, sym if sym.startswith('NSE:') else 'NSE:' + sym)
    return n if n in have else None

# --- 1. Check per-FY NIFTY naked buys baseline reconciliation ---
def fy_of(dt):
    if dt < datetime(2025, 4, 1): return 'FY24-25'
    if dt < datetime(2026, 4, 1): return 'FY25-26'
    return 'FY26-27'

# Use official pnl_records first for comparison (NIFTY only)
print("=== 1. OFFICIAL BROKER NIFTY P&L (Gross, before charges) ===")
by_bf = defaultdict(float)
for r in dpa.pnl_records:
    if r['und'] == 'NIFTY':
        by_bf[(r['broker'], r['fy'])] += r['gpnl']
for fy in ('FY24-25', 'FY25-26', 'FY26-27'):
    fy_f = by_bf[('FYERS', fy)]
    fy_z = by_bf[('ZERODHA', fy)]
    print(f"  {fy}: FYERS={fy_f:+11,.0f} | ZERODHA={fy_z:+11,.0f} | Total={fy_f+fy_z:+11,.0f}")

# Reconstructed NIFTY naked-buy campaigns (exclude spreads & BankNifty)
nb_camps = [cp for cp in aul.campaigns if cp['struct'] == 'NAKED_OPTION_BUY' and 'NIFTY' in cp['unds']]
print("\n=== 2. RECONSTRUCTED NIFTY NAKED-BUY CAMPAIGNS BY FY (Gross) ===")
by_nb = defaultdict(lambda: [0, 0.0, 0.0, 0.0])
for cp in nb_camps:
    fy = fy_of(cp['start_dt'])
    by_nb[fy][0] += 1
    by_nb[fy][1] += cp['pnl']
    if 'FYERS' in cp['brokers']: by_nb[fy][2] += cp['pnl']
    if 'ZERODHA' in cp['brokers']: by_nb[fy][3] += cp['pnl']
for fy in ('FY24-25', 'FY25-26', 'FY26-27'):
    n, tot, f_, z_ = by_nb[fy]
    print(f"  {fy}: {n:3d} camps | FYERS={f_:+11,.0f} | ZERODHA={z_:+11,.0f} | Total={tot:+11,.0f}")
print(f"  3Y TOTAL: {len(nb_camps)} camps | Gross={sum(x['pnl'] for x in nb_camps):+11,.0f}")

# --- 2. Load GIFT NIFTY full OHLC series from live.db (covers up to 2026-12-19!) ---
gift_bars = []
for ts, o, h, l, cl in c_live.execute("SELECT ts, open, high, low, close FROM candles WHERE instrument_token=291849 AND interval='15minute' ORDER BY ts"):
    gift_bars.append((v2.ts_to_ist(ts), o, h, l, cl))
gift_ists = [b[0] for b in gift_bars]
gift_live = v2.load_gift_series(c_live)

def gift_idx_before(dt):
    prev_dt = dt - timedelta(minutes=15)
    t = prev_dt.replace(minute=prev_dt.minute // 15 * 15, second=0, microsecond=0).strftime('%Y-%m-%d %H:%M')
    i = bisect.bisect_right(gift_ists, t) - 1
    return i

def gift_prev_stretch_stop(gi_idx, direction):
    """Exact rule 3: lowest low (long) or highest high (short) on GIFT since previous opposite cross."""
    if gi_idx < 140:
        return None
    h50 = gift_live['hma50']
    h130 = gift_live['hma130']
    # Find index in gift_live matching gift_ists[gi_idx]
    b_ist = gift_ists[gi_idx]
    li = gift_live['idx_by_ist'].get(b_ist)
    if li is None or h50[li] is None or h130[li] is None:
        return None
    cur_up = h50[li] > h130[li]
    # Walk back while same sign (current stretch) to find the last cross
    j = li
    while j >= 0 and h50[j] is not None and h130[j] is not None and ((h50[j] > h130[j]) == cur_up):
        j -= 1
    if j < 0:
        return None
    # Now walk back through the ENTIRE previous opposite stretch
    end_prev = j
    opp_up = not cur_up
    while j >= 0 and h50[j] is not None and h130[j] is not None and ((h50[j] > h130[j]) == opp_up):
        j -= 1
    start_prev = j + 1
    # Map indices back to gift_bars? Notice load_gift_series might skip nothing or match 1:1
    if len(gift_bars) == len(h50):
        rng = range(start_prev, end_prev + 1)
        if direction == 'long':
            return min(gift_bars[k][3] for k in rng)
        else:
            return max(gift_bars[k][2] for k in rng)
    return None

# --- 3. Load option OHLC cache ---
opt_cache = {}
def opt_bars(sym):
    rn = resolve(sym)
    if not rn: return None
    if rn not in opt_cache:
        rows = [r for r in c.execute('SELECT ist, open, high, low, close FROM gocharting_option_bars WHERE symbol=? ORDER BY ts_ms', (rn,)) if not r[0].endswith('15:30')]
        opt_cache[rn] = (rows, {r[0]: idx for idx, r in enumerate(rows)}, [r[0] for r in rows])
    return opt_cache[rn]

def opt_close_at(sym, target_ist):
    ob = opt_bars(sym)
    if not ob: return None
    rows, idx_map, ists = ob
    if target_ist in idx_map:
        return rows[idx_map[target_ist]][4]
    i = bisect.bisect_right(ists, target_ist) - 1
    if i >= 0:
        return rows[i][4]
    return None

# --- 4. Replay naked-buy IDEAS (grouped across BOTH brokers: same day, same direction) ---
# Filter to naked option buys in NIFTY (excluding open Dec 22 already excluded by aul.campaigns)
ideas_map = defaultdict(list)
for cp in nb_camps:
    k = (cp['start_dt'].strftime('%Y-%m-%d'), cp['dir'])
    ideas_map[k].append(cp)

ideas = []
for (day, d), cps in sorted(ideas_map.items()):
    cps.sort(key=lambda x: x['start_dt'])
    evs = sorted([e for cp in cps for e in cp['events']], key=lambda x: x['dt'])
    ideas.append({
        'day': day, 'dir': d, 'fy': fy_of(cps[0]['start_dt']),
        'start_dt': cps[0]['start_dt'], 'end_dt': max(cp['end_dt'] for cp in cps),
        'events': evs, 'actual_pnl': sum(cp['pnl'] for cp in cps),
        'brokers': set().union(*[cp['brokers'] for cp in cps]),
        'syms': set().union(*[cp['syms'] for cp in cps]),
    })

print(f"\n=== 3. VALIDATING v1 RULES ACROSS {len(ideas)} GROUPED IDEAS (Same Day + Same Dir, Both Brokers) ===")
print(f"   gift_bars len={len(gift_bars)} vs gift_live len={len(gift_live['hma50'])}")

# Check each idea under: Actual, Trend-Only, v1 (Trend + Prev-Stretch Stop 100..350pt + Exit qty held at stop)
stats_yr = defaultdict(lambda: defaultdict(list))
skip_reasons = defaultdict(int)

for idea in ideas:
    t0 = idea['start_dt']
    t1 = idea['end_dt']
    d = idea['dir']
    fy = idea['fy']
    gi = gift_idx_before(t0)
    if gi < 140:
        continue
    b_ist, bo, bh, bl, bc = gift_bars[gi]
    ind = v2.gift_bar_ind(gift_live, b_ist)
    if not ind or ind['hma50'] is None or ind['hma130'] is None:
        continue
    gift_dir = 'long' if ind['hma50'] > ind['hma130'] else 'short'
    aligned = (d == gift_dir)
    stats_yr[fy]['actual'].append(idea['actual_pnl'])

    if not aligned:
        skip_reasons['counter_trend'] += 1
        continue
    stats_yr[fy]['trend_only'].append(idea['actual_pnl'])

    # Rule 3: Previous stretch stop on GIFT
    stop_lvl = gift_prev_stretch_stop(gi, d)
    if stop_lvl is None:
        stats_yr[fy]['v1'].append(idea['actual_pnl'])
        continue
    dist = (bc - stop_lvl) if d == 'long' else (stop_lvl - bc)
    if dist < 100.0:
        # At least 100 pts away
        stop_lvl = (bc - 100.0) if d == 'long' else (bc + 100.0)
        dist = 100.0
    if dist > 350.0:
        skip_reasons['stop_gt_350'] += 1
        continue

    # Rule 4: Scan GIFT 15m bars strictly AFTER entry bar up to idea end_dt for stop breach
    start_scan = bisect.bisect_left(gift_ists, t0.strftime('%Y-%m-%d %H:%M')) + 1
    end_scan = bisect.bisect_right(gift_ists, t1.strftime('%Y-%m-%d %H:%M'))
    breach_ist = None
    for j in range(start_scan, min(end_scan + 1, len(gift_bars))):
        jist, jo, jh, jl, jc = gift_bars[j]
        # Only check during NSE trading hours 09:15..15:15 for option exit
        if (d == 'long' and jl <= stop_lvl) or (d == 'short' and jh >= stop_lvl):
            # Find first NSE bar >= jist (or same bar if inside NSE hours)
            hm = jist[11:16]
            if '09:15' <= hm <= '15:15':
                breach_ist = jist
                break
            else:
                # Overnight breach -> exit at next NSE 09:15 bar!
                breach_ist = None
                for k in range(j, len(gift_bars)):
                    kist = gift_bars[k][0]
                    if '09:15' <= kist[11:16] <= '15:15':
                        breach_ist = kist
                        break
                break

    if breach_ist is None:
        stats_yr[fy]['v1'].append(idea['actual_pnl'])
    else:
        # Exit ONLY the quantity ACTUALLY HELD at breach_ist (exact v1 bugfix!)
        b_dt = datetime.strptime(breach_ist, '%Y-%m-%d %H:%M')
        pos = defaultdict(float)
        pnl_at_stop = 0.0
        for e in idea['events']:
            if e['dt'] <= b_dt and e['oid'] != 'EXPIRY_SETTLE':
                if e['side'] == 'BUY':
                    pnl_at_stop -= e['val']
                    pos[e['sym']] += e['qty']
                else:
                    pnl_at_stop += e['val']
                    pos[e['sym']] -= e['qty']
        # Close remaining open positions at breach_ist option 15m close
        ok_all = True
        for sym, q in pos.items():
            if abs(q) < 1e-6:
                continue
            cl = opt_close_at(sym, breach_ist)
            if cl is None:
                ok_all = False
                break
            pnl_at_stop += q * cl
        v1_pnl = pnl_at_stop if ok_all else idea['actual_pnl']
        stats_yr[fy]['v1'].append(v1_pnl)
        if '2026-09-23' in idea['day']:
            print(f"  [CHECK 23 SEP 2026] Actual={idea['actual_pnl']:+,.0f} | stop_lvl={stop_lvl:.1f} (dist={dist:.1f}) | breach={breach_ist} | v1={v1_pnl:+,.0f} | syms={idea['syms']}")

def dd_of(vals):
    cum = pk = dd = 0.0
    for v in vals:
        cum += v; pk = max(pk, cum); dd = max(dd, pk - cum)
    return dd

print("\n=== 4. SIDE-BY-SIDE 3-YEAR REPRODUCTION (Gross, before charges) ===")
tot_a = tot_t = tot_v = 0.0
for fy in ('FY24-25', 'FY25-26', 'FY26-27'):
    a = stats_yr[fy]['actual']
    tr = stats_yr[fy]['trend_only']
    v = stats_yr[fy]['v1']
    sa, st, sv = sum(a), sum(tr), sum(v)
    tot_a += sa; tot_t += st; tot_v += sv
    print(f"  {fy}: Actual={sa:+10,.0f} (n={len(a):3d}, DD={dd_of(a):9,.0f}, worst={min(a):+9,.0f}) | TrendOnly={st:+10,.0f} (n={len(tr):2d}) | v1={sv:+10,.0f} (n={len(v):2d}, DD={dd_of(v):8,.0f}, worst={min(v):+9,.0f}) | Filter={st-sa:+10,.0f} | Stop={sv-st:+9,.0f}")
print(f"  3Y TOT: Actual={tot_a:+10,.0f} | TrendOnly={tot_t:+10,.0f} | v1={tot_v:+10,.0f} | Filter={tot_t-tot_a:+10,.0f} | Stop={tot_v-tot_t:+9,.0f}")
print("  Skip reasons:", dict(skip_reasons))
