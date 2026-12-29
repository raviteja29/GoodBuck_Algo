import io, contextlib, sys, sqlite3, json, re
sys.path.insert(0, '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch')
with contextlib.redirect_stdout(io.StringIO()):
    import forensic_alignment_study as fas
aul = fas.aul
c = sqlite3.connect('/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db')
have = set(r[0] for r in c.execute('select distinct symbol from gocharting_option_bars'))
alias = {}
for i in json.load(open('/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch/user_missing_symbols.json')):
    ns = i.split('|')
    for n in ns:
        if n in have: alias[ns[0].replace('NSE:', '')] = n

def resolve(sym):
    n = alias.get(sym, 'NSE:' + sym)
    return n if n in have else None

def flip(name):
    return name[:-2] + ('PE' if name.endswith('CE') else 'CE')

need, ok, tot = set(), 0, 0
for cp in aul.campaigns:
    legs = {}
    for e in cp['events']:
        if e['oid'] == 'EXPIRY_SETTLE' or not e['sym'].startswith('NIFTY'): continue
        legs[e['sym']] = legs.get(e['sym'], 0) + e['val']
    if not legs: continue
    main = max(legs, key=legs.get)
    m = resolve(main)
    if not m: continue
    tot += 1
    o = flip(m)
    if o in have: ok += 1
    else:
        # also try the other naming form for monthly
        alt = None
        for k, v in alias.items():
            if v == m and ('NSE:' + k) != m: alt = 'NSE:' + flip(k)
        if alt and alt in have: ok += 1
        else: need.add(o + (('|' + alt) if alt else ''))
print('campaigns with main leg:', tot, '| opp available:', ok, '| opp missing:', len(need))
json.dump(sorted(need), open('/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch/user_opp_symbols.json', 'w'), indent=0)
