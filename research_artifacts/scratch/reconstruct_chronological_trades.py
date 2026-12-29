import os, csv, re, zipfile, xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime

BASE = '/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch/user_orders'

def read_xlsx(path):
    with zipfile.ZipFile(path) as z:
        ss = []
        if 'xl/sharedStrings.xml' in z.namelist():
            root = ET.fromstring(z.read('xl/sharedStrings.xml'))
            for si in root.findall('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}si'):
                texts = [t.text or '' for t in si.iter('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t')]
                ss.append(''.join(texts))
        wb = ET.fromstring(z.read('xl/workbook.xml'))
        sheets = {}
        for idx, sh in enumerate(wb.findall('.//{http://schemas.openxmlformats.org/spreadsheetml/2006/main}sheet'), 1):
            name = sh.attrib.get('name')
            sp = f'xl/worksheets/sheet{idx}.xml'
            if sp not in z.namelist(): continue
            sroot = ET.fromstring(z.read(sp))
            rows = []
            for row in sroot.findall('.//{http://schemas.openxmlformats.org/spreadsheetml/2006/main}row'):
                vals = {}
                for c in row.findall('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}c'):
                    ref = c.attrib.get('r','')
                    col_str = ''.join(ch for ch in ref if ch.isalpha())
                    col_idx = 0
                    for ch in col_str: col_idx = col_idx * 26 + (ord(ch) - 64)
                    t = c.attrib.get('t')
                    v = c.find('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}v')
                    is_el = c.find('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}is')
                    val = None
                    if t == 's' and v is not None and v.text is not None:
                        val = ss[int(v.text)]
                    elif t == 'inlineStr' and is_el is not None:
                        val = ''.join(x.text or '' for x in is_el.iter('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t'))
                    elif v is not None:
                        val = v.text
                    vals[col_idx] = val
                if vals:
                    max_c = max(vals)
                    rows.append([vals.get(i) for i in range(1, max_c+1)])
            sheets[name] = rows
        return sheets

def num(s):
    if s is None: return 0.0
    s = str(s).strip().replace(',','')
    if not s: return 0.0
    return float(s)

# 1. Load all fills
fills = [] # dict(broker, dt, sym, side, qty, price, prod, order_id, expiry)
order_stats = defaultdict(lambda: defaultdict(int))

for fn in [
    'FYERS_orderbook_XP03731_2024-04-01_to_2025-03-31.csv',
    'FYERS_orderbook_XP03731_2025-04-01_to_2026-03-31.csv',
    'FYERS_orderbook_XP03731_2026-04-01_to_2027-03-31.csv',
]:
    with open(os.path.join(BASE, fn), encoding='utf-8-sig') as f:
        rows = list(csv.reader(f))
    for r in rows[8:]:
        if not r or len(r) < 10 or not r[0].strip(): continue
        status = r[5].strip()
        dt = datetime.strptime(r[2].strip(), '%d-%m-%Y %H:%M:%S')
        order_stats['FYERS_'+dt.strftime('%Y-%m')][status] += 1
        if status != 'Executed': continue
        sym = r[0].replace('NSE:','').replace('BSE:','').strip()
        side = r[3].strip().upper() # BUY / SELL
        qty = num(r[7])
        px = num(r[8])
        oid = r[12].strip('="')
        fills.append({
            'broker': 'FYERS', 'dt': dt, 'sym': sym, 'side': side,
            'qty': qty, 'price': px, 'prod': r[4].strip(), 'oid': oid, 'expiry': None
        })

for fn in ['tradebook-JW4307-FO (1).xlsx', 'tradebook-JW4307-FO.xlsx']:
    rows = read_xlsx(os.path.join(BASE, fn))['F&O']
    for r in rows[5:]:
        if not r or len(r) < 14 or not r[1]: continue
        if r[1] == 'Symbol': continue
        sym = str(r[1]).strip()
        side = str(r[7]).strip().upper()
        qty = num(r[9])
        px = num(r[10])
        oid = str(r[12]).split('.')[0]
        dt = datetime.strptime(str(r[13]).strip(), '%Y-%m-%dT%H:%M:%S')
        exp = str(r[14]).strip() if len(r) > 14 and r[14] else None
        fills.append({
            'broker': 'ZERODHA', 'dt': dt, 'sym': sym, 'side': side,
            'qty': qty, 'price': px, 'prod': 'NRML/MIS', 'oid': oid, 'expiry': exp
        })

fills.sort(key=lambda x: (x['dt'], x['oid']))
print(f"Total executed fill rows: {len(fills)} (FYERS={sum(1 for x in fills if x['broker']=='FYERS')}, ZERODHA={sum(1 for x in fills if x['broker']=='ZERODHA')})")

# Collapse Zerodha partial fills of the same order_id into single order executions
orders = []
by_oid = {}
for fl in fills:
    key = (fl['broker'], fl['oid'], fl['sym'], fl['side'])
    if key not in by_oid:
        by_oid[key] = {
            'broker': fl['broker'], 'dt': fl['dt'], 'sym': fl['sym'], 'side': fl['side'],
            'qty': fl['qty'], 'val': fl['qty']*fl['price'], 'oid': fl['oid'], 'expiry': fl['expiry']
        }
        orders.append(by_oid[key])
    else:
        o = by_oid[key]
        o['qty'] += fl['qty']
        o['val'] += fl['qty']*fl['price']
for o in orders:
    o['price'] = o['val'] / o['qty'] if o['qty'] else 0.0
orders.sort(key=lambda x: x['dt'])
print(f"Total executed distinct orders: {len(orders)} (FYERS={sum(1 for x in orders if x['broker']=='FYERS')}, ZERODHA={sum(1 for x in orders if x['broker']=='ZERODHA')})")

# Reconstruct per-(broker, sym) round-trip episodes & check unmatched (expired at 0 or still open)
episodes = []
open_pos = {} # (broker, sym) -> dict
for o in orders:
    k = (o['broker'], o['sym'])
    signed_qty = o['qty'] if o['side'] == 'BUY' else -o['qty']
    if k not in open_pos or abs(open_pos[k]['net_qty']) < 1e-6:
        open_pos[k] = {
            'broker': o['broker'], 'sym': o['sym'], 'expiry': o['expiry'],
            'entry_dt': o['dt'], 'last_dt': o['dt'],
            'first_side': o['side'], # BUY = long option first; SELL = short option first
            'net_qty': signed_qty,
            'max_abs_qty': abs(signed_qty),
            'buy_qty': o['qty'] if o['side']=='BUY' else 0.0,
            'buy_val': o['val'] if o['side']=='BUY' else 0.0,
            'sell_qty': o['qty'] if o['side']=='SELL' else 0.0,
            'sell_val': o['val'] if o['side']=='SELL' else 0.0,
            'num_orders': 1,
            'entry_orders': 1,
            'orders': [o]
        }
    else:
        p = open_pos[k]
        prev_net = p['net_qty']
        p['net_qty'] += signed_qty
        p['last_dt'] = o['dt']
        p['num_orders'] += 1
        p['orders'].append(o)
        if (prev_net > 0 and signed_qty > 0) or (prev_net < 0 and signed_qty < 0):
            p['entry_orders'] += 1
        p['max_abs_qty'] = max(p['max_abs_qty'], abs(p['net_qty']))
        if o['side'] == 'BUY':
            p['buy_qty'] += o['qty']; p['buy_val'] += o['val']
        else:
            p['sell_qty'] += o['qty']; p['sell_val'] += o['val']
        if abs(p['net_qty']) < 1e-6:
            p['closed'] = True
            p['pnl'] = p['sell_val'] - p['buy_val']
            episodes.append(p)
            del open_pos[k]

print(f"\nClosed round-trip episodes: {len(episodes)} | Unmatched/Expired/Open contracts: {len(open_pos)}")
for k, p in sorted(open_pos.items(), key=lambda x: x[1]['entry_dt']):
    # If entry_dt < 2026-12-15, it expired at 0!
    status = 'OPEN_DEC22' if '26D22' in p['sym'] else 'EXPIRED_AT_0_OR_SETTLED'
    pnl_if_zero = p['sell_val'] - p['buy_val']
    print(f"  [{status:23s}] {p['broker']:7s} {p['sym']:22s} entry={p['entry_dt']} first={p['first_side']} net_qty={p['net_qty']:+8.0f} buy_val={p['buy_val']:10,.0f} sell_val={p['sell_val']:10,.0f} pnl_at_0={pnl_if_zero:+11,.2f}")
    if status != 'OPEN_DEC22':
        p['closed'] = False
        p['expired_zero'] = True
        p['pnl'] = pnl_if_zero
        episodes.append(p)

episodes.sort(key=lambda x: x['entry_dt'])

# Monthly P&L across both brokers!
print("\n=== MONTHLY CHRONOLOGICAL TIMELINE (BOTH BROKERS COMBINED) ===")
monthly = defaultdict(lambda: {'fyers_pnl':0.0, 'zerodha_pnl':0.0, 'ep':0, 'wins':0, 'losses':0, 'buy_first':0, 'sell_first':0, 'max_qty':0})
for ep in episodes:
    ym = ep['entry_dt'].strftime('%Y-%m')
    m = monthly[ym]
    m['ep'] += 1
    if ep['broker'] == 'FYERS': m['fyers_pnl'] += ep['pnl']
    else: m['zerodha_pnl'] += ep['pnl']
    if ep['pnl'] > 0: m['wins'] += 1
    elif ep['pnl'] < 0: m['losses'] += 1
    if ep['first_side'] == 'BUY': m['buy_first'] += 1
    else: m['sell_first'] += 1
    m['max_qty'] = max(m['max_qty'], ep['max_abs_qty'])

cum = 0.0
for ym in sorted(monthly):
    m = monthly[ym]
    tot = m['fyers_pnl'] + m['zerodha_pnl']
    cum += tot
    print(f"  {ym}: Ep={m['ep']:3d} (Buy1st={m['buy_first']:2d}/Sell1st={m['sell_first']:2d}) | W/L={m['wins']:2d}/{m['losses']:2d} | MaxQty={m['max_qty']:6.0f} | FYERS={m['fyers_pnl']:+11,.0f} | ZERODHA={m['zerodha_pnl']:+11,.0f} | Total={tot:+11,.0f} | CumGross={cum:+12,.0f}")

print(f"\nReconstructed Total Gross P&L (excluding open Dec22): {sum(e['pnl'] for e in episodes):+12,.2f}")
print(f"Buy-first episodes: {sum(1 for e in episodes if e['first_side']=='BUY')} (Gross={sum(e['pnl'] for e in episodes if e['first_side']=='BUY'):+12,.2f})")
print(f"Sell-first episodes: {sum(1 for e in episodes if e['first_side']=='SELL')} (Gross={sum(e['pnl'] for e in episodes if e['first_side']=='SELL'):+12,.2f})")
