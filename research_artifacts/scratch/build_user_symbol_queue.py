import sys, io, json, contextlib, sqlite3, re
from datetime import datetime, timedelta, date
sys.path.insert(0, '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch')
with contextlib.redirect_stdout(io.StringIO()):
    import reconstruct_chronological_trades as rct

c = sqlite3.connect('/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db')
have = set(r[0] for r in c.execute("SELECT DISTINCT symbol FROM gocharting_option_bars"))
W = {1:'1',2:'2',3:'3',4:'4',5:'5',6:'6',7:'7',8:'8',9:'9',10:'O',11:'N',12:'D'}
MON = {'JAN':1,'FEB':2,'MAR':3,'APR':4,'MAY':5,'JUN':6,'JUL':7,'AUG':8,'SEP':9,'OCT':10,'NOV':11,'DEC':12}

def last_wd(y, m, wd):
    d = date(y+1, 1, 1) - timedelta(days=1) if m == 12 else date(y, m+1, 1) - timedelta(days=1)
    while d.weekday() != wd: d -= timedelta(days=1)
    return d

exp_by_sym = {}
for o in rct.orders:
    if o.get('expiry'): exp_by_sym[o['sym']] = o['expiry']

items, seen = [], set()
for o in rct.orders:
    s = o['sym']
    if not s.startswith('NIFTY') or s in seen: continue
    seen.add(s)
    name = 'NSE:' + s
    if name in have: continue
    m = re.match(r'^NIFTY(\d{2})([A-Z]{3})(\d{4,5})(CE|PE)$', s)
    if m:
        yy, mon, k, t = int(m.group(1)), MON[m.group(2)], m.group(3), m.group(4)
        if s in exp_by_sym:
            e = datetime.strptime(exp_by_sym[s], '%Y-%m-%d').date()
        else:
            wd = 1 if date(2000+yy, mon, 1) >= date(2025, 9, 1) else 3
            e = last_wd(2000+yy, mon, wd)
        alt = f"NSE:NIFTY{e.year%100:02d}{W[e.month]}{e.day:02d}{k}{t}"
        if alt in have: continue
        items.append(f"{name}|{alt}")
    else:
        items.append(name)

out = '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch/user_missing_symbols.json'
json.dump(items, open(out, 'w'), indent=0)
print(len(items), 'symbols queued ->', out)
print(items[:5])
