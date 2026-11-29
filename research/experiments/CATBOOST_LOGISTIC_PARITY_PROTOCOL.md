# CatBoost vs Logistic — Build224 Inner-Only Experiment

Status: protocol scaffold only; no training has been launched and no performance result is claimed.

## Objective
Test whether CatBoost adds out-of-time predictive and trading value beyond the existing Logistic baseline, without replacing or interrupting the current Hurdle/TCN-LSTM work.

## Frozen controls
- Use the same immutable 32,300-row cohort and its recorded SHA-256.
- Preserve the existing purged chronological folds and group boundaries.
- Fit all preprocessing, feature selection, hyperparameters, and calibration on each fold's training partition only.
- Keep the Logistic comparator, label definition, 4-hour horizon, 30 bps round-trip cost, and all existing qualification gates unchanged.
- Do not read the untouched holdout; do not tune against outer validation.
- Paper/research only. No production promotion or live orders.

## Required implementation checks before running
1. Confirm the exact cohort manifest/SHA and fold indices from the existing Build224 research artifacts.
2. Verify CatBoost is available in the repository's supported runtime. The inspected package.json currently declares only web-push and ws; CatBoost is not currently declared there. Do not silently add an incompatible native dependency.
3. Implement a reproducible trainer that records seed, package/runtime versions, feature list, fold IDs, class weights, early-stopping rule, and model artifact hashes.
4. Tune only within inner training splits using purged temporal validation. Keep a fixed, modest search budget and compare against a Logistic model refit under the same fold protocol.
5. Report per-fold Brier, Log-Loss, ranking metrics, calibration, trade count, win rate, net PnL after 30 bps, and max drawdown. Include paired trade-level comparison where eligibility is identical.
6. Add deterministic tests for temporal leakage, group integrity, missing values, class ordering, probability normalization, and cost accounting.

## Decision rule
CatBoost is only a candidate if it clears the same pre-existing gates on every required fold. Final acceptance still requires positive net PnL, win rate >=55%, max drawdown <=8%, and paired-bootstrap evidence of PnL improvement versus Logistic. If it fails, preserve the report and diagnose; do not relax thresholds.

## Current limitation
This file defines the experiment contract; it is not executable training code. The repository's current package manifest does not include CatBoost, and no CatBoost training workflow has been dispatched by this change.
