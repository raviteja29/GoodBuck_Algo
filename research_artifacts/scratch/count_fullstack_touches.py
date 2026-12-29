import sqlite3, importlib.machinery, importlib.util, math
from collections import Counter

DB_MAIN = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
PYC = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/scripts/__pycache__/audit_strategy4_idea_bc.cpython-314.pyc"
l = importlib.machinery.SourcelessFileLoader("v2", PYC)
s = importlib.util.spec_from_loader("v2", l)
v2 = importlib.util.module_from_spec(s)
l.exec_module(v2)

c = sqlite3.connect(DB_MAIN)
bars = []
for ts, o, h, lw, cl in c.execute(
    "SELECT ts, open, high, low, close FROM candles WHERE instrument_token=291849 AND interval='15minute' ORDER BY ts"
):
    bars.append((v2.ts_to_ist(ts), o, h, lw, cl))

gift = v2.load_gift_series(c)
h50, h130, s50 = gift["hma50"], gift["hma130"], gift["sma50"]
n = len(bars)

# State machine mirroring crossPullback.js on the 1,070 full-stack transitions (2024-2026)
# 1. Fresh transition into full stack:
#    Long:  HMA50 > HMA130 > SMA50
#    Short: HMA50 < HMA130 < SMA50
# 2. First bar where price touches HMA50 (low <= HMA50 <= high) locks `level = HMA50`.
# 3. Whenever price touches `level` (low <= level <= high) during NSE trading hours (09:15..15:15 IST),
#    raise a signal!
# Track two stop/end policies:
#   Policy A (strict stack): setup ends when full-stack breaks (or opposite stack starts)
#   Policy B (cross-style): setup stays armed until opposite cross (HMA50 crosses HMA130)

def run_sm(end_on_stack_break=True):
    prev_st = None
    setup = None  # dict(side, start_i, level, level_i, signals=[...])
    all_setups = []
    first_sig_yr = Counter()
    all_sig_yr = Counter()
    setups_with_pb = Counter()

    for i in range(n):
        ist, o, h, lw, cl = bars[i]
        if h50[i] is None or h130[i] is None or s50[i] is None:
            continue
        if h50[i] > h130[i] and h130[i] > s50[i]:
            st = "L"
        elif h50[i] < h130[i] and h130[i] < s50[i]:
            st = "S"
        else:
            st = "N"

        # Check end of existing setup
        if setup is not None:
            if end_on_stack_break:
                if st != setup["side"]:
                    all_setups.append(setup)
                    setup = None
            else:
                cross_opp = (setup["side"] == "L" and h50[i] <= h130[i]) or (setup["side"] == "S" and h50[i] >= h130[i])
                if cross_opp:
                    all_setups.append(setup)
                    setup = None

        # Start new setup on fresh transition into full stack
        if st != "N" and st != prev_st and ist >= "2024-01-01":
            if setup is not None:
                all_setups.append(setup)
            setup = {"side": st, "start_i": i, "start_ist": ist, "level": None, "level_i": None, "signals": []}

        # Update active setup
        if setup is not None:
            if setup["level"] is None:
                # First pullback to HMA50 (exclude the exact transition bar itself? allow from next bar onward)
                if i > setup["start_i"] and lw <= h50[i] <= h:
                    setup["level"] = h50[i]
                    setup["level_i"] = i
                    setup["level_ist"] = ist
                    setups_with_pb[ist[:4]] += 1
                    # If this pullback itself occurred inside NSE hours, it can also be a first touch
                    if "09:15" <= ist[11:16] <= "15:15":
                        setup["signals"].append((i, ist, setup["level"], True))
            else:
                # Touch of the recorded horizontal level during NSE hours (09:15..15:15)
                if "09:15" <= ist[11:16] <= "15:15" and lw <= setup["level"] <= h:
                    setup["signals"].append((i, ist, setup["level"], False))

        prev_st = st

    if setup is not None:
        all_setups.append(setup)

    for sp in all_setups:
        if sp["signals"]:
            first_sig_yr[sp["signals"][0][1][:4]] += 1
            for sig in sp["signals"]:
                all_sig_yr[sig[1][:4]] += 1
    return all_setups, setups_with_pb, first_sig_yr, all_sig_yr

for lbl, flag in [
    ("Policy A (ends when full-stack breaks)", True),
    ("Policy B (stays live until opposite HMA50/130 cross)", False),
]:
    setups, pb_yr, fs_yr, as_yr = run_sm(flag)
    print(f"\n=== {lbl} ===")
    print(f"  Full-stack transitions armed (2024-2026) : {len(setups)}")
    print(f"  Setups that pulled back to HMA50         : {sum(pb_yr.values())} {dict(sorted(pb_yr.items()))}")
    print(f"  First-touch NSE signals (1 per setup)    : {sum(fs_yr.values())} {dict(sorted(fs_yr.items()))}")
    print(f"  All NSE level re-touch signals (total)   : {sum(as_yr.values())} {dict(sorted(as_yr.items()))}")
    if flag:
        saved_setups = setups

# Pick a super clean, photogenic example from 2026 (Long, pulled back outside or early, then touched cleanly during NSE hours!)
candidates = [
    sp for sp in saved_setups
    if sp["side"] == "L"
    and sp["start_ist"] >= "2026-09-01"
    and sp["level"] is not None
    and len(sp["signals"]) >= 1
    and (sp["signals"][0][0] - sp["start_i"]) >= 6
    and (sp["signals"][0][0] - sp["start_i"]) <= 35
]
# Prefer one where pullback happened before NSE touch (showing the horizontal line clearly!)
nice = [sp for sp in candidates if not sp["signals"][0][3]]
ex = nice[0] if nice else candidates[0]
print(f"\nSelected example snippet: {ex['side']} | stack start={ex['start_ist']} | level={ex['level']:.2f} @ {ex['level_ist']} | signals={[(x[1], round(x[2],2)) for x in ex['signals'][:4]]}")

# Build clean SVG chart snippet!
i0 = max(0, ex["start_i"] - 10)
last_sig_i = ex["signals"][min(2, len(ex["signals"])-1)][0]
i1 = min(n - 1, last_sig_i + 16)
win = list(range(i0, i1 + 1))

W, H = 960, 480
ML, MR, MT, MB = 68, 28, 56, 52
pw, ph = W - ML - MR, H - MT - MB

prices = [bars[k][2] for k in win] + [bars[k][3] for k in win]
for k in win:
    for arr in (h50, h130, s50):
        if arr[k] is not None: prices.append(arr[k])
pmin, pmax = min(prices), max(prices)
pad = (pmax - pmin) * 0.08
pmin -= pad; pmax += pad

def x_of(idx):
    return ML + (idx - i0) * pw / max(1, len(win) - 1)
def y_of(p):
    return MT + (pmax - p) * ph / (pmax - pmin)

parts = [
    f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" style="background:#0f172a;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif">',
    # Header
    f'<text x="{ML}" y="28" fill="#f8fafc" font-size="16" font-weight="600">GIFT NIFTY 15m — Full-Stack (HMA50 &gt; HMA130 &gt; SMA50) Pullback Touch Example</text>',
    f'<text x="{ML}" y="46" fill="#94a3b8" font-size="11.5">Stack armed: {ex["start_ist"]} IST  |  Pullback level: {ex["level"]:.1f} ({ex["level_ist"]} IST)  |  First NSE signal: {ex["signals"][0][1]} IST</text>',
]

# Horizontal grid lines
for g in range(6):
    pv = pmin + (pmax - pmin) * g / 5
    gy = y_of(pv)
    parts.append(f'<line x1="{ML}" y1="{gy:.1f}" x2="{W-MR}" y2="{gy:.1f}" stroke="#1e293b" stroke-width="1"/>')
    parts.append(f'<text x="{ML-8}" y="{gy+4:.1f}" fill="#64748b" font-size="10.5" text-anchor="end">{pv:.0f}</text>')

# Shade NSE trading hours (09:15..15:15) subtly
for k in win:
    hm = bars[k][0][11:16]
    if "09:15" <= hm <= "15:15":
        bx = x_of(k)
        bw = pw / max(1, len(win) - 1)
        parts.append(f'<rect x="{bx-bw/2:.1f}" y="{MT}" width="{bw:.1f}" height="{ph}" fill="#1e293b" fill-opacity="0.45"/>')

# Candlesticks
cw = max(3.0, min(9.0, pw / len(win) * 0.62))
for k in win:
    ist, o, h, lw, cl = bars[k]
    cx = x_of(k)
    col = "#22c55e" if cl >= o else "#ef4444"
    parts.append(f'<line x1="{cx:.1f}" y1="{y_of(h):.1f}" x2="{cx:.1f}" y2="{y_of(lw):.1f}" stroke="{col}" stroke-width="1.2"/>')
    top, bot = y_of(max(o, cl)), y_of(min(o, cl))
    parts.append(f'<rect x="{cx-cw/2:.1f}" y="{top:.1f}" width="{cw:.1f}" height="{max(1.2, bot-top):.1f}" fill="{col}" rx="0.5"/>')

# Indicator lines
def poly(arr, color, width=2.0, dash=""):
    pts = [f"{x_of(k):.1f},{y_of(arr[k]):.1f}" for k in win if arr[k] is not None]
    d = f' stroke-dasharray="{dash}"' if dash else ""
    return f'<polyline fill="none" stroke="{color}" stroke-width="{width}"{d} points="{" ".join(pts)}"/>'

parts.append(poly(s50, "#f59e0b", 2.0))   # SMA 50 amber
parts.append(poly(h130, "#a855f7", 2.2))  # HMA 130 purple
parts.append(poly(h50, "#38bdf8", 2.2))   # HMA 50 sky blue

# Horizontal recorded pullback level line
ly = y_of(ex["level"])
lx0 = x_of(ex["level_i"])
lx1 = x_of(i1)
parts.append(f'<line x1="{lx0:.1f}" y1="{ly:.1f}" x2="{lx1:.1f}" y2="{ly:.1f}" stroke="#facc15" stroke-width="1.8" stroke-dasharray="6,4"/>')
parts.append(f'<text x="{lx1-4:.1f}" y="{ly-6:.1f}" fill="#facc15" font-size="11" font-weight="600" text-anchor="end">Recorded level {ex["level"]:.1f}</text>')

# Marker: Stack armed
sx, sy = x_of(ex["start_i"]), y_of(h50[ex["start_i"]])
parts.append(f'<circle cx="{sx:.1f}" cy="{sy:.1f}" r="5.5" fill="#a855f7" stroke="#f8fafc" stroke-width="1.5"/>')
parts.append(f'<text x="{sx:.1f}" y="{sy+18:.1f}" fill="#e9d5ff" font-size="10.5" font-weight="600" text-anchor="middle">1. Stack armed</text>')

# Marker: Pullback locked
px_, py_ = x_of(ex["level_i"]), y_of(ex["level"])
parts.append(f'<circle cx="{px_:.1f}" cy="{py_:.1f}" r="5.5" fill="#facc15" stroke="#0f172a" stroke-width="1.5"/>')
parts.append(f'<text x="{px_:.1f}" y="{py_-12:.1f}" fill="#fef08a" font-size="10.5" font-weight="600" text-anchor="middle">2. Pullback locks level</text>')

# Markers: Trading-hours touch signals (first 3)
for idx_s, sig in enumerate(ex["signals"][:3]):
    sk = sig[0]
    if i0 <= sk <= i1:
        tx, ty = x_of(sk), y_of(sig[2])
        parts.append(f'<circle cx="{tx:.1f}" cy="{ty:.1f}" r="7" fill="#22c55e" stroke="#f8fafc" stroke-width="2"/>')
        if idx_s == 0:
            parts.append(f'<text x="{tx:.1f}" y="{ty+21:.1f}" fill="#86efac" font-size="11" font-weight="700" text-anchor="middle">3. NSE Signal</text>')

# X-axis timestamps
step = max(1, len(win) // 7)
for k in win[::step]:
    parts.append(f'<text x="{x_of(k):.1f}" y="{H-MB+18}" fill="#64748b" font-size="10" text-anchor="middle">{bars[k][0][5:16]}</text>')

# Legend
leg_y = H - 14
for lx, col, txt in [
    (ML, "#38bdf8", "HMA 50"),
    (ML+80, "#a855f7", "HMA 130"),
    (ML+170, "#f59e0b", "SMA 50"),
    (ML+250, "#facc15", "Locked Pullback Level"),
    (ML+420, "#22c55e", "NSE Touch Signal (shaded = 09:15–15:15)"),
]:
    parts.append(f'<rect x="{lx}" y="{leg_y-8}" width="12" height="4" fill="{col}" rx="1"/>')
    parts.append(f'<text x="{lx+17}" y="{leg_y-3}" fill="#cbd5e1" font-size="10.5">{txt}</text>')

parts.append("</svg>")

svg_path = "/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/charts/gift_fullstack_pullback_example.svg"
with open(svg_path, "w") as f:
    f.write("\n".join(parts))
print("Saved SVG ->", svg_path)
