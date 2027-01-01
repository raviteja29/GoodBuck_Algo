import sqlite3, json
from pathlib import Path
from analyze_3month_300w import load_series, bar_ind

conn = sqlite3.connect("/Users/raviteja/Downloads/GoodBuck_Algo/premiumtrader-backend/data/render.db")
gift = load_series(conn, 291849)
nifty = load_series(conn, 256265)
rows = []
for f in ["l2_batch1a_sep01_08.json", "l2_batch1b_sep15_22.json", "l2_batch2_sep29_oct06.json",
          "l2_batch3_oct06_13.json", "l2_batch4_oct19_27.json"]:
    rows += json.loads(Path(f).read_text())
trig = [r for r in rows if r.get("triggered")]
print("level legs checked:", len(rows), "triggered:", len(trig))
out = []
for r in trig:
    ts = r["triggerTs"].replace(" IST", "")
    gi, ni = bar_ind(gift, ts), bar_ind(nifty, ts)
    want = "short" if r["type"] == "CE" else "long"
    o = r["oppEntry"]
    s = r["sellEntry"]
    out.append(dict(
        exp=r["expiry"][-5:], k=r["strike"], t=r["type"], ts=ts, kind=r["triggerType"],
        cr=r["credit"], pnl=r["pnl"], sc=s["c"],
        opp=o["hma50"] > o["hma130"],
        n=(want == "long" and ni["hma50"] > ni["hma130"]) or (want == "short" and ni["hma50"] < ni["hma130"]),
        g=(want == "long" and gi["sma50"] < gi["hma130"]) or (want == "short" and gi["sma50"] > gi["hma130"]),
        otm=(r["type"] == "CE" and r["strike"] > ni["c"]) or (r["type"] == "PE" and r["strike"] < ni["c"]),
        nc=ni["c"],
    ))
Path("l2_enriched.json").write_text(json.dumps(out, indent=1))


def S(lbl, sub):
    n = len(sub)
    if not n:
        print(f"{lbl:40s} n= 0")
        return
    w = [x for x in sub if x["pnl"] > 0]
    l = [x for x in sub if x["pnl"] <= 0]
    net = sum(x["pnl"] for x in sub)
    gp = sum(x["pnl"] for x in w)
    gl = abs(sum(x["pnl"] for x in l))
    eq = pk = dd = 0
    for x in sorted(sub, key=lambda z: z["ts"]):
        eq += x["pnl"]; pk = max(pk, eq); dd = max(dd, pk - eq)
    pf = gp / gl if gl else float("inf")
    print(f"{lbl:40s} n={n:2d} W/L={len(w)}/{len(l)} WR={100*len(w)/n:5.1f}% Net={net:+8.2f} PF={pf:5.2f} DD={dd:6.1f}")


S("L2 Unfiltered", out)
S("Opp H50>H130", [x for x in out if x["opp"]])
S("NIFTY H50/130 aligned", [x for x in out if x["n"]])
S("GIFT SMA50 aligned", [x for x in out if x["g"]])
S("OTM strike only", [x for x in out if x["otm"]])
S("Opp + NIFTY", [x for x in out if x["opp"] and x["n"]])
S("Opp + OTM", [x for x in out if x["opp"] and x["otm"]])
S("OTM + NIFTY", [x for x in out if x["otm"] and x["n"]])
S("Opp + NIFTY + OTM", [x for x in out if x["opp"] and x["n"] and x["otm"]])
S("CE only", [x for x in out if x["t"] == "CE"])
S("PE only", [x for x in out if x["t"] == "PE"])
print()
for x in sorted(out, key=lambda z: z["ts"]):
    print(x["exp"], x["k"], x["t"], x["ts"], x["kind"], "sc=", x["sc"], "NIFTY=", round(x["nc"]),
          "pnl=", x["pnl"], "opp=", x["opp"], "n=", x["n"], "g=", x["g"], "otm=", x["otm"])
