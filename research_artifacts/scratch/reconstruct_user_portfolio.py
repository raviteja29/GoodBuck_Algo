import os, csv, zipfile, xml.etree.ElementTree as ET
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

# 1. Check duplicates
with open(os.path.join(BASE, 'FYERS_orderbook_XP03731_2026-04-01_to_2027-03-31.csv'), encoding='utf-8-sig') as f1, \
     open(os.path.join(BASE, 'FYERS_orderbook_XP03731_2026-04-01_to_2027-03-31 (1).csv'), encoding='utf-8-sig') as f2:
    r1 = list(csv.reader(f1))[7:]
    r2 = list(csv.reader(f2))[7:]
    print(f"FYERS 26-27 orderbook dup check: len {len(r1)} vs {len(r2)}, data identical={r1==r2}")

z_pnl0 = read_xlsx(os.path.join(BASE, 'pnl-JW4307.xlsx'))['F&O']
z_pnl1 = read_xlsx(os.path.join(BASE, 'pnl-JW4307 (1).xlsx'))['F&O']
print(f"Zerodha 26-27 pnl dup check: len {len(z_pnl0)} vs {len(z_pnl1)}, data identical={z_pnl0==z_pnl1}")

z_tb_xlsx = read_xlsx(os.path.join(BASE, 'tradebook-JW4307-FO.xlsx'))['F&O']
z_tb_ids = set(str(r[11]).split('.')[0] for r in z_tb_xlsx[5:] if len(r)>11 and r[11])
with open(os.path.join(BASE, 'tradebook-JW4307-FO.csv'), encoding='utf-8-sig') as f:
    z_tb_csv = list(csv.DictReader(f))
csv_ids = set(r['trade_id'] for r in z_tb_csv)
print(f"Zerodha tradebook.csv ({len(csv_ids)} trade_ids) subset of tradebook.xlsx ({len(z_tb_ids)} trade_ids): {csv_ids.issubset(z_tb_ids)}")

# 2. Inspect FYERS Realised P&L structure in full
for fn in [
    'FYERS_realised_p&l_XP03731_2024-04-01_to_2025-03-31.csv',
    'FYERS_realised_p&l_XP03731_2025-04-01_to_2026-03-31.csv',
    'FYERS_realised_p&l_XP03731_2026-04-01_to_2027-03-31.csv',
]:
    print("\n---", fn)
    with open(os.path.join(BASE, fn), encoding='utf-8-sig') as f:
        rows = list(csv.reader(f))
    for i, r in enumerate(rows[:25]):
        if any(x.strip() for x in r):
            print(f"  r{i}: {r}")
