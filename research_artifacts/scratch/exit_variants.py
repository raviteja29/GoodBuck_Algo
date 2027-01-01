import io, contextlib, sys
sys.path.insert(0, '.')
with contextlib.redirect_stdout(io.StringIO()):
    import trend_opp_replay as t
def fmt(x): return f"{x:+,.0f}"
R = [r for r in t.rows if r['replay']]
def sim(r, stop=0.65, trail=None, arm=1.35):
    s = t.series(r['main']); rp = r['replay']; p0, q0 = rp['ent'], rp['qty']
    buys = [e for e in r['events'] if e['sym'] == r['main'].replace('NSE:', '') or 'NSE:' + e['sym'] == r['main']]
    t0 = t.floor15(r['start_dt']).strftime('%Y-%m-%d %H:%M'); t1 = r['end_dt'].strftime('%Y-%m-%d %H:%M')
    ix = [i for i, x in enumerate(s['ist']) if t0 <= x <= t1]
    peak = p0
    for i in ix[1:]:
        o_ = s['o'][i] if s['o'][i] is not None else s['c'][i]
        if stop and s['l'][i] <= stop * p0: return ((o_ if o_ < stop * p0 else stop * p0) - p0) * q0
        peak = max(peak, s['h'][i])
        if trail and peak >= arm * p0:
            ref = s[trail][i]
            if ref and s['c'][i] < ref: return (s['c'][i] - p0) * q0
    return (rp['ext'] - p0) * q0
V = [("hold first order to your exit", dict(stop=None)),
     ("-35% stop only", dict(stop=0.65)),
     ("-35% stop + HMA50 trail after +35%", dict(stop=0.65, trail='h50', arm=1.35)),
     ("-35% stop + HMA50 trail after +60%", dict(stop=0.65, trail='h50', arm=1.60)),
     ("-35% stop + HMA130 trail after +35%", dict(stop=0.65, trail='h130', arm=1.35)),
     ("-35% stop + SMA50 trail after +35%", dict(stop=0.65, trail='s50', arm=1.35)),
     ("-25% stop only", dict(stop=0.75)),
     ("-50% stop only", dict(stop=0.50))]
groups = [("ALL naked buys", lambda r: True), ("GIFT WITH trend", lambda r: r['trend_aligned']), ("GIFT AGAINST", lambda r: r['trend_aligned'] is False),
          ("WITH + own option strong (>SMA50 & HMA50>130)", lambda r: r['trend_aligned'] and r['fav_ok']),
          ("WITH + opp leg weak (HMA50<130 & <SMA50)", lambda r: r['trend_aligned'] and r['unf_ok'])]
print("first-order qty only; columns = P&L | win rate")
for g, f in groups:
    sub = [r for r in R if f(r)]
    print(f"\n{g} ({len(sub)} trades)")
    for lbl, kw in V:
        vals = [sim(r, **kw) for r in sub]
        gw = sum(v for v in vals if v > 0); gl = -sum(v for v in vals if v < 0)
        print(f"  {lbl:40s} {fmt(sum(vals)):>12s} | WR {100*sum(1 for v in vals if v>0)/max(1,len(vals)):4.1f}% | PF {gw/max(1,gl):4.2f}")
