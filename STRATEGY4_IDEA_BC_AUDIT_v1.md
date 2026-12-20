# Refined Strategy #4 + Idea B/C — 2-Year Audit & Production Rulebook

## 1. Executive Summary

This document captures the 2-year bar-by-bar options backtest (`2024-12-16` to `2026-12-01`, `Lot = 65`) evaluated against:
- **`125,762` real GoCharting `15m` option candles** across `274` NSE NIFTY weekly option contracts (`gocharting_option_bars` in `premiumtrader-backend/data/render.db`)
- **`98` trading-hours Layer 1 setups** (`option_trades_300w`)
- **`63,259` `15m` GIFT NIFTY candles** (`token = 291849`) & **`18,453` `15m` NIFTY 50 candles** (`token = 256265`)

Reproduce every number in this report at any time with:

```bash
python3 premiumtrader-backend/scripts/audit_strategy4_idea_bc.py
```

### Strategy Progression (`Fixed 1 Unit ≈ ₹2.05L–₹2.20L Capital, Zero Compounding`)

| Stage | Trades | Win Rate | 2-Year Net Profit | Out-of-Sample (`Dec 2024 – Aug 2026`, `20.5` mos) | Profit Factor | Max Drawdown | Return / DD | Smoothness (`R²`) |
|---|---:|---:|---:|---|---:|---:|---:|---:|
| **0. Original Strategy #4** *(`3×` `300w` Spread + `1×` `Opp` Buy on `DTE >= 4`, flat exit @ Fib)* | 41 | 75.6% | `+₹6,39,688` | `+₹4,63,028` (`PF 4.42`) | 5.73 | `₹27,930` | `22.9×` | `0.945` |
| **1. `+` Split-Exit** *(Trail `Opp` Buy on `Opp HMA 50` support past Fib target)* | 41 | 75.6% | `+₹6,68,109` | `+₹4,79,885` (`PF 4.55`) | 5.94 | `₹27,930` | `23.9×` | `0.941` |
| **2. Refined Strategy #4** *(`+` `Short-Between` Opposite Long & `SL-Break` Opposite Buy @ `HMA 50` Support)* | 54 | **75.9%** | `+₹7,01,158` | `+₹5,12,684` (`PF 4.51`) | 5.65 | `₹27,930` | `25.1×` | `0.935` |
| **3. Phase-1 Recommended: Refined #4 `+` Idea B** *(Mid-Trend `+1` `Opp` Pyramid on `HMA 50` Support Pullback)* | **54** | **74.1%** | **`+₹8,77,903`** | **`+₹5,84,844` (`PF 5.00`)** | **6.81** | **`₹27,930`** | **`31.4×`** | `0.897` |
| **4. Full Idea B `+` Idea C** *(`+` Broken-Leg Short `< SMA 50` on Reversal Trades — Phase 2 Optional)* | 54 | 74.1% | `+₹9,01,553` | `+₹6,06,567` (`PF 5.10`) | 6.89 | `₹27,930` | `32.3×` | `0.907` |

> **Phase-1 Production Verdict:** Deploy **Stage 3 (Refined Strategy #4 + Idea B)** first. It captures **`97.4%` of the profit (`+₹8,77,903`, `OOS PF 5.00`)** without adding the extra reversal short-leg order management of Idea C (`+₹23.6k` gross over 2 years before hedge-wing cost).

---

## 2. Structural Foundation (`SMA 50` Chop Ceiling vs `HMA 50 / 130` Trend Support)

Empirical verification across all `274` weekly option contracts (`125,762` `15m` bars):

1. **`SMA 50` as 2-Day Theta Ceiling in Chop:**
   - On `15m` option charts, `50` bars = `2` full trading days. In sideways markets, theta bleeds option premiums downward so `SMA 50` sits above price as a descending ceiling (`60.6%` of options below `SMA 50` with `HMA 50 < HMA 130` expire at `0`; `813` rallies into `SMA 50` during chop suffered a `-12.2%` average 2-hour drop).
   - When our short `Sell` strike enters `<= Sell SMA 50`, Spread Win Rate is **`78.4%`** (vs `50.0%` when `Sell > Sell SMA 50`). *(Never use `Sell <= SMA 50` to ignore a GIFT stop loss, as 2-day `SMA 50` lag lets cheap OTM options double before crossing `SMA 50`.)*
2. **`HMA 50` & `HMA 130` as Dynamic Support in Trending Options:**
   - Across `1,026` explosive `+60%+` option rallies (`Close > SMA 50` and `HMA 50 > HMA 130`), **`78.7%` stayed supported above `HMA 130`** for the entire move, while **`HMA 50` acted as the tight momentum rail** — validating both the **Split-Exit runner trail** (`+₹28.4k`) and **Idea B mid-trend pullback pyramiding** (`+₹1.77L`, `+₹72.2k` OOS, `₹0` extra Max DD).
3. **Why Raw `98` Signals Filter to `41` Core + `13` Reversal Trades (`54` Total):**
   - **`-28` `09:15` Opening-Bell Signals (`39.3%` WR, `-₹33.5k`):** Off-market GIFT setups queue onto NSE's `09:15` opening candle (`crossPullback.js`), where `54%` of NSE `Opp` options opened gapped `> 1.15× Opp HMA 50` into thin air (`20.0%` WR) and overnight chart seams distort morning option `HMA`s.
   - **`-13` `Short-Between` Chop Signals (`46.2%` WR, `-₹15.1k`):** Shorting NIFTY while `GIFT SMA 50` sits between `HMA 50` and `HMA 130` shorts into index pullback support. Watching those setups for **Opposite LONG Call confirmation at `HMA 50` support** recovers winners cleanly.
   - **`-16` `Skew >= 2.2×` Forward-Premium Traps:** Steep futures premium starves Spot-based `50-OTM` spreads of credit (`~₹45` vs `₹86`). Re-including them degraded `PF` (`5.65 → 4.59`).
   - **`+13` Non-Overlapping Reversal Trades (`10W / 3L = 76.9%` WR):** Captured when `Short-Between` or `SL-Break` setups confirm opposite option trend support (`Close > SMA 50`, `HMA 50 > HMA 130`, resting at `0.96×–1.18× HMA 50`, `DTE >= 2`) while the core book is flat.

---

## 3. Complete Phase-1 Production Rulebook (Refined Strategy #4 + Idea B)

### A. Core Entry Rules (`41` Core Trades)
- **Trigger (`15m` GIFT NIFTY, `09:30 – 15:15 IST`):** `GIFT HMA 50` crosses `GIFT HMA 130` + price pulls back to `GIFT HMA 50` (weekly rolling Fib target valid, not overextended).
- **3 Pre-Entry Filters:**
  1. Entry bar timestamp must be **`>= 09:30 IST`** (skip `09:15` bar).
  2. If `SHORT`, skip when `GIFT SMA 50` is between `GIFT HMA 50` and `GIFT HMA 130` *(arm `OppSBTW` watchlist below instead)*.
  3. Require live option skew **`Opp_Entry_Price / Sell_Entry_Price < 2.2`**.
- **Strikes (`ATM = round(NIFTY_Spot / 50) × 50`, Current NIFTY Weekly Expiry) & Sizing (`1 Unit ≈ ₹2.20L`):**
  - **LONG:**
    - **Core Spread (`3` lots, hedge wing bought first):** Buy `(ATM - 350) PE` + Sell `(ATM - 50) PE`
    - **DTE Kicker (`1` lot, ONLY if `Expiry_Date - Entry_Date >= 4` calendar days):** Buy `(ATM - 100) CE` *(0 lots if `DTE <= 3`)*
  - **SHORT:**
    - **Core Spread (`3` lots, hedge wing bought first):** Buy `(ATM + 350) CE` + Sell `(ATM + 50) CE`
    - **DTE Kicker (`1` lot, ONLY if `Expiry_Date - Entry_Date >= 4` calendar days):** Buy `(ATM + 100) PE` *(0 lots if `DTE <= 3`)*

### B. Mid-Trend Pyramid Rule — Idea B (`15m` Closed-Bar Check)
- While a Core `DTE >= 4` trade's `1× Opp` Buy leg is open (max `1` pyramid add per trade):
  1. `Opp` has rallied **`>= +25%`** (`>= 1.25 × Opp_Entry_Price`) since entry.
  2. On a `15m` close (`09:30 – 15:00 IST`) with **`>= 2` calendar DTE** remaining and **`Opp_Close <= ₹400`**:
     - `Opp_Close > Opp_SMA50` AND `Opp_HMA50 > Opp_HMA130`
     - `Opp_Close` pulls back into `HMA 50` support zone: **`0.97 × Opp_HMA50 <= Opp_Close <= 1.06 × Opp_HMA50`** (and `> 1.05 × Opp_Entry_Price`).
  3. **Action:** Buy **`+1` lot** of `Opp`. Exit the pyramid lot on `15m` close `<= max(0.72 × Add_Price, min(Opp_SMA50, Opp_HMA130))` or when the main `Opp` runner exits.

### C. Opposite Reversal Capture (`OppSBTW` & `OppSL` — Only When Core Book Is Flat)
- **Watchlist Arming:**
  - When a `Short-Between` signal is skipped → watch that week's `(ATM + 50) CE` (`sell_symbol`).
  - When any trade exits on GIFT `stop` → watch the `sell_symbol` that just broke out against the stopped trade.
- **Confirmation (`15m` close, `09:30 – 15:00 IST`, `DTE >= 2`, `Option_Close >= ₹30`):**
  - `Close > SMA 50` AND `HMA 50 > HMA 130` AND resting near `HMA 50` support (**`0.96 × HMA 50 <= Close <= 1.18 × HMA 50`**).
- **Action:** Buy **`1` lot** of that breakout option. Hard SL = `-35%`; once peak gain `>= +35%`, trail on `15m` close `< HMA 50` (or expiry `15:15`). *(If a new Core Strategy #4 trade triggers, Core takes priority.)*

### D. Exits & Risk Controls
- **Initial `Opp` Hard SL:** Place exchange **GTT / SL-Limit** at **`0.65 × Opp_Entry_Price`** (`-35%`) immediately upon fill.
- **Split-Exit at GIFT Weekly Fib Target Touch:**
  1. **Close all `3` lots of the `300w` Credit Spread immediately** on intrabar Fib touch.
  2. **Check `Opp` Buy (`15m` bar):** If `Opp_Close > Opp_SMA50` AND `Opp_HMA50 > Opp_HMA130`, keep holding `Opp` with trailing floor = **`max(Opp_HMA50, 0.85 × Opp_Price_at_Fib_Touch)`** on `15m` closes until expiry `15:15`; otherwise close `Opp` at Fib touch.
- **GIFT Stop-Loss / Opposite Reversal / Expiry `15:15 IST`:** Close all remaining open legs immediately.

---

## 4. Quarterly Equity Curve, Compounding & Veteran Haircut

### Quarterly Curve (`Fixed 1 Unit, No Compounding`)
| Quarter | Original #4 | Refined #4 | **Phase-1 (`Refined #4 + Idea B`)** | Full `Idea B + C` |
|---|---:|---:|---:|---:|
| **`2025-Q1`** | `+₹85,514` | `+₹95,560` | **`+₹1,38,759`** | `+₹1,38,759` |
| **`2025-Q2`** | `+₹1,22,723` | `+₹1,38,356` | **`+₹1,40,160`** | `+₹1,40,160` |
| **`2025-Q3`** | `-₹8,638` | `-₹6,113` | **`-₹6,113`** | `-₹4,726` |
| **`2025-Q4`** | `+₹42,838` | `+₹41,850` | **`+₹32,919`** | `+₹34,785` |
| **`2026-Q1`** | `+₹3,832` | `+₹7,277` | **`+₹22,838`** | `+₹26,296` |
| **`2026-Q2`** | `+₹1,12,915` | `+₹1,31,911` | **`+₹1,31,911`** | `+₹1,46,923` |
| **`2026-Q3`** | `+₹1,03,844` | `+₹1,08,960` | **`+₹1,29,486`** | `+₹1,31,414` |
| **`2026-Q4`** | `+₹1,76,660` | `+₹1,83,358` | **`+₹2,87,944`** | `+₹2,87,944` |
| **2-Year Total** | **`+₹6,39,688`** | **`+₹7,01,158`** | **`+₹8,77,903`** | **`+₹9,01,553`** |

### Stepped Compounding (`Start ₹2.20L`, Deducting `₹500/unit` Friction Per Trade, `+1` Unit per `+₹2.20L` Banked)
- **Fixed `1` Unit (No Compounding — Recommended First 20 Live Trades):** `₹2.20L → ₹10.71L` (**`+₹8,50,903` net**, `Max DD = 8.0% / ₹28.4k`)
- **Capped `Max 3 Units` (`9` lots Spread / `3` lots Buy):** `₹2.20L → ₹21.87L` (**`+₹19,67,164` net**, `Max DD = 8.8% / ₹61.6k`)
- **Reality Discount:** Apply a **`20%–25%` live haircut** for real-world slippage and normal volatility regimes (`~+₹2.8L to +₹3.5L/year` per `₹2.20L` unit, `₹30k–₹40k` worst DD).

---

## 5. Manual GoCharting Validation Samples (`Nov 23` & `Dec 01` Expiries + 3 OOS Checks)

### `2026-11-23` & `2026-12-01` Expiries (`3` Traps Dodged, `3 / 3` Wins = `+₹29,451.50`)
1. `Raw #97` (`2026-11-18 09:15` Short) → **Skipped (`09:15` filter)** (`25400 PE` opened `1.91×` above `HMA 50`).
2. `Raw #98` (`2026-11-20 09:45` Short) → **Skipped (`Short-Between`)** — saved `-33.35` pt Spread / `-74.75` pt PE loss.
3. **Executed `#99`** (`2026-11-20 11:45 → 15:00` LONG, `DTE = 3` → `3×` Spread only): `NSE:NIFTY26NOV25550PE` (`95.95 → 39.50`) / `25250PE` (`25.55 → 13.65`) = **`+₹8,687.25`**.
4. **Executed `#100`** (`2026-11-25 12:30 → 11-26 10:15` LONG, `DTE = 6` → `3×` Spread + `1×` Buy): `NSE:NIFTY26D0125700PE` (`195.0 → 114.0`) / `25400PE` (`93.35 → 45.10`) + `1×` `NSE:NIFTY26D0125650CE` (`322.9 → 363.65`) = **`+₹9,035.00`**.
5. `Raw #101` (`2026-11-26 10:15` Short) → **Skipped (`Short-Between`)** — saved `-93.0` pt PE stop.
6. **Executed `#102`** (`2026-11-30 14:25 → 12-01 15:15` LONG, `DTE = 1` → `3×` Spread only): `NSE:NIFTY26D0125900PE` (`82.9 → 6.7`) / `25600PE` (`16.1 → 0.05`) = **`+₹11,729.25`** *(dodged `-74.25` pt expiry decay on `25850 CE`!)*.

### 3 Out-of-Sample GoCharting Stress Samples
- **OOS Pyramid Winner (`#57`, `2026-02-12 12:45 → 02-13 13:45` SHORT):** `NSE:NIFTY2621725900CE` (`96.0 → 18.0`), `NSE:NIFTY2621725950PE` (`145.6 → 417.75`, plus `15:00` `HMA 50` pyramid add `172.9 → 412.4` = `+₹15,561`).
- **OOS `Short-Between` Flip (`#67`, `2026-05-06 13:15`):** Short skipped, flipped LONG `NSE:NIFTY2651224150CE` (`189.85 → 293.70` = `+₹6,750`).
- **Worst 2Y Loser (`#16`, `2025-04-03 13:45 → 04-04 10:00` LONG):** Overnight gap loss **`-₹27,930`** (`NSE:NIFTY2540923200PE` `122.15 → 308.10`; `23150CE` `-50.6%` gap), immediately followed by `#17` Short (`23200 PE` `308 → 1,319`).

---

## 6. 5-Point Pre-Production Engineering Checklist

1. **Dynamic Broker Master Lookup:** Query `lot_size` and active weekly `expiry` dynamically each morning from Kite instruments master.
2. **Hedge-First Order Sequencing:** Execute `BUY 350-OTM` wing → await `COMPLETE` fill → `SELL 50-OTM` leg (reverse on exit: buy back short leg first, then sell hedge wing).
3. **Exchange GTT vs Closed-Bar Split:** Place `-35%` initial `Opp` stop on exchange as GTT / SL-Limit (`trigger = 0.65 × entry`, `limit = trigger - 5 pts`); evaluate `HMA 50` trails, `Idea B` pyramids, and `OppSBTW / OppSL` entries strictly on closed `15m` candles.
4. **`08:55 IST` Warmup Preload:** Preload `>= 150` closed `15m` bars for GIFT NIFTY and active weekly strikes on boot so `HMA 130` (`141`-bar warmup) is hot before `09:30`.
5. **Orphan-Leg & Daily Kill Switch:** Auto-flatten/alert on single-leg rejection > `10s`; hard daily circuit breaker at `-₹35,000` per unit.
