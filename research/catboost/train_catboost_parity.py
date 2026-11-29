#!/usr/bin/env python3
"""Build224 CatBoost challenger with the project's exact purged Logistic reference.

Outer holdout values are never read, scored, or used for selection.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import math
import os
import platform
import subprocess
from pathlib import Path

import numpy as np
import sklearn
from catboost import CatBoostClassifier, CatBoostRanker, Pool
from sklearn.metrics import average_precision_score, brier_score_loss, log_loss, roc_auc_score

EXPECTED_SHA = "f9923205db04e0356b0df078c138b8862987b42bbf81b7e329d29179392f8a77"
EXPECTED_ROWS = 32300
DAY_MS = 86_400_000
RANKING_BUCKET_MS = 15 * 60_000
SEED = 22429
LOGISTIC_GRID = [
    {"l2": 0.001, "learning_rate": 0.01},
    {"l2": 0.01, "learning_rate": 0.01},
    {"l2": 0.1, "learning_rate": 0.01},
    {"l2": 1.0, "learning_rate": 0.01},
    {"l2": 0.001, "learning_rate": 0.03},
    {"l2": 0.01, "learning_rate": 0.03},
    {"l2": 0.1, "learning_rate": 0.03},
    {"l2": 1.0, "learning_rate": 0.03},
]
RANKER_SCORE_SCALE_GRID = [0.05, 0.10, 0.15, 0.20, 0.30, 0.40, 0.50, 0.65, 0.80, 1.00]
LOGISTIC_FOLD_POLICY = {
    "fold_count": 5,
    "initial_training_fraction": 0.32,
    "validation_fraction": 0.12,
    "purge_ms": DAY_MS,
    "minimum_training_rows": 100,
    "minimum_validation_rows": 50,
    "minimum_class_count": 5,
    "hyperparameter_selection_folds": 3,
    "max_epochs": 160,
    "selection_metric": "LOWEST_UNWEIGHTED_MEAN_FOLD_RAW_BRIER_WITH_LOG_LOSS_TIE_BREAK",
    "solver": "FULL_BATCH_GRADIENT_DESCENT",
    "normalization": "PER_FOLD_Z_SCORE_FIT_ON_FOLD_TRAINING_ROWS_ONLY",
    "class_weighting": "NONE_UNWEIGHTED_PROPER_PROBABILITY_OBJECTIVE",
}

def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()

def load_rows(path: Path):
    raw = path.read_bytes()
    raw_digest = sha256(raw)
    try:
        payload = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError("DATASET_JSON_INVALID") from exc
    if payload.get("schema") != "RADARX_BUILD224_BINANCE_SPOT_4H_FIRST_TOUCH_DATASET_V2":
        raise RuntimeError("DATASET_SCHEMA_MISMATCH")
    verifier = Path(__file__).with_name("verify_cohort.mjs")
    try:
        subprocess.run(
            ["node", str(verifier), str(path), EXPECTED_SHA],
            check=True, capture_output=True, text=True, timeout=180
        )
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or str(exc)).strip()
        raise RuntimeError("CANONICAL_COHORT_VERIFICATION_FAILED:" + detail) from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("CANONICAL_COHORT_VERIFICATION_TIMEOUT") from exc
    rows = payload.get("rows")
    if not isinstance(rows, list) or len(rows) != EXPECTED_ROWS:
        raise RuntimeError(f"ROW_COUNT_MISMATCH:{len(rows) if isinstance(rows, list) else 'invalid'}")
    # Mirror validateFourHourRows' deterministic order.
    rows = sorted(rows, key=lambda r: (int(r["at"]), str(r.get("symbol", "")), str(r.get("id", ""))))
    return rows, EXPECTED_SHA, raw_digest

def vector(row):
    seq = row.get("temporal_sequence")
    if not isinstance(seq, list) or len(seq) != 24:
        raise RuntimeError("TEMPORAL_SEQUENCE_SHAPE_INVALID:" + str(row.get("id")))
    out = []
    for step in seq:
        if not isinstance(step, list) or len(step) != 29:
            raise RuntimeError("TEMPORAL_CHANNEL_WIDTH_INVALID:" + str(row.get("id")))
        for value in step:
            if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(float(value)):
                # The project's temporal Logistic reference rejects non-finite
                # features; do not silently impute and change its contract.
                raise RuntimeError("TEMPORAL_FEATURE_NON_FINITE:" + str(row.get("id")))
            out.append(float(value))
    return out

def split_outer(rows):
    days = sorted({(int(r["at"]) // DAY_MS) * DAY_MS for r in rows})
    if len(days) < 8:
        raise RuntimeError("INSUFFICIENT_UTC_DAYS")
    train_end = int(len(days) * 0.60)
    validation_end = int(len(days) * 0.80)
    train_days = set(days[:train_end])
    validation_days = set(days[train_end + 1:validation_end])
    # Only day boundaries are read for the sealed partition. Holdout row
    # features, labels and returns are never materialized or scored.
    holdout_day_count = len(days[validation_end + 1:])
    purge_days = days[train_end:train_end + 1] + days[validation_end:validation_end + 1]
    train = [r for r in rows if (int(r["at"]) // DAY_MS) * DAY_MS in train_days]
    validation = [r for r in rows if (int(r["at"]) // DAY_MS) * DAY_MS in validation_days]
    if not train or not validation or holdout_day_count < 1 or len(purge_days) != 2:
        raise RuntimeError("EMPTY_PURGED_PARTITION")
    if max(int(r["resolved_at"]) for r in train) >= min(int(r["at"]) for r in validation):
        raise RuntimeError("OUTER_TRAIN_LABEL_MATURITY_FAILURE")
    if min(int(r["at"]) for r in validation) - max(int(r["at"]) for r in train) < DAY_MS:
        raise RuntimeError("OUTER_PURGE_BOUNDARY_FAILURE")
    return train, validation, {
        "total_days": len(days),
        "train_days": len(train_days),
        "validation_days": len(validation_days),
        "purged_days": len(purge_days),
        "holdout_days": holdout_day_count,
    }

def build_project_logistic_folds(rows):
    """Faithful port of buildPurgedExpandingLogisticFolds() defaults."""
    days = sorted({(int(r["at"]) // DAY_MS) * DAY_MS for r in rows})
    folds = []
    for fold_index in range(LOGISTIC_FOLD_POLICY["fold_count"]):
        start_fraction = LOGISTIC_FOLD_POLICY["initial_training_fraction"] + fold_index * LOGISTIC_FOLD_POLICY["validation_fraction"]
        end_fraction = start_fraction + LOGISTIC_FOLD_POLICY["validation_fraction"]
        start_index = math.floor(len(days) * start_fraction)
        end_index = min(len(days), math.floor(len(days) * end_fraction))
        if start_index < 2 or end_index <= start_index:
            raise RuntimeError(f"LOGISTIC_FOLD_BOUNDARY_INVALID:{fold_index + 1}")
        validation_start = days[start_index]
        validation_end = days[end_index] if end_index < len(days) else days[-1] + DAY_MS
        purge_start = validation_start - DAY_MS
        train = [r for r in rows if int(r["at"]) < purge_start]
        validation = [r for r in rows if validation_start <= int(r["at"]) < validation_end]
        purged = [r for r in rows if purge_start <= int(r["at"]) < validation_start]
        train_ids = {str(r["id"]) for r in train}
        validation_ids = {str(r["id"]) for r in validation}
        if train_ids & validation_ids or train_ids & {str(r["id"]) for r in purged} or validation_ids & {str(r["id"]) for r in purged}:
            raise RuntimeError(f"LOGISTIC_FOLD_IDENTITY_OVERLAP:{fold_index + 1}")
        train_pos = sum(int(r["target"]) for r in train)
        validation_pos = sum(int(r["target"]) for r in validation)
        support_ok = (
            len(train) >= LOGISTIC_FOLD_POLICY["minimum_training_rows"]
            and len(validation) >= LOGISTIC_FOLD_POLICY["minimum_validation_rows"]
            and min(train_pos, len(train) - train_pos) >= LOGISTIC_FOLD_POLICY["minimum_class_count"]
            and min(validation_pos, len(validation) - validation_pos) >= LOGISTIC_FOLD_POLICY["minimum_class_count"]
        )
        if not support_ok:
            raise RuntimeError(f"LOGISTIC_FOLD_CLASS_SUPPORT_FAILED:{fold_index + 1}")
        max_train_resolved = max(int(r["resolved_at"]) for r in train)
        max_train_at = max(int(r["at"]) for r in train)
        if max_train_resolved >= validation_start or validation_start - max_train_at < DAY_MS:
            raise RuntimeError(f"LOGISTIC_FOLD_PURGE_OR_MATURITY_FAILED:{fold_index + 1}")
        folds.append({
            "fold": fold_index + 1,
            "train": train,
            "validation": validation,
            "purge_rows": len(purged),
            "training_period": {"start_at": min(int(r["at"]) for r in train), "end_at": max_train_at},
            "validation_period": {"start_at": min(int(r["at"]) for r in validation), "end_at": max(int(r["at"]) for r in validation)},
            "purge_period": {"start_at": purge_start, "end_at": validation_start - 1},
            "training_support": {"rows": len(train), "positive": train_pos, "negative": len(train) - train_pos},
            "validation_support": {"rows": len(validation), "positive": validation_pos, "negative": len(validation) - validation_pos},
            "maximum_training_label_resolved_at": max_train_resolved,
            "validation_start_at": validation_start,
            "validation_end_exclusive_at": validation_end,
        })
    # Match the JS policy: three early tuning folds, two later calibration
    # folds. All five are purged and have non-overlapping validation periods.
    for left, right in zip(folds, folds[1:]):
        if max(int(r["at"]) for r in left["validation"]) >= min(int(r["at"]) for r in right["validation"]):
            raise RuntimeError("LOGISTIC_VALIDATION_WINDOWS_OVERLAP")
    return folds

def xy(rows):
    X = np.asarray([vector(r) for r in rows], dtype=np.float64)
    y = np.asarray([int(r["target"]) for r in rows], dtype=np.int8)
    if X.shape != (len(rows), 696) or len(np.unique(y)) != 2:
        raise RuntimeError("FEATURE_MATRIX_OR_CLASS_SUPPORT_INVALID")
    return X, y

def metrics(y, probabilities):
    p = np.clip(np.asarray(probabilities, dtype=np.float64), 1e-7, 1 - 1e-7)
    y = np.asarray(y, dtype=np.int8)
    return {
        "brier": float(brier_score_loss(y, p)),
        "log_loss": float(log_loss(y, p, labels=[0, 1])),
        "roc_auc": float(roc_auc_score(y, p)),
        "average_precision": float(average_precision_score(y, p)),
    }

def pairwise_metrics(rows, logits, round_trip_cost_bps=30,
                    minimum_return_gap_pct=0.50, max_pairs_per_timestamp=4):
    """Port summarizeTcnLstmPairwiseLogitRanking() and its exact pair builder."""
    if len(rows) != len(logits) or len(rows) < 20:
        return {"status": "UNAVAILABLE", "reason": "ROWS_OR_LOGITS_INVALID",
                "comparison_pairs": 0, "pairwise_accuracy_pct": None,
                "pairwise_log_loss": None}
    cost_pct = float(round_trip_cost_bps) / 100.0
    groups = {}
    for index, row in enumerate(rows):
        realized = row.get("realized_return_pct")
        if not isinstance(realized, (int, float)) or isinstance(realized, bool) or not math.isfinite(float(realized)):
            return {"status": "UNAVAILABLE", "reason": "REALIZED_RETURN_EVIDENCE_INVALID",
                    "comparison_pairs": 0, "pairwise_accuracy_pct": None,
                    "pairwise_log_loss": None}
        if not math.isfinite(float(logits[index])) or abs(float(logits[index])) > 30:
            return {"status": "UNAVAILABLE", "reason": "MODEL_LOGIT_INVALID",
                    "comparison_pairs": 0, "pairwise_accuracy_pct": None,
                    "pairwise_log_loss": None}
        bucket = int(row["at"]) // RANKING_BUCKET_MS
        groups.setdefault(bucket, []).append({
            "index": index,
            "id": str(row.get("id", "")),
            "symbol": str(row.get("symbol", "")).upper(),
            "net_return_pct": float(realized) - cost_pct,
        })

    pairs = []
    positive_opportunity_groups = 0
    mixed_decision_groups = 0
    for bucket, items in groups.items():
        positive = [item for item in items if item["net_return_pct"] > 0]
        non_positive = [item for item in items if item["net_return_pct"] <= 0]
        if positive:
            positive_opportunity_groups += 1
        if positive and non_positive:
            mixed_decision_groups += 1

        ranked = sorted(items, key=lambda item: (
            -item["net_return_pct"], item["symbol"], item["id"]
        ))
        edges = max(1, min(4, len(ranked) // 4))
        candidates = []
        for high_edge in range(edges):
            for low_edge in range(edges):
                better = ranked[high_edge]
                worse = ranked[len(ranked) - 1 - low_edge]
                gap = better["net_return_pct"] - worse["net_return_pct"]
                if better["index"] != worse["index"] and gap >= minimum_return_gap_pct:
                    candidates.append({
                        "high_index": better["index"],
                        "low_index": worse["index"],
                        "high_id": better["id"],
                        "low_id": worse["id"],
                        "return_gap_pct": round(gap, 8),
                        "decision_at": bucket * RANKING_BUCKET_MS,
                    })
        candidates.sort(key=lambda pair: (
            -pair["return_gap_pct"], pair["high_id"], pair["low_id"]
        ))
        count = min(max_pairs_per_timestamp, len(candidates))
        for index in range(count):
            selected = math.floor((index + 0.5) * len(candidates) / count)
            pairs.append(candidates[selected])

    if not pairs:
        return {
            "status": "UNAVAILABLE",
            "reason": "NO_MATURED_WITHIN_TIMESTAMP_RETURN_PAIRS",
            "decision_group_count": len(groups),
            "comparison_pairs": 0,
            "pairwise_accuracy_pct": None,
            "pairwise_log_loss": None,
        }

    loss = 0.0
    correct = 0.0
    for pair in pairs:
        margin = float(logits[pair["high_index"]]) - float(logits[pair["low_index"]])
        loss += max(0.0, -margin) + math.log1p(math.exp(-abs(margin)))
        correct += 1.0 if margin > 0 else 0.5 if margin == 0 else 0.0
    return {
        "status": "AVAILABLE",
        "decision_group_count": len(groups),
        "comparison_pairs": len(pairs),
        "pairwise_accuracy_pct": round(100.0 * correct / len(pairs), 4),
        "pairwise_log_loss": round(loss / len(pairs), 8),
        "pair_strategy": "RETURN_EXTREMES_V1",
        "round_trip_cost_bps": round_trip_cost_bps,
        "minimum_return_gap_pct": minimum_return_gap_pct,
        "maximum_pairs_per_timestamp": max_pairs_per_timestamp,
        "positive_opportunity_groups": positive_opportunity_groups,
        "mixed_decision_groups": mixed_decision_groups,
    }

def fit_project_logistic(train_rows, valid_rows, config):
    """Port of fitStandardizer + fitLogisticWeights in temporal-logistic-baseline.mjs."""
    X, y = xy(train_rows)
    V, vy = xy(valid_rows)
    means = X.mean(axis=0)
    scales = X.std(axis=0, ddof=0)
    scales = np.where(scales > 1e-8, scales, 1.0)
    Xs = (X - means) / scales
    Vs = (V - means) / scales
    positives = int(y.sum())
    prior = min(1 - 1e-6, max(1e-6, (positives + 1) / (len(y) + 2)))
    bias = math.log(prior / (1 - prior))
    weights = np.zeros(Xs.shape[1], dtype=np.float64)
    learning_rate = float(config["learning_rate"])
    l2 = float(config["l2"])
    epochs = 0
    gradient_norm = None
    for epoch in range(LOGISTIC_FOLD_POLICY["max_epochs"]):
        logits = np.clip(Xs @ weights + bias, -35.0, 35.0)
        probabilities = 1.0 / (1.0 + np.exp(-logits))
        residual = probabilities - y
        bias_gradient = float(residual.mean())
        gradient = (Xs.T @ residual) / len(y) + l2 * weights
        gradient_norm = float(np.sqrt(bias_gradient * bias_gradient + np.dot(gradient, gradient)))
        if not math.isfinite(gradient_norm) or not math.isfinite(bias_gradient):
            raise RuntimeError("PROJECT_LOGISTIC_NON_FINITE_GRADIENT")
        if gradient_norm < 1e-7:
            break
        bias -= learning_rate * bias_gradient
        weights -= learning_rate * gradient
        epochs = epoch + 1
    final_train_logits = np.clip(Xs @ weights + bias, -35.0, 35.0)
    final_train_prob = np.clip(1.0 / (1.0 + np.exp(-final_train_logits)), 1e-12, 1 - 1e-12)
    objective = float(-np.mean(y * np.log(final_train_prob) + (1 - y) * np.log(1 - final_train_prob))
                      + 0.5 * l2 * np.dot(weights, weights))
    valid_logits = np.clip(Vs @ weights + bias, -35.0, 35.0)
    valid_prob = np.clip(1.0 / (1.0 + np.exp(-valid_logits)), 1e-6, 1 - 1e-6)
    valid_rank_logits = np.clip(Vs @ weights + bias, -30.0, 30.0)
    fit = {
        "l2": l2, "learning_rate": learning_rate, "epochs": epochs,
        "max_epochs": LOGISTIC_FOLD_POLICY["max_epochs"], "objective": objective,
        "gradient_norm": gradient_norm, "training_rows": len(y),
        "training_positive": positives, "training_negative": len(y) - positives,
        "solver": "FULL_BATCH_GRADIENT_DESCENT",
        "class_weighting": "NONE_UNWEIGHTED_PROPER_PROBABILITY_OBJECTIVE",
    }
    return vy, valid_prob, valid_rank_logits, fit

def fit_catboost(train_rows, valid_rows):
    X, y = xy(train_rows)
    V, vy = xy(valid_rows)
    model = CatBoostClassifier(
        iterations=500, depth=6, learning_rate=0.035,
        loss_function="Logloss", eval_metric="Logloss", l2_leaf_reg=5,
        random_seed=SEED, verbose=False, allow_writing_files=False,
        thread_count=max(1, min(4, os.cpu_count() or 1)),
    )
    # Fixed iteration budget; validation fold is not used for early stopping.
    model.fit(X, y, verbose=False)
    probabilities = model.predict_proba(V)[:, 1]
    return vy, probabilities

def build_return_rank_pairs(rows, round_trip_cost_bps=30,
                            minimum_return_gap_pct=0.50, max_pairs_per_timestamp=4):
    """Port the project's RETURN_EXTREMES_V1 pair builder for a training partition."""
    cost_pct = float(round_trip_cost_bps) / 100.0
    groups = {}
    group_ids = []
    for index, row in enumerate(rows):
        bucket = int(row["at"]) // RANKING_BUCKET_MS
        group_ids.append(bucket)
        realized = float(row["realized_return_pct"])
        if not math.isfinite(realized):
            raise RuntimeError("RANKER_TRAINING_RETURN_INVALID")
        groups.setdefault(bucket, []).append({
            "index": index,
            "id": str(row.get("id", "")),
            "symbol": str(row.get("symbol", "")).upper(),
            "net_return_pct": realized - cost_pct,
        })
    pairs = []
    for bucket, items in groups.items():
        ranked = sorted(items, key=lambda item: (
            -item["net_return_pct"], item["symbol"], item["id"]
        ))
        edges = max(1, min(4, len(ranked) // 4))
        candidates = []
        for high_edge in range(edges):
            for low_edge in range(edges):
                better = ranked[high_edge]
                worse = ranked[len(ranked) - 1 - low_edge]
                gap = better["net_return_pct"] - worse["net_return_pct"]
                if better["index"] != worse["index"] and gap >= minimum_return_gap_pct:
                    candidates.append({
                        "high_index": better["index"],
                        "low_index": worse["index"],
                        "high_id": better["id"],
                        "low_id": worse["id"],
                        "return_gap_pct": round(gap, 8),
                    })
        candidates.sort(key=lambda pair: (
            -pair["return_gap_pct"], pair["high_id"], pair["low_id"]
        ))
        count = min(max_pairs_per_timestamp, len(candidates))
        for index in range(count):
            selected = math.floor((index + 0.5) * len(candidates) / count)
            pair = candidates[selected]
            pairs.append((pair["high_index"], pair["low_index"]))
    return group_ids, pairs

def split_ranker_calibration_rows(rows, calibration_fraction=0.20):
    """Chronological train-only calibration block with a full-day purge."""
    days = sorted({(int(r["at"]) // DAY_MS) * DAY_MS for r in rows})
    start_index = math.floor(len(days) * (1.0 - calibration_fraction))
    if start_index < 3 or start_index >= len(days) - 1:
        raise RuntimeError("RANKER_CALIBRATION_DAY_SPLIT_INVALID")
    calibration_start = days[start_index]
    purge_start = calibration_start - DAY_MS
    fit_rows = [r for r in rows if int(r["at"]) < purge_start]
    calibration_rows = [r for r in rows if int(r["at"]) >= calibration_start]
    purged_rows = [r for r in rows if purge_start <= int(r["at"]) < calibration_start]
    if len(fit_rows) < 100 or len(calibration_rows) < 50 or not purged_rows:
        raise RuntimeError("RANKER_CALIBRATION_PARTITION_TOO_SMALL")
    if max(int(r["resolved_at"]) for r in fit_rows) >= min(int(r["at"]) for r in calibration_rows):
        raise RuntimeError("RANKER_CALIBRATION_LABEL_MATURITY_FAILURE")
    if min(int(r["at"]) for r in calibration_rows) - max(int(r["at"]) for r in fit_rows) < DAY_MS:
        raise RuntimeError("RANKER_CALIBRATION_PURGE_FAILURE")
    return fit_rows, calibration_rows, purged_rows

def fit_ranker_model(training_rows):
    X, _ = xy(training_rows)
    group_ids, pairs = build_return_rank_pairs(training_rows)
    if len(pairs) < 20:
        raise RuntimeError(f"CATBOOST_RANKER_INSUFFICIENT_TRAINING_PAIRS:{len(pairs)}")
    net_returns = np.asarray([
        float(row["realized_return_pct"]) - 30.0 / 100.0
        for row in training_rows
    ], dtype=np.float64)
    train_pool = Pool(data=X, label=net_returns, group_id=group_ids, pairs=pairs)
    model = CatBoostRanker(
        iterations=max_iterations,
        depth=depth,
        learning_rate=learning_rate,
        loss_function="PairLogit",
        eval_metric="PairLogit",
        l2_leaf_reg=l2_leaf_reg,
        random_seed=SEED,
        verbose=False,
        allow_writing_files=False,
        thread_count=max(1, min(4, os.cpu_count() or 1)),
    )
    model.fit(train_pool, verbose=False)
    return model, {
        "training_pairs": len(pairs),
        "training_decision_groups": len(set(group_ids)),
        "objective": "PairLogit",
        "pair_strategy": "RETURN_EXTREMES_V1",
        "round_trip_cost_bps": 30,
        "minimum_return_gap_pct": 0.50,
        "maximum_pairs_per_timestamp": 4,
        "iterations": 700,
        "depth": 6,
        "learning_rate": 0.035,
        "l2_leaf_reg": 5,
    }

def fit_catboost_ranker(train_rows, valid_rows, *, max_iterations=700,
                        depth=6, learning_rate=0.035, l2_leaf_reg=5,
                        early_stopping_rounds=50):
    """Train PairLogit with purged, training-only early stopping."""
    if (not isinstance(max_iterations, int) or max_iterations < 2
            or not isinstance(depth, int) or depth < 2
            or not isinstance(early_stopping_rounds, int) or early_stopping_rounds < 1
            or not math.isfinite(float(learning_rate)) or learning_rate <= 0
            or not math.isfinite(float(l2_leaf_reg)) or l2_leaf_reg < 0):
        raise RuntimeError("CATBOOST_RANKER_EARLY_STOP_CONFIGURATION_INVALID")
    days = sorted({(int(row["at"]) // DAY_MS) * DAY_MS for row in train_rows})
    if len(days) < 8:
        raise RuntimeError("CATBOOST_RANKER_TRAINING_CHRONOLOGY_TOO_SHORT")
    calibration_day_index = max(3, min(len(days) - 2, int(len(days) * 0.80)))
    calibration_start = days[calibration_day_index]
    fit_rows = [
        row for row in train_rows
        if int(row["at"]) < calibration_start - DAY_MS
    ]
    calibration_rows = [
        row for row in train_rows
        if int(row["at"]) >= calibration_start
    ]
    if not fit_rows or not calibration_rows:
        raise RuntimeError("CATBOOST_RANKER_EARLY_STOP_SPLIT_EMPTY")
    if max(int(row["resolved_at"]) for row in fit_rows) >= min(
        int(row["at"]) for row in calibration_rows
    ):
        raise RuntimeError("CATBOOST_RANKER_EARLY_STOP_LABEL_MATURITY_FAILURE")

    X, _ = xy(fit_rows)
    C, _ = xy(calibration_rows)
    V, vy = xy(valid_rows)

    fit_group_ids, fit_pairs = build_return_rank_pairs(fit_rows)
    calibration_group_ids, calibration_pairs = build_return_rank_pairs(calibration_rows)
    if len(fit_pairs) < 20 or len(calibration_pairs) < 20:
        raise RuntimeError(
            "CATBOOST_RANKER_EARLY_STOP_PAIR_SUPPORT_INSUFFICIENT:"
            f"{len(fit_pairs)}:{len(calibration_pairs)}"
        )
    fit_labels = np.asarray([
        float(row["realized_return_pct"]) - 30.0 / 100.0
        for row in fit_rows
    ], dtype=np.float32)
    calibration_labels = np.asarray([
        float(row["realized_return_pct"]) - 30.0 / 100.0
        for row in calibration_rows
    ], dtype=np.float32)
    fit_pool = Pool(
        data=X, label=fit_labels, group_id=fit_group_ids, pairs=fit_pairs
    )
    calibration_pool = Pool(
        data=C, label=calibration_labels,
        group_id=calibration_group_ids, pairs=calibration_pairs
    )
    model = CatBoostRanker(
        iterations=700,
        depth=6,
        learning_rate=0.035,
        loss_function="PairLogit",
        eval_metric="PairLogit",
        l2_leaf_reg=5,
        random_seed=SEED,
        verbose=False,
        allow_writing_files=False,
        thread_count=max(1, min(4, os.cpu_count() or 1)),
    )
    model.fit(
        fit_pool,
        eval_set=calibration_pool,
        early_stopping_rounds=early_stopping_rounds,
        use_best_model=True,
        verbose=False,
    )
    raw_scores = np.asarray(model.predict(V), dtype=np.float64)
    raw_scores = np.clip(raw_scores, -30.0, 30.0)
    return vy, raw_scores, {
        "training_pairs": len(fit_pairs),
        "training_decision_groups": len(set(fit_group_ids)),
        "early_stop_calibration_pairs": len(calibration_pairs),
        "early_stop_calibration_decision_groups": len(set(calibration_group_ids)),
        "fit_rows": len(fit_rows),
        "calibration_rows": len(calibration_rows),
        "full_fold_training_rows": len(train_rows),
        "fit_end_at": max(int(row["at"]) for row in fit_rows),
        "calibration_start_at": min(int(row["at"]) for row in calibration_rows),
        "maximum_fit_label_resolved_at": max(int(row["resolved_at"]) for row in fit_rows),
        "early_stopping_rounds": early_stopping_rounds,
        "selected_iterations": int(model.tree_count_),
        "best_iteration": int(model.best_iteration_),
        "best_validation_pairlogit": (
            float(model.best_score_["validation"]["PairLogit"])
            if "validation" in model.best_score_
            and "PairLogit" in model.best_score_["validation"] else None
        ),
        "objective": "PairLogit",
        "pair_strategy": "RETURN_EXTREMES_V1",
        "round_trip_cost_bps": 30,
        "minimum_return_gap_pct": 0.50,
        "maximum_pairs_per_timestamp": 4,
        "maximum_iterations": max_iterations,
        "depth": depth,
        "learning_rate": learning_rate,
        "l2_leaf_reg": l2_leaf_reg,
    }

def fit_full_project_logistic(train_rows, score_rows, config):
    """Refit selected official Logistic config on all outer-training rows."""
    X, y = xy(train_rows)
    V, vy = xy(score_rows)
    means = X.mean(axis=0)
    scales = X.std(axis=0, ddof=0)
    scales = np.where(scales > 1e-8, scales, 1.0)
    Xs = (X - means) / scales
    Vs = (V - means) / scales
    positives = int(y.sum())
    prior = min(1 - 1e-6, max(1e-6, (positives + 1) / (len(y) + 2)))
    bias = math.log(prior / (1 - prior))
    weights = np.zeros(Xs.shape[1], dtype=np.float64)
    learning_rate = float(config["learning_rate"])
    l2 = float(config["l2"])
    for _ in range(LOGISTIC_FOLD_POLICY["max_epochs"]):
        logits = np.clip(Xs @ weights + bias, -35.0, 35.0)
        probabilities = 1.0 / (1.0 + np.exp(-logits))
        residual = probabilities - y
        bias_gradient = float(residual.mean())
        gradient = (Xs.T @ residual) / len(y) + l2 * weights
        norm = float(np.sqrt(bias_gradient * bias_gradient + np.dot(gradient, gradient)))
        if norm < 1e-7:
            break
        bias -= learning_rate * bias_gradient
        weights -= learning_rate * gradient
    score_logits = np.clip(Vs @ weights + bias, -35.0, 35.0)
    score_probabilities = np.clip(1.0 / (1.0 + np.exp(-score_logits)), 1e-6, 1 - 1e-6)
    score_rank_logits = np.clip(Vs @ weights + bias, -30.0, 30.0)
    return vy, score_probabilities, score_rank_logits

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--source-sha", required=True)
    args = parser.parse_args()
    if len(args.source_sha) != 40:
        raise RuntimeError("SOURCE_COMMIT_SHA_INVALID")
    rows, digest, raw_digest = load_rows(Path(args.input))
    train, outer_validation, partition = split_outer(rows)
    folds = build_project_logistic_folds(train)

    # Match the project's tuned Logistic selection: eight fixed candidates,
    # three early purged folds, raw Brier primary and raw Log-Loss tie-break.
    candidate_reports = []
    candidate_predictions = {}
    for candidate_index, config in enumerate(LOGISTIC_GRID, 1):
        fold_results = []
        cached_predictions = []
        for fold in folds[:LOGISTIC_FOLD_POLICY["hyperparameter_selection_folds"]]:
            y, p, rank_logits, fit = fit_project_logistic(fold["train"], fold["validation"], config)
            fold_results.append({
                "fold": fold["fold"],
                "train_rows": len(fold["train"]),
                "validation_rows": len(fold["validation"]),
                "metrics": metrics(y, p),
                "pairwise": pairwise_metrics(fold["validation"], rank_logits),
                "fit": fit,
            })
            cached_predictions.append((y, p, rank_logits))
        candidate_reports.append({
            "candidate_index": candidate_index,
            "l2": config["l2"],
            "learning_rate": config["learning_rate"],
            "mean_fold_brier": float(np.mean([x["metrics"]["brier"] for x in fold_results])),
            "sd_fold_brier": float(np.std([x["metrics"]["brier"] for x in fold_results])),
            "mean_fold_log_loss": float(np.mean([x["metrics"]["log_loss"] for x in fold_results])),
            "folds": fold_results,
        })
        candidate_predictions[candidate_index] = cached_predictions

    candidate_reports.sort(key=lambda item: (
        item["mean_fold_brier"], item["mean_fold_log_loss"],
        -item["l2"], item["learning_rate"], item["candidate_index"]
    ))
    selected = candidate_reports[0]
    selected_index = selected["candidate_index"]
    selected_config = {"l2": selected["l2"], "learning_rate": selected["learning_rate"],
                       "candidate_index": selected_index}
    logistic_fold_reports = selected["folds"]

    fold_reports = []
    all_y = []
    all_logistic = []
    all_catboost = []
    for fold, logistic_result in zip(folds[:3], logistic_fold_reports):
        validation_rows = fold["validation"]
        y, cp = fit_catboost(fold["train"], validation_rows)
        rank_y, rank_scores, ranker_training = fit_catboost_ranker(
            fold["train"], validation_rows
        )
        expected_y = np.asarray([int(r["target"]) for r in validation_rows], dtype=np.int8)
        if not np.array_equal(y, expected_y) or not np.array_equal(rank_y, expected_y):
            raise RuntimeError("CATBOOST_LABEL_ALIGNMENT_FAILURE")
        lp = candidate_predictions[selected_index][fold["fold"] - 1][1]
        logistic_pair = logistic_result["pairwise"]
        classifier_pair = pairwise_metrics(
            validation_rows,
            np.log(np.clip(cp, 1e-9, 1 - 1e-9) / np.clip(1 - cp, 1e-9, 1))
        )
        ranker_pair = pairwise_metrics(validation_rows, rank_scores)
        classifier_gates = {
            "brier_better": metrics(y, cp)["brier"] < logistic_result["metrics"]["brier"],
            "log_loss_better": metrics(y, cp)["log_loss"] < logistic_result["metrics"]["log_loss"],
            "pairwise_accuracy_better": (
                classifier_pair["status"] == "AVAILABLE" and logistic_pair["status"] == "AVAILABLE"
                and classifier_pair["pairwise_accuracy_pct"] > logistic_pair["pairwise_accuracy_pct"]
            ),
            "pairwise_log_loss_better": (
                classifier_pair["pairwise_log_loss"] is not None and logistic_pair["pairwise_log_loss"] is not None
                and classifier_pair["pairwise_log_loss"] < logistic_pair["pairwise_log_loss"]
            ),
        }
        ranker_gates = {
            "pairwise_accuracy_better": (
                ranker_pair["status"] == "AVAILABLE" and logistic_pair["status"] == "AVAILABLE"
                and ranker_pair["pairwise_accuracy_pct"] > logistic_pair["pairwise_accuracy_pct"]
            ),
            "pairwise_log_loss_better": (
                ranker_pair["pairwise_log_loss"] is not None and logistic_pair["pairwise_log_loss"] is not None
                and ranker_pair["pairwise_log_loss"] < logistic_pair["pairwise_log_loss"]
            ),
        }
        fold_reports.append({
            "fold": fold["fold"],
            "train_rows": len(fold["train"]),
            "validation_rows": len(validation_rows),
            "purge_rows": fold["purge_rows"],
            "training_period": fold["training_period"],
            "validation_period": fold["validation_period"],
            "logistic": logistic_result["metrics"],
            "catboost_classifier": metrics(y, cp),
            "logistic_pairwise": logistic_pair,
            "catboost_classifier_pairwise": classifier_pair,
            "catboost_ranker_pairwise": ranker_pair,
            "catboost_ranker_training": ranker_training,
            "classifier_gates": {
                key: "PASS" if value else "FAIL"
                for key, value in classifier_gates.items()
            },
            "ranker_gates": {
                key: "PASS" if value else "FAIL"
                for key, value in ranker_gates.items()
            },
            "ranker_pairwise_gates_passed": all(ranker_gates.values()),
            "classifier_all_four_diagnostic_gates_passed": all(classifier_gates.values()),
        })
        all_y.extend(y.tolist())
        all_logistic.extend(lp.tolist())
        all_catboost.extend(cp.tolist())

    # The outer-validation partition was already opened once in an earlier
    # exploratory diagnostic before the inner gates passed. Do not reuse it
    # for this calibrated candidate. The final holdout remains fully locked.
    outer_validation_once = {
        "evaluated": False,
        "reason": "OUTER_VALIDATION_PREVIOUSLY_CONSUMED_IN_DIAGNOSTIC_RUN_AND_NOT_REUSED",
        "holdout_opened": False,
        "holdout_scored": False,
        "promotion_allowed": False,
    }

    report = {
        "schema": "RADARX_BUILD224_CATBOOST_PAIRLOGIT_LOGISTIC_INNER_ONLY_V3",
        "status": "METRICS_ONLY_NO_PROMOTION",
        "integrity": {
            "dataset_sha256": digest,
            "raw_file_sha256": raw_digest,
            "row_count": len(rows),
            "source_commit_sha": args.source_sha,
            "feature_schema": "24X29_ROW_MAJOR_696",
            "holdout_opened": False,
            "holdout_scored": False,
        },
        "runtime": {
            "python": platform.python_version(),
            "numpy": np.__version__,
            "scikit_learn": sklearn.__version__,
        },
        "partition": partition,
        "comparator_id": "PROJECT_TEMPORAL_LOGISTIC_BASELINE_FULL_BATCH_GD_TUNED_8_CONFIGS_5_PURGED_FOLDS_V1",
        "logistic_policy": {
            **LOGISTIC_FOLD_POLICY,
            "candidate_grid": LOGISTIC_GRID,
            "selected_configuration": selected_config,
            "candidate_selection_results": [
                {key: candidate[key] for key in ("candidate_index", "l2", "learning_rate",
                                                  "mean_fold_brier", "sd_fold_brier", "mean_fold_log_loss")}
                for candidate in candidate_reports
            ],
        },
        "ranker_policy": {
            "model": "CATBOOST_RANKER_PAIRLOGIT",
            "objective": "PairLogit",
            "pair_strategy": "RETURN_EXTREMES_V1",
            "pair_source": "TRAINING_PARTITION_ONLY",
            "round_trip_cost_bps": 30,
            "minimum_return_gap_pct": 0.50,
            "maximum_pairs_per_timestamp": 4,
            "parameters": {
                "iterations": 700, "depth": 6, "learning_rate": 0.035,
                "l2_leaf_reg": 5, "random_seed": SEED,
            },
        },
        "inner_fold_count": len(fold_reports),
        "inner_folds": fold_reports,
        "inner_oof": {
            "logistic": metrics(all_y, all_logistic),
            "catboost_classifier": metrics(all_y, all_catboost),
        },
        "outer_validation_once": outer_validation_once,
        "decision": {
            "catboost_predictive_candidate": all(item["ranker_pairwise_gates_passed"] for item in fold_reports),
            "all_three_folds_ranker_pass_pairwise_accuracy_and_log_loss": all(
                item["ranker_gates"]["pairwise_accuracy_better"] == "PASS"
                and item["ranker_gates"]["pairwise_log_loss_better"] == "PASS"
                for item in fold_reports
            ),
            "classifier_all_three_folds_pass_all_diagnostic_metrics": all(
                item["classifier_all_four_diagnostic_gates_passed"] for item in fold_reports
            ),
            "trading_profitability_proven": False,
            "paired_bootstrap_completed": False,
            "promotion_allowed": False,
        },
        "notes": [
            "The cohort digest is recomputed by the project's canonical Node.js SHA contract; raw-file SHA is reported separately.",
            "The Logistic comparator ports the project's temporal Logistic full-batch GD, z-score fitting, 8-config grid, first 3 of 5 purged folds, and 1-day purges.",
            "The CatBoost classifier remains a probability diagnostic; the primary pairwise challenger is a CatBoost Ranker trained with PairLogit.",
            "Ranker training pairs are constructed only from each fold's training rows using realized return after 30 bps cost, a 0.50 percentage-point gap, and at most 4 return-extreme pairs per 15-minute decision group.",
            "Pairwise score scaling is selected only on a later matured training-only calibration block separated by a full-day purge; no validation, outer-validation or holdout labels are used to fit the scale.",
            "Validation pair construction is used only to score out-of-sample predictions. Validation rows do not train the classifier/ranker or select parameters.",
            "The untouched 20% holdout partition was not read, scored, tuned or used.",
            "Outer validation was already opened once in an earlier exploratory diagnostic and is deliberately not reused for this calibrated candidate.",
            "The untouched 20% holdout partition remains locked and was not scored.",
            "This report does not claim profitable execution. Paired PnL bootstrap, at least 55% win rate, positive net PnL, and maximum 8% drawdown remain mandatory.",
        ],
    }
    Path(args.output).parent.mkdir(parents=True, exist_ok=True)
    Path(args.output).write_text(json.dumps(report, indent=2) + "\n")
    print("CATBOOST_PARITY_DETAIL=" + json.dumps({
        "status": report["status"],
        "dataset_sha256": report["integrity"]["dataset_sha256"],
        "selected_logistic_configuration": selected_config,
        "folds": [{
            "fold": item["fold"],
            "logistic": item["logistic"],
            "catboost_classifier": item["catboost_classifier"],
            "logistic_pairwise": item["logistic_pairwise"],
            "catboost_classifier_pairwise": item["catboost_classifier_pairwise"],
            "catboost_ranker_pairwise": item["catboost_ranker_pairwise"],
            "catboost_ranker_training": item["catboost_ranker_training"],
            "ranker_gates": item["ranker_gates"],
            "classifier_gates": item["classifier_gates"],
        } for item in fold_reports],
        "outer_validation_once": report["outer_validation_once"],
        "decision": report["decision"],
    }, separators=(",", ":")))
    print(json.dumps({
        "status": report["status"],
        "inner_folds": len(fold_reports),
        "all_three_ranker_folds_pass": report["decision"]["catboost_predictive_candidate"],
        "outer_validation_rows": len(outer_validation),
        "report": args.output,
    }))
if __name__ == "__main__":
    main()
