import io, contextlib, sys, csv
sys.path.insert(0, "/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/scratch")
with contextlib.redirect_stdout(io.StringIO()):
    import analyze_def_A_deep as ad
    import render_3_signal_defs as r3

OUT = "/Users/raviteja/Downloads/GoodBuck_Algo/research_artifacts/charts"
a2 = [s for s in ad.clean_sig if s["i_s50"] is not None and s["i_pb"] < s["i_s50"] <= s["signals"][0][0]]

# Pick a super clean SHORT example where signal is NOT right on 09:15 gap (e.g. 2026-10-19 10:15 +214.5 pts or 2026-12-01 12:10 +63.9 pts!)
shorts = [s for s in a2 if s["side"] == "S" and s["signals"][0][1] in ("2026-10-19 10:15", "2026-12-01 12:10")]
exS = shorts[-1]
r3.render_svg(
    f"{OUT}/signal_def_A_short.svg",
    "Definition A (SHORT): Lock 1st HMA50 Pullback → Wait for HMA130 &lt; SMA50 → Signal on Re-Touch",
    f"1st HMA50 pullback: {exS['pb_ist']} ({exS['lvl']:.1f}) | HMA130&lt;SMA50 confirmed: {exS['s50_ist']} | SHORT Signal: {exS['signals'][0][1]}",
    max(0, exS["i_cross"] - 5), min(ad.N - 1, exS["signals"][0][0] + 16),
    exS["lvl"], exS["i_pb"], f"1st HMA50 Level {exS['lvl']:.1f}",
    [
        (exS["i_pb"], exS["lvl"], "#facc15", "1. 1st HMA50 touch", 19),
        (exS["i_s50"], ad.h130[exS["i_s50"]], "#a855f7", "2. HMA130 &lt; SMA50", -13),
        (exS["signals"][0][0], exS["lvl"], "#ef4444", "3. NSE SHORT Signal", -13),
    ],
)

long_rows, short_rows = [], []
for s in a2:
    res = ad.sim_gift(s, target_r=2.0, max_stop=350.0)
    if res:
        pts, rsn, dst = res
        p_txt = f"{pts:+.1f}"
        r_txt = rsn
    else:
        raw_d = abs(s["lvl"] - s["stop_raw"]) if s["stop_raw"] else 0
        p_txt = "skipped"
        r_txt = f"stop {raw_d:.0f}pt > 350"
        dst = raw_d
    idx_list = long_rows if s["side"] == "L" else short_rows
    n_seq = len(idx_list) + 1
    row = f"| {n_seq} | `{s['signals'][0][1]}` | `{s['pb_ist']}` | `{s['lvl']:.1f}` | `{s['s50_ist']}` | `{s['stop_raw']:.1f}` (`{dst:.0f}` pt) | `{p_txt}` | {r_txt} |"
    idx_list.append(row)

with open(f"{OUT}/scratch/a2_tables_clean.md", "w") as f:
    f.write("### LONG Signals (39)\n\n")
    f.write("| # | 3. NSE Signal (`09:15–15:15`) | 1. 1st `HMA 50` Touch | Locked Level | 2. `HMA 130 > SMA 50` | Prev-Stretch Stop | GIFT Pts (`2R`) | Exit |\n")
    f.write("|---:|---|---|---:|---|---|---:|---|\n")
    f.write("\n".join(long_rows) + "\n\n")
    f.write("### SHORT Signals (40)\n\n")
    f.write("| # | 3. NSE Signal (`09:15–15:15`) | 1. 1st `HMA 50` Touch | Locked Level | 2. `HMA 130 < SMA 50` | Prev-Stretch Stop | GIFT Pts (`2R`) | Exit |\n")
    f.write("|---:|---|---|---:|---|---|---:|---|\n")
    f.write("\n".join(short_rows) + "\n")
print("Wrote clean tables:", len(long_rows), len(short_rows), "| SHORT example:", exS["signals"][0][1])
