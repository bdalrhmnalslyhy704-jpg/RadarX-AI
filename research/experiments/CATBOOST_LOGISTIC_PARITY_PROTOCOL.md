# CatBoost vs Logistic — Build224 Inner-Only Experiment

Status: active research-only implementation. The classifier and PairLogit ranker have been trained and compared on the frozen cohort. The classifier did not pass the ranking-loss gate. The first PairLogit ranker improved pairwise accuracy on all three inner folds but did not beat Logistic pairwise log-loss on folds 1 and 2. A purged training-only early-stopping candidate is now under test.

## Frozen controls
- Immutable cohort SHA-256: \`f9923205db04e0356b0df078c138b8862987b42bbf81b7e329d29179392f8a77\`; 32,300 rows; 24 × 29 temporal inputs.
- Preserve the existing 60/20/20 chronological split, purged expanding folds, and complete 15-minute decision groups.
- Logistic comparator: project's full-batch gradient-descent implementation, same 696 ordered temporal features, eight fixed configurations, three early tuning folds, and one-day purge.
- Labels: first touch +3% before -2% within four hours; 30 bps round-trip cost.
- Holdout remains locked. Outer validation was opened once in an earlier exploratory diagnostic and is deliberately not reused for the current ranker iterations.
- Paper/research only. No production promotion or live orders.

## Implemented challenger
- CatBoost classifier with Logloss is retained as a probability diagnostic.
- Primary ranker: CatBoostRanker with \`PairLogit\`.
- Training pairs reproduce \`RETURN_EXTREMES_V1\`: realized net return after 30 bps, minimum 0.50 percentage-point gap, up to four return-extreme pairs per simultaneous 15-minute group.
- Pair construction for each fold's ranker fit uses only that fold's training rows.
- Current improvement under test: choose the ranker tree count using a later 20% chronological calibration block inside the fold's training partition, with a full UTC-day purge, matured-label assertion, and PairLogit early stopping. The fold validation is used only for scoring.
- Tests cover exact Logistic fold parity, chronological purge, groupwise return-pair construction, CatBoost PairLogit Pool and inference, and train-only ranker early stopping.

## Results so far
The fixed-iteration 700-tree PairLogit ranker produced:

| Inner fold | Logistic pairwise accuracy | Ranker pairwise accuracy | Logistic pairwise log-loss | Ranker pairwise log-loss |
|---|---:|---:|---:|---:|
| 1 | 40.3846% | 46.7949% | 0.80479642 | 0.84155763 |
| 2 | 47.4359% | 49.6795% | 0.75733836 | 0.76128559 |
| 3 | 43.9103% | 59.9359% | 0.76889105 | 0.68411280 |

Interpretation: pairwise accuracy improved on all three folds, but the strict dual-metric gate failed on folds 1 and 2 because PairLogit loss was still worse. No claim of overall superiority or profitability is made. The newer purged early-stopping candidate must be re-evaluated on the same inner-fold protocol before any next gate.

## Decision rule
All three inner folds must beat Logistic on pairwise accuracy and pairwise log-loss. Only after that may the workflow proceed to:
1. Paired bootstrap evidence of net-PnL improvement over matched Logistic opportunities.
2. Win rate at least 55%.
3. Positive net PnL after 30 bps round-trip costs.
4. Maximum drawdown no more than 8%.

No thresholds may be relaxed. A completed CI job is only an engineering result, not a model-performance pass. Never tune against outer validation or the untouched holdout.
