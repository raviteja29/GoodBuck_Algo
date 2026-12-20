# Action plan from the FY2026-27 orderbook (1 Apr – 18 Dec 2026)

Basis:
- 113 trades grouped into 73 trade ideas.
- Result: +₹30.6L after estimated charges, with a ₹8.0L drawdown.
- "Strategy" means the HMA 50/130 trend-catching signal on GIFT NIFTY.
- "Stop" means the previous 15m GIFT swing plus 10 points.
- The rupee figures overlap, so don't add them up.

## A. Do immediately (before the next trade)

| # | Action | Evidence from this year | How to do it |
|---|---|---|---|
| 1 | Put a stop on every trade, at the previous 15m GIFT swing ± 10 pts | Only 8 stop orders in 9 months, all cancelled or rejected. In 13 losing ideas GIFT broke the stop swing while you held: −₹20.6L, over half of all losses on losing ideas | Before entering, note the GIFT level. Place an SL-limit or GTT on the option at the price it would be at when GIFT reaches that level |
| 2 | If the swing breaks within 2 candles, exit. No re-entry in that direction the same day, and no adding | In 11 of those 13 ideas the swing broke within 30 min. Staying past the break cost ₹6.1L more. 30 Nov: 4 re-entries, −₹1.8L. 15 Dec: 51 lots added on top of 66 | A hard rule. The re-entry ban applies only to that day |
| 3 | Never trade against a trade the strategy is holding | 14 ideas: 2 small wins, none ran 2× the stop distance, −₹8.7L | Check the strategy's open trade (Live screen) before every order |
| 4 | Set lots from the stop distance, not from conviction | 42–68 lots on four wrong ideas: −₹8.9L. Hitting the stop at your sizes cost ₹1.0L per idea typically, up to ₹4.4L | lots = risk budget per idea ÷ (option drop to the stop × 65). You choose the budget |
| 5 | Skip entries where GIFT has already run 300+ points from its last swing | 9 ideas, none ran 2× the stop distance, −₹3.9L. 1 Apr: calls bought after a 544-pt rally, −₹3.87L | Measure from the last swing before entering. No nearby swing means no trade |
| 6 | Daily cap: at most 3 ideas a day; stop after 2 losing ideas | 4th+ trade of the day: −₹2.1L. Worst days: 15 Dec −₹4.0L, 1 Apr −₹3.9L, 26 Nov −₹3.6L | A hard rule |
| 7 | No new entries at or after 14:00 | 0 of 4 won, −₹3.1L (small sample) | A hard rule until other years say otherwise |
| 8 | App: switch Settings from Live to Paper before turning on the Phase-1 package | The server has `live: true`, i.e. real orders | Settings → Trading → Paper |
| 9 | App: raise max lots to at least 4 per unit; set the daily loss limit to match your risk budget | maxLots 2 refuses every 3+1-lot package | Settings → Trading |

## B. Keep doing (this is where the money came from)

| What | Evidence |
|---|---|
| Entering in the GIFT trend direction while the strategy has no open trade | 22 ideas, 13 won, +₹16.3L |
| Catching the turn before the strategy fires, with the GIFT trend on your side | 26 Oct +₹6.9L, 4 Nov +₹15.0L. 4 ideas within 75 min of the signal: +₹19.5L |
| Entering near the start of the move (GIFT less than 100 pts from its last extreme) | 22 ideas, +₹15.7L |
| Entering before noon | 11:00–11:59 entries: +₹24.2L |
| Holding winners for hours or overnight | 7–8 Oct, 28–30 Oct, 4–5 Nov, 3–4 Dec |

## C. Changes to make (next 2–4 weeks)

| # | Change | Why | Where |
|---|---|---|---|
| 1 | Trail winners: once a trade has moved 2× its stop distance, move the stop to each new 15m GIFT swing instead of booking | On the 5 best calls you banked ₹23.4L; trailing would have given ₹65.6L. Across all 73 ideas: ₹38.1L against ₹30.6L | Your process. Re-check on the other years before locking |
| 2 | Pre-trade panel in the app: open strategy trade, GIFT trend, stop level, how far GIFT has run, suggested lots for your risk budget | Rules 1–5 in A need these numbers at the moment of the order | App, Live screen (new feature) |
| 3 | Resting exchange stops (SL-limit or GTT) for app-placed trades | Stops are currently watched by software only; Zerodha doesn't allow SL-M on options | App, step 3 of Phase-1 |
| 4 | Put the Phase-1 package into a paper burn-in | Built and verified (46/46 trades identical to the audit, 161 tests pass), not yet committed or deployed | Commit to trading_service, merge to main (with PR #100) |
| 5 | Decide Strat1's Short-Between filter | The ₹10.36L backtest assumes it's on; it helped in 2 of 3 years | Strategy settings |
| 6 | Save expiry-day candles in the option archive | The archive stops each contract the day before expiry, so 15 Dec had to come from GoCharting | App, option archive |
| 7 | Reversal trades (OppSBTW / OppSL) | About ₹40k in 2025–26 backtest; not in the app | App, later |
| 8 | Trade journal: planned stop and size recorded at entry | Needed to check rules 1–4 in A are followed | App or spreadsheet |

## D. Check against your other years before locking

| Rule | What to confirm |
|---|---|
| Never fade a live strategy trade | Fading loses in other years too |
| Exit when the swing breaks within 2 candles | Early breaks are just as reliably "wrong" |
| Skip 300+ pt runs | The threshold holds |
| No entries at or after 14:00 | Enough trades to say so (only 4 this year) |
| Trail winners to GIFT swings | Beats your own exits over several years |
| Hard stop alone | This year it roughly broke even, because on 26 Oct GIFT dipped through the swing and recovered (+₹5.4L would have been about +₹24k). It needs rules 2–6 in A alongside it |

## Decisions needed from you

1. The risk budget per idea in ₹, for rule A4.
2. Whether to commit the Phase-1 package and merge it to main for the paper burn-in.
3. Short-Between filter: on or off.
4. Whether to build the pre-trade panel (C2).
