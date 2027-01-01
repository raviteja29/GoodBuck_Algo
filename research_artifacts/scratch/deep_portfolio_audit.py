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

# --- 1. Parse Realised P&L tables ---
pnl_records = [] # dict(broker, fy, symbol, underlying, opt_type, strike, qty, buy_val, sell_val, gross_pnl)

def classify_sym(sym):
    s = sym.replace('NSE:','').replace('BSE:','').replace('NFO:','').strip()
    opt = 'CE' if s.endswith('CE') else ('PE' if s.endswith('PE') else ('FUT' if s.endswith('FUT') else 'EQ'))
    if s.startswith('BANKNIFTY'): und = 'BANKNIFTY'
    elif s.startswith('FINNIFTY'): und = 'FINNIFTY'
    elif s.startswith('MIDCPNIFTY'): und = 'MIDCPNIFTY'
    elif s.startswith('NIFTY'): und = 'NIFTY'
    elif s.startswith('SENSEX'): und = 'SENSEX'
    else: und = 'OTHER:' + s[:10]
    m = re.search(r'(\d{4,5})(CE|PE)$', s)
    strike = int(m.group(1)) if m else None
    return s, und, opt, strike

fyers_summary = {}
for fy, fn in [
    ('FY24-25', 'FYERS_realised_p&l_XP03731_2024-04-01_to_2025-03-31.csv'),
    ('FY25-26', 'FYERS_realised_p&l_XP03731_2025-04-01_to_2026-03-31.csv'),
    ('FY26-27', 'FYERS_realised_p&l_XP03731_2026-04-01_to_2027-03-31.csv'),
]:
    with open(os.path.join(BASE, fn), encoding='utf-8-sig') as f:
        rows = list(csv.reader(f))
    meta = {}
    hdr_idx = None
    for i, r in enumerate(rows):
        if len(r) >= 2 and r[0] in ('Net P&L','Gross P&L','Total charges','Brokerage','STT','Transaction charges'):
            meta[r[0]] = num(r[1])
        if r and r[0] == 'Symbol name':
            hdr_idx = i
            break
    fyers_summary[fy] = meta
    for r in rows[hdr_idx+1:]:
        if not r or not r[0].strip(): continue
        s, und, opt, strike = classify_sym(r[0])
        bqty, sqty = num(r[4]), num(r[5])
        bpx, spx = num(r[6]), num(r[7])
        gpnl = num(r[3])
        pnl_records.append({
            'broker': 'FYERS', 'fy': fy, 'symbol': s, 'und': und, 'opt': opt, 'strike': strike,
            'qty': max(bqty, sqty), 'bqty': bqty, 'sqty': sqty,
            'bval': bqty*bpx, 'sval': sqty*spx, 'bpx': bpx, 'spx': spx, 'gpnl': gpnl
        })

zerodha_summary = {}
for fy, fn in [
    ('FY25-26', 'pnl-JW4307 (2).xlsx'),
    ('FY26-27', 'pnl-JW4307.xlsx'),
]:
    rows = read_xlsx(os.path.join(BASE, fn))['F&O']
    meta = {}
    hdr_idx = None
    for i, r in enumerate(rows):
        if len(r) >= 3 and r[1] in ('Charges','Other Credit & Debit','Realized P&L','Unrealized P&L','Brokerage - Z','Securities Transaction Tax - Z'):
            meta[r[1]] = num(r[2])
        if len(r) >= 7 and r[1] == 'Symbol' and r[6] == 'Realized P&L':
            hdr_idx = i
            break
    zerodha_summary[fy] = meta
    for r in rows[hdr_idx+1:]:
        if not r or len(r) < 7 or not r[1]: continue
        s, und, opt, strike = classify_sym(str(r[1]))
        qty = num(r[3])
        bval, sval, gpnl = num(r[4]), num(r[5]), num(r[6])
        open_qty = num(r[9]) if len(r)>9 else 0.0
        pnl_records.append({
            'broker': 'ZERODHA', 'fy': fy, 'symbol': s, 'und': und, 'opt': opt, 'strike': strike,
            'qty': qty, 'bqty': qty, 'sqty': qty,
            'bval': bval, 'sval': sval,
            'bpx': bval/qty if qty else 0, 'spx': sval/qty if qty else 0,
            'gpnl': gpnl, 'open_qty': open_qty
        })

print("=== OFFICIAL BROKER P&L SUMMARY ===")
tot_gross, tot_chg, tot_net = 0, 0, 0
for fy in ['FY24-25', 'FY25-26', 'FY26-27']:
    if fy in fyers_summary:
        m = fyers_summary[fy]
        g, c, n = m['Gross P&L'], m['Total charges'], m['Net P&L']
        print(f"FYERS   {fy}: Gross={g:+12,.2f} | Charges={c:10,.2f} | Net={n:+12,.2f}")
        tot_gross += g; tot_chg += c; tot_net += n
    if fy in zerodha_summary:
        m = zerodha_summary[fy]
        g = m['Realized P&L']
        c = m['Charges'] - m.get('Other Credit & Debit', 0.0)
        n = g - c
        print(f"ZERODHA {fy}: Gross={g:+12,.2f} | Charges={c:10,.2f} | Net={n:+12,.2f}")
        tot_gross += g; tot_chg += c; tot_net += n
print(f"COMBINED ALL-TIME: Gross={tot_gross:+12,.2f} | Charges={tot_chg:10,.2f} | Net={tot_net:+12,.2f}")

# Breakdown by underlying
print("\n=== GROSS P&L BY UNDERLYING & BROKER ===")
by_und = defaultdict(lambda: [0, 0.0, 0, 0]) # count, gpnl, wins, losses
for rec in pnl_records:
    k = (rec['broker'], rec['fy'], rec['und'])
    by_und[k][0] += 1
    by_und[k][1] += rec['gpnl']
    if rec['gpnl'] > 0: by_und[k][2] += 1
    elif rec['gpnl'] < 0: by_und[k][3] += 1

for k in sorted(by_und):
    cnt, gp, w, l = by_und[k]
    print(f"  {k[0]:8s} {k[1]:8s} {k[2]:14s}: {cnt:4d} contracts | W/L={w:3d}/{l:3d} ({100*w/max(1,w+l):4.1f}%) | Gross={gp:+12,.2f}")

by_und_tot = defaultdict(lambda: [0, 0.0, 0, 0])
for rec in pnl_records:
    u = rec['und']
    by_und_tot[u][0] += 1
    by_und_tot[u][1] += rec['gpnl']
    if rec['gpnl'] > 0: by_und_tot[u][2] += 1
    elif rec['gpnl'] < 0: by_und_tot[u][3] += 1
print("\n=== TOTAL BY UNDERLYING ===")
for u, (cnt, gp, w, l) in sorted(by_und_tot.items(), key=lambda x: -abs(x[1][1])):
    print(f"  {u:15s}: {cnt:4d} contracts | W/L={w:3d}/{l:3d} ({100*w/max(1,w+l):4.1f}%) | Gross={gp:+12,.2f}")

print("\n=== TOP 15 BIGGEST WINNING CONTRACTS ===")
for rec in sorted(pnl_records, key=lambda x: -x['gpnl'])[:15]:
    print(f"  {rec['broker']:7s} {rec['fy']} {rec['symbol']:22s} qty={rec['qty']:7.0f} buy={rec['bpx']:7.2f} sell={rec['spx']:7.2f} Gross={rec['gpnl']:+11,.2f}")

print("\n=== TOP 15 BIGGEST LOSING CONTRACTS ===")
for rec in sorted(pnl_records, key=lambda x: x['gpnl'])[:15]:
    print(f"  {rec['broker']:7s} {rec['fy']} {rec['symbol']:22s} qty={rec['qty']:7.0f} buy={rec['bpx']:7.2f} sell={rec['spx']:7.2f} Gross={rec['gpnl']:+11,.2f}")
