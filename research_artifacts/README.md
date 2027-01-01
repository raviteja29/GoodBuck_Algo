# Conversation Research Artifacts & Scripts (`2024–2026` NIFTY / GIFT NIFTY Audit)

All artifacts, visual chart snippets, CSV/JSON datasets, and research scripts generated during the strategy audit have been archived here.

## Top-Level Strategy Rulebooks (Repo Root)
- [`../NAKED_OPTION_STRATEGY_AUDIT.md`](../NAKED_OPTION_STRATEGY_AUDIT.md) — Production rulebook, option-geometry attribution, FY breakdown (`1 Lot` & `₹50k True Risk`), `v1` Theta-Chop upgrade, and complete `80`-trade chronological ledger.
- [`../DEFINITION_A_SIGNALS.md`](../DEFINITION_A_SIGNALS.md) — Complete `388`-signal GIFT NIFTY `15m` Definition A ledger (`192 LONG` + `196 SHORT`, tagged `A1`, `A1b`, `A2`) with chart examples.
- [`../STRATEGY4_IDEA_BC_AUDIT_v1.md`](../STRATEGY4_IDEA_BC_AUDIT_v1.md) — `300w` Credit Spread + Kicker (`Strategy #4 + Idea B+C`) audit.

## Standalone Production Audit Scripts (`premiumtrader-backend/scripts/`)
- [`../premiumtrader-backend/scripts/audit_naked_option_def_a.py`](../premiumtrader-backend/scripts/audit_naked_option_def_a.py) — Zero-dependency reproduction of the `388 -> 80` Definition A + Option Geometry Gate strategy (`--ledger` prints all `80` trades).
- [`../premiumtrader-backend/scripts/close_gaps_waterfall.py`](../premiumtrader-backend/scripts/close_gaps_waterfall.py) — Zero-dependency reproduction of the `5`-gap `v1 -> V1-A` discretionary naked-buy waterfall + Theta-Chop ban.

## Subfolders in `research_artifacts/`
- **`charts/` (`11` files):** High-resolution PNG & SVG chart snippets (`signal_def_A.png`, `signal_def_A_short.png`, `signal_def_B.png`, `gift_fullstack_pullback_example.png`, `gift_stack_armed_touch_example.png`).
- **`docs/` (`7` files):** Markdown & text tables (`definition_a_signals.md`, `naked_option_strategy_rulebook.md`, `ledger_80_trades.md`, `full_388_tables.md`, `a2_tables_clean.md`, `a2_tables.txt`, `replay_full.txt`).
- **`data/` (`17` files):** `all_388_clean_def_a.csv`, GoCharting symbol queues, and Layer-1/Layer-2 batch JSONs.
- **`scratch/` (`43` scripts + local `user_orders/`):** Every intermediate Python & Node.js study script from the research session, updated with repo-local paths (`user_orders/` is git-ignored to keep personal broker statements private).
