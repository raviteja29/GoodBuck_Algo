# FY25-26 orderbook review (NIFTY options only)

Source: the FYERS orderbook for 1 Apr 2025 – 31 Mar 2026, which has 82 executed fills. BankNifty is excluded (2 trades, −₹4.7k).
The NIFTY trades are 32 naked option buys, grouped into 27 ideas (same day, same direction), on 26 days between 11 Apr – 8 May and 3 Jul – 7 Aug 2025. There were no spreads and no option selling.
Result: −₹54.0k net on NIFTY. FYERS' own report, including BankNifty, shows −₹53.5k gross and −₹59.8k net.
Every P&L figure uses real 15-minute option candles. Lot size is 75.

## 1. Did last year's rules hold? (they were written on FY26-27; this year is out of sample)

| Rule from the FY26-27 playbook | FY25-26 result | Verdict |
|---|---|---|
| Trade only with the GIFT HMA 50/130 trend, with the stop at the previous-stretch extreme (min 100, max 350) | 12 ideas, 6 won, **+₹41.7k**, max drawdown ₹35k (actual: −₹54.0k, drawdown ₹1.13L) | **Holds** |
| GIFT and your option chart agree | 10 trades, +₹42.7k. Every other combination lost: −₹96.7k | **Holds** |
| Counter-trend while the strategy is flat loses | 7 ideas, 1 won, **−₹1.39L** | **Holds: the biggest leak again** |
| Exit at the stop; no re-entry the same day after the stop | 6 Aug: −₹61.5k actual, −₹19.9k with the rule | **Holds** |
| Opposite option bouncing into a falling HMA 50 = best setup | Ideas: 9 bounces, 4 won, +₹7k. Playbook ideas with a bounce: 3, 1 won, −₹12k. Signals: 11 bounces, 1 won, −₹3.7L | **Fails. Drop it** |
| Full size on a bounce, half otherwise | Your ideas: +₹6.8k vs +₹41.7k flat. Signals: −₹1.69L vs +₹0.84L flat | **Fails. Drop it** |

## 2. Your ideas by what the strategy was doing

| Strategy state | GIFT trend | Ideas | Won | Your P&L | With the rules |
|---|---|---|---|---|---|
| Flat | **against** | 7 | 1 | **−₹1,38,930** | skipped |
| Flat | with | 9 | 5 | +₹23,407 | +₹60,777 |
| With the open trade | with | 4 | 2 | −₹3,152 | −₹19,108 |
| With the open trade | against (the cross had just turned) | 2 | 2 | +₹45,219 | skipped |
| Against the open trade | against (early turn) | 4 | 3 | +₹37,989 | skipped |
| Against the open trade | with | 1 | 0 | −₹18,579 | skipped |

## 3. Every idea

| Day | Time | View | Option | Opposite option | Playbook | Your P&L | With rules | Why skipped / what changed |
|---|---|---|---|---|---|---|---|---|
| 2025-04-11 | 09:19 | short | 22800 PE | bounce | skip | ₹474 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-04-15 | 09:15 | short | 22700 PE | fall-below | skip | ₹-18,579 | ₹0 | against the open strategy trade |
| 2025-04-16 | 09:24 | short | 23400 PE | fall-below | pass | ₹11,856 | ₹11,856 | kept as traded |
| 2025-04-17 | 09:21 | long | 23200 CE | rise-below | skip | ₹43,495 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-04-25 | 13:18 | short | 24100 PE | bounce | skip | ₹4,158 | ₹0 | stop 623 pts away (>350) |
| 2025-04-28 | 10:00 | short | 24400 PE | bounce | skip | ₹-6,647 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-04-29 | 13:21 | short | 24500 PE | fall-below | skip | ₹4,284 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-04-30 | 09:30 | short | 24500 PE | fall-below | pass | ₹4,180 | ₹4,180 | kept as traded |
| 2025-05-02 | 13:30 | short | 24600 PE | fall-below | skip | ₹737 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-05-07 | 09:25 | short | 24600 PE | bounce | pass | ₹-222 | ₹-4,448 | stopped 05-07 09:30 @ 223.95 |
| 2025-05-08 | 10:04 | short | 24600 PE | fall-below | skip | ₹-10,527 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-05-08 | 13:21 | long | 24150 CE | bounce | pass | ₹-18,966 | ₹-30,696 | stopped 05-08 14:45 @ 134.9 |
| 2025-07-03 | 09:20 | short | 25700 PE | bounce | skip | ₹44,745 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-07-08 | 12:23 | short | 25700 PE | fall-below | skip | ₹-15,309 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-07-09 | 09:30 | long | 25300 CE | fall-below | skip | ₹-78,141 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-07-17 | 09:22 | long | 25000 CE | fall-below | pass | ₹-17 | ₹-17 | kept as traded |
| 2025-07-22 | 09:16 | short | 25300 PE | bounce | pass | ₹6,986 | ₹6,986 | kept as traded |
| 2025-07-23 | 10:22 | long | 25000 CE | fall-below | pass | ₹5,833 | ₹5,833 | kept as traded |
| 2025-07-24 | 09:46 | short | 25300 PE | rise-below | pass | ₹34,585 | ₹34,585 | kept as traded |
| 2025-07-25 | 09:25 | long | 24850 CE | rise-below | pass | ₹-237 | ₹-237 | kept as traded |
| 2025-07-28 | 10:35 | long | 24850 CE | fall-below | pass | ₹-14,262 | ₹-14,262 | kept as traded |
| 2025-07-30 | 09:52 | long | 24850 CE | fall-below | skip | ₹178 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-07-31 | 09:15 | long | 24600 CE | rise-above | pass | ₹47,824 | ₹47,824 | kept as traded |
| 2025-08-01 | 09:15 | long | 24600 CE | bounce | skip | ₹-7,836 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-08-05 | 09:31 | long | 24600 CE | bounce | skip | ₹-15,258 | ₹0 | against GIFT trend (no strategy stop exists) |
| 2025-08-06 | 09:41 | long | 24600 CE | fall-below | pass | ₹-61,462 | ₹-19,934 | stopped 08-06 10:45 @ 65.95; re-entry after stop dropped |
| 2025-08-07 | 09:52 | short | 24500 PE | fall-below | skip | ₹-15,917 | ₹0 | against GIFT trend (no strategy stop exists) |

## 4. The strategy's 40 first-cross signals (ATM option of the next expiry, ₹50k risk, the app's exits)

| Set | Signals | Won | P&L | Max drawdown |
|---|---|---|---|---|
| All 40 | 40 | 11 | −₹2.00L | ₹5.55L |
| Playbook (stop ≤350, before 14:00) | 30 | 10 | +₹0.84L | ₹5.05L |
| Opposite-option bounce only | 11 | 1 | −₹3.71L | ₹3.71L |

FY25-26 was a choppy year for the signal on its own: 11 of 40 won. The rules made money on your ideas mainly by cutting the counter-trend trades, not because every signal pays.

In your two trading windows there were 8 signals. 4 were taken, and 4 were missed: 11 Apr long +₹84k, 29 Apr long −₹14k, 30 Apr long −₹18k, 1 May long −₹19k.
There were no first-cross signals at all between 3 Jul and 7 Aug, the window where you placed 15 ideas.

| Signal | Side | Option | Opposite option | Playbook | Status | App exit | Option in → out | Lots | P&L |
|---|---|---|---|---|---|---|---|---|---|
| 2025-04-03 13:45 | long | 2540923250CE | rise-above | pass | idle | stop | 163.4 → 37.4 | 4 | ₹-37,909 |
| 2025-04-10 12:30 | short | 2541722400PE | bounce | pass | TOOK | reversal | 278.0 → 79.8 | 11 | ₹-163,731 |
| 2025-04-11 13:30 | long | 2541722900CE | bounce | pass | MISSED | reversal | 226.5 → 413.1 | 6 | ₹83,636 |
| 2025-04-16 09:15 | short | 2541723350PE | fall-below | pass | TOOK | stop | 89.5 → 34.9 | 8 | ₹-32,824 |
| 2025-04-29 09:30 | long | 2543024300CE | bounce | pass | MISSED | reversal | 104.7 → 78.0 | 7 | ₹-14,087 |
| 2025-04-29 14:15 | short | 2543024350PE | rise-below | fail | TOOK | reversal | 68.8 → 8.1 | 11 | ₹-50,154 |
| 2025-04-30 14:30 | long | 2550824350CE | rise-above | fail | MISSED | stop | 234.3 → 210.8 | 10 | ₹-17,985 |
| 2025-05-01 09:45 | long | 2550824250CE | rise-above | pass | MISSED | reversal | 275.0 → 250.4 | 10 | ₹-18,785 |
| 2025-05-02 14:45 | short | 2550824350PE | fall-below | fail | TOOK | reversal | 158.8 → 61.9 | 4 | ₹-29,159 |
| 2025-05-07 13:00 | long | 2550824350CE | fall-below | pass | TOOK | expiry exit | 61.0 → 0.1 | 12 | ₹-54,966 |
| 2025-05-09 10:00 | long | 2551524050CE | rise-above | pass | idle | target | 257.6 → 560.4 | 5 | ₹113,167 |
| 2025-05-14 14:30 | short | 2551524650PE | fall-below | fail | idle | stop | 110.4 → 73.5 | 9 | ₹-25,014 |
| 2025-05-16 09:15 | long | 2552225050CE | fall-below | fail | idle | reversal | 190.0 → 94.5 | 3 | ₹-21,590 |
| 2025-05-20 10:45 | short | 2552224950PE | fall-below | pass | idle | expiry exit | 133.8 → 340.5 | 13 | ₹200,943 |
| 2025-06-03 09:15 | long | 2560524650CE | fall-below | pass | idle | target | 228.2 → 265.6 | 6 | ₹16,608 |
| 2025-06-04 10:30 | long | 2560524600CE | fall-below | pass | idle | target | 91.6 → 287.8 | 13 | ₹190,789 |
| 2025-06-06 10:00 | short | 2561224750PE | fall-below | pass | idle | stop | 159.4 → 109.2 | 8 | ₹-30,319 |
| 2025-07-02 14:45 | short | 2570325450PE | fall-below | fail | TOOK | expiry exit | 71.0 → 44.7 | 10 | ₹-19,836 |
| 2025-08-08 09:15 | short | 2581424500PE | rise-above | pass | idle | stop | 116.5 → 31.7 | 12 | ₹-76,442 |
| 2025-08-12 12:15 | long | 2581424600CE | bounce | pass | idle | expiry exit | 101.5 → 31.2 | 10 | ₹-52,830 |
| 2025-08-25 09:30 | long | 25AUG24950CE | rise-below | pass | idle | stop | 109.8 → 29.9 | 12 | ₹-72,118 |
| 2025-09-05 13:15 | short | 2590924700PE | bounce | pass | idle | stop | 86.0 → 20.0 | 8 | ₹-39,651 |
| 2025-09-22 09:15 | short | 2592325300PE | rise-above | pass | idle | expiry exit | 56.2 → 130.2 | 13 | ₹71,815 |
| 2025-10-01 09:15 | long | 25O0724650CE | fall-below | pass | idle | target | 137.3 → 240.3 | 7 | ₹53,832 |
| 2025-10-06 14:15 | long | 25O0725050CE | bounce | fail | idle | expiry exit | 70.6 → 58.1 | 10 | ₹-9,462 |
| 2025-10-14 13:45 | short | 25O2025100PE | fall-below | pass | idle | stop | 119.8 → 50.6 | 7 | ₹-36,409 |
| 2025-10-21 13:30 | long | 25OCT25850CE | bounce | pass | idle | stop | 189.0 → 189.0 | 9 | ₹-264 |
| 2025-10-24 12:00 | short | 25OCT25850PE | fall-below | fail | idle | reversal | 73.8 → 44.8 | 10 | ₹-21,824 |
| 2025-10-28 10:45 | long | 25N0425850CE | rise-above | pass | idle | stop | 241.6 → 1.1 | 9 | ₹-162,443 |
| 2025-11-11 09:15 | long | 25N1825550CE | bounce | pass | idle | stop | 192.0 → 192.0 | 12 | ₹-341 |
| 2025-11-14 09:30 | short | 25N1825850PE | fall-below | pass | idle | expiry exit | 103.0 → 0.1 | 8 | ₹-61,839 |
| 2025-12-02 12:15 | short | 25D0926050PE | fall-below | pass | idle | target | 110.6 → 171.2 | 7 | ₹31,626 |
| 2026-02-03 14:45 | short | 2621025800PE | rise-below | fail | idle | reversal | 186.9 → 191.4 | 4 | ₹1,039 |
| 2026-02-04 10:30 | long | 2621025750CE | rise-above | pass | idle | stop | 171.1 → 108.0 | 13 | ₹-53,498 |
| 2026-02-10 09:15 | long | 2621725900CE | bounce | pass | idle | reversal | 174.0 → 96.0 | 15 | ₹-76,283 |
| 2026-02-12 12:45 | short | 2621725850PE | fall-below | pass | idle | target | 93.2 → 326.9 | 15 | ₹227,251 |
| 2026-02-18 09:15 | long | 26FEB25750CE | bounce | pass | idle | stop | 130.1 → 90.4 | 15 | ₹-38,869 |
| 2026-02-23 09:15 | long | 26FEB25750CE | bounce | pass | idle | stop | 111.8 → 10.0 | 9 | ₹-59,602 |
| 2026-03-12 14:30 | long | 2631723650CE | fall-below | fail | idle | stop | 276.0 → 151.7 | 11 | ₹-89,137 |
| 2026-03-31 12:00 | long | 2640722400CE | None | pass | idle | target | 396.2 → 669.9 | 10 | ₹177,115 |
