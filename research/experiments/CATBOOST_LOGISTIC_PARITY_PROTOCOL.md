# CatBoost vs Logistic — Build224 Profitability Top-K Experiment

Status: active research-only challenger. This branch changes the PairLogit training-pair objective to align it with executable net profitability. It does not relax any scientific or execution gate and does not promote a model.

## Frozen controls
- Immutable cohort SHA-256: `f9923205db04e0356b0df078c138b8862987b42bbf81b7e329d29179392f8a77`; 32,300 rows; 24 × 29 temporal inputs.
- Preserve the existing 60/20/20 chronological split, purged expanding folds, and complete 15-minute decision groups.
- Logistic comparator: project's full-batch gradient-descent implementation, same 696 ordered temporal features, eight fixed configurations, three early tuning folds, and one-day purge.
- Outcome target for the classification gate: realized return strictly greater than 0.30% after 30 bps round-trip cost.
- Pair ranking uses realized net return after the same 30 bps cost; minimum pair gap remains 0.50 percentage points.
- Holdout remains locked. Outer validation was consumed in an earlier diagnostic and is deliberately not reused. This branch reports inner walk-forward OOF evidence only.
- Paper/research only. No production promotion or live orders.

## Why this challenger exists
The previous 30 November CatBoost/PairLogit inner-OOF diagnostic achieved 55.07% pairwise accuracy, but execution still failed:
- 138 trades.
- 38.41% win rate.
- Net PnL: -1.532%.
- Maximum drawdown: 1.663%.
- Paired net-PnL difference versus the positive-net-return Logistic comparator: mean -0.391%; bootstrap probability of a positive difference 21.7%.
- The win-rate, positive-PnL and paired-superiority gates failed.

The previous pair strategy, `RETURN_EXTREMES_V1`, trained on a small set of return-extreme pairs. That can improve broad return ordering without forcing the model to distinguish net-profitable opportunities from non-profitable ones. This branch directly targets that mismatch.

## Implemented challenger
- CatBoost classifier with Logloss remains a diagnostic probability estimator for positive net return.
- Primary ranker remains CatBoostRanker with `PairLogit`.
- New pair strategy: `PROFITABILITY_TOPK_V2`.
  1. Pair each positive-after-cost opportunity above non-positive opportunities in the same 15-minute decision group.
  2. Also order positive-after-cost opportunities by their net return.
  3. Sample up to 16 pairs per decision group, with an initial 50/50 budget between the two pair duties and deterministic refill when one class of pair is scarce.
- The same exact pair builder is used for training, early stopping, and fold-scored pairwise metrics.
- All pairs for each fold are created only from that fold's training rows. Early stopping and entry-policy selection remain on separate, purged, matured-label blocks inside the fold's training partition.
- The classifier's probability gate is unchanged and selected using train-only policy-selection data; its threshold is frozen before OOF scoring.
- Matched Logistic controls and the project-native paper portfolio simulator remain unchanged.

## Required validation
First, all three inner folds must beat Logistic on both pairwise accuracy and pairwise log-loss using the same profitability-aligned pairs. If this does not pass, the experiment stops at the ranker gate.

After that, the unchanged execution gates must all pass on chronological inner OOF only:
1. At least 20 executed trades.
2. Win rate at least 55%.
3. Positive net PnL after 30 bps round-trip cost.
4. Maximum drawdown no more than 8%.
5. Matched trade counts against both Logistic controls.
6. Paired moving-block bootstrap superiority over both Logistic controls, with 95% lower confidence bounds above zero and probability above zero at least 95%.

Only a candidate passing all these conditions could be considered for a later, separately authorized outer-validation review. The existing outer validation must not be reused, and the untouched holdout must remain sealed.

A completed CI job is only an engineering result, not a model-performance pass. No thresholds may be relaxed. No model in this branch is eligible for production or live orders.
