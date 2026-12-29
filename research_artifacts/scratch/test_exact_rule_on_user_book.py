import io, contextlib, sys
from collections import defaultdict

sys.path.insert(0, '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch')
with contextlib.redirect_stdout(io.StringIO()):
    import trend_opp_replay as t

R = [r for r in t.rows if r['replay']]

# Exact test:
# 1. GIFT leads (trend_aligned == True)
# 2. Opposite option confirms (unf['above'] == False, i.e., opp_close <= opp_SMA50)
# 3. Bought option's trend (> SMA50, HMA50 > HMA130) manages trail & optional Idea B pyramid!
def replay_exact(r, stop=0.65, trail_mode='hma50_at_60', allow_pyr=False, norm_lot=None):
    s = t.series(r['main'])
    rp = r['replay']
    p0 = rp['ent']
    q0 = norm_lot if norm_lot else rp['qty']
    t0 = t.floor15(r['start_dt']).strftime('%Y-%m-%d %H:%M')
    t1 = r['end_dt'].strftime('%Y-%m-%d %H:%M')
    ix = [i for i, x in enumerate(s['ist']) if t0 <= x <= t1]
    if not ix:
        return 0.0, 0.0, 0

    peak = p0
    exit_px = rp['ext']
    pyr_pnl = 0.0
    pyr_used = False
    pyr_in = None
    pyr_sl = None
    pyr_q = q0  # same size as initial entry (1x)

    for i in ix[1:]:
        o_ = s['o'][i] if s['o'][i] is not None else s['c'][i]
        h_ = s['h'][i]; l_ = s['l'][i]; c_ = s['c'][i]
        h50, h130, s50 = s['h50'][i], s['h130'][i], s['s50'][i]

        # 1. Check hard -35% SL on initial leg
        sl_px = stop * p0
        if l_ <= sl_px:
            exit_px = o_ if o_ < sl_px else sl_px
            if pyr_used and pyr_sl is not None:
                p_exit = o_ if o_ < pyr_sl else pyr_sl
                pyr_pnl = (p_exit - pyr_in) * pyr_q
                pyr_used = False
            break

        # 2. Check pyramid SL if open
        if pyr_used:
            if l_ <= pyr_sl:
                p_exit = o_ if o_ < pyr_sl else pyr_sl
                pyr_pnl = (p_exit - pyr_in) * pyr_q
                pyr_used = False
            elif s50 is not None and h130 is not None and c_ < min(s50, h130):
                pyr_pnl = (c_ - pyr_in) * pyr_q
                pyr_used = False

        peak = max(peak, h_)

        # 3. Check trail exit on bought option's trend
        trend_on = (h50 is not None and h130 is not None and s50 is not None and c_ > s50 and h50 > h130)
        if trail_mode == 'hma50_at_60':
            if peak >= 1.60 * p0 and h50 is not None and c_ < h50:
                exit_px = c_
                if pyr_used:
                    pyr_pnl = (c_ - pyr_in) * pyr_q
                    pyr_used = False
                break
        elif trail_mode == 'own_trend_break_at_60':
            # Only exit once we've reached +60% AND own option loses SMA50 or HMA50<HMA130
            if peak >= 1.60 * p0 and (h50 is not None and h130 is not None and s50 is not None) and (c_ < s50 or h50 < h130):
                exit_px = c_
                if pyr_used:
                    pyr_pnl = (c_ - pyr_in) * pyr_q
                    pyr_used = False
                break
        elif trail_mode == 'hma50_at_35':
            if peak >= 1.35 * p0 and h50 is not None and c_ < h50:
                exit_px = c_
                if pyr_used:
                    pyr_pnl = (c_ - pyr_in) * pyr_q
                    pyr_used = False
                break

        # 4. Idea B pyramid add (only once, on strength, pullback to HMA50)
        if allow_pyr and (not pyr_used) and pyr_in is None and peak >= 1.25 * p0:
            if trend_on and h50 is not None and (0.97 * h50 <= c_ <= 1.06 * h50) and c_ <= 400.0 and c_ > 1.05 * p0:
                pyr_used = True
                pyr_in = c_
                pyr_sl = max(0.72 * c_, min(s50, h130))

    if pyr_used:
        pyr_pnl = (exit_px - pyr_in) * pyr_q

    base_pnl = (exit_px - p0) * q0
    return base_pnl, pyr_pnl, (1 if pyr_in is not None else 0)

def show(lbl, sub, norm_lot=None, **kw):
    tot_b = tot_p = n_pyr = 0.0
    vals = []
    for r in sub:
        bp, pp, pu = replay_exact(r, norm_lot=norm_lot, **kw)
        tot_b += bp; tot_p += pp; n_pyr += pu
        vals.append(bp + pp)
    n = len(vals)
    tot = sum(vals)
    w = sum(1 for v in vals if v > 0)
    gw = sum(v for v in vals if v > 0); gl = -sum(v for v in vals if v < 0)
    cum = pk = dd = 0.0
    for v in vals:
        cum += v; pk = max(pk, cum); dd = max(dd, pk - cum)
    print(f"  {lbl:52s} | n={n:3d} | WR={100*w/max(1,n):4.1f}% | PF={gw/max(1,gl):4.2f} | Base={tot_b:+10,.0f} | Pyr={tot_p:+9,.0f} ({int(n_pyr):2d}) | Total={tot:+10,.0f} | DD={dd:9,.0f}")

# Groups
gift_only = [r for r in R if r['trend_aligned']]
rule_all  = [r for r in R if r['trend_aligned'] and r['unf'] is not None and (not r['unf']['above'])]
rule_no_avg = [r for r in rule_all if not r['replay']['avg_down']]
rule_120  = [r for r in rule_all if 120 <= r['replay']['ent'] <= 280]

print("=== ACTUAL FIRST-ORDER SIZE (your real lot sizes, NO averaging down) ===")
show("0. Your actual naked buys (all 390, actual exits)", R, stop=0.0, trail_mode='none')
show("1. GIFT trend only (-35% SL, HMA50@+60%)", gift_only, trail_mode='hma50_at_60')
show("2. EXACT RULE: GIFT + opp<=SMA50 (-35%, HMA50@+60%)", rule_all, trail_mode='hma50_at_60')
show("3. EXACT RULE + Idea B pyramid", rule_all, trail_mode='hma50_at_60', allow_pyr=True)
show("4. EXACT RULE (own trend break @+60%, no pyr)", rule_all, trail_mode='own_trend_break_at_60')
show("5. EXACT RULE (own trend break @+60% + Idea B pyr)", rule_all, trail_mode='own_trend_break_at_60', allow_pyr=True)
show("6. EXACT RULE + prem 120-280 (HMA50@+60% + pyr)", rule_120, trail_mode='hma50_at_60', allow_pyr=True)

print("\n=== NORMALIZED TO FIXED 1 LOT (65 qty) PER TRADE (removes random sizing!) ===")
show("2n. EXACT RULE (-35%, HMA50@+60%, 1 lot)", rule_all, norm_lot=65, trail_mode='hma50_at_60')
show("3n. EXACT RULE + Idea B pyramid (1 lot + 1 pyr)", rule_all, norm_lot=65, trail_mode='hma50_at_60', allow_pyr=True)
show("5n. EXACT RULE (own break@+60% + pyr, 1 lot)", rule_all, norm_lot=65, trail_mode='own_trend_break_at_60', allow_pyr=True)
show("6n. EXACT RULE + prem 120-280 (1 lot + pyr)", rule_120, norm_lot=65, trail_mode='hma50_at_60', allow_pyr=True)
