# Signal playbook from your orders — FY2026-27 (1 Apr – 18 Dec 2026)

This is built only from your own orders: 113 trades, grouped into 73 ideas (same day, same direction). The #4 + B backtest is not used here. Once all your years are in, it will be compared with #4 + B.

Every check below can be made at the moment of entry, from the GIFT NIFTY 15m chart:
- **GIFT trend**: HMA 50 above HMA 130 means up, below means down.
- **Strategy state**: whether the trend strategy has an open trade, and which way.
- **Strategy stop ("previous stretch")**: for a call, the lowest low of the previous stretch, i.e. the bars when HMA 50 was below HMA 130, before the latest cross up. For a put it is the highest high. It is never closer than 100 pts.

## 1. Which signals to trade and which to avoid

| # | Signal at entry | Ideas | Won | Your P&L | Decision |
|---|---|---|---|---|---|
| 1 | **Early turn.** GIFT trend is with you, the strategy has no open trade, and it fires the same way within 75 min | 2 | 2 | **+₹21.9L** | **TRADE**, full size |
| 2 | **Trend continuation.** GIFT trend is with you and the strategy has no open trade | 21 | 13 | **+₹20.2L** | **TRADE** |
| 3 | **With the open strategy trade** | 13 | 8 | +₹5.5L | **TRADE** |
| 4 | **Counter-trend.** Buying a CE while GIFT HMA 50 is below HMA 130, or a PE while it is above. No strategy stop can exist | 19 | 9 | −₹1.4L | **AVOID** |
| 5 | **Fading an open strategy trade** | 16 | 2 | **−₹11.1L** | **AVOID** |
| 6 | **Strategy stop more than 350 pts away**, so the move had already stretched. Includes 1 Apr (−₹3.87L) and 5 Oct | 2 | 0 | −₹4.4L | **AVOID** |

## 2. Stop-loss: where it sits and what to do when it breaks

| Rule | Detail |
|---|---|
| Where | The previous-stretch extreme on GIFT, at least 100 pts away. Across your ideas it was 113–235 pts for the middle half, typically 157 |
| When | GIFT trades through it during market hours: exit the whole position |
| After | No re-entry in the same direction that day, and no adding |
| This year's effect | It changed 3 of the 36 ideas taken: it saved ₹2.1L on 30 Nov (5 entries became 1) and ₹30k on 25 Nov. It cost ₹6.6L on 21 Oct, where a 09:30 spike went through the 100-pt stop before the move came. **Net −₹4.2L this year.** The stop is insurance against the 30-Nov-type day and the basis for sizing; it is not a source of profit |

## 3. Flipping a trade: priced on real option candles (do not use it as a rule yet)

How each flip was tested:
- **Entry:** when the GIFT stop breaks, buy the at-the-money option on the other side (a PE after a CE idea, a CE after a PE idea), same weekly expiry, at that 15m candle's close.
- **Stop:** GIFT goes back to your original entry level.
- **Target:** GIFT moves twice the stop distance the other way.
- **Otherwise:** exit after 2 more sessions, or at expiry.
- **Exit price:** the option's close in the 15m candle where GIFT reached the level. That candle can include moves just after the exact trigger.

The 15 flip contracts were fetched from GoCharting. All 24 flips are priced on their own option candles.

| Measure | GIFT points (previous version) | Real option prices |
|---|---|---|
| Flips after ideas that passed the filters | 18 | 18 |
| Won | 11 | **9** |
| At your lot sizes | +1,040 pts | +₹21.8L. Four large flips carry this: 7 Apr +₹12.1L, 29 Oct +₹7.1L, 8 Dec +₹5.8L, 17 Dec +₹6.2L |
| At ₹50k risk per idea | — | **+₹2.1L** |
| Effect on the plan at ₹50k risk | — | Profit goes from ₹13.6L to ₹15.7L, but **max drawdown goes from ₹0.93L to ₹2.90L** |

Why option prices give a worse answer than GIFT points:
- The flip is bought right after a fast move through the stop, when premiums are inflated.
- Time decay works against it while it waits.
- Five flips in a row lost between 13 and 23 Oct.

Whether GIFT's HMA trend had already turned to the flip side did not separate winners from losers: 7 flips there gave −₹2k at ₹50k risk; 11 flips where it hadn't gave +₹2.1L.

**Verdict from your orders: when the stop breaks, exit and stand aside. Don't flip.** Re-test it on your other years before deciding.

## 4. What would have happened over the year

| Plan | Ideas taken | Profit | Max drawdown | Worst idea | Profit ÷ drawdown |
|---|---|---|---|---|---|
| What you did | 73 | ₹30.6L | ₹8.0L | −₹3.87L | 3.8 |
| Your own lot sizes, with section 1 filters, the section 2 stop, no re-entry after the stop, at most 3 ideas a day, stop after 2 losing ideas | 36 | **₹43.3L** | **₹3.2L** | −₹2.21L | 13.4 |
| Same rules, sized at ₹50k of risk per idea | 36 | ₹13.6L | ₹0.93L | −₹52k | 14.6 |

All figures are in option rupees, from the real 15m candles of the contracts you traded. Flips are **not** included; adding them gives ₹65.1L with a ₹5.3L drawdown at your lots, or ₹15.7L with a ₹2.9L drawdown at ₹50k risk (section 3).

The rule-based plan won 22 of 36 ideas. By month, yours against the rules (your own lots):

| Month | You | Rules |
|---|---|---|
| Apr | −₹0.97L | −₹0.28L |
| Sep | +₹0.46L | +₹0.46L |
| Oct | +₹23.2L | +₹24.1L |
| Nov | +₹9.2L | +₹16.9L |
| Dec | −₹1.3L | +₹2.1L |

Where the gain comes from: the filters in section 1 remove 37 ideas that netted −₹16.9L. The stop on its own was slightly negative this year.

## 5. Making it scalable: size from risk, not from conviction

lots = risk budget ÷ (expected option drop to the stop × 65)

The expected option drop is about half the GIFT stop distance (an ATM delta of roughly 0.5), capped at 90% of the premium.

| Risk budget per idea | Profit (year) | Max drawdown | Worst idea | Largest position |
|---|---|---|---|---|
| ₹25,000 | ₹6.5L | ₹0.46L | −₹26k | 27 lots |
| ₹50,000 | ₹13.6L | ₹0.93L | −₹52k | 54 lots |
| ₹1,00,000 | ₹27.3L | ₹1.86L | −₹1.03L | 109 lots |
| ₹2,00,000 | ₹55.8L | ₹3.73L | −₹2.09L | 218 lots |

Results scale roughly in line with the budget. Above 27 lots, an order must be split, because NIFTY's freeze quantity is 1,755 units per order.

What is mechanical and what is still yours:

| Part | Mechanical (can be automated) | Still your judgement |
|---|---|---|
| Direction filter (GIFT trend, strategy state) | ✔ | |
| Stop, exit on break, no re-entry, daily cap | ✔ | |
| Size from the risk budget | ✔ | |
| Exit at the stop (no flip) | ✔ | |
| Exact entry moment (early turn, trend continuation) | | ✔ Your read. Your next orderbook files will show whether it can be defined as a rule |

## 6. Limits of this report

- One year only: there were no orders between 8 Apr and 29 Sep.
- Stop levels are defined on GIFT, because that is where the strategy defines them. Every P&L figure is in option prices.
- Each flip uses the at-the-money strike at the moment of the break. After 15 Dec, NIFTY spot was estimated as GIFT minus 60 points.
- The rule thresholds (75 min, 350 pts, 3 ideas a day) are set from this year. They must hold in your other years before they are locked.
- The ₹50k-budget lots are estimated from GIFT distance × 0.5. Real fills would differ slightly.

## 7. The 4 Nov setup (first-cross pullback): every signal, 1 Apr – 18 Dec 2026

The setup: on GIFT 15m the fast line (HMA 50) crosses the slow line (HMA 130); price pulls back to the fast line; enter on that first touch.
Each signal is priced on the at-the-money option of the next weekly expiry. Entry is the option's close in the signal candle; exit is its close in the candle where the app's strategy exits.
Size is ₹50k of risk per signal. Status: TOOK = you had an idea the same way within 75 min before the signal and its exit; MISSED = not taken on a day you were trading; break = 8 Apr – 29 Sep, when there were no orders.

| Signal | Side | Option | Status | App exit | Option in → out | Lots | P&L at ₹50k risk | Your idea(s) |
|---|---|---|---|---|---|---|---|---|
| 2026-04-01 12:00 | short | 2640722850PE | MISSED | target | 275.6 → 710.0 | 12 | ₹338,001 |  |
| 2026-04-03 10:00 | long | 2640722650CE | MISSED | target | 298.8 → 293.4 | 3 | ₹-1,198 |  |
| 2026-04-27 09:15 | long | 26APR24050CE | break | expiry exit | 124.7 → 0.1 | 7 | ₹-56,737 |  |
| 2026-05-01 15:00 | long | 2650524150CE | break | reversal | 145.1 → 119.4 | 5 | ₹-8,469 |  |
| 2026-05-04 14:15 | short | 2650524100PE | break | expiry exit | 87.2 → 67.0 | 12 | ₹-15,820 |  |
| 2026-05-06 13:15 | short | 2651224100PE | break | stop | 184.2 → 82.4 | 8 | ₹-53,049 |  |
| 2026-05-13 09:30 | long | 2651923300CE | break | expiry exit | 266.5 → 318.6 | 14 | ₹46,888 |  |
| 2026-05-21 13:30 | short | 26MAY23700PE | break | stop | 188.9 → 24.1 | 5 | ₹-53,639 |  |
| 2026-06-08 13:15 | long | 2660923200CE | break | expiry exit | 126.4 → 42.0 | 8 | ₹-43,988 |  |
| 2026-06-10 12:30 | long | 2661623350CE | break | stop | 177.9 → 77.3 | 4 | ₹-26,260 |  |
| 2026-06-11 13:30 | long | 2661623200CE | break | target | 173.6 → 273.7 | 7 | ₹45,303 |  |
| 2026-06-12 09:45 | long | 2661623350CE | break | reversal | 148.3 → 155.5 | 5 | ₹2,208 |  |
| 2026-06-12 13:15 | short | 2661623400PE | break | stop | 123.2 → 84.2 | 9 | ₹-22,983 |  |
| 2026-06-26 15:00 | short | 26JUN24050PE | break | target | 83.5 → 125.8 | 10 | ₹27,318 |  |
| 2026-07-01 13:30 | long | 2670724050CE | break | expiry exit | 152.8 → 348.6 | 12 | ₹152,307 |  |
| 2026-07-09 09:15 | long | 2671424000CE | break | target | 166.3 → 246.9 | 10 | ₹52,121 |  |
| 2026-07-17 13:15 | long | 2672124250CE | break | expiry exit | 107.8 → 0.1 | 9 | ₹-63,074 |  |
| 2026-07-29 09:30 | short | 2680424200PE | break | reversal | 131.6 → 86.4 | 7 | ₹-20,687 |  |
| 2026-07-30 14:00 | long | 2680424250CE | break | expiry exit | 112.0 → 363.2 | 13 | ₹211,769 |  |
| 2026-08-10 10:15 | short | 2681124600PE | break | expiry exit | 85.0 → 128.1 | 14 | ₹38,944 |  |
| 2026-08-27 12:30 | short | 2690124150PE | break | target | 61.0 → 148.8 | 14 | ₹79,694 |  |
| 2026-09-03 09:15 | long | 2690824000CE | break | stop | 121.8 → 22.6 | 9 | ₹-58,093 |  |
| 2026-09-17 11:00 | long | 2692223200CE | break | target | 147.9 → 230.1 | 8 | ₹42,482 |  |
| 2026-09-23 09:15 | long | 26SEP23350CE | break | stop | 142.8 → 74.3 | 12 | ₹-53,555 |  |
| 2026-10-05 09:15 | long | 26O0622550CE | TOOK | expiry exit | 124.7 → 226.7 | 6 | ₹39,577 | ₹127,566 |
| 2026-10-14 09:15 | short | 26O1922700PE | TOOK | stop | 154.0 → 64.8 | 14 | ₹-81,348 | ₹-20,102 |
| 2026-10-26 09:45 | long | 26OCT22650CE | TOOK | expiry exit | 165.3 → 99.8 | 10 | ₹-42,780 | ₹642,171 |
| 2026-10-29 12:45 | long | 26N0322850CE | TOOK | target | 138.4 → 762.9 | 6 | ₹243,048 | ₹481,000 |
| 2026-11-04 12:15 | long | 26N0923800CE | TOOK | target | 179.3 → 994.5 | 4 | ₹211,513 | ₹1,500,019 |
| 2026-11-18 09:15 | short | 26NOV25300PE | MISSED | target | 190.5 → 216.8 | 7 | ₹11,756 |  |
| 2026-11-20 09:45 | short | 26NOV25500PE | MISSED | stop | 135.8 → 77.4 | 13 | ₹-49,524 |  |
| 2026-11-25 12:30 | long | 26D0125750CE | TOOK | reversal | 266.7 → 296.6 | 5 | ₹9,494 | ₹32,158 |
| 2026-11-26 10:15 | short | 26D0125900PE | TOOK | reversal | 194.8 → 82.9 | 12 | ₹-87,470 | ₹-404,940 |
| 2026-11-30 14:30 | long | 26D0125900CE | TOOK | expiry exit | 135.6 → 0.1 | 6 | ₹-52,891 | ₹68,560 |
| 2026-12-08 12:00 | long | 26D1526050CE | TOOK | stop | 243.3 → 159.8 | 6 | ₹-32,769 | ₹-36,886 |
| 2026-12-15 09:30 | long | 26D2225900CE | TOOK | reversal | 233.1 → 228.7 | 12 | ₹-3,745 | ₹-221,371 |
| 2026-12-15 12:15 | short | 26D2225950PE | TOOK | target | 194.0 → 414.9 | 7 | ₹100,154 | ₹-103,473 |

## 8. The opposite-option check (your setup, 15m)

**Opposite option** = the other type, one strike nearer the money: buying a 23750 CE means watching the 23800 PE; buying a 23100 PE means watching the 23050 CE.

This is checked on the last closed 15m candle before entry. "Falling" means the HMA 50 is lower than it was 4 candles (1 hour) earlier.

| Opposite option at your entry | Ideas | Won | Your P&L | Ideas that also pass the playbook (won, P&L) |
|---|---|---|---|---|
| **HMA 50 falling, and the option bounced above it** (the 4 Nov setup) | **18** | **11** | **+₹26.6L** | **10 ideas, 8 won, +₹29.0L** |
| HMA 50 falling, option below it | 30 | 13 | +₹6.6L | 16 ideas, 10 won, +₹16.1L |
| HMA 50 rising, option above it (your side is weakening) | 18 | 6 | **−₹2.3L** | 6 ideas, 2 won, −₹0.3L |
| HMA 50 rising, option below it | 7 | 4 | −₹0.3L | 4 ideas, 3 won, +₹2.6L |

"Opposite option below its HMA 50" on its own does **not** separate winners from losers: 37 ideas made +₹6.4L, against +₹24.3L for the 36 ideas above it.

The edge is the **opposite option bouncing up into a falling HMA 50**. That bounce is the pullback in your own option.

On 4 Nov at 11:45 the 23800 PE closed at 213, above its HMA 50 of 141. That HMA 50 had fallen from 145 to 141 over the previous hour.

### The exact 4 Nov setup: first-cross signal plus the opposite option bouncing into a falling HMA 50

| Signal | Side | Status | App exit | P&L at ₹50k risk | Your result |
|---|---|---|---|---|---|
| 10 Jun 12:30 | long | missed (break) | stop | −₹26k | — |
| 1 Jul 13:30 | long | missed (break) | expiry exit | +₹1.52L | — |
| 29 Jul 09:30 | short | missed (break) | reversal | −₹21k | — |
| 29 Oct 12:45 | long | taken | target | +₹2.43L | +₹4.81L |
| 4 Nov 12:15 | long | taken | target | +₹2.12L | +₹15.0L |
| 30 Nov 14:30 | long | taken | expiry exit | −₹53k | +₹0.69L |
| 15 Dec 12:15 | short | taken | target | +₹1.00L | −₹1.03L (you bought the PE at 11:04, 70 min early) |

Notes on this table:
- For 4 Nov the opposite option is your own 23800 PE. The signal's own opposite strike (23850 PE) started trading too recently to have an HMA 50 slope.
- 20 Nov (short, missed, −₹50k) can't be judged: its opposite option has too little history.
- Out of all 37 first-cross signals, the ones with the bounce averaged +₹66k each at ₹50k risk (6 signals, +₹3.96L). The 19 with the opposite option below a falling HMA 50 averaged +₹3k each. The samples are small.

## 9. The year rerun with the opposite-option rule (option prices, same stops)

| Plan | Ideas | Won | Profit | Max drawdown | Worst idea |
|---|---|---|---|---|---|
| What you actually did | 73 | 34 | +₹30.6L | ₹7.97L | −₹4.05L |
| Playbook, your lots | 36 | 22 | +₹43.3L | ₹3.24L | −₹2.21L |
| **Playbook + opposite-option bounce, your lots** | **10** | **7** | **+₹24.6L** | **₹0.50L** | **−₹0.50L** |
| Playbook; full size on a bounce, half size otherwise (your lots) | 36 | 22 | +₹33.9L | ₹1.62L | −₹1.11L |
| Playbook, ₹50k risk | 36 | 21 | +₹13.6L | ₹0.93L | −₹0.52L |
| Playbook + bounce, ₹50k risk | 10 | 7 | +₹4.75L | ₹0.15L | −₹0.15L |
| Playbook; full/half size, ₹50k risk | 36 | 21 | +₹9.2L | ₹0.46L | −₹0.26L |

As a hard filter the bounce rule removes 26 ideas worth +₹18.8L, including 26 Oct (+₹6.9L), 7 Oct (+₹4.6L), 12 Oct and 19 Oct (+₹3.1L each).
4 Nov alone is ₹15.0L of the filtered ₹24.6L. The rule was found on this same year, so it needs the next year's orders to confirm it.

## 10. The 37 first-cross signals with the full/half/skip sizing (₹50k risk = full)

The opposite option is read on the last closed 15m candle before the **signal** (not before your entry).

| Plan | Traded | Won | Profit | Max drawdown | Worst |
|---|---|---|---|---|---|
| Flat ₹50k on all 37 | 37 | 17 | +₹8.2L | ₹2.17L | −₹87k |
| Full on bounce, skip if opp above a rising HMA 50, half otherwise | 32 | 13 | +₹3.3L | ₹1.34L | −₹53k |
| Full on bounce, half otherwise (no skip) | 37 | 17 | +₹6.2L | ₹1.34L | −₹53k |
| Bounce only | 6 | 3 | +₹4.0L | ₹0.53L | −₹53k |
| 31 playbook signals, flat ₹50k | 31 | 15 | +₹6.6L | ₹1.87L | −₹87k |
| 31 playbook signals, full/half (no skip) | 31 | 15 | +₹5.7L | ₹0.97L | −₹44k |

Each signal grouped by what the opposite option was doing:

| Opposite option at the signal | Signals | Won | Flat ₹50k P&L |
|---|---|---|---|
| HMA 50 falling, bounced above it | 6 | 3 | +₹3.96L |
| HMA 50 falling, below it | 19 | 9 | +₹0.53L |
| HMA 50 rising, above it | 5 | 4 | +₹5.67L |
| HMA 50 rising, below it | 7 | 1 | −₹1.91L |

The skip rule fails on the signals. The "rising, above" group won 4 of 5, including 1 Apr (+₹3.4L) and 4 Nov (+₹2.1L).

4 Nov: at your 11:51 entry the 23800 PE's HMA 50 was falling (144.6 → 140.6). By the signal at 12:15 it had turned up (140.8 → 145.1), so the same chart reads differently 24 minutes apart.
