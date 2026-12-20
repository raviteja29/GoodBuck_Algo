# Naked Option Buying Production Rulebook — Definition A + Option Geometry Gate (`2024–2026`)

> [!IMPORTANT]
> **Core Microstructure Principle:** Never buy a naked weekly option when **both `CE` and `PE` have `HMA 130 <= SMA 50` at the same time** (`125 / 310` signals, `PF 0.37–0.44` — two-sided theta chop). Conversely, **do not enforce `Opp HMA 50 < HMA 130`** when the bought option holds `HMA 50 > HMA 130 > SMA 50`, because GIFT pullbacks naturally cause the opposite option to bounce into its overhead `SMA 50` ceiling (`PF 2.72` on those pullback bounces).

Reproducible directly from the repository root with zero external dependencies:

```bash
python3 premiumtrader-backend/scripts/audit_naked_option_def_a.py --ledger
```

---

## 1. End-to-End Execution Flowchart

```mermaid
flowchart TD
    A["1. GIFT NIFTY 15m Cross: HMA 50 crosses HMA 130"] --> B["Lock 1st HMA 50 Pullback Price L_first & Prev-Stretch Stop (100-350 pts)"]
    B --> C{"Prev-Stretch Stop unbroken & GIFT HMA 130 > SMA 50 (Long) / < SMA 50 (Short)?"}
    C -- "No" --> X["Disarm / Skip"]
    C -- "Yes" --> D{"NSE Hours (09:15-15:15 IST): GIFT touches L_first?"}
    D -- "No" --> C
    D -- "Yes (Locked Signal)" --> E["Select Weekly ITM or ATM Strike (Never OTM): Buy CE (Long) / PE (Short) + Check Opposite PE / CE"]
    E --> F{"Option Geometry Gate at Signal Bar"}
    F -- "Pattern A: Buy HMA 50 > HMA 130 > SMA 50" --> G["ENTER TRADE (Zero Averaging Down)"]
    F -- "Pattern B: Buy HMA 50 > SMA 50 >= HMA 130 AND Opp HMA 130 >= SMA 50 >= HMA 50" --> G
    F -- "All Other States (esp. Both CE & PE HMA 130 <= SMA 50)" --> X
    G --> H["EXIT on First Trigger: (1) Opp Option breaks Prev-Stretch High, (2) Resting -50% Broker SL, (3) Buy Option Close < HMA 50 after +60% Peak, (4) GIFT Opposite HMA 50x130 Cross / 15:15 Expiry"]
```

---

## 2. Locked Production Rules

| # | Component | Exact Specification |
|---:|---|---|
| **1** | **GIFT Trigger (`15m`)** | **Definition A:** After `HMA 50` crosses `HMA 130`, lock the horizontal price `L_first` at the **1st `HMA 50` touch**. Once `GIFT HMA 130 > SMA 50` (`LONG`) or `GIFT HMA 130 < SMA 50` (`SHORT`), fire on the first NSE candle (`09:15–15:15 IST`, keeping `09:15` and `DTE <= 3`) that touches `L_first`, provided the GIFT previous-stretch stop has not been breached (`stop <= 350 pts`, floored at `100 pts`). |
| **2** | **Strike Selection** | Nearest weekly expiry **`ITM` or `ATM` strike (`100-ITM` to `ATM`, `itm >= -25 pts`)**. Never buy `OTM` strikes on pullback signals (`OTM` loses `PF 0.80` to theta decay even with full trend stack). |
| **3** | **Option + Opposite-Option Gate** | Check `15m` `(HMA 50, HMA 130, SMA 50)` on **Bought Option** and **Opposite Option** at the signal bar. Enter **only** on:<br>• **Pattern A (Established Trend):** `Buy: HMA 50 > HMA 130 > SMA 50` (`SMA 50` below both `50` and `130`; `Opp SMA 50` is automatically above both — do *not* require `Opp HMA 50 < 130`).<br>• **Pattern B (Synchronized Fresh Flip):** `Buy: HMA 50 > SMA 50 >= HMA 130` **AND** `Opp: HMA 130 >= SMA 50 >= HMA 50` (opposite leg just broke down through `SMA 50` from an active uptrend). |
| **4** | **Position Sizing** | • **Fixed `1 Lot` Mode:** `1 lot = 65 qty` (`~₹12.5k` avg premium outlay, `~₹3.9k` avg loss, `₹250` per-trade cost).<br>• **Fixed `₹50k` True Risk Mode:** `lots = max(1, floor(50,000 / (max(0.5 * gift_stop_pts, 0.5 * entry_premium) * 65)))`.<br>• **Hard Guard (`Rule 4b`):** Zero averaging down below initial entry price. |
| **5** | **Stop-Loss & Profit Exit** | Exit immediately on whichever occurs first:<br>1. **Structural Option Stop:** Opposite option `15m` high breaks its **previous stretch high**.<br>2. **Exchange Catastrophe Stop:** Resting **`-50%` premium GTT/SL** on the broker.<br>3. **Trailing Profit Lock:** Once bought option reaches **`+60%` peak MFE**, exit on `15m` close `< Buy HMA 50`.<br>4. **Regime / Time Exit:** GIFT `15m` `HMA 50 x 130` flips opposite, or `15:15 IST` on expiry day. |

---

## 3. Why These Two Option Patterns Drive the Edge (`310` Valid Signals)

| Option Geometry State *(1 Lot = 65, Opp Prev-Stretch-High SL + `HMA 50 @ +60%`)* | Trades | Avg `4h` Return | Win Rate | PF | `1-Lot` Net P&L | `₹50k Risk` Net P&L |
|---|---:|---:|---:|---:|---:|---:|
| **All Valid Signals (Unfiltered)** | `310` | `+1.2%` | `40.3%` | `0.90` | `-₹57,348` | `-₹3,22,743` |
| **Theta-Chop Trap (`Both CE & PE HMA 130 <= SMA 50`)** | `125` | `-5.8%` | `30.4%` | `0.44` | **`-₹1,47,797`** | **`-₹8,31,702`** |
| **Buy Rolled Over (`Buy: HMA 130 >= HMA 50 > SMA 50`)** | `15` | `-11.5%` | `26.7%` | `0.08` | `-₹24,670` | `-₹1,82,064` |
| **Pattern A (`Buy: HMA 50 > HMA 130 > SMA 50`)** | `84` | **`+15.3%`** | `52.4%` | `1.47` | **`+₹66,945`** | **`+₹5,75,975`** |
| **Pattern B (`Buy: 50>S50>=130` & `Opp: 130>=S50>=50`)** | `25` | **`+10.0%`** | `48.0%` | `1.53` | **`+₹26,703`** | **`+₹4,63,888`** |
| **LOCKED (`Pattern A + Pattern B`, `ITM/ATM` only, no OTM)** | **`80`** | **`+14.1%`** | **`52.5%`** | **`1.72`** | **`+₹1,08,302`** | **`+₹10,11,310`** *(`PF 2.19`)* |

---

## 4. Multi-Year & Financial-Year Performance (`2024–2026`, Net of Costs)

Includes `09:15` entries (`7` trades: `+₹9,898` on `1` lot / `+₹1,89,520` at `₹50k` risk) and `DTE <= 3` entries (`22` trades: `+₹67,022` on `1` lot / `+₹4,25,117` at `₹50k` risk).

### A. By Financial Year (`1 Lot = 65` vs `₹50k True Risk`)

| Period | Trades | `1 Lot` Win Rate | `1 Lot` Net P&L | `₹50k Risk` Win Rate | `₹50k Risk` Net P&L |
|---|---:|---:|---:|---:|---:|
| `FY23-24` *(Q4 Jan–Mar 2024)* | `3` | `66.7%` | `+₹46` | `66.7%` | `+₹4,767` |
| **`FY24-25`** | **`27`** | **`51.9%`** | **`+₹20,830`** | **`55.6%`** | **`+₹2,74,548`** |
| **`FY25-26`** | **`30`** | **`56.7%`** | **`+₹53,134`** | **`56.7%`** | **`+₹5,22,301`** |
| **`FY26-27`** *(Apr–Dec 2026)* | **`20`** | **`45.0%`** | **`+₹34,292`** | **`45.0%`** | **`+₹2,09,694`** |
| **Total (`80` Trades)** | **`80`** | **`52.5%` (`PF 1.72`)** | **`+₹1,08,302`** *(DD `₹26,625`)* | **`53.8%` (`PF 2.19`)** | **`+₹10,11,310`** *(DD `₹1,97,906`)* |

- **Directional Balance:** `LONG` = **`+₹63,032`** (`1` lot) / **`+₹5,01,578`** (`₹50k` risk) | `SHORT` = **`+₹45,270`** (`1` lot) / **`+₹5,09,732`** (`₹50k` risk).
- **Calendar Years (`1` Lot / `₹50k` Risk):** `2024`: `+₹2,394` / `+₹95,315` | `2025`: `+₹41,063` / `+₹3,27,772` | `2026`: `+₹64,845` / `+₹5,88,224`.

### B. Companion Upgrade for Discretionary `v1` Trading (`V1-A` + Ban Theta-Chop)
When taking manual/discretionary trend entries (`v1` rules) in runaway markets (`FY26-27`), adding **one gate — block entry whenever both `CE` and `PE` have `HMA 130 <= SMA 50`** (`₹50k` true risk, auto `HMA 50 @ +60%` exit):
- Removes `56` theta-chop trades that lost `-₹52,498` (`PF 0.92`, `FY24-25: -₹1,08,683`).
- Remaining **`75` trades:** **`53.3%` WR, `PF 2.23`, `+₹8,51,707` (`Max DD ₹1,63,849`)**, positive in every FY (`FY24-25: +₹0.85L | FY25-26: +₹1.91L | FY26-27: +₹5.76L`).

---

## 5. Complete `80`-Trade Chronological Ledger (`2024–2026`)

| # | Signal IST | Side | Def-A | Gate | Bought Contract | Entry ₹ | DTE | Opp Contract (Prev-Hi SL) | Exit | `1-Lot` Net | `₹50k` Lots / Net |
|---:|---|---|---|---|---|---:|---:|---|---|---:|---:|
| 1 | `2024-02-12 13:45` | `SHORT` | `A2` | Pat-A (50>130>S50) | `2421521900PE` | `300.1` | `3` | `2421521850CE` (`299.0`) | `gift_opp_cross` | `+2,782` | `5L` / `+14,631` |
| 2 | `2024-02-19 14:45` | `LONG` | `A1` | Pat-A (50>130>S50) | `24FEB22000CE` | `337.9` | `10` | `24FEB22050PE` (`379.9`) | `gift_opp_cross` | `-3,390` | `4L` / `-13,018` |
| 3 | `2024-03-28 14:45` | `LONG` | `A1` | Pat-A (50>130>S50) | `2440422400CE` | `179.4` | `7` | `2440422400PE` (`309.0`) | `gift_opp_cross` | `+654` | `4L` / `+3,154` |
| 4 | `2024-04-01 11:00` | `LONG` | `A1` | Pat-A (50>130>S50) | `2440422400CE` | `175.3` | `3` | `2440422400PE` (`309.0`) | `gift_opp_cross` | `-3,744` | `8L` / `-28,690` |
| 5 | `2024-05-24 14:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `24MAY22950CE` | `206.8` | `6` | `24MAY22950PE` (`441.6`) | `gift_opp_cross` | `-1,423` | `7L` / `-8,883` |
| 6 | `2024-05-28 12:45` | `SHORT` | `A1` | Pat-B (Fresh Flip) | `24MAY22950PE` | `108.8` | `2` | `24MAY22950CE` (`236.5`) | `gift_opp_cross` | `+3,751` | `8L` / `+31,266` |
| 7 | `2024-05-30 12:00` | `SHORT` | `A1` | Pat-A (50>130>S50) | `2460622600PE` | `406.5` | `7` | `2460622550CE` (`775.9`) | `opt_sl` | `-16,922` | `3L` / `-50,408` |
| 8 | `2024-07-18 12:00` | `SHORT` | `A1` | Pat-B (Fresh Flip) | `24JUL24850PE` | `351.2` | `7` | `24JUL24800CE` (`183.9`) | `opp_prev_hi` | `-3,948` | `4L` / `-15,254` |
| 9 | `2024-09-16 09:15` | `LONG` | `A1b` | Pat-A (50>130>S50) | `24SEP25400CE` | `218.0` | `10` | `24SEP25350PE` (`518.7`) | `gift_opp_cross` | `-1,423` | `7L` / `-8,883` |
| 10 | `2024-09-18 13:00` | `LONG` | `A2` | Pat-A (50>130>S50) | `24SEP25300CE` | `268.8` | `8` | `24SEP25350PE` (`251.0`) | `hma50_trail` | `+3,585` | `5L` / `+18,645` |
| 11 | `2024-09-20 13:30` | `LONG` | `A1` | Pat-A (50>130>S50) | `24SEP25400CE` | `252.8` | `6` | `24SEP25550PE` (`353.9`) | `hma50_trail` | `+6,555` | `6L` / `+40,233` |
| 12 | `2024-10-09 12:15` | `LONG` | `A1` | Pat-B (Fresh Flip) | `24O1725000CE` | `304.4` | `8` | `24O1725000PE` (`379.9`) | `opt_sl` | `-10,145` | `5L` / `-50,003` |
| 13 | `2024-10-17 13:00` | `SHORT` | `A1` | Pat-A (50>130>S50) | `24O1724950PE` | `175.5` | `0` | `24O1725000CE` (`238.0`) | `expiry` | `+1,320` | `6L` / `+8,819` |
| 14 | `2024-11-04 09:15` | `SHORT` | `A2` | Pat-A (50>130>S50) | `24N0724100PE` | `206.7` | `3` | `24N0724200CE` (`408.4`) | `hma50_trail` | `+7,628` | `7L` / `+54,476` |
| 15 | `2024-11-27 15:00` | `LONG` | `A1` | Pat-A (50>130>S50) | `24NOV24200CE` | `138.4` | `1` | `24NOV24200PE` (`668.3`) | `gift_opp_cross` | `-1,563` | `11L` / `-15,393` |
| 16 | `2024-11-28 13:45` | `SHORT` | `A1` | Pat-B (Fresh Flip) | `24D0524050PE` | `153.2` | `7` | `24D0524050CE` (`414.0`) | `hma50_trail` | `+2,204` | `5L` / `+11,739` |
| 17 | `2024-12-03 13:00` | `LONG` | `A1` | Pat-A (50>130>S50) | `24D0524350CE` | `175.7` | `2` | `24D0524350PE` (`456.2`) | `gift_opp_cross` | `+2,636` | `8L` / `+22,348` |
| 18 | `2024-12-04 11:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `24D0524500CE` | `132.6` | `1` | `24D0524350PE` (`456.2`) | `opt_sl` | `-4,558` | `9L` / `-39,581` |
| 19 | `2024-12-05 14:45` | `LONG` | `A1` | Pat-A (50>130>S50) | `24D1224500CE` | `280.8` | `7` | `24D1224500PE` (`481.3`) | `gift_opp_cross` | `+5,226` | `5L` / `+26,851` |
| 20 | `2024-12-18 13:00` | `SHORT` | `A1` | Pat-A (50>130>S50) | `24DEC24250PE` | `200.6` | `8` | `24DEC24200CE` (`719.0`) | `gift_opp_cross` | `+13,169` | `7L` / `+93,265` |
| 21 | `2025-01-01 13:00` | `LONG` | `A1` | Pat-B (Fresh Flip) | `2510223750CE` | `133.0` | `1` | `2510223750PE` (`313.9`) | `expiry` | `+19,624` | `10L` / `+197,858` |
| 22 | `2025-01-31 13:45` | `LONG` | `A1` | Pat-A (50>130>S50) | `2520623400CE` | `339.4` | `6` | `2520623400PE` (`671.8`) | `gift_opp_cross` | `-1,443` | `4L` / `-5,231` |
| 23 | `2025-02-06 13:15` | `SHORT` | `A1` | Pat-B (Fresh Flip) | `2521323600PE` | `168.6` | `7` | `2521323600CE` (`319.9`) | `gift_opp_cross` | `+920` | `9L` / `+9,720` |
| 24 | `2025-02-10 13:45` | `SHORT` | `A1` | Pat-A (50>130>S50) | `2521323550PE` | `236.5` | `3` | `2521323550CE` (`n/a`) | `gift_opp_cross` | `+2,126` | `6L` / `+13,655` |
| 25 | `2025-02-13 14:30` | `LONG` | `A2` | Pat-B (Fresh Flip) | `2522022800CE` | `348.0` | `7` | `2522022800PE` (`186.7`) | `gift_opp_cross` | `-45` | `4L` / `+359` |
| 26 | `2025-02-14 14:00` | `SHORT` | `A1` | Pat-A (50>130>S50) | `2522022800PE` | `154.7` | `6` | `2522022800CE` (`513.2`) | `gift_opp_cross` | `-1,644` | `4L` / `-6,037` |
| 27 | `2025-02-17 12:30` | `SHORT` | `A1` | Pat-A (50>130>S50) | `2522022850PE` | `145.9` | `3` | `2522022800CE` (`513.2`) | `opt_sl` | `-4,992` | `10L` / `-48,298` |
| 28 | `2025-03-07 11:45` | `LONG` | `A1` | Pat-A (50>130>S50) | `2531322550CE` | `159.2` | `6` | `2531322550PE` (`n/a`) | `gift_opp_cross` | `-1,628` | `9L` / `-13,212` |
| 29 | `2025-03-18 14:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `2532022600CE` | `244.1` | `2` | `2532022600PE` (`347.6`) | `gift_opp_cross` | `+2,516` | `6L` / `+15,995` |
| 30 | `2025-03-24 13:00` | `LONG` | `A1` | Pat-A (50>130>S50) | `25MAR23650CE` | `141.9` | `3` | `25MAR23650PE` (`905.6`) | `gift_opp_cross` | `+3,049` | `6L` / `+19,192` |
| 31 | `2025-04-01 15:00` | `SHORT` | `A2` | Pat-A (50>130>S50) | `2540923200PE` | `162.5` | `8` | `2540923000CE` (`1012.8`) | `gift_opp_cross` | `-1,329` | `4L` / `-4,776` |
| 32 | `2025-04-15 13:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `2541723350CE` | `91.8` | `2` | `2541723400PE` (`1588.0`) | `opt_sl` | `-3,234` | `11L` / `-33,768` |
| 33 | `2025-04-22 09:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `25APR24150CE` | `95.8` | `2` | `25APR24150PE` (`n/a`) | `hma50_trail` | `+1,300` | `10L` / `+14,622` |
| 34 | `2025-05-02 10:45` | `LONG` | `A1` | Pat-A (50>130>S50) | `2550824450CE` | `185.2` | `6` | `2550824450PE` (`325.0`) | `opp_prev_hi` | `-4,826` | `7L` / `-32,702` |
| 35 | `2025-05-27 11:30` | `SHORT` | `A2` | Pat-B (Fresh Flip) | `25MAY24950PE` | `186.6` | `2` | `25MAY24900CE` (`338.0`) | `hma50_trail` | `+2,890` | `8L` / `+24,376` |
| 36 | `2025-06-25 09:15` | `LONG` | `A1b` | Pat-A (50>130>S50) | `25JUN25000CE` | `205.3` | `1` | `25JUN25000PE` (`176.8`) | `gift_opp_cross` | `+10,316` | `7L` / `+73,290` |
| 37 | `2025-07-15 13:15` | `LONG` | `A1` | Pat-B (Fresh Flip) | `2571725000CE` | `224.8` | `2` | `2571725000PE` (`93.5`) | `gift_opp_cross` | `-3,571` | `6L` / `-20,529` |
| 38 | `2025-07-18 12:45` | `SHORT` | `A1` | Pat-A (50>130>S50) | `2572425000PE` | `135.6` | `6` | `2572425000CE` (`355.0`) | `gift_opp_cross` | `+988` | `6L` / `+6,829` |
| 39 | `2025-07-25 13:15` | `SHORT` | `A1` | Pat-A (50>130>S50) | `25JUL24850PE` | `116.5` | `6` | `25JUL24850CE` (`438.0`) | `gift_opp_cross` | `+1,034` | `10L` / `+11,958` |
| 40 | `2025-08-07 14:00` | `SHORT` | `A1` | Pat-A (50>130>S50) | `2581424500PE` | `168.4` | `7` | `2581424500CE` (`240.6`) | `opt_sl` | `-5,725` | `9L` / `-50,082` |
| 41 | `2025-09-10 11:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `2591625000CE` | `132.5` | `6` | `2591625000PE` (`202.4`) | `gift_opp_cross` | `-1,446` | `9L` / `-11,574` |
| 42 | `2025-09-19 12:45` | `SHORT` | `A1` | Pat-B (Fresh Flip) | `2592325300PE` | `57.5` | `4` | `2592325350CE` (`180.0`) | `gift_opp_cross` | `-328` | `13L` / `-2,104` |
| 43 | `2025-09-23 11:45` | `SHORT` | `A1` | Pat-A (50>130>S50) | `25SEP25350PE` | `228.4` | `7` | `25SEP25300CE` (`300.0`) | `hma50_trail` | `+19,624` | `6L` / `+118,643` |
| 44 | `2025-09-26 12:45` | `SHORT` | `A1` | Pat-A (50>130>S50) | `25SEP24750PE` | `53.9` | `4` | `25SEP24750CE` (`391.6`) | `hma50_trail` | `+556` | `10L` / `+7,180` |
| 45 | `2025-10-06 14:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `25O0725050CE` | `70.6` | `1` | `25O0725000PE` (`356.2`) | `gift_opp_cross` | `+1,053` | `7L` / `+8,453` |
| 46 | `2025-10-07 11:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `25O1425100CE` | `168.3` | `7` | `25O1425100PE` (`454.2`) | `gift_opp_cross` | `+488` | `9L` / `+5,830` |
| 47 | `2025-10-08 12:45` | `SHORT` | `A1` | Pat-B (Fresh Flip) | `25O1425100PE` | `95.8` | `6` | `25O1425100CE` (`217.0`) | `gift_opp_cross` | `-1,173` | `15L` / `-15,075` |
| 48 | `2025-10-10 12:30` | `LONG` | `A1` | Pat-A (50>130>S50) | `25O1425250CE` | `156.5` | `4` | `25O1425250PE` (`260.5`) | `opt_sl` | `-5,336` | `7L` / `-36,274` |
| 49 | `2025-10-16 11:45` | `LONG` | `A1` | Pat-A (50>130>S50) | `25O2025450CE` | `117.0` | `4` | `25O2025350PE` (`305.0`) | `hma50_trail` | `+4,755` | `8L` / `+39,300` |
| 50 | `2025-12-11 14:45` | `LONG` | `A1` | Pat-B (Fresh Flip) | `25D1625700CE` | `244.7` | `5` | `25D1625700PE` (`111.7`) | `gift_opp_cross` | `+6,546` | `6L` / `+40,175` |
| 51 | `2026-01-06 12:45` | `SHORT` | `A1` | Pat-B (Fresh Flip) | `2611326400PE` | `217.2` | `7` | `2611326400CE` (`149.0`) | `gift_opp_cross` | `+3,575` | `7L` / `+26,107` |
| 52 | `2026-01-09 15:00` | `SHORT` | `A1` | Pat-A (50>130>S50) | `2611325950PE` | `249.7` | `4` | `2611325950CE` (`495.9`) | `gift_opp_cross` | `+8,561` | `5L` / `+43,524` |
| 53 | `2026-01-12 12:00` | `SHORT` | `A1` | Pat-A (50>130>S50) | `2612025600PE` | `142.4` | `8` | `2612025500CE` (`n/a`) | `opt_sl` | `-4,878` | `6L` / `-28,368` |
| 54 | `2026-01-20 09:15` | `SHORT` | `A1` | Pat-A (50>130>S50) | `26JAN25550PE` | `164.4` | `7` | `26JAN25550CE` (`455.3`) | `gift_opp_cross` | `+10,777` | `9L` / `+98,435` |
| 55 | `2026-02-12 12:45` | `SHORT` | `A1` | Pat-B (Fresh Flip) | `2621725850PE` | `93.2` | `5` | `2621725850CE` (`245.3`) | `gift_opp_cross` | `+11,053` | `15L` / `+168,322` |
| 56 | `2026-02-17 13:45` | `LONG` | `A1` | Pat-B (Fresh Flip) | `26FEB25700CE` | `173.9` | `7` | `26FEB25700PE` (`351.6`) | `gift_opp_cross` | `-1,332` | `8L` / `-9,398` |
| 57 | `2026-02-18 09:15` | `LONG` | `A1b` | Pat-B (Fresh Flip) | `26FEB25700CE` | `157.3` | `6` | `26FEB25700PE` (`351.6`) | `gift_opp_cross` | `-949` | `9L` / `-7,099` |
| 58 | `2026-02-26 14:30` | `SHORT` | `A1` | Pat-A (50>130>S50) | `2630225500PE` | `100.0` | `4` | `2630225500CE` (`233.8`) | `gift_opp_cross` | `+5,698` | `10L` / `+58,595` |
| 59 | `2026-03-27 13:15` | `SHORT` | `A1` | Pat-B (Fresh Flip) | `26MAR23150PE` | `339.8` | `3` | `26MAR23150CE` (`490.6`) | `gift_opp_cross` | `+15,798` | `4L` / `+63,734` |
| 60 | `2026-03-30 09:15` | `SHORT` | `A1b` | Pat-B (Fresh Flip) | `2640722750PE` | `532.5` | `8` | `2640722900CE` (`n/a`) | `opt_sl` | `-17,751` | `2L` / `-35,322` |
| 61 | `2026-05-12 13:15` | `SHORT` | `A1` | Pat-A (50>130>S50) | `2651923550PE` | `232.4` | `7` | `2651923800CE` (`780.0`) | `gift_opp_cross` | `+4,592` | `5L` / `+23,682` |
| 62 | `2026-05-14 14:45` | `LONG` | `A1` | Pat-B (Fresh Flip) | `2651923650CE` | `210.3` | `5` | `2651923700PE` (`478.4`) | `gift_opp_cross` | `+2,668` | `5L` / `+14,062` |
| 63 | `2026-06-01 15:00` | `SHORT` | `A1` | Pat-A (50>130>S50) | `2660923400PE` | `188.0` | `8` | `2660923400CE` (`808.0`) | `gift_opp_cross` | `+3,003` | `5L` / `+15,736` |
| 64 | `2026-06-03 13:45` | `SHORT` | `A2` | Pat-A (50>130>S50) | `2660923350PE` | `153.7` | `6` | `2660923350CE` (`n/a`) | `gift_opp_cross` | `+520` | `10L` / `+6,823` |
| 65 | `2026-07-06 13:30` | `LONG` | `A1` | Pat-A (50>130>S50) | `2671424300CE` | `248.6` | `8` | `2671424300PE` (`443.2`) | `gift_opp_cross` | `-975` | `6L` / `-4,949` |
| 66 | `2026-07-31 14:30` | `LONG` | `A1` | Pat-A (50>130>S50) | `2680424350CE` | `103.5` | `4` | `2680424350PE` (`182.2`) | `gift_opp_cross` | `+7,215` | `14L` / `+103,354` |
| 67 | `2026-08-03 11:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `2680424600CE` | `58.8` | `1` | `2680424600PE` (`383.6`) | `gift_opp_cross` | `-1,170` | `4L` / `-4,139` |
| 68 | `2026-08-04 09:30` | `LONG` | `A1` | Pat-A (50>130>S50) | `2681124550CE` | `180.7` | `7` | `2681124500PE` (`332.9`) | `opt_sl` | `-6,121` | `8L` / `-47,709` |
| 69 | `2026-08-04 14:45` | `SHORT` | `A1` | Pat-B (Fresh Flip) | `2681124450PE` | `127.3` | `7` | `2681124450CE` (`261.0`) | `opt_sl` | `-4,387` | `9L` / `-38,045` |
| 70 | `2026-08-19 12:00` | `SHORT` | `A1` | Pat-A (50>130>S50) | `26AUG24150PE` | `146.4` | `6` | `26AUG24150CE` (`318.7`) | `opt_sl` | `-6,132` | `10L` / `-59,705` |
| 71 | `2026-09-29 11:00` | `SHORT` | `A1` | Pat-A (50>130>S50) | `26O0622700PE` | `145.0` | `7` | `26O0622900CE` (`n/a`) | `gift_opp_cross` | `-1,999` | `7L` / `-12,910` |
| 72 | `2026-10-01 14:30` | `SHORT` | `A1` | Pat-A (50>130>S50) | `26O0622400PE` | `142.7` | `5` | `26O0622500CE` (`395.0`) | `opt_sl` | `-5,690` | `6L` / `-33,243` |
| 73 | `2026-10-22 09:30` | `SHORT` | `A1` | Pat-A (50>130>S50) | `26OCT22650PE` | `164.3` | `5` | `26OCT22650CE` (`558.4`) | `gift_opp_cross` | `-400` | `9L` / `-2,156` |
| 74 | `2026-10-30 14:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `26N0323050CE` | `118.4` | `4` | `26N0323050PE` (`598.7`) | `hma50_trail` | `+8,938` | `10L` / `+90,998` |
| 75 | `2026-11-03 14:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `26N0923700CE` | `180.8` | `6` | `26N0923500PE` (`1000.0`) | `gift_opp_cross` | `+9,627` | `6L` / `+58,660` |
| 76 | `2026-11-04 12:15` | `LONG` | `A1` | Pat-A (50>130>S50) | `26N0923750CE` | `205.1` | `5` | `26N0923500PE` (`700.0`) | `gift_opp_cross` | `+25,825` | `4L` / `+103,839` |
| 77 | `2026-11-05 15:00` | `LONG` | `A1` | Pat-A (50>130>S50) | `26N0924500CE` | `178.8` | `4` | `26N0924500PE` (`n/a`) | `gift_opp_cross` | `-1,797` | `5L` / `-8,265` |
| 78 | `2026-11-06 13:00` | `LONG` | `A1` | Pat-A (50>130>S50) | `26N0924500CE` | `297.9` | `3` | `26N0924500PE` (`269.0`) | `gift_opp_cross` | `+13,065` | `4L` / `+52,801` |
| 79 | `2026-11-11 12:00` | `LONG` | `A1` | Pat-A (50>130>S50) | `26NOV25250CE` | `363.1` | `12` | `26NOV25200PE` (`n/a`) | `opt_sl` | `-12,052` | `4L` / `-47,670` |
| 80 | `2026-11-25 12:30` | `LONG` | `A1` | Pat-A (50>130>S50) | `26D0125750CE` | `266.7` | `6` | `26D0125700PE` (`474.0`) | `gift_opp_cross` | `-438` | `5L` / `-1,472` |
