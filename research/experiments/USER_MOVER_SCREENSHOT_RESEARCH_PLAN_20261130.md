# User-supplied Binance mover screenshots — research plan (2026-11-30)

## Source audit

The attached four-page PDF contains 40 screenshot-derived rows. They are not 40 independent coins.

- 27 unique crypto Spot USDT pairs are assigned to the crypto candidate cohort.
- Three bStocks/tokenized-security pairs are kept separate: `KSTRBUSDT`, `UVXYBUSDT`, and `SOXSBUSDT`.
- One source row is unresolved: the PDF prints `RE/U`; no Binance pair is inferred.
- Repeated captures are retained as source evidence but deduplicated at the symbol level: ATM (2), BARD (2), EUL (2), GLMR (2), GNS (2), INIT (3), ONE (2), and RARE (2).
- The PDF does not provide the exact screenshot capture timestamps. Its 24-hour price changes, prices, highs/lows and turnover are documentary metadata, not point-in-time model inputs or outcome labels.

## Observations worth testing — not yet proven predictive

The PDF's own notes repeatedly describe four types of price path:

1. Base/accumulation followed by participation expansion. KERNEL is described as a sharp move after prolonged accumulation with higher volume and OBV; PORTAL and SOPH also explicitly mention volume/OBV expansion.
2. Participation and structure moving together. Several cases mention rising volume, trade activity, moving-average breaks/reclaims, higher lows, and consolidation near a breakout level.
3. Impulse followed by a pullback. EUL, GNS, TFUEL, MOVE, GLMR and others show sharp advances followed by retracement or consolidation. The system must distinguish a fresh early base from a late chase.
4. Rejection risk after an upper wick. REQ, 2Z and SHELL have prominent upper-wick / fast-reversal descriptions. This is evidence to audit against anti-chase and rejection features, not a reason to lower those gates.

The largest 24-hour changes recorded in the source include INIT (+107.41%), EUL (+107.00%), BARD (+93.96%), BREV (+92.57%), and RARE (+87.99%). The largest listed USDT turnovers include MMT (38.41M), SHELL (38.28M), INIT (31.21M), EUL (26.33M), and BARD (25.00M). These are screenshot observations only; they do not establish the exact time or the earlier signal.

## Feature mapping

The research should first test existing RadarX evidence rather than add duplicate indicators:

- Base compression / range contraction: volatility-compression and prior-base-range features.
- Participation: quote-volume acceleration and trade-count acceleration relative to each pair's own history.
- Buyer control: taker-buy quote share / micro buy pressure. OBV is an indirect volume-price measure, not proof of aggressor flow.
- Structure: closed-candle higher lows, breakout/reclaim, close location, and multi-timeframe trend.
- Context: relative strength versus BTC and BTC regime.
- Rejection / anti-chase: upper-wick rejection, one-hour extension, distance from the prior base and pullback depth.

The thresholds must be evaluated on the candidate and control cohorts; they must not be chosen because they make these 27 selected winners look good.

## Reproducible study path

1. Validate the 40-row source manifest; preserve repeated screenshots, tokenized securities and the unresolved row with separate classifications.
2. Reconstruct a rolling 30-day history from closed Binance Spot candles for the 27 crypto candidate symbols. The exact screenshot timestamps are missing, so this is a rolling-window proxy, not an exact replay of the screenshots' original moments.
3. Select up to nine flat-month controls from the eligible Spot universe, prioritizing similar current 24-hour quote turnover. Controls are necessary to expose false positives and selection bias.
4. Create event anchors from closed hourly candles only: the first qualifying 4% range break with at least 8% subsequent 24-hour follow-through. The future follow-through is used only to define the event after the fact; it is not passed into pre-event detector features.
5. Re-run the Build 224 Radar 8 Pre-Move candle-only shadow profile before each event anchor. Record candidate timing, missed/late cases, control hits, closed-candle coverage and required timeframe coverage.
6. Use chronological train/validation/test partitions with an outcome-horizon embargo for the audit. Do not claim live FCM delivery, actual trade execution, PnL, or probability calibration from candidate-shadow output.

## Training and release boundary

This experiment is not an automatic append to the Smart Trader neural training cohort. The screenshot's 24-hour snapshot fields do not match the TCN first-passage target (+3% before -2% within four hours), and screenshot times are unknown. A row can be admitted to that training path only after a separate reconstruction supplies the exact closed-candle feature tensor and a matured four-hour first-passage label with adequate data integrity. Controls and an untouched chronological holdout must remain in place.

The experiment is research-only. The 750,000 USDT entry-liquidity floor remains unchanged; low-volume observations remain non-actionable. `paper_trading=true`, `real_order_execution=false`; no merge, production deployment, or live-order change is authorized by this study.
