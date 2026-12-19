# Refined Strategy #4 + Idea B/C — 2-Year Audit (v2, corrected)

Period `2024-12-16 → 2026-12-01`, 98 Layer-1 setups (`option_trades_300w`), 274 NIFTY weekly option contracts
(`gocharting_option_bars`, 15m closes), GIFT NIFTY 15m candles (token `291849`), all in `premiumtrader-backend/data/render.db`.

Every number below comes from:

```bash
python3 premiumtrader-backend/scripts/audit_strategy4_idea_bc.py
python3 premiumtrader-backend/scripts/audit_strategy4_idea_bc.py --skew-max 2.2   # with the v1 skew filter
```

The first version of this report and its script are kept as `STRATEGY4_IDEA_BC_AUDIT_v1.md` and
`premiumtrader-backend/scripts/audit_strategy4_idea_bc_v1.py`.

## 0. What changed from v1

| # | v1 behaviour | v2 behaviour | Effect |
|---|---|---|---|
| 1 | Lot 65 for every date | Lot of the entry date (75 until 2025-12-30, 65 after) | 2025 rupees +15% |
| 2 | A reversal trade was **dropped** if a core trade started later while it was open (needs the future) | Signals walked in time order; an open reversal trade is **closed at the bar the core trade fires** | 6 reversal trades now included (net +₹13.2k) |
| 3 | GoCharting's 15:30 bar used for indicators and exits | 15:30 bar dropped (Kite has none); last decision bar 15:15 | Indicators match the live engine |
| 4 | Entries/exits allowed in weekend special sessions (#96 exited in the Sunday Muhurat session) | Special-session bars kept for indicators, no decisions on them | −₹640 on #96 |
| 5 | GIFT indicator lookup fell back to the nearest bar within ±1h (could be a future bar) | Exact bar only | No trade affected |
| 6 | Skew filter (`Opp / Sell < 2.2`) on | **Off by default** (`--skew-max 2.2` to restore) | The 16 trades it removes are net profitable |
| 7 | Dec 2024 folded into "2025-Q1" | Own quarter, 2024-Q4 | Shows a −₹8k quarter |
| 8 | ₹500 costs per unit per trade | ₹1,100 (`--friction`) | −₹44k over 2 years at 1 unit |
| 9 | Drawdown on closed trades only | Also **open** drawdown (bar-by-bar P&L of open positions) | Real worst drawdown is about 2× the closed figure |
| 10 | Labelled "Out-of-Sample Dec 2024 – Aug 2026" | Labelled by date only | Filters were chosen on all trades, so neither period is out-of-sample |

Stops are still evaluated on 15m closes. GoCharting supplies closes only, so a resting exchange stop
(GTT / SL-limit) **cannot** be backtested from this data — see the rulebook note in §4.

## 1. Results (fixed 1 unit, no compounding, before costs)

| Stage | Trades | Win rate | Net | PF | Max DD closed | Max DD open | Dec 24 – Aug 26 | Sep – Dec 26 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 0. Strategy #4 (09:15 + Short-Between filters, flat exit) | 57 | 71.9% | ₹6,85,986 | 3.61 | ₹36,045 | ₹56,351 | ₹4,79,485 | ₹2,06,502 |
| 1. + Split-exit runner | 57 | 71.9% | ₹7,21,124 | 3.74 | ₹36,045 | ₹56,351 | ₹5,04,558 | ₹2,16,567 |
| 2. + Reversal buys (OppSBTW / OppSL) | 74 | 70.3% | ₹7,60,828 | 3.69 | ₹33,131 | ₹56,351 | ₹5,40,322 | ₹2,20,506 |
| **3. Phase-1: + Idea B pyramid** | **74** | **68.9%** | **₹9,70,566** | **4.43** | **₹33,131** | **₹60,615** | **₹6,42,781** | **₹3,27,785** |
| 3s. Idea B with strict −6% dip | 74 | 68.9% | ₹9,37,730 | 4.27 | ₹35,441 | ₹57,248 | ₹6,15,337 | ₹3,22,394 |
| 4. + Idea C | 74 | 70.3% | ₹9,92,844 | 4.43 | ₹32,239 | ₹60,615 | ₹6,63,132 | ₹3,29,712 |

With the v1 skew filter restored (`--skew-max 2.2`), Phase-1 is 59 trades, ₹9,30,437, PF 6.56, closed DD ₹32,228,
open DD ₹62,816. **The skew filter costs ₹40k of profit and does not reduce drawdown** — it only raises PF.

The last three months (Sep–Dec 2026) make **34%** of Phase-1 profit from 8% of the calendar.

## 2. How much each piece can be trusted

### Filters (raw setups each filter removes; 3× spread + 1× Opp on DTE ≥ 4, flat exit)

| Filter | Trades removed | Win rate | Net removed | 2025 | 2026 | Verdict |
|---|---:|---:|---:|---:|---:|---|
| 09:15 entry | 28 | 39.3% | −₹32,903 | −₹20,625 | −₹12,278 | Keep — loses in both years, on both sides |
| Short-Between | 13 | 46.2% | −₹19,010 | **+₹32,366** | −₹51,376 | Fragile — helped only in 2026 |
| Skew ≥ 2.2 | 16 | 62.5% | **+₹9,001** | −₹13,590 | +₹22,591 | Drop — removes net winners; threshold unstable |

Skew threshold on Phase-1: off ₹9.71L / DD ₹33k · 2.0 ₹8.33L / ₹36k · 2.2 ₹9.30L / ₹32k · 2.4 ₹9.45L / ₹44k ·
2.6 ₹8.93L / ₹68k · 3.0 ₹9.33L / ₹52k. The v1 drawdown of ₹27,930 existed only at exactly 2.2.

### Idea B (pyramid)

15 adds, ₹2,09,738. It depends heavily on the rally trigger:

| Rally trigger | 1.15 | 1.20 | **1.25** | 1.30 | 1.35 |
|---|---:|---:|---:|---:|---:|
| Adds | 19 | 15 | 15 | 14 | 13 |
| Idea B ₹ | ₹2,75,572 | ₹2,09,738 | ₹2,09,738 | ₹1,43,102 | ₹1,15,390 |

Band 0.95–1.10: ₹2,04,258 · band 0.99–1.03: ₹1,57,590 · price cap 300: ₹1,33,584 · cap 600: ₹1,99,666.
Idea B is positive under every setting, but its size is not stable: plan on roughly half the headline.

### Where Phase-1 profit comes from

| Component | ₹ | Share |
|---|---:|---:|
| 3× credit spread | ₹3,44,988 | 35.5% |
| 1× Opp buy + runner | ₹3,76,136 | 38.8% |
| Idea B pyramid | ₹2,09,738 | 21.6% |
| Reversal buys | ₹39,704 | 4.1% |

Almost two-thirds of the profit comes from bought options. This is mainly a directional option-buying strategy with
a credit spread attached, and should be sized and judged that way.
Top 3 trades (#96, #95, #15) = 35.7% of profit; top 10 = 77.6%. Without the top 3: ₹6,23,827.

### Claims from v1 that are not reproduced by any script

Section 2 of v1 quoted: "60.6% of options below SMA 50 expire at 0", "813 rallies into SMA 50, −12.2%",
"1,026 explosive rallies, 78.7% stayed above HMA 130", "54% of Opp options opened > 1.15× HMA 50",
"credit ₹45 vs ₹86". None of these is computed by either script — treat them as unverified.
v1's "Spread win rate 78.4% when Sell ≤ SMA 50 vs 50.0%" holds only on the 41 already-filtered trades
(the 50% is 4 trades); on all 98 setups it is 63.8% vs 61.1%.

## 3. Quarterly P&L and compounding

| Quarter | Strategy #4 | Refined #4 | **Phase-1** | + Idea C |
|---|---:|---:|---:|---:|
| 2024-Q4 | −₹17,126 | −₹7,972 | **−₹7,972** | −₹7,972 |
| 2025-Q1 | ₹98,670 | ₹1,06,298 | **₹1,56,142** | ₹1,56,142 |
| 2025-Q2 | ₹1,38,769 | ₹1,61,861 | **₹1,63,942** | ₹1,66,301 |
| 2025-Q3 | −₹13,680 | −₹10,766 | **−₹10,766** | −₹9,165 |
| 2025-Q4 | ₹59,512 | ₹54,169 | **₹70,174** | ₹69,791 |
| 2026-Q1 | ₹3,832 | ₹7,277 | **₹22,838** | ₹26,296 |
| 2026-Q2 | ₹1,05,664 | ₹1,26,146 | **₹1,26,146** | ₹1,36,906 |
| 2026-Q3 | ₹1,22,561 | ₹1,26,285 | **₹1,48,587** | ₹1,53,068 |
| 2026-Q4 | ₹1,87,785 | ₹1,97,532 | **₹3,01,476** | ₹3,01,476 |

Phase-1 traded in 23 months, 4 of them losing (January 2026 had no trade). The worst open drawdown (₹60.6k)
is October 2025: trade #46 gave back an open +₹26k to close flat, then #47 lost ₹32.2k (a trade the v1 skew filter removed).

Stepped compounding (start ₹2.20L, +1 unit per ₹2.20L of equity, ₹1,100 per unit per trade):

| Phase-1 | End equity | Net | Max closed DD |
|---|---:|---:|---:|
| 1 unit | ₹11,09,166 | ₹8,89,166 | 9.3% (₹41,538) |
| Max 3 units | ₹22,35,587 | ₹20,15,587 | 14.2% (₹83,075) |

### Realistic expectation per ₹2.20L unit

- Net of costs, Dec 2024 – Aug 2026 alone gives about ₹3.4L a year; the full period about ₹4.4L a year, lifted by Sep–Dec 2026.
- Without the three best trades, about ₹2.7L a year after costs.
- **Plan for ₹2.5–3.5L a year and a ₹60–80k drawdown** (open drawdown, 1 unit). Expect losing quarters and
  quiet months (no trade in January 2026).

## 4. Phase-1 rulebook (Refined #4 + Idea B), with v2 decisions

### Entry
- Trigger on 15m GIFT NIFTY: HMA 50 / HMA 130 cross, pullback to HMA 50, weekly Fib target valid.
- Filters: skip the 09:15 bar (Strat1 session start set to 09:30 on 2026-12-19). **No skew filter.**
- Short-Between filter: **undecided, off in Strat1.** Over 3 years in index points (`scripts/signalStudy.mjs`) it cost
  646 pts; in this 2-year options audit it adds ₹43k (`--no-short-between` gives Phase-1 ₹9,27,576, closed DD ₹46,738).
  It hurt in 2025 and helped in 2026 in both tests — regime-dependent, not reliable either way.
  With it off there are no OppSBTW reversal buys (OppSL reversals remain).
- Strikes: `ATM = round(NIFTY / 50) × 50`, current weekly expiry.
  - LONG: buy `ATM − 350` PE (first), sell `ATM − 50` PE, 3 lots. If calendar DTE ≥ 4, also buy 1 lot `ATM − 100` CE.
  - SHORT: buy `ATM + 350` CE (first), sell `ATM + 50` CE, 3 lots. If calendar DTE ≥ 4, also buy 1 lot `ATM + 100` PE.

### Idea B pyramid (15m close, 09:30–15:00)
- Opp has reached ≥ 1.25× entry; then Close > SMA 50, HMA 50 > HMA 130, `0.97–1.06 × HMA 50`, > 1.05× entry,
  ≤ ₹400, DTE ≥ 2 → buy +1 lot (max one add).
- Exit on close ≤ `max(0.72 × add, min(SMA 50, HMA 130))`, or with the main runner.
- Start live at the smallest size possible: at 1 unit the add is already 1 lot, so consider enabling Idea B only after
  the core has 20 live trades.

### Reversal buys (OppSBTW / OppSL, only when the core book is flat)
- Confirmation: Close > SMA 50, HMA 50 > HMA 130, `0.96–1.18 × HMA 50`, ≥ ₹30, DTE ≥ 2, 09:30–15:00.
- Stop −35%; after +35% trail on close < HMA 50; expiry 15:15.
- **If a core signal fires while a reversal trade is open, close the reversal trade on that bar, then enter the core trade.**

### Exits
- −35% Opp stop, Idea B floor and all trails are **checked on the 15m close** — this is what was backtested.
  A resting GTT / SL-limit would trigger on intrabar spikes the backtest never saw; use one only as a far
  catastrophe stop (e.g. −60%), not as the −35% rule.
- Fib target: close the spread; keep the Opp runner if Close > SMA 50 and HMA 50 > HMA 130, trail on
  `max(HMA 50, 0.85 × price at target)`.
- GIFT stop / reversal / expiry 15:15: close everything still open.
- No entries, exits or adds in weekend special sessions (Budget, Muhurat); manage on the next normal session.

## 5. Before going live

1. Freeze these rules and judge them only on setups after 2026-12-01 (paper or 1 unit, at least 20 trades).
2. Kite instrument master each morning for lot size and expiry (holiday-shifted expiries such as Monday 2026-11-23).
3. Hedge leg first, then the short leg; flatten an orphan leg within 10 s; reverse order on exit.
4. Compute indicators on Kite 15m bars (09:15–15:15) and compare with this audit's values for the same day before trusting live signals.
5. Preload ≥ 150 closed 15m bars for GIFT and every candidate strike; skip a trade if a strike lacks history.
6. Rebuild positions from the broker on restart; never act twice on one bar.
7. Kill switch at −₹35k per unit per day (worst single-trade open loss in the data: −₹32.2k, on #16 and #47) and a stop-trading review at −₹80k from peak.
8. Log every setup, skip reason, indicator value and fill, and compare with this script weekly.
