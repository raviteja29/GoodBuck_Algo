import sys, io, contextlib, sqlite3
sys.path.insert(0, '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch')
with contextlib.redirect_stdout(io.StringIO()):
    import reconstruct_chronological_trades as rct
c = sqlite3.connect('/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db')
have = set(r[0].replace('NSE:', '') for r in c.execute("SELECT DISTINCT symbol FROM gocharting_option_bars WHERE low IS NOT NULL"))
syms = {}
for e in rct.episodes:
    if not e['sym'].startswith('NIFTY'): continue
    syms.setdefault(e['sym'], [0, 0.0, None])
    syms[e['sym']][0] += 1
    syms[e['sym']][1] += abs(e['sell_val'] - e['buy_val'])
    syms[e['sym']][2] = e['entry_dt']
tot = len(syms); cov = [s for s in syms if s in have]
print(f"NIFTY contracts traded: {tot} | with GoCharting OHLC: {len(cov)}")
print(f"Abs P&L covered: {sum(syms[s][1] for s in cov):,.0f} / {sum(v[1] for v in syms.values()):,.0f}")
miss = sorted([s for s in syms if s not in have], key=lambda s: -syms[s][1])
print("Missing count:", len(miss))
for s in miss[:15]:
    print("  ", s, syms[s][2], f"{syms[s][1]:,.0f}")
