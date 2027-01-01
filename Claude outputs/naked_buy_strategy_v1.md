# Naked option buying: locked rules v1 (NIFTY; FYERS + Zerodha)

> **Update 20 Dec 2026: Zerodha trades added.** All earlier tables below are FYERS-only. The section "Both brokers" replaces them as the headline result.

These rules come from your FY26-27 orders. FY25-26 was a clean out-of-sample test.
All P&L uses real 15-minute option candles. The ₹50k basis means ₹50,000 of risk per idea.

## The rules

| # | Rule | How to apply it |
|---|---|---|
| 1 | **Trade only with the GIFT trend** | GIFT 15m HMA 50 above HMA 130: buy CE only. Below: buy PE only. |
| 2 | **Never fade the app's open trade** | If the app is long, no PE, and the reverse. |
| 3 | **Stop = previous stretch** | The lowest low (for a long) or highest high (for a short) on GIFT since the previous opposite cross. At least 100 pts; **skip the trade if it's more than 350 pts away**. |
| 4 | **Exit when the stop breaks; no re-entry** | Check the stop only during NSE hours (09:15–15:30). If GIFT breaks it during the session, exit. If GIFT broke it overnight and is still beyond it at 09:15, exit at the open. If it broke overnight but recovered before 09:15, hold. No new trade in that direction the same day. |
| 5 | **Daily limits** | At most 3 ideas a day. Stop for the day after 2 losing ideas. |
| 6 | **Size by risk, not by feel** | Lots = 50,000 ÷ (smaller of 0.9 × premium and 0.5 × stop points) ÷ lot size. |
| 7 | **Strike** | ATM option of the nearest weekly expiry. |
| 8 | **Profit exit** | Your own judgment. No mechanical exit beat it (see below). |

## Results

| Year | What you did | Rules, your lots | Rules, ₹50k risk |
|---|---|---|---|
| FY26-27 | 73 ideas, +₹30.6L, drawdown ₹7.97L | 36 ideas, +₹43.3L, drawdown ₹3.24L | +₹13.6L, drawdown ₹0.93L |
| FY25-26 | 27 ideas, −₹54.0k, drawdown ₹1.13L | 12 ideas, +₹41.7k, drawdown ₹35k | +₹1.82L, drawdown ₹58k |

**For comparison: the app's signals alone, mechanically, at ₹50k risk (playbook filter):**
- FY26-27: +₹6.6L, drawdown ₹1.87L.
- FY25-26: +₹0.84L, drawdown ₹5.05L. Only 10 of 30 won.

Your entries, filtered by the rules, beat the mechanical signals in both years. The strategy is therefore your entries plus these rules, not the app's signals on their own.

## Both brokers (FYERS + Zerodha), naked buys only, three years

Zerodha naked buys: FY25-26 178 trades, +₹3.78L. FY26-27 68 trades, **−₹13.82L**. Zerodha's P&L reconciles to its statements to the rupee. There is no Zerodha file for FY24-25.
Ideas are grouped across both accounts: same day, same direction.

| Year | What you did | Trend filter only | v1 rules, your lots | Max drawdown: you → v1 | Worst idea: you → v1 | Filter effect | Stop effect | v1 at ₹50k risk |
|---|---|---|---|---|---|---|---|---|
| FY24-25 (FYERS only) | +₹2.15L | +₹0.99L | +₹0.58L | ₹1.24L → ₹0.68L | −₹0.85L → −₹0.24L | −₹1.16L | −₹0.41L | −₹0.65L |
| FY25-26 | +₹3.23L | −₹0.20L | +₹1.88L | ₹8.89L → ₹7.03L | −₹6.59L → −₹3.10L | **−₹3.43L** | **+₹2.08L** | +₹7.87L (drawdown ₹2.21L) |
| FY26-27 | +₹16.56L | +₹40.8L | +₹49.1L | ₹14.9L → ₹3.25L | −₹5.79L → −₹2.22L | **+₹24.2L** | **+₹8.36L** | +₹15.9L (drawdown ₹1.30L) |
| **3 years** | **+₹21.9L** | **+₹41.6L** | **+₹51.6L** | lower every year | smaller every year | **+₹19.7L** | **+₹10.0L** | **+₹23.1L** |

- **The stop is a profit lever once Zerodha is included.** It adds +₹10L over three years. The Zerodha losses came from averaging down and holding to expiry. Example, 23 Sep 2026: you bought at 174, added at 114, 95 and 96, and held to ₹0.05 for −₹5.78L. With the stop at the 24 Sep 09:15 candle close it is −₹1.09L.
- **The trend filter is year-dependent.** It added +₹24.2L in FY26-27 but cost ₹4.6L across the other two years.
- **Size matters.** FY25-26 at your lots still has a ₹7.0L drawdown. At ₹50k risk per idea it is ₹2.2L.
- **Bug fixed:** the stop exit now uses the quantity actually held at the stop. Previously it used total quantity bought, which was wrong when you scaled in and out. FYERS-only results barely changed (FY25-26 +₹41k → +₹54k).
- **Charges:** my model is about 6% higher than Zerodha's statements (₹1.39L vs ₹1.31L; ₹80.6k vs ₹75.3k). The Zerodha figures are slightly conservative.
- **Not yet re-tested on Zerodha:** the dropped ideas (opposite-option bounce, flips, time exit, next-week contract) were tested on FYERS trades and the app's signals only.


## Dropped rules retested on both brokers (20 Dec 2026)

Each rule is added on top of v1 and uses your lots. FY24-25 is FYERS only. The other years include Zerodha.

| Rule added to v1 | FY24-25 | FY25-26 | FY26-27 | 3 years | vs v1 (₹51.6L) | Verdict |
|---|---|---|---|---|---|---|
| v1 alone | +₹0.58L | +₹1.88L | +₹49.1L | **+₹51.6L** | — | Keep |
| Opposite-option bounce only | −₹0.00L | −₹6.89L | +₹28.5L | +₹21.6L | −₹30.0L | Drop: worse in all 3 years |
| Full size on bounce, half otherwise | +₹0.29L | −₹2.51L | +₹38.8L | +₹36.6L | −₹15.0L | Drop: worse in all 3 years |
| Flip on the stop | −₹0.73L | +₹7.42L | +₹56.1L | +₹62.8L | +₹11.2L | **Drop:** 7 of 59 flips won. Two trades (27 Mar 2026 +₹7.6L, 23 Sep 2026 +₹7.5L) are the whole gain; without them flips lose ₹3.9L. Drawdown rose in 2 of 3 years |
| Exit 15:15 the day before expiry | +₹0.46L | +₹2.92L | +₹45.4L | +₹48.8L | −₹2.8L | Drop: helped only FY25-26 |
| Also exit on an option 15m close below its HMA 50 | +₹0.33L | −₹4.69L | +₹16.2L | +₹11.8L | −₹39.8L | Drop: worse in all 3 years |
| Next week's contract if expiry is ≤2 days away | +₹0.61L | +₹2.05L | +₹46.6L | +₹49.3L | −₹2.3L | Drop: small help in two years, −₹2.5L in FY26-27 |

Checks:
- v1 recomputed per trade matches the replay on every idea.
- All 153 extra contracts were fetched.
- Flips are sized on the quantity actually held when the stop breaks. A first run sized them on the largest position ever held, which on 27 Mar 2026 included 17,000+ expiry-day ₹2 options, and gave a false ₹44L.
- The HMA exit is applied as an extra exit (the earliest of your exit, the stop, or the close below HMA 50), because "replace your exit" isn't well-defined when you scale in and out.

## FYERS only (earlier result): three years, FY24-25 added (a second out-of-sample year)

| Year | What you did | Trend filter only | v1 rules, your lots | Max drawdown: you → v1 | Filter effect | Stop effect |
|---|---|---|---|---|---|---|
| FY24-25 | +₹2.15L | +₹0.99L | +₹0.58L | ₹1.24L → ₹0.68L | **−₹1.16L** | −₹0.41L |
| FY25-26 | −₹0.54L | +₹0.16L | +₹0.41L | ₹1.13L → ₹0.35L | +₹0.70L | +₹0.26L |
| FY26-27 | +₹30.4L | +₹47.3L | +₹43.2L | ₹7.98L → ₹3.25L | +₹16.9L | −₹4.17L |
| **3 years** | **+₹32.0L** | **+₹48.5L** | **+₹44.1L** | lower every year | **+₹16.5L** | **−₹4.3L** |

The daily limit never triggered in any year, so all of the "stop + limits" effect is the stop.

- **The trend filter helped in 2 of 3 years.** In FY24-25 your counter-trend ideas won (+₹85.7k), so the filter cost money that year.
- **The stop costs profit** (2 of 3 years), but it shrinks the worst idea every year: −₹76k → −₹24k, −₹61k → −₹31k, −₹2.58L → −₹2.21L. Keep it as insurance.
- **Quick counter-trend trades are not an edge.** Closed within 2 hours: FY24-25 +₹1.38L, FY25-26 +₹33k, FY26-27 −₹5.29L.

## Tested and dropped

| Idea | Result | Why it was dropped |
|---|---|---|
| Opposite option bouncing into a falling HMA 50 | FY26-27 ideas +₹26.6L; FY25-26 ideas +₹7k; FY25-26 signals 1 of 11 won, −₹3.7L | Didn't repeat |
| Full size on a bounce, half otherwise | Lower profit in both years | Didn't repeat |
| Flip on the stop | FY26-27: +₹2.1L but drawdown ₹0.93L → ₹2.90L | Too much drawdown |
| Exit by 15:15 the day before expiry (signals, both years) | ₹7.47L → ₹5.23L | It cut next-day winners |
| Next week's contract when expiry is ≤2 days away (signals) | FY26-27 +₹0.18L, FY25-26 −₹0.51L; both years ₹7.47L → ₹7.14L | Not consistent |
| Exit on an option 15m close below its HMA 50 (FY26-27 ideas) | Cut winners from ₹69.7L to ₹10.9L | Far worse |

## Not decided yet
- **Early turns:** entering against the app's open trade right after a GIFT cross. FY26-27: 2 of 2 won; FY25-26: 3 of 4 won. Too few to make a rule.
- **A third year:** the FYERS orderbook for FY24-25 is in `~/Downloads/order and p&l/`. It would be a second out-of-sample test.

## Validation (20 Dec 2026)
- **Gross P&L:** matches the FYERS realised-P&L reports per contract in all three years, within ₹35 (display rounding of average prices).
- **Charges:** the model was corrected to STT 0.15% on sells from 1 Apr 2026 (0.1% before) and exchange plus clearing charges of 0.0445%. It now matches FYERS: FY25-26 ₹6,211 vs ₹6,214; FY26-27 ₹92,583 vs ₹92,770; FY24-25 including BankNifty ₹39,501 vs ₹39,716. FY26-27 net is ₹30.38L, the same as FYERS.
- **Trend lines:** my GIFT HMA 50/130 equal the app engine's lines on every bar (difference 0.000000). The trend matches at all 152 idea entries.
- **Stops:** my previous-stretch stop equals the engine's stop on 73 of its 77 first-cross trades. The other 4 are setups the engine armed before the lines crossed back.
- **No look-ahead:** the trend is read from the last closed candle, and the stop from bars before entry.
- **Stop exit price:** at the worst price in the breach candle, v1 still gives +₹45k / +₹17k / +₹42.3L. At the next candle's open, the results are unchanged.
- **Hand-traced from the raw files:** 27 Dec 2024 (−₹17.1k with the rule, +₹32.5k actual) and 6 Aug 2025 (−₹19.9k with the rule, −₹61.5k actual).
- **Fills vs candles:** 609 of 617 fills fall inside their 15m option candle. The exceptions are 6 BankNifty fills (no candles stored) and 2 within ₹1.5.
- **Limit:** the ₹50k-risk figures assume the option moves 0.5 × the GIFT stop distance (capped at 90% of premium). They are estimates; the your-lots figures are exact replays.

## GIFT trades outside NSE hours (checked 20 Dec 2026)
The replay checks the stop only on 09:15–15:15 candles, so every exit in it could actually have been placed.

Over 3 years, both brokers, 148 kept ideas:
- **Stop never hit while you held:** 119 ideas (including the ones where you exited first).
- **Hit during market hours:** 24.
- **Hit overnight and recovered by the open:** 4. All 4 were ignored; 3 of them hit later in market hours anyway.
- **Hit overnight and still broken at 09:15:** 1 (16 Jan 2026, exit 19 Jan 09:15). Exiting at the 09:15 open instead of that candle's close would have been ₹1.69L better.

The replay figures are therefore slightly conservative.

The stop level itself can come from a night-session GIFT low or high, because the previous stretch includes night candles, the same way the app computes it. That is still a known number when you enter.

## Theta-chop skip rule tested (20 Dec 2026)
Rule tested: skip an entry when both the traded option and the opposite option have HMA 130 ≤ SMA 50 on the last closed 15m bar. Tested on v1's 148 ideas at ₹50k risk. 21 ideas had too little contract history to compute HMA 130.

| Year | Theta-chop ideas | Their P&L (₹50k risk) | Effect of skipping them |
|---|---|---|---|
| FY24-25 | 6 | −₹0.71L | +₹0.71L |
| FY25-26 | 26 | −₹0.55L | +₹0.55L |
| FY26-27 | 24 | +₹6.35L | −₹6.35L |
| 3 years | 56 | +₹5.09L | **−₹5.09L** (v1 at ₹50k risk: +₹23.2L → +₹18.1L) |

Verdict: not adopted. The rule helps the two weak years only slightly and costs more in the trending year. It was also found on the same 2024–26 data, so it isn't out-of-sample evidence.

## Audit of the 80-trade Definition A strategy (20 Dec 2026)
Scripts: premiumtrader-backend/scripts/audit_naked_option_def_a.py and close_gaps_waterfall.py. Both reproduce their published numbers.

**v1 vs the 80-trade strategy at the same sizing:**

| Sizing | 80-trade (FY24-25 / FY25-26 / FY26-27) | v1 (same years) |
|---|---|---|
| Their formula, max(0.5×stop, 0.5×premium) | +₹10.1L (2.75 / 5.22 / 2.10) | +₹14.9L (−0.27 / 3.98 / 11.22) |
| Old formula, min(0.9×premium, 0.5×stop) | +₹9.3L (1.25 / 7.38 / 0.70) | +₹23.2L (−0.65 / 7.87 / 15.93) |

**What holds up:**
- No look-ahead.
- The theta-chop skip loses on the automated signals in all 3 years: 125 signals, −₹1.48L at 1 lot.
- The Pattern A/B gate is positive in all 3 years.
- Restricted to nearest-expiry ATM contracts, 35 trades still have a profit factor of 3.5.
- Results are stable for option stops from −30% to −60%.

**Concerns:**
- **"V1-A" is not v1.** It uses the first entry only and adds an HMA trail, a −50% stop and different sizing.
- **Profit is concentrated.** The top 5 of 80 trades make ₹94k of the ₹1.08L (1 lot); the other 75 are roughly break-even.
- **The opposite-option stop is barely used.** It is the exit on only 2 of 80 trades. The real exits are the GIFT opposite cross (52), the −50% stop (14) and the HMA trail (10).
- **The gates were chosen on the same data.** Without them, the 310 signals have a profit factor of 0.90.
- **Contract choice depends on which options are stored in the database.**
  - 42 of 80 trades are not ATM.
  - 11 of 80 are not the nearest expiry.
  - 64 of the 388 signals have no option data, 51 of them in 2024.

**Verdict:** paper-trade it as the app's automated layer, with the theta-chop skip. Don't treat it as better than v1.

## Mechanical v1 vs the 80-trade strategy, same sizing (20 Dec 2026)
Mechanical v1 takes your first fill of each v1 idea, in the same contract, with no adds and rule-based exits. Lot 65, charges ₹70 per lot plus ₹180 per trade, 148 ideas.

| Sizing | Strategy | PF | Net | Max DD | FY24-25 / FY25-26 / FY26-27 |
|---|---|---|---|---|---|
| max(½ stop, ½ premium) | 80-trade | **2.19** | +₹10.11L | **₹1.98L** | +2.75 / +5.22 / +2.10 |
| | Mech v1-A: GIFT stop + GIFT opposite cross | 1.12 | +₹2.56L | ₹5.44L | −2.03 / +2.63 / +1.97 |
| | Mech v1-B: 80-trade exits | 1.39 | +₹8.37L | ₹4.27L | −0.57 / +3.47 / +5.46 |
| | Mech v1-C: GIFT stop + 80-trade exits | 1.35 | +₹7.21L | ₹4.06L | −1.76 / +3.69 / +5.28 |
| min(0.9 × premium, ½ stop) | 80-trade | **1.64** | +₹9.27L | **₹2.91L** | +1.25 / +7.38 / +0.70 |
| | Mech v1-B | 1.55 | +₹16.96L | ₹5.82L | −1.25 / +6.21 / +12.00 |

**Conclusion:**
- With your discretion removed, v1 is worse than the 80-trade strategy on PF and drawdown under both sizings, and it loses in FY24-25.
- v1's lead comes from your scale-ins and exits.
- For automation, use the 80-trade strategy's rules.
