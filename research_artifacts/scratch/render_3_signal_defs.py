import sqlite3, importlib.machinery, importlib.util

DB_MAIN = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db"
PYC = "/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/scripts/__pycache__/audit_strategy4_idea_bc.cpython-314.pyc"
l = importlib.machinery.SourcelessFileLoader("v2", PYC)
s = importlib.util.spec_from_loader("v2", l)
v2 = importlib.util.module_from_spec(s)
l.exec_module(v2)

c = sqlite3.connect(DB_MAIN)
bars = [
    (v2.ts_to_ist(ts), o, h, lw, cl)
    for ts, o, h, lw, cl in c.execute(
        "SELECT ts, open, high, low, close FROM candles WHERE instrument_token=291849 AND interval='15minute' ORDER BY ts"
    )
]
gift = v2.load_gift_series(c)
h50, h130, s50 = gift["hma50"], gift["hma130"], gift["sma50"]
N = len(bars)

def render_svg(svg_path, title, subtitle, i0, i1, lvl, lvl_start_i, lvl_label, markers):
    win = list(range(i0, i1 + 1))
    W, H = 960, 440
    ML, MR, MT, MB = 68, 28, 56, 50
    pw, ph = W - ML - MR, H - MT - MB
    prices = [bars[k][2] for k in win] + [bars[k][3] for k in win]
    for k in win:
        for arr in (h50, h130, s50):
            if arr[k] is not None:
                prices.append(arr[k])
    if lvl is not None:
        prices.append(lvl)
    pmin, pmax = min(prices), max(prices)
    pad = (pmax - pmin) * 0.10
    pmin -= pad; pmax += pad

    x_of = lambda idx: ML + (idx - i0) * pw / max(1, len(win) - 1)
    y_of = lambda p: MT + (pmax - p) * ph / (pmax - pmin)

    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" style="background:#0f172a;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif">',
        f'<text x="{ML}" y="27" fill="#f8fafc" font-size="15.5" font-weight="700">{title}</text>',
        f'<text x="{ML}" y="45" fill="#94a3b8" font-size="11.5">{subtitle}</text>',
    ]
    for g in range(6):
        pv = pmin + (pmax - pmin) * g / 5
        gy = y_of(pv)
        parts.append(f'<line x1="{ML}" y1="{gy:.1f}" x2="{W-MR}" y2="{gy:.1f}" stroke="#1e293b" stroke-width="1"/>')
        parts.append(f'<text x="{ML-8}" y="{gy+4:.1f}" fill="#64748b" font-size="10.5" text-anchor="end">{pv:.0f}</text>')

    for k in win:
        if "09:15" <= bars[k][0][11:16] <= "15:15":
            bx = x_of(k); bw = pw / max(1, len(win) - 1)
            parts.append(f'<rect x="{bx-bw/2:.1f}" y="{MT}" width="{bw:.1f}" height="{ph}" fill="#1e293b" fill-opacity="0.45"/>')

    cw = max(3.0, min(9.0, pw / len(win) * 0.62))
    for k in win:
        ist, o, h, lw, cl = bars[k]
        cx = x_of(k)
        col = "#22c55e" if cl >= o else "#ef4444"
        parts.append(f'<line x1="{cx:.1f}" y1="{y_of(h):.1f}" x2="{cx:.1f}" y2="{y_of(lw):.1f}" stroke="{col}" stroke-width="1.2"/>')
        top, bot = y_of(max(o, cl)), y_of(min(o, cl))
        parts.append(f'<rect x="{cx-cw/2:.1f}" y="{top:.1f}" width="{cw:.1f}" height="{max(1.2, bot-top):.1f}" fill="{col}" rx="0.5"/>')

    for arr, col in [(s50, "#f59e0b"), (h130, "#a855f7"), (h50, "#38bdf8")]:
        pts = " ".join(f"{x_of(k):.1f},{y_of(arr[k]):.1f}" for k in win if arr[k] is not None)
        parts.append(f'<polyline fill="none" stroke="{col}" stroke-width="2.2" points="{pts}"/>')

    if lvl is not None and lvl_start_i is not None:
        ly = y_of(lvl)
        lx0 = x_of(max(i0, lvl_start_i))
        lx1 = x_of(i1)
        parts.append(f'<line x1="{lx0:.1f}" y1="{ly:.1f}" x2="{lx1:.1f}" y2="{ly:.1f}" stroke="#facc15" stroke-width="2.0" stroke-dasharray="6,4"/>')
        parts.append(f'<text x="{lx1-4:.1f}" y="{ly-7:.1f}" fill="#facc15" font-size="11" font-weight="600" text-anchor="end">{lvl_label}</text>')

    for m_i, m_p, m_col, m_lbl, dy in markers:
        if i0 <= m_i <= i1:
            mx, my = x_of(m_i), y_of(m_p)
            parts.append(f'<circle cx="{mx:.1f}" cy="{my:.1f}" r="6.5" fill="{m_col}" stroke="#f8fafc" stroke-width="1.8"/>')
            if m_lbl:
                parts.append(f'<text x="{mx:.1f}" y="{my+dy:.1f}" fill="#f8fafc" font-size="10.8" font-weight="700" text-anchor="middle">{m_lbl}</text>')

    step = max(1, len(win) // 7)
    for k in win[::step]:
        parts.append(f'<text x="{x_of(k):.1f}" y="{H-MB+17}" fill="#64748b" font-size="10" text-anchor="middle">{bars[k][0][5:16]}</text>')

    leg_y = H - 12
    for lx, col, txt in [
        (ML, "#38bdf8", "HMA 50"),
        (ML + 80, "#a855f7", "HMA 130"),
        (ML + 170, "#f59e0b", "SMA 50"),
        (ML + 255, "#facc15", "Entry Level"),
        (ML + 365, "#22c55e", "Signal (shaded = 09:15–15:15 IST)"),
    ]:
        parts.append(f'<rect x="{lx}" y="{leg_y-8}" width="12" height="4" fill="{col}" rx="1"/>')
        parts.append(f'<text x="{lx+17}" y="{leg_y-3}" fill="#cbd5e1" font-size="10.5">{txt}</text>')

    parts.append("</svg>")
    with open(svg_path, "w") as f:
        f.write("\n".join(parts))

OUT = "/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/charts"

# --- DEFINITION A: 1st HMA50 pullback recorded after HMA50x130 cross -> WAIT for HMA130 > SMA50 -> signal when price touches that 1st HMA50 level ---
sigs_A = []
setup = None
for i in range(145, N):
    ist, o, h, lw, cl = bars[i]
    if None in (h50[i], h130[i], s50[i], h50[i-1], h130[i-1]): continue
    cu = (h50[i-1] <= h130[i-1]) and (h50[i] > h130[i])
    cd = (h50[i-1] >= h130[i-1]) and (h50[i] < h130[i])
    if (cu or cd) and ist >= "2024-01-01":
        if setup and setup["sigs"]: sigs_A.append(setup)
        setup = {"side": "L" if cu else "S", "i_cross": i, "i_pb": None, "lvl": None, "i_s50": None, "sigs": []}
    elif setup and ((setup["side"] == "L" and h50[i] < h130[i]) or (setup["side"] == "S" and h50[i] > h130[i])):
        if setup["sigs"]: sigs_A.append(setup)
        setup = None
    if setup and i > setup["i_cross"]:
        h130_ok = (h130[i] > s50[i]) if setup["side"] == "L" else (h130[i] < s50[i])
        if h130_ok and setup["i_s50"] is None:
            setup["i_s50"] = i
        if setup["lvl"] is None and lw <= h50[i] <= h:
            setup["lvl"] = h50[i]; setup["i_pb"] = i
            if h130_ok and "09:15" <= ist[11:16] <= "15:15":
                setup["sigs"].append((i, ist, setup["lvl"]))
        elif setup["lvl"] is not None and h130_ok and "09:15" <= ist[11:16] <= "15:15" and lw <= setup["lvl"] <= h:
            setup["sigs"].append((i, ist, setup["lvl"]))

# Pick clean 2026 example for A where i_pb < i_s50 < sig_i (shows waiting for HMA130>SMA50 then re-touching 1st HMA50!)
cands_A = [x for x in sigs_A if x["side"] == "L" and x["i_s50"] and x["i_pb"] < x["i_s50"] <= x["sigs"][0][0] and (x["sigs"][0][0] - x["i_cross"]) <= 70]
if not cands_A:
    cands_A = [x for x in sigs_A if x["side"] == "L" and (x["sigs"][0][0] - x["i_cross"]) <= 50]
exA = cands_A[-1]
render_svg(
    f"{OUT}/signal_def_A.svg",
    "Definition A: Lock 1st HMA50 Pullback → Wait for HMA130 &gt; SMA50 → Signal on Re-Touch",
    f"1st HMA50 pullback: {bars[exA['i_pb']][0]} ({exA['lvl']:.1f}) | HMA130&gt;SMA50 confirmed: {bars[exA['i_s50']][0]} | Signal: {exA['sigs'][0][1]}",
    max(0, exA["i_cross"] - 5), min(N - 1, exA["sigs"][0][0] + 14),
    exA["lvl"], exA["i_pb"], f"1st HMA50 Level {exA['lvl']:.1f}",
    [
        (exA["i_pb"], exA["lvl"], "#facc15", "1. 1st HMA50 touch", -13),
        (exA["i_s50"], h130[exA["i_s50"]], "#a855f7", "2. HMA130 > SMA50", 19),
        (exA["sigs"][0][0], exA["lvl"], "#22c55e", "3. NSE Signal", -13),
    ],
)

# --- DEFINITION B: Whenever SMA50 crosses below HMA130 (HMA130 > SMA50), THAT candle's price / HMA50 is the entry point (immediate or touch) ---
sigs_B_imm, sigs_B_touch = [], []
for i in range(145, N):
    ist, o, h, lw, cl = bars[i]
    if None in (h50[i], h130[i], s50[i], h130[i-1], s50[i-1]): continue
    cu = (h130[i-1] <= s50[i-1]) and (h130[i] > s50[i]) and (h50[i] > h130[i])
    cd = (h130[i-1] >= s50[i-1]) and (h130[i] < s50[i]) and (h50[i] < h130[i])
    if (cu or cd) and ist >= "2024-01-01" and "09:15" <= ist[11:16] <= "15:15":
        sigs_B_imm.append((i, ist, "LONG" if cu else "SHORT", cl, h130[i]))

exB_i, exB_ist, exB_sd, exB_cl, exB_cr = [x for x in sigs_B_imm if x[2] == "LONG" and x[1] >= "2026-09-01"][0]
render_svg(
    f"{OUT}/signal_def_B.svg",
    "Definition B: Signal Immediately When HMA130 Crosses Above SMA50 (SMA50 Goes Below)",
    f"HMA130 crosses SMA50 at {exB_ist} IST (cross={exB_cr:.1f}) → Immediate LONG entry at candle close {exB_cl:.1f}",
    max(0, exB_i - 14), min(N - 1, exB_i + 20),
    exB_cl, exB_i, f"Entry Price {exB_cl:.1f}",
    [
        (exB_i, exB_cr, "#a855f7", "HMA130 crosses SMA50", 20),
        (exB_i, exB_cl, "#22c55e", f"Entry @ {exB_cl:.0f}", -13),
    ],
)

# --- DEFINITION C: Wait until HMA130 > SMA50 is confirmed, THEN wait for 1st pullback to live HMA50 -> lock & signal on touch ---
sigs_C = []
prev_st = None; setup = None
for i in range(145, N):
    ist, o, h, lw, cl = bars[i]
    if None in (h50[i], h130[i], s50[i]): continue
    st = "L" if (h50[i] > h130[i] > s50[i]) else ("S" if (h50[i] < h130[i] < s50[i]) else "N")
    if setup and st != setup["side"]:
        if setup["sigs"]: sigs_C.append(setup)
        setup = None
    if st != "N" and st != prev_st and ist >= "2024-01-01":
        if setup and setup["sigs"]: sigs_C.append(setup)
        setup = {"side": st, "i0": i, "lvl": None, "i_pb": None, "sigs": []}
    if setup and i > setup["i0"]:
        if setup["lvl"] is None and lw <= h50[i] <= h:
            setup["lvl"] = h50[i]; setup["i_pb"] = i
            if "09:15" <= ist[11:16] <= "15:15":
                setup["sigs"].append((i, ist, setup["lvl"]))
        elif setup["lvl"] is not None and "09:15" <= ist[11:16] <= "15:15" and lw <= setup["lvl"] <= h:
            setup["sigs"].append((i, ist, setup["lvl"]))
    prev_st = st

print("Def A setups w/ NSE touch:", len(sigs_A), "| Recent 5:", [(x["sigs"][0][1], x["side"], round(x["lvl"],1)) for x in sigs_A[-5:]])
print("Def B immediate NSE crosses:", len(sigs_B_imm), "| Recent 5:", [(x[1], x[2], round(x[3],1)) for x in sigs_B_imm[-5:]])
print("Def C setups w/ NSE touch:", len(sigs_C), "| Recent 5:", [(x["sigs"][0][1], x["side"], round(x["lvl"],1)) for x in sigs_C[-5:]])
